import { createHash } from 'node:crypto';

export type ImportProject = { id: 'PROJ-03'; name: 'SellYond'; repository: '891D3/SellYond'; phase: string; blocker: string; milestone: string };
export type ImportRequirement = { id: string; title: string; owner: string; status: string; priority: 'Medium'; milestone: string; acceptanceNotes: string; stateKnown: boolean };
export type ImportReportRow = { entityType: 'project'|'requirement'; id: string; label: string; result: 'import'|'skip'|'unknown-state'; reason?: string };
export type ImportPlan = { sourceHash: string; project: ImportProject; requirements: ImportRequirement[]; report: ImportReportRow[] };

const clean = (value: string) => value.replace(/<br\s*\/?\s*>/gi, ' ').replace(/`/g, '').replace(/\*\*/g, '').trim();
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(clean);
const statusMap: Record<string, string> = {
  Done: 'Done', 'In Progress': 'In Progress', Todo: 'Todo', 'In Review': 'In Review',
  '开发中': 'In Progress', 'QA验收': 'In Review', '待办': 'Todo', '已完成': 'Done',
};
const phaseMap: Record<string, string> = { '开发中': 'Development', 'QA验收': 'QA acceptance', '规划中': 'Planning' };

function tableRows(content: string) { return content.split(/\r?\n/).filter((line) => /^\s*\|/.test(line) && !/^\s*\|\s*:?-{2,}/.test(line)).map(cells); }

export function previewMarkdown(content: string): ImportPlan {
  const rows = tableRows(content);
  const projectMatrixRow = rows.find((row) => row[0] === 'PROJ-03');
  if (!projectMatrixRow || projectMatrixRow[1] !== 'SellYond') throw new Error('The source board must contain the approved PROJ-03 SellYond row.');
  const project: ImportProject = {
    id: 'PROJ-03', name: 'SellYond', repository: '891D3/SellYond',
    phase: phaseMap[projectMatrixRow[3]] ?? `Unknown: ${projectMatrixRow[3]}`,
    blocker: projectMatrixRow[5], milestone: '',
  };
  const sectionStart = content.indexOf('### [PROJ-03]');
  if (sectionStart < 0) throw new Error('PROJ-03 task section was not found.');
  const sectionTail = content.slice(sectionStart).split(/\n### \[PROJ-\d+\]/)[0];
  const milestoneMatch = sectionTail.match(/\*\*当前里程碑\*\*：([^\n]+)/);
  project.milestone = milestoneMatch ? clean(milestoneMatch[1]) : '';
  const requirements: ImportRequirement[] = [];
  const report: ImportReportRow[] = [
    { entityType: 'project', id: 'PROJ-01', label: rows.find((r) => r[0] === 'PROJ-01')?.[1] ?? 'PROJ-01', result: 'skip', reason: 'Example row excluded by V1 scope.' },
    { entityType: 'project', id: 'PROJ-02', label: rows.find((r) => r[0] === 'PROJ-02')?.[1] ?? 'PROJ-02', result: 'skip', reason: 'Example row excluded by V1 scope.' },
    { entityType: 'project', id: 'PROJ-03', label: 'SellYond', result: 'import' },
    { entityType: 'project', id: 'PROJ-04', label: 'orcateam board system', result: 'skip', reason: 'Board-system repository is excluded from business projects.' },
  ];
  for (const row of tableRows(sectionTail)) {
    if (!/^T-\d+$/.test(row[0] ?? '')) continue;
    const state = row[4] ?? '';
    const stateKnown = Boolean(statusMap[state]);
    const requirement: ImportRequirement = {
      id: row[0], title: row[1], owner: row[2], status: statusMap[state] ?? `Unknown: ${state}`,
      priority: 'Medium', milestone: project.milestone, acceptanceNotes: row[5] ?? '', stateKnown,
    };
    requirements.push(requirement);
    report.push({ entityType: 'requirement', id: requirement.id, label: requirement.title,
      result: stateKnown ? 'import' : 'unknown-state', reason: stateKnown ? undefined : `Unrecognized source state: ${state}` });
  }
  return { sourceHash: createHash('sha256').update(content).digest('hex'), project, requirements, report };
}
