import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { isAllowed } from './acl.js';
import { pool, transaction } from './db.js';
import { writeAudit } from './audit.js';
import { previewMarkdown } from './markdown-import.js';
import { githubProvider } from './github-provider.js';
import { unchangedSinceImport } from './rollback-guard.js';
import { ALLOWED_BOTS, collectAllItems, storeSyncFailure, storeSyncSuccess, syncFreshness } from './orca-sync.js';

type AppEnv = { Variables: { clientIp: string } };
export const app = new Hono<AppEnv>();
app.use('*', async (c, next) => { c.set('clientIp', c.req.header('x-orca-client-ip') ?? 'unknown'); await next(); });
const ip = (c: Context<AppEnv>) => c.get('clientIp');
const source = (c: Context<AppEnv>) => c.req.header('x-orcateam-source') === 'ui' ? 'ui' : 'api';
const writeAcl = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (!isAllowed(ip(c), process.env.ALLOWED_CLIENT_CIDRS)) return c.json({ error: 'Writes denied: configure ALLOWED_CLIENT_CIDRS.' }, 403);
  await next();
};
const importAcl = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (!isAllowed(ip(c), process.env.ALLOWED_CLIENT_CIDRS) || !isAllowed(ip(c), process.env.IMPORT_ADMIN_CIDRS)) return c.json({ error: 'Import cutover/rollback denied: client must match both ALLOWED_CLIENT_CIDRS and IMPORT_ADMIN_CIDRS.' }, 403);
  await next();
};

const projectSchema = z.object({ id: z.string().regex(/^PROJ-[0-9]{2,}$/).refine((id)=>id!=='PROJ-04',{message:'PROJ-04 is reserved for the board system.'}), name: z.string().min(1).max(120), repository: z.string().max(200).default(''), phase: z.string().min(1).max(80), ownerText: z.string().max(200).nullable().optional(), milestone: z.string().max(240).nullable().optional() });
const requirementSchema = z.object({ id: z.string().regex(/^[A-Z][A-Z0-9-]{1,40}$/).optional(), title: z.string().min(1).max(500), status: z.string().min(1).max(80).default('Todo'), priority: z.string().min(1).max(40).default('Medium'), ownerText: z.string().max(200).nullable().optional(), milestone: z.string().max(240).nullable().optional(), acceptanceNotes: z.string().max(5000).nullable().optional(), blocker: z.string().max(2000).nullable().optional() });
const updateRequirementSchema = requirementSchema.partial().omit({ id: true });
const updateProjectSchema = projectSchema.partial().omit({ id: true });
const sourcePath = () => process.env.SOURCE_BOARD_PATH ?? '/home/eric/.orca-team/board/global-board.md';

app.get('/api/health', async (c) => {
  try { const result=await pool.query('SELECT 1 FROM schema_migrations LIMIT 1');if(!result.rowCount)throw new Error('schema not applied');return c.json({ ok: true, service: 'orcateam-board', host: process.env.HOST ?? '192.168.0.200' }); }
  catch { return c.json({ ok: false, error: 'database unavailable' }, 503); }
});

app.get('/api/projects', async (c) => {
  const result = await pool.query(`SELECT p.id,p.name,p.repository,p.phase,p.owner_text AS "ownerText",p.milestone,p.created_at AS "createdAt",p.updated_at AS "updatedAt",
    (SELECT count(*) FROM requirements r WHERE r.project_id=p.id) AS "requirementCount",
    (SELECT count(*) FROM blockers b WHERE b.project_id=p.id AND b.status <> 'Closed') AS "blockerCount"
    FROM projects p ORDER BY p.updated_at DESC`);
  return c.json({ projects: result.rows });
});

