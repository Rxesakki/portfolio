import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import { notify, staffIds, type NewNotification } from './service.js';

const CURSOR = 'notifications.history';
const BATCH = 200;
const STATUS_TEXT: Record<string, string> = {
  IN_PROGRESS: 'is in progress',
  WAITING_FOR_RESPONSE: 'is waiting for your response',
  COMPLETED: 'has been completed',
  REOPENED: 'was reopened',
  OPEN: 'is back in the queue',
};

interface HistoryRow extends RowDataPacket {
  id: number;
  ticket_id: number;
  actor_user_id: number | null;
  action: string;
  old_value: string | null;
  new_value: string | null;
  metadata: Record<string, unknown> | null;
  ticket_number: string;
  title: string;
  requester_user_id: number | null;
  requester_name: string;
  assigned_to: number | null;
}

/**
 * Notifications are derived from ticket_history (Module 13). Every ticket change, whether made in
 * the app, by the email engine or by a reply, is already recorded there in the same transaction,
 * so this one reader covers them all. A cursor in worker_cursors records the last processed
 * entry; together with the per-user dedupe key this makes delivery exactly-once even if a run
 * is interrupted. The person who made a change is never notified about it.
 */
export class HistoryNotifier {
  /**
   * @param settleSeconds Only history at least this old is read. Row ids are allocated at insert
   * but become visible at commit, so two simultaneous changes can appear out of id order; reading
   * only settled rows (ticket transactions take milliseconds) keeps the cursor from skipping one.
   */
  constructor(private readonly pool: Pool, private readonly logger: Logger, private readonly settleSeconds = 10) {}

  /** Processes new history. Returns the number of history rows handled. */
  async run(): Promise<number> {
    const [cur] = await this.pool.query<RowDataPacket[]>('SELECT position FROM worker_cursors WHERE name = ?', [CURSOR]);
    if (!cur[0]) {
      // First run on an existing installation: start from now rather than replaying old events.
      await this.pool.query(
        'INSERT IGNORE INTO worker_cursors (name, position) SELECT ?, COALESCE(MAX(id), 0) FROM ticket_history',
        [CURSOR],
      );
      return 0;
    }
    let position = Number(cur[0].position);
    let handled = 0;
    for (;;) {
      const [rows] = await this.pool.query<HistoryRow[]>(
        `SELECT h.id, h.ticket_id, h.actor_user_id, h.action, h.old_value, h.new_value, h.metadata,
                t.ticket_number, t.title, t.requester_user_id, t.requester_name, t.assigned_to
         FROM ticket_history h JOIN tickets t ON t.id = h.ticket_id
         WHERE h.id > ? AND h.created_at <= UTC_TIMESTAMP(3) - INTERVAL ? SECOND ORDER BY h.id LIMIT ?`,
        [position, this.settleSeconds, BATCH],
      );
      if (!rows.length) break;
      for (const h of rows) {
        try {
          for (const n of await this.toNotifications(h)) {
            const actor = h.actor_user_id == null ? null : Number(h.actor_user_id);
            await notify(this.pool, { ...n, userIds: [...n.userIds].filter((id) => id !== actor) });
          }
        } catch (err) {
          this.logger.error({ err, historyId: h.id }, 'Could not create notifications for a ticket event');
        }
        position = Number(h.id);
        handled++;
      }
      await this.pool.query('UPDATE worker_cursors SET position = ? WHERE name = ?', [position, CURSOR]);
      if (rows.length < BATCH) break;
    }
    return handled;
  }

  private async toNotifications(h: HistoryRow): Promise<NewNotification[]> {
    const md = h.metadata ?? {};
    const num = h.ticket_number;
    const base = { ticketId: Number(h.ticket_id), link: `/tickets/${num}` };
    const key = (k: string) => `h:${h.id}:${k}`;
    const requester = h.requester_user_id == null ? [] : [Number(h.requester_user_id)];
    const assignee = h.assigned_to == null ? [] : [Number(h.assigned_to)];

    switch (h.action) {
      case 'created':
        // Assigned at creation: the assignment event tells the engineer. Otherwise the team hears about it.
        if (h.assigned_to != null) return [];
        return [{ ...base, userIds: await staffIds(this.pool), type: 'TICKET_CREATED', title: `New ticket ${num}`, body: `${h.title} · ${h.requester_name}`, dedupeKey: key('created') }];

      case 'assigned':
      case 'reassigned':
      case 'transferred': {
        const out: NewNotification[] = [];
        if (h.new_value) {
          out.push({ ...base, userIds: [Number(h.new_value)], type: 'TICKET_ASSIGNED', title: `Assigned to you: ${num}`, body: h.title, dedupeKey: key('assigned') });
        }
        if (h.old_value && h.action !== 'assigned') {
          out.push({ ...base, userIds: [Number(h.old_value)], type: 'TICKET_REASSIGNED', title: `${num} moved to ${String(md.toName ?? 'another engineer')}`, body: h.title, dedupeKey: key('reassigned') });
        }
        return out;
      }

      case 'status_changed': {
        const to = h.new_value ?? '';
        // A requester's own reply moving the ticket on is reported as a response, not a status change.
        if (md.automatic && String(md.cause ?? '').startsWith('requester')) return [];
        if (to === 'COMPLETED') {
          return [{ ...base, userIds: requester, type: 'TICKET_COMPLETED', title: `${num} ${STATUS_TEXT.COMPLETED}`, body: h.title, dedupeKey: key('completed') }];
        }
        if (to === 'REOPENED') {
          return [{ ...base, userIds: assignee.length ? assignee : await staffIds(this.pool), type: 'TICKET_REOPENED', title: `${num} ${STATUS_TEXT.REOPENED}`, body: typeof md.reason === 'string' ? md.reason : h.title, dedupeKey: key('reopened') }];
        }
        if (to === 'WAITING_FOR_RESPONSE' || (to === 'IN_PROGRESS' && h.old_value !== 'WAITING_FOR_RESPONSE')) {
          const body = to === 'WAITING_FOR_RESPONSE' && typeof md.waitingReason === 'string' ? md.waitingReason : h.title;
          return [{ ...base, userIds: requester, type: 'TICKET_STATUS_CHANGED', title: `${num} ${STATUS_TEXT[to]}`, body, dedupeKey: key('status') }];
        }
        return [];
      }

      case 'requester_responded':
      case 'email_received': {
        if (md.staff) return [];
        const to = assignee.length ? assignee : await staffIds(this.pool);
        return [{ ...base, userIds: to, type: 'REQUESTER_RESPONSE', title: `${h.requester_name} replied on ${num}`, body: h.title, dedupeKey: key('response') }];
      }

      default:
        return [];
    }
  }
}
