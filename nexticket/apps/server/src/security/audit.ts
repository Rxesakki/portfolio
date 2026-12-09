import type { Request } from 'express';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { Logger } from 'pino';

const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|api[_-]?key/i;

/** Deep-copies details, replacing any value whose key looks secret. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redactSecrets(v, depth + 1);
  }
  return out;
}

export interface AuditEntry {
  actorUserId: number | null;
  action: string;
  entityType?: string;
  entityId?: string | number | null;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILURE';
  details?: Record<string, unknown>;
  req?: Request;
}

/**
 * Writes an audit_logs row. Pass the transaction connection when the audited change is
 * transactional so the record commits (or rolls back) with it. Failures to write a
 * non-transactional audit entry are logged, never thrown, so auditing can't break a request.
 */
export async function writeAudit(db: Pool | PoolConnection, entry: AuditEntry, logger?: Logger): Promise<void> {
  const row = {
    actor_user_id: entry.actorUserId,
    action: entry.action,
    entity_type: entry.entityType ?? null,
    entity_id: entry.entityId == null ? null : String(entry.entityId),
    outcome: entry.outcome ?? 'SUCCESS',
    ip_address: entry.req?.ip?.slice(0, 45) ?? null,
    user_agent: entry.req?.get('user-agent')?.slice(0, 255) ?? null,
    request_id: (entry.req?.res?.locals.requestId as string | undefined) ?? null,
    details: entry.details ? JSON.stringify(redactSecrets(entry.details)) : null,
  };
  const isTransaction = 'release' in db;
  try {
    await db.query('INSERT INTO audit_logs SET ?', [row]);
  } catch (err) {
    if (isTransaction) throw err;
    logger?.error({ err, action: entry.action }, 'Failed to write audit log');
  }
}