app.get('/api/projects/:id', async (c) => {
  const projectId = c.req.param('id');
  const project = await pool.query('SELECT * FROM projects WHERE id=$1', [projectId]);
  if (!project.rowCount) return c.json({ error: 'project not found' }, 404);
  const [requirements, blockers, tasks, sync] = await Promise.all([
    pool.query('SELECT * FROM requirements WHERE project_id=$1 ORDER BY updated_at DESC', [projectId]),
    pool.query('SELECT * FROM blockers WHERE project_id=$1 ORDER BY updated_at DESC', [projectId]),
    pool.query('SELECT item_id AS "itemId",title,status,assignee,external_updated_at AS "updatedAt",links,project_id AS "projectId" FROM orca_tasks WHERE project_id=$1 ORDER BY external_updated_at DESC NULLS LAST', [projectId]),
    pool.query("SELECT last_synced_at AS \"lastSyncedAt\",last_error AS \"lastError\" FROM sync_state WHERE name='orca'"),
  ]);
  const state = sync.rows[0] ?? { lastSyncedAt: null, lastError: null };
  return c.json({ project: project.rows[0], requirements: requirements.rows, blockers: blockers.rows, orcaTasks: tasks.rows, sync: { ...state, ...syncFreshness(state.lastSyncedAt) } });
});

