import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

type Db = Pool | PoolConnection;

export const NOTIFICATION_TYPES = [
  'TICKET_CREATED',
  'TICKET_ASSIGNED',
  'TICKET_REASSIGNED',
  'TICKET_STATUS_CHANGED',
  'REQUESTER_RESPONSE',
  'SLA_APPROACHING',
  'SLA_BREACHED',
  'TICKET_COMPLETED',
  'TICKET_REOPENED',
  'REPORT_GENERATED',
  'REPORT_FAILED',
  'BACKUP_FAILED',
  'SYSTEM_ALERT',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NewNotification {
  userIds: Iterable<number>;
  type: NotificationType;
  title: string;
  body?: string | null;
  ticketId?: number | null;
  link?: string | null;
  /** Same key for the same user = the notification is created once. */
  dedupeKey: string;
}

const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Writes in-app notifications (Module 13). Recipients must be active, non-deleted users; anyone
 * else is skipped. The (user, dedupe key) unique index makes delivery idempotent, so a worker
 * that re-processes an event after a crash never notifies twice.
 */
export async function notify(db: Db, n: NewNotification): Promise<number> {
  const ids = [...new Set([...n.userIds].filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return 0;
  const [active] = await db.query<RowDataPacket[]>(
    "SELECT id FROM users WHERE id IN (?) AND status = 'ACTIVE' AND deleted_at IS NULL",
    [ids],
  );
  if (!active.length) return 0;
  const key = clip(n.dedupeKey, 128);
  // Skip people who already have this notification, so the count returned is what was new.
  const [existing] = await db.query<RowDataPacket[]>(
    'SELECT user_id FROM notifications WHERE dedupe_key = ? AND user_id IN (?)',
    [key, active.map((u) => u.id)],
  );
  const have = new Set(existing.map((e) => Number(e.user_id)));
  const fresh = active.filter((u) => !have.has(Number(u.id)));
  if (!fresh.length) return 0;
  // ON DUPLICATE KEY still covers two workers racing on the same event.
  await db.query<ResultSetHeader>(
    `INSERT INTO notifications (user_id, type, title, body, ticket_id, link, dedupe_key) VALUES ?
     ON DUPLICATE KEY UPDATE id = id`,
    [fresh.map((u) => [u.id, n.type, clip(n.title, 255), clip(n.body ?? null, 1000), n.ticketId ?? null, clip(n.link ?? null, 255), key])],
  );
  return fresh.length;
}

/** Active Super Admins and IT engineers (the support team). */
export async function staffIds(db: Db, roles: ('IT_ENGINEER' | 'SUPER_ADMIN')[] = ['IT_ENGINEER', 'SUPER_ADMIN']): Promise<number[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE r.code IN (?) AND u.status = 'ACTIVE' AND u.deleted_at IS NULL`,
    [roles],
  );
  return rows.map((r) => Number(r.id));
}
