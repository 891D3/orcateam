import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PoolClient } from 'pg';

const execFileAsync = promisify(execFile);
export const ALLOWED_BOTS = ['项目经理', '产品经理', '开发经理', 'QA 经理'] as const;
export const POLL_INTERVAL_MS = 30_000;
export const STALE_AFTER_MS = 120_000;
export type OrcaItem = { itemId: string; title: string; status: string|null; assignee: string|null; updatedAt: string|null; links: string[]; projectId: string|null };
type RunCommand = (executable: string, args: string[], timeoutMs: number) => Promise<string>;
const runCommand: RunCommand = async (executable, args, timeoutMs) => {
  const { stdout } = await execFileAsync(executable, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true });
  return stdout;
};

function rowsFromJson(parsed: unknown): { items: unknown[]; cursor: string|null } {
  if (Array.isArray(parsed)) return { items: parsed, cursor: null };
  if (!parsed || typeof parsed !== 'object') throw new Error('Orca CLI returned a non-object JSON page.');
  const data = parsed as Record<string, unknown>;
  const result = data.result && typeof data.result === 'object' ? data.result as Record<string, unknown> : data;
  const items = Array.isArray(result.items) ? result.items : Array.isArray(result.data) ? result.data : null;
  if (!items) throw new Error('Orca CLI JSON page did not contain an items array.');
  const cursorRaw = result.nextCursor ?? result.next_cursor ?? result.cursor;
  return { items, cursor: typeof cursorRaw === 'string' && cursorRaw.length ? cursorRaw : null };
}

function field(item: Record<string, unknown>, keys: string[]): unknown { for (const key of keys) if (item[key] !== undefined) return item[key]; return null; }
function text(value: unknown): string|null { return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null; }
function updatedTime(value: unknown): string|null {
  if(typeof value==='number')return Number.isFinite(value)?new Date(value).toISOString():null;
  if(typeof value==='string'&&/^\d{10,}$/.test(value))return new Date(Number(value)).toISOString();
  return text(value);
}
function normalize(itemValue: unknown, mapping: Record<string,string>): OrcaItem {
  if (!itemValue || typeof itemValue !== 'object') throw new Error('Orca CLI returned a malformed item.');
  const item = itemValue as Record<string, unknown>;
  const itemId = text(field(item, ['uid','id','itemId','item_id']));
  const title = text(field(item, ['title','name']));
  if (!itemId || !title) throw new Error('Orca CLI item is missing its stable ID or title.');
  const linkValues = field(item, ['links','link']);
  const links = (Array.isArray(linkValues) ? linkValues : linkValues ? [linkValues] : [])
    .map((entry) => typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? text(field(entry as Record<string,unknown>,['url','ref'])) : null)
    .filter((entry): entry is string => Boolean(entry));
  const assigneeValue=field(item,['assignee','assignedTo','assigned_to']);
  const assignee=assigneeValue&&typeof assigneeValue==='object'?text((assigneeValue as Record<string,unknown>).name):text(assigneeValue);
  return {
    itemId, title,
    status: text(field(item, ['status','state'])),
    assignee,
    updatedAt: updatedTime(field(item, ['updatedAt','updated_at','updatedAtMs','updated'])) ,
    links, projectId: Object.hasOwn(mapping, itemId) ? mapping[itemId] : null,
  };
}

export async function fetchBotItems(bot: string, options: { executable: string; mapping: Record<string,string>; timeoutMs?: number; run?: RunCommand }) {
  if (!ALLOWED_BOTS.includes(bot as typeof ALLOWED_BOTS[number])) throw new Error(`Bot is not allowed: ${bot}`);
  const command = options.run ?? runCommand;
  const all: OrcaItem[] = []; let cursor: string|null = null; const seen = new Set<string>();
  do {
    const args = ['bot','item','list','--bot',bot,'--all','--json','--limit','100'];
    if (cursor) args.push('--cursor',cursor);
    const output = await command(options.executable, args, options.timeoutMs ?? 20_000);
    const page = rowsFromJson(JSON.parse(output) as unknown);
    all.push(...page.items.map((item) => normalize(item as Record<string,unknown>, options.mapping)));
    cursor = page.cursor;
    if (cursor && seen.has(cursor)) throw new Error(`Orca pagination returned a repeated cursor for ${bot}.`);
    if (cursor) seen.add(cursor);
  } while (cursor);
  return all;
}