app.post('/api/projects', writeAcl, async (c) => {
  const parsed = projectSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid project', details: parsed.error.flatten() }, 400);
  const p = parsed.data;
  try {
    const row = await transaction(async (client) => {
      const result = await client.query(`INSERT INTO projects(id,name,repository,phase,owner_text,milestone) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [p.id,p.name,p.repository,p.phase,p.ownerText ?? null,p.milestone ?? null]);
      await writeAudit(client,c,{projectId:p.id,entityType:'project',entityId:p.id,action:'create',after:result.rows[0],source:source(c)}); return result.rows[0];
    });
    return c.json({ project: row }, 201);
  } catch { return c.json({ error: 'project ID already exists or database constraint failed' }, 409); }
});

app.patch('/api/projects/:id', writeAcl, async (c) => {
  const p = updateProjectSchema.safeParse(await c.req.json().catch(() => null));
  if (!p.success || Object.keys(p.data ?? {}).length === 0) return c.json({ error: 'invalid project update' }, 400);
  const result = await transaction(async (client) => {
    const before = await client.query('SELECT * FROM projects WHERE id=$1 FOR UPDATE', [c.req.param('id')]);
    if (!before.rowCount) return null;
    const keys: Record<string,string> = { name:'name', repository:'repository', phase:'phase', ownerText:'owner_text', milestone:'milestone' };
    const parts = Object.entries(p.data).map(([key],index) => `${keys[key]}=$${index+2}`);
    const values = Object.entries(p.data).map(([,value]) => value ?? null);
    const after = await client.query(`UPDATE projects SET ${parts.join(',')},updated_at=now() WHERE id=$1 RETURNING *`, [c.req.param('id'),...values]);
    await writeAudit(client,c,{projectId:c.req.param('id')??null,entityType:'project',entityId:c.req.param('id')??'',action:'update',before:before.rows[0],after:after.rows[0],source:source(c)});
    return after.rows[0];
  });
  return result ? c.json({ project: result }) : c.json({ error: 'project not found' }, 404);
});

app.delete('/api/projects/:id', writeAcl, async (c) => {
  const result = await transaction(async (client) => {
    const before = await client.query(`SELECT to_jsonb(p) AS project, COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM requirements r WHERE r.project_id=p.id),'[]') AS requirements,
      COALESCE((SELECT jsonb_agg(to_jsonb(b)) FROM blockers b WHERE b.project_id=p.id),'[]') AS blockers FROM projects p WHERE p.id=$1 FOR UPDATE`, [c.req.param('id')]);
    if (!before.rowCount) return false;
    await client.query('DELETE FROM projects WHERE id=$1', [c.req.param('id')]);
    await writeAudit(client,c,{projectId:c.req.param('id')??null,entityType:'project',entityId:c.req.param('id')??'',action:'delete',before:before.rows[0],source:source(c)}); return true;
  });
  return result ? c.body(null,204) : c.json({ error:'project not found' },404);
});

app.post('/api/projects/:id/requirements', writeAcl, async (c) => {
  const parsed = requirementSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error:'invalid requirement',details:parsed.error.flatten() },400);
  const id = parsed.data.id ?? `REQ-${randomUUID()}`; const p = parsed.data; const projectId = c.req.param('id') ?? '';
  try {
    const row = await transaction(async (client) => {
      const result = await client.query(`INSERT INTO requirements(id,project_id,title,status,priority,owner_text,milestone,acceptance_notes,blocker)
        SELECT $1,id,$3,$4,$5,$6,$7,$8,$9 FROM projects WHERE id=$2 RETURNING *`, [id,projectId,p.title,p.status,p.priority,p.ownerText ?? null,p.milestone ?? null,p.acceptanceNotes ?? null,p.blocker ?? null]);
      if (!result.rowCount) return null;
      await writeAudit(client,c,{projectId,entityType:'requirement',entityId:id,action:'create',after:result.rows[0],source:source(c)}); return result.rows[0];
    });
    return row ? c.json({ requirement:row },201) : c.json({ error:'project not found' },404);
  } catch { return c.json({ error:'requirement ID already exists or database constraint failed' },409); }
});

app.patch('/api/requirements/:id', writeAcl, async (c) => {
  const p = updateRequirementSchema.safeParse(await c.req.json().catch(() => null));
  if (!p.success || Object.keys(p.data ?? {}).length===0) return c.json({ error:'invalid requirement update' },400);
  const keys: Record<string,string> = { title:'title',status:'status',priority:'priority',ownerText:'owner_text',milestone:'milestone',acceptanceNotes:'acceptance_notes',blocker:'blocker' };
  const result = await transaction(async (client) => {
    const before = await client.query('SELECT * FROM requirements WHERE id=$1 FOR UPDATE',[c.req.param('id')]); if (!before.rowCount) return null;
    const entries=Object.entries(p.data); const setters=entries.map(([key],i)=>`${keys[key]}=$${i+2}`);
    const after=await client.query(`UPDATE requirements SET ${setters.join(',')},updated_at=now() WHERE id=$1 RETURNING *`,[c.req.param('id'),...entries.map(([,value])=>value??null)]);
    await writeAudit(client,c,{projectId:after.rows[0]!.project_id,entityType:'requirement',entityId:c.req.param('id')??'',action:'update',before:before.rows[0],after:after.rows[0],source:source(c)}); return after.rows[0];
  });
  return result ? c.json({ requirement:result }) : c.json({ error:'requirement not found' },404);
});

app.delete('/api/requirements/:id', writeAcl, async (c) => {
  const result=await transaction(async (client)=>{ const before=await client.query('DELETE FROM requirements WHERE id=$1 RETURNING *',[c.req.param('id')]); if(!before.rowCount)return null; await writeAudit(client,c,{projectId:before.rows[0]!.project_id,entityType:'requirement',entityId:c.req.param('id')??'',action:'delete',before:before.rows[0],source:source(c)}); return true; });
  return result ? c.body(null,204) : c.json({error:'requirement not found'},404);
});

app.delete('/api/blockers/:id', writeAcl, async (c) => {
  const result=await transaction(async(client)=>{const before=await client.query('DELETE FROM blockers WHERE id=$1 RETURNING *',[c.req.param('id')]);if(!before.rowCount)return null;await writeAudit(client,c,{projectId:before.rows[0]!.project_id,entityType:'blocker',entityId:c.req.param('id')??'',action:'delete',before:before.rows[0],source:source(c)});return true;});
  return result?c.body(null,204):c.json({error:'blocker not found'},404);
});

app.get('/api/projects/:id/github', async (c) => {
  const result=await githubProvider.projectSnapshot(c.req.param('id'));
  return c.json({provider:'mock',label:'MOCK',connected:false,notice:'Fixture data only; live GitHub is not connected.',...result});
});

app.get('/api/export/markdown', async (c) => {
  const projects=await pool.query('SELECT * FROM projects ORDER BY id');
  const lines=['# OrcaTeam database snapshot','',`> Generated ${new Date().toISOString()}. This is a read-only export; it does not update global-board.md.`,''];
  for(const project of projects.rows){
    lines.push(`## ${project.id} · ${project.name}`,'',`- Phase: ${project.phase}`,`- Repository: ${project.repository||'—'}`,`- Milestone: ${project.milestone||'—'}`,'','| ID | Requirement | Owner | Status | Priority | Milestone | Acceptance notes | Blocker |','|---|---|---|---|---|---|---|---|');
    const result=await pool.query('SELECT * FROM requirements WHERE project_id=$1 ORDER BY id',[project.id]);
    for(const row of result.rows)lines.push(`| ${row.id} | ${String(row.title).replaceAll('|','\\|')} | ${row.owner_text||'—'} | ${row.status} | ${row.priority} | ${row.milestone||'—'} | ${String(row.acceptance_notes||'—').replaceAll('|','\\|')} | ${String(row.blocker||'—').replaceAll('|','\\|')} |`);
    lines.push('');
  }
  return c.text(`${lines.join('\n')}\n`,200,{'content-type':'text/markdown; charset=utf-8','content-disposition':'attachment; filename="orcateam-board-export.md"'});
});

app.get('/api/import/batches', async (c) => {
  const result=await pool.query('SELECT id AS "batchId",source_hash AS "sourceHash",status,created_at AS "createdAt",confirmed_at AS "confirmedAt",rolled_back_at AS "rolledBackAt" FROM import_batches ORDER BY created_at DESC LIMIT 50');
  return c.json({batches:result.rows});
});

app.get('/api/orca/status', async (c) => {
  const result=await pool.query("SELECT last_synced_at AS \"lastSyncedAt\",last_error AS \"lastError\",next_due_at AS \"nextDueAt\" FROM sync_state WHERE name='orca'");
  const state=result.rows[0]??{lastSyncedAt:null,lastError:null,nextDueAt:null};
  return c.json({allowlist:[...ALLOWED_BOTS],pollIntervalSeconds:30,staleAfterSeconds:120,...state,...syncFreshness(state.lastSyncedAt)});
});
app.get('/api/orca/tasks', async (c) => {
  const projectId=c.req.query('projectId');
  const result=projectId ? await pool.query('SELECT item_id AS "itemId",title,status,assignee,external_updated_at AS "updatedAt",links,project_id AS "projectId" FROM orca_tasks WHERE project_id=$1 ORDER BY external_updated_at DESC NULLS LAST',[projectId])
    : await pool.query('SELECT item_id AS "itemId",title,status,assignee,external_updated_at AS "updatedAt",links,project_id AS "projectId" FROM orca_tasks ORDER BY external_updated_at DESC NULLS LAST');
  return c.json({tasks:result.rows});
});

app.post('/api/import/preview', importAcl, async (c) => {
  try {
    const content=await readFile(sourcePath(),'utf8'); const plan=previewMarkdown(content); const batchId=randomUUID();
    const report={...plan};
    await transaction(async(client)=>{
      await client.query('INSERT INTO import_batches(id,source_hash,source_path,status,report) VALUES($1,$2,$3,$4,$5::jsonb)',[batchId,plan.sourceHash,sourcePath(),'preview',JSON.stringify(report)]);
      await writeAudit(client,c,{projectId:plan.project.id,entityType:'import',entityId:batchId,action:'preview',after:{sourceHash:plan.sourceHash,report:plan.report},source:'markdown-import'});
    });
    return c.json({batchId,sourceHash:plan.sourceHash,report:plan.report,confirmationRequired:true});
  } catch(error) { return c.json({error:error instanceof Error?error.message:'unable to preview source file'},400); }
});

app.post('/api/import/:batchId/confirm', importAcl, async (c) => {
  const body=await c.req.json().catch(()=>null) as {confirm?:boolean;sourceHash?:string}|null;
  if(body?.confirm!==true || typeof body.sourceHash!=='string') return c.json({error:'Explicit confirm:true and the preview sourceHash are required.'},400);
  try {
    const content=await readFile(sourcePath(),'utf8'); const plan=previewMarkdown(content);
    if(plan.sourceHash!==body.sourceHash) return c.json({error:'Source changed after preview; request a new preview.'},409);
    const summary=await transaction(async(client)=>{
      const batch=await client.query('SELECT * FROM import_batches WHERE id=$1 FOR UPDATE',[c.req.param('batchId')]);
      if(!batch.rowCount || batch.rows[0].status!=='preview' || batch.rows[0].source_hash!==plan.sourceHash) throw new Error('Import batch is missing, already processed, or stale.');
      const beforeProject=await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM projects AS t WHERE id=$1 FOR UPDATE`,[plan.project.id]);
      const reqIds=plan.requirements.map(r=>r.id);
      const conflictingReqs=await client.query('SELECT id,project_id FROM requirements WHERE id=ANY($1::text[]) AND project_id<>$2 FOR UPDATE',[reqIds,plan.project.id]);
      if(conflictingReqs.rowCount) throw new Error(`Stable requirement ID ${conflictingReqs.rows[0].id} already belongs to project ${conflictingReqs.rows[0].project_id}.`);
      const beforeReq=reqIds.length?await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM requirements AS t WHERE id=ANY($1::text[]) FOR UPDATE`,[reqIds]):{rows:[]};
      const blockerIds=['BLK-VM-PERMISSIONS','BLK-DOC-CHARTER'];
      const conflictingBlockers=await client.query('SELECT id,project_id FROM blockers WHERE id=ANY($1::text[]) AND project_id<>$2 FOR UPDATE',[blockerIds,plan.project.id]);
      if(conflictingBlockers.rowCount) throw new Error(`Stable blocker ID ${conflictingBlockers.rows[0].id} already belongs to project ${conflictingBlockers.rows[0].project_id}.`);
      const beforeBlockers=await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM blockers AS t WHERE id=ANY($1::text[]) FOR UPDATE`,[blockerIds]);
      const preventClobber=async(table:string,row:Record<string,any>)=>{
        if(!row.import_batch_id)return;
        const prior=await client.query('SELECT imported_data FROM import_batches WHERE id=$1',[row.import_batch_id]);
        if(!prior.rowCount)return;
        const priorRows=table==='projects'?[prior.rows[0].imported_data.project]:prior.rows[0].imported_data[table];
        const previous=Array.isArray(priorRows)?priorRows.find((item:any)=>item.id===row.id):priorRows;
        if(previous&&!unchangedSinceImport(row._signature,previous._signature))throw new Error(`Re-import refused: ${table} ${row.id} has board edits after its previous import.`);
      };
      if(beforeProject.rows[0])await preventClobber('projects',beforeProject.rows[0]);
      for(const row of beforeReq.rows)await preventClobber('requirements',row);
      for(const row of beforeBlockers.rows)await preventClobber('blockers',row);
      await client.query(`INSERT INTO projects(id,name,repository,phase,milestone,source,import_batch_id) VALUES($1,$2,$3,$4,$5,'markdown',$6)
        ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,repository=EXCLUDED.repository,phase=EXCLUDED.phase,milestone=EXCLUDED.milestone,source='markdown',import_batch_id=EXCLUDED.import_batch_id,updated_at=now()`,[plan.project.id,plan.project.name,plan.project.repository,plan.project.phase,plan.project.milestone,c.req.param('batchId')]);
      for(const r of plan.requirements) await client.query(`INSERT INTO requirements(id,project_id,title,status,priority,owner_text,milestone,acceptance_notes,source,import_batch_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'markdown',$9) ON CONFLICT(id) DO UPDATE SET project_id=EXCLUDED.project_id,title=EXCLUDED.title,status=EXCLUDED.status,priority=EXCLUDED.priority,owner_text=EXCLUDED.owner_text,milestone=EXCLUDED.milestone,acceptance_notes=EXCLUDED.acceptance_notes,source='markdown',import_batch_id=EXCLUDED.import_batch_id,updated_at=now()`,[r.id,plan.project.id,r.title,r.status,r.priority,r.owner,r.milestone,r.acceptanceNotes,c.req.param('batchId')]);
      const blockerTexts=plan.project.blocker;
      const blockerRows=[['BLK-VM-PERMISSIONS','VM permissions block the QA acceptance run'],['BLK-DOC-CHARTER','DOC charter checks still need a fix and security review']];
      for(const [id,title] of blockerRows) if(blockerTexts.toLowerCase().includes(id.includes('VM')?'vm':'doc charter')) {
        const written=await client.query(`INSERT INTO blockers(id,project_id,title,status,owner_text,source,import_batch_id) VALUES($1,$2,$3,'Open',NULL,'markdown',$4)
        ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,status='Open',source='markdown',import_batch_id=EXCLUDED.import_batch_id,updated_at=now() WHERE blockers.project_id=EXCLUDED.project_id RETURNING id`,[id,plan.project.id,title,c.req.param('batchId')]);
        if(!written.rowCount)throw new Error(`Stable blocker ID ${id} belongs to another project.`);
      }
      const afterProject=await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM projects AS t WHERE id=$1`,[plan.project.id]);
      const afterReq=reqIds.length?await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM requirements AS t WHERE id=ANY($1::text[])`,[reqIds]):{rows:[]};
      const afterBlockers=await client.query(`SELECT t.*,to_char(t.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.USOF') AS _exact_updated_at,md5(row_to_json(t)::text) AS _signature FROM blockers AS t WHERE id=ANY($1::text[])`,[blockerIds]);
      const beforeData={project:beforeProject.rows[0]??null,requirements:beforeReq.rows,blockers:beforeBlockers.rows};
      const importedData={project:afterProject.rows[0],requirements:afterReq.rows,blockers:afterBlockers.rows};
      await client.query("UPDATE import_batches SET status='confirmed',confirmed_at=now(),before_data=$2::jsonb,imported_data=$3::jsonb WHERE id=$1",[c.req.param('batchId'),JSON.stringify(beforeData),JSON.stringify(importedData)]);
      await writeAudit(client,c,{projectId:plan.project.id,entityType:'import',entityId:c.req.param('batchId')??'',action:'confirm',before:beforeData,after:importedData,source:'markdown-import'});
      return {project:plan.project.id,requirements:plan.requirements.length,blockers:afterBlockers.rowCount};
    });
    return c.json({ok:true,...summary});
  } catch(error) { return c.json({error:error instanceof Error?error.message:'import failed'},409); }
});

