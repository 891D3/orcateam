import type { Context, MiddlewareHandler } from 'hono';
import type { PoolClient } from 'pg';

export type AuditEntry = { projectId: string | null; entityType: string; entityId: string; action: string; before?: unknown; after?: unknown; source: string };

export async function writeAudit(client: PoolClient, c: Context, entry: AuditEntry) {
  await client.query(`INSERT INTO audit_log(project_id, entity_type, entity_id, action, before_data, after_data, source, client_ip, user_agent)
    VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9)`, [entry.projectId, entry.entityType, entry.entityId, entry.action,
    entry.before === undefined ? null : JSON.stringify(entry.before), entry.after === undefined ? null : JSON.stringify(entry.after),
    entry.source, c.env.incoming?.socket?.remoteAddress ?? 'unknown', c.req.header('user-agent') ?? '']);
}

export const requestMetadata: MiddlewareHandler = async (c, next) => { c.set('requestStartedAt', new Date().toISOString()); await next(); };