export async function collectAllItems(options: { executable: string; mapping: Record<string,string>; timeoutMs?: number; run?: RunCommand }) {
  const results: OrcaItem[] = [];
  for (let i = 0; i < ALLOWED_BOTS.length; i += 2) {
    const batch = ALLOWED_BOTS.slice(i, i + 2);
    const pages = await Promise.all(batch.map((bot) => fetchBotItems(bot, options)));
    results.push(...pages.flat());
  }
  return results;
}

export async function storeSyncSuccess(client: PoolClient, items: OrcaItem[]) {
  const syncedAt = new Date();
  for (const item of items) {
    const previous=await client.query('SELECT item_id,title,status,assignee,external_updated_at,links,project_id FROM orca_tasks WHERE item_id=$1 FOR UPDATE',[item.itemId]);
    const after={item_id:item.itemId,title:item.title,status:item.status,assignee:item.assignee,external_updated_at:item.updatedAt?new Date(item.updatedAt).toISOString():null,links:item.links,project_id:item.projectId};
    const before=previous.rowCount?{...previous.rows[0],external_updated_at:previous.rows[0].external_updated_at?new Date(previous.rows[0].external_updated_at).toISOString():null}:null;
    if(!previous.rowCount||JSON.stringify(before)!==JSON.stringify(after)) await client.query(`INSERT INTO audit_log(project_id,entity_type,entity_id,action,before_data,after_data,source,client_ip,user_agent)
      VALUES($1,'orca_task',$2,'sync',$3::jsonb,$4::jsonb,'orca-cli-readonly','127.0.0.1','orcateam scheduled synchronizer')`,[item.projectId,item.itemId,before?JSON.stringify(before):null,JSON.stringify(after)]);
    await client.query(`INSERT INTO orca_tasks(item_id,title,status,assignee,external_updated_at,links,project_id,synced_at)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ON CONFLICT(item_id) DO UPDATE SET title=EXCLUDED.title,status=EXCLUDED.status,
    assignee=EXCLUDED.assignee,external_updated_at=EXCLUDED.external_updated_at,links=EXCLUDED.links,project_id=EXCLUDED.project_id,synced_at=EXCLUDED.synced_at,updated_at=now()`,
    [item.itemId,item.title,item.status,item.assignee,item.updatedAt,JSON.stringify(item.links),item.projectId,syncedAt]);
  }
  await client.query(`INSERT INTO sync_state(name,last_synced_at,last_error,next_due_at) VALUES('orca',now(),NULL,now()+interval '30 seconds')
    ON CONFLICT(name) DO UPDATE SET last_synced_at=now(),last_error=NULL,next_due_at=now()+interval '30 seconds'`);
  await client.query(`INSERT INTO audit_log(project_id,entity_type,entity_id,action,after_data,source,client_ip,user_agent)
    VALUES(NULL,'sync','orca','success',jsonb_build_object('items_seen',$1,'last_synced_at',now()),'orca-cli-readonly','127.0.0.1','orcateam scheduled synchronizer')`,[items.length]);
}

export async function storeSyncFailure(client: PoolClient, error: unknown) {
  const message = error instanceof Error ? error.message.slice(0,1000) : 'Unknown Orca CLI error';
  await client.query(`INSERT INTO sync_state(name,last_error,next_due_at) VALUES('orca',$1,now()+interval '30 seconds')
    ON CONFLICT(name) DO UPDATE SET last_error=EXCLUDED.last_error,next_due_at=EXCLUDED.next_due_at`, [message]);
  await client.query(`INSERT INTO audit_log(project_id,entity_type,entity_id,action,after_data,source,client_ip,user_agent)
    VALUES(NULL,'sync','orca','error',jsonb_build_object('error',$1),'orca-cli-readonly','127.0.0.1','orcateam scheduled synchronizer')`,[message]);
}

export function syncFreshness(lastSyncedAt: string|Date|null, now = Date.now()) {
  if (!lastSyncedAt) return { stale: true, ageMs: null };
  const ageMs = Math.max(0, now - new Date(lastSyncedAt).getTime());
  return { stale: ageMs > STALE_AFTER_MS, ageMs };
}