app.post('/api/import/:batchId/rollback', importAcl, async (c) => {
  try { const result=await transaction(async(client)=>{
    const batch=await client.query('SELECT * FROM import_batches WHERE id=$1 FOR UPDATE',[c.req.param('batchId')]);
    if(!batch.rowCount||batch.rows[0].status!=='confirmed') throw new Error('Only confirmed imports can be rolled back.');
    const before=batch.rows[0].before_data; const imported=batch.rows[0].imported_data;
    const verify=async(table:string,rows:Record<string,unknown>[])=>{
      for(const row of rows){ const id=row.id as string; const current=await client.query(`SELECT md5(row_to_json(t)::text) AS signature FROM ${table} AS t WHERE id=$1 FOR UPDATE`,[id]);
        if(!current.rowCount || !unchangedSinceImport(current.rows[0].signature,row._signature as string)) throw new Error(`Rollback refused: ${table} ${id} changed or was removed after import.`); }
    };
    await verify('projects',imported.project?[imported.project]:[]); await verify('requirements',imported.requirements??[]); await verify('blockers',imported.blockers??[]);
    const restore=async(table:string,oldRows:Record<string,unknown>[],newRows:Record<string,unknown>[])=>{
      const oldById=new Map(oldRows.map(r=>[r.id as string,r]));
      for(const row of newRows){ const old=oldById.get(row.id as string); if(old){
          const keys=Object.keys(old).filter(k=>k!=='created_at'&&k!=='_signature'&&k!=='_exact_updated_at'); const cols=keys.map((k,i)=>`"${k}"=$${i+2}`); const vals=keys.map(k=>k==='updated_at'?old._exact_updated_at:old[k]);
          await client.query(`UPDATE ${table} SET ${cols.join(',')} WHERE id=$1`,[old.id,...vals]);
        } else await client.query(`DELETE FROM ${table} WHERE id=$1`,[row.id]); }
    };
    await restore('requirements',before.requirements??[],imported.requirements??[]); await restore('blockers',before.blockers??[],imported.blockers??[]);
    await restore('projects',before.project?[before.project]:[],imported.project?[imported.project]:[]);
    await client.query("UPDATE import_batches SET status='rolled_back',rolled_back_at=now() WHERE id=$1",[c.req.param('batchId')]);
    await writeAudit(client,c,{projectId:'PROJ-03',entityType:'import',entityId:c.req.param('batchId')??'',action:'rollback',before:imported,after:before,source:'markdown-import'});
    return true;
  });
  return result?c.json({ok:true}):c.json({error:'rollback failed'},409);
  } catch(error) { return c.json({error:error instanceof Error?error.message:'rollback failed'},409); }
});

export function parseProjectMapping(value=process.env.ORCA_PROJECT_MAPPING??'{}'):Record<string,string>{
  const parsed=JSON.parse(value) as Record<string,unknown>; const mapping:Record<string,string>={};
  for(const [id,projectId] of Object.entries(parsed)) if(typeof projectId==='string'&&projectId==='PROJ-03') mapping[id]=projectId;
  return mapping;
}

const assetTypes:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.ico':'image/x-icon'};
app.notFound(async(c)=>{
  if(c.req.method!=='GET'&&c.req.method!=='HEAD')return c.text('Not found',404);
  const root=resolve(process.cwd(),'dist'); const pathname=new URL(c.req.url).pathname;
  if(pathname.startsWith('/api/'))return c.json({error:'route not found'},404);
  const requested=resolve(root,`.${pathname}`);
  if(requested!==root&&!requested.startsWith(root+sep))return c.text('Not found',404);
  let file=requested;
  try{const {stat}=await import('node:fs/promises');if(!(await stat(file)).isFile())file=resolve(root,'index.html');}
  catch{file=resolve(root,'index.html');}
  try{const contents=await readFile(file);return new Response(c.req.method==='HEAD'?null:contents,{headers:{'content-type':assetTypes[extname(file)]??'application/octet-stream','cache-control':file.endsWith('index.html')?'no-cache':'public, max-age=3600'}});}
  catch{return c.text('Not found',404);}
});

let syncRunning=false;
export async function syncOrcaOnce(){
  if(syncRunning)return; syncRunning=true;
  try{const executable=process.env.ORCA_CLI_PATH;if(!executable)throw new Error('ORCA_CLI_PATH is not configured.');
    const items=await collectAllItems({executable,mapping:parseProjectMapping()});
    await transaction(client=>storeSyncSuccess(client,items));
  }catch(error){try{await transaction(client=>storeSyncFailure(client,error));}catch{/* Keep the API process alive while PostgreSQL is unavailable. */}}
  finally{syncRunning=false;}
}

export async function startApi(){
  void syncOrcaOnce(); setInterval(()=>void syncOrcaOnce(),30_000).unref();
  const {createServer}=await import('node:http');
  const host=process.env.HOST??'192.168.0.200'; const port=Number(process.env.PORT??8787);
  if(host!=='192.168.0.200')throw new Error('HOST must be exactly 192.168.0.200; OrcaTeam refuses public or loopback-only binds.');
  const server=createServer(async(req,res)=>{
    const headers=new Headers(); for(const [name,value] of Object.entries(req.headers)) if(typeof value==='string')headers.set(name,value);
    headers.set('x-orca-client-ip',req.socket.remoteAddress??'unknown');
    const method=req.method??'GET';
    const request=new Request(new URL(req.url??'/',`http://${host}:${port}`),{method,headers,
      ...(method==='GET'||method==='HEAD'?{}:{body:req as never,duplex:'half'} as RequestInit)});
    try{const response=await app.fetch(request);res.statusCode=response.status;response.headers.forEach((value,key)=>res.setHeader(key,value));res.end(Buffer.from(await response.arrayBuffer()));}
    catch{res.statusCode=500;res.end('Internal server error');}
  });
  server.listen(port,host,()=>console.log(`OrcaTeam API listening on http://${host}:${port}`));
}
