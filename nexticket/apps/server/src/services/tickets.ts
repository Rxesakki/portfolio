import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  canTransition,
  parseTicketNumber,
  TICKET_STATUS_COLORS,
  TICKET_STATUS_TRANSITIONS,
  type CategoryCode,
  type PriorityCode,
  type TicketSource,
  type TicketStatus,
} from '@nexticket/shared';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { likeContains } from '../lib/validation.js';
import { hasPermission, type AuthContext } from '../security/access.js';

type Db = Pool | PoolConnection;

// ---------------------------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------------------------

/**
 * Which tickets a user may see, as a SQL predicate on alias `t`:
 *   tickets.view_all      -> every ticket
 *   tickets.view_assigned -> tickets assigned to them
 *   tickets.view_own      -> tickets they requested
 * Grants combine (OR). No grant -> nothing. Tickets outside this set answer 404, never 403,
 * so their existence isn't revealed.
 */
export function visibilityPredicate(auth: AuthContext): { sql: string; params: unknown[] } {
  if (hasPermission(auth, 'tickets.view_all')) return { sql: '1=1', params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  if (hasPermission(auth, 'tickets.view_assigned')) {
    parts.push('t.assigned_to = ?');
    params.push(auth.userId);
  }
  if (hasPermission(auth, 'tickets.view_own')) {
    parts.push('t.requester_user_id = ?');
    params.push(auth.userId);
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : { sql: '1=0', params: [] };
}

export interface TicketAccessRow {
  assigned_to: number | null;
  requester_user_id: number | null;
}

export function canSeeTicket(auth: AuthContext, t: TicketAccessRow): boolean {
  if (hasPermission(auth, 'tickets.view_all')) return true;
  if (hasPermission(auth, 'tickets.view_assigned') && t.assigned_to != null && Number(t.assigned_to) === auth.userId) return true;
  if (hasPermission(auth, 'tickets.view_own') && t.requester_user_id != null && Number(t.requester_user_id) === auth.userId) return true;
  return false;
}

/** Staff see operational fields (mail references, creator, category source). Requesters don't. */
export function isStaffViewer(auth: AuthContext): boolean {
  return hasPermission(auth, 'tickets.view_all') || hasPermission(auth, 'tickets.view_assigned');
}

/** Roles whose members can hold tickets. */
export function isAssignableRole(roles: readonly string[]): boolean {
  return roles.includes('IT_ENGINEER') || roles.includes('SUPER_ADMIN');
}

// ---------------------------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------------------------

/** Accepts a numeric id or a ticket number (TKT-2026-000001). Unknown -> 404. */
export async function resolveTicketRef(db: Db, ref: string): Promise<number> {
  const trimmed = ref.trim().toUpperCase();
  if (/^\d{1,15}$/.test(trimmed)) {
    const id = Number(trimmed);
    if (id > 0 && Number.isSafeInteger(id)) return id;
  }
  if (parseTicketNumber(trimmed)) {
    const [rows] = await db.query<RowDataPacket[]>('SELECT id FROM tickets WHERE ticket_number = ?', [trimmed]);
    if (rows[0]) return Number(rows[0].id);
  }
  throw notFound('Ticket not found');
}

const TICKET_SELECT = `
  SELECT t.*, p.code AS priority_code, p.name AS priority_name, p.color AS priority_color, p.level AS priority_level,
         c.code AS category_code, c.name AS category_name,
         a.full_name AS assignee_name, cb.full_name AS creator_name, d.name AS department_name,
         s.first_response_due_at AS sla_fr_due, s.resolution_due_at AS sla_res_due, s.first_response_breached AS sla_fr_breached,
         s.resolution_breached AS sla_res_breached, s.is_paused AS sla_paused, s.policy_id AS sla_policy_id,
         s.first_response_target_minutes AS sla_fr_target, s.resolution_target_minutes AS sla_res_target,
         s.first_response_business_minutes AS sla_fr_minutes, s.resolution_business_minutes AS sla_res_minutes
  FROM tickets t
  JOIN ticket_priorities p ON p.id = t.priority_id
  JOIN ticket_categories c ON c.id = t.category_id
  LEFT JOIN users a ON a.id = t.assigned_to
  LEFT JOIN users cb ON cb.id = t.created_by
  LEFT JOIN departments d ON d.id = t.department_id
  LEFT JOIN ticket_sla s ON s.ticket_id = t.id`;

/** Locks the ticket row (only the ticket, not the joined catalogue rows) for the rest of the transaction. */
export async function lockTicket(conn: PoolConnection, id: number, auth: AuthContext): Promise<RowDataPacket> {
  const [rows] = await conn.query<RowDataPacket[]>(`${TICKET_SELECT} WHERE t.id = ? FOR UPDATE OF t`, [id]);
  const t = rows[0];
  if (!t || !canSeeTicket(auth, t as unknown as TicketAccessRow)) throw notFound('Ticket not found');
  return t;
}

/** Loads a ticket the user may see, or 404. */
export async function loadVisibleTicket(db: Db, id: number, auth: AuthContext): Promise<RowDataPacket> {
  const [rows] = await db.query<RowDataPacket[]>(`${TICKET_SELECT} WHERE t.id = ?`, [id]);
  const t = rows[0];
  if (!t || !canSeeTicket(auth, t as unknown as TicketAccessRow)) throw notFound('Ticket not found');
  return t;
}

/** Optimistic concurrency: the client sends the rowVersion it last saw. */
export function checkVersion(t: RowDataPacket, expected: number | undefined): void {
  if (expected !== undefined && Number(t.row_version) !== expected) {
    throw new HttpError(409, 'STALE_TICKET', 'This ticket was changed by someone else. Reload it and try again.', {
      currentVersion: Number(t.row_version),
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface TicketView {
  id: number;
  ticketNumber: string;
  title: string;
  description?: string | null;
  status: TicketStatus;
  statusColor: string;
  priority: { code: PriorityCode; name: string; color: string; level: number };
  category: { code: CategoryCode; name: string; source?: 'AUTO' | 'MANUAL' };
  source: TicketSource;
  requester: { userId: number | null; name: string; email: string };
  department: { id: number; name: string } | null;
  assignee: { id: number; fullName: string } | null;
  assignedAt: Date | null;
  waitingReason: string | null;
  followUpAt: Date | null;
  workStartedAt: Date | null;
  firstResponseAt: Date | null;
  completedAt: Date | null;
  resolutionNotes?: string | null;
  resolutionMinutes: number | null;
  reopenedCount: number;
  lastReopenedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
  createdBy?: { id: number; fullName: string } | null;
  email?: { mailboxId: number | null; conversationId: string | null; messageId: string | null } | null;
  /** Staff only. Null when the ticket's priority has no active SLA policy (or not computed yet). */
  sla?: SlaView | null;
}

export interface SlaView {
  firstResponse: { dueAt: Date | null; targetMinutes: number; breached: boolean; met: boolean; businessMinutes: number | null };
  resolution: { dueAt: Date | null; targetMinutes: number; breached: boolean; paused: boolean; businessMinutes: number | null };
}

function slaView(r: RowDataPacket): SlaView | null {
  if (r.sla_policy_id == null || r.sla_fr_target == null) return null;
  return {
    firstResponse: {
      dueAt: r.sla_fr_due ?? null, targetMinutes: Number(r.sla_fr_target), breached: !!r.sla_fr_breached,
      met: !!r.first_response_at && !r.sla_fr_breached, businessMinutes: r.sla_fr_minutes == null ? null : Number(r.sla_fr_minutes),
    },
    resolution: {
      dueAt: r.sla_res_due ?? null, targetMinutes: Number(r.sla_res_target), breached: !!r.sla_res_breached,
      paused: !!r.sla_paused, businessMinutes: r.sla_res_minutes == null ? null : Number(r.sla_res_minutes),
    },
  };
}

const num = (v: unknown) => (v == null ? null : Number(v));

export function toTicketView(r: RowDataPacket, auth: AuthContext, detail: boolean): TicketView {
  const staff = isStaffViewer(auth);
  const view: TicketView = {
    id: Number(r.id),
    ticketNumber: r.ticket_number,
    title: r.title,
    status: r.status,
    statusColor: TICKET_STATUS_COLORS[r.status as TicketStatus],
    priority: { code: r.priority_code, name: r.priority_name, color: r.priority_color, level: Number(r.priority_level) },
    category: { code: r.category_code, name: r.category_name, ...(staff ? { source: r.category_source } : {}) },
    source: r.source,
    requester: { userId: num(r.requester_user_id), name: r.requester_name, email: r.requester_email },
    department: r.department_id ? { id: Number(r.department_id), name: r.department_name } : null,
    assignee: r.assigned_to ? { id: Number(r.assigned_to), fullName: r.assignee_name } : null,
    assignedAt: r.assigned_at ?? null,
    waitingReason: r.waiting_reason ?? null,
    followUpAt: r.follow_up_at ?? null,
    workStartedAt: r.work_started_at ?? null,
    firstResponseAt: r.first_response_at ?? null,
    completedAt: r.completed_at ?? null,
    resolutionMinutes: num(r.resolution_minutes),
    reopenedCount: Number(r.reopened_count),
    lastReopenedAt: r.last_reopened_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    rowVersion: Number(r.row_version),
    ...(staff ? { sla: slaView(r) } : {}),
  };
  if (detail) {
    view.description = r.description ?? null;
    view.resolutionNotes = r.resolution_notes ?? null;
    if (staff) {
      view.createdBy = r.created_by ? { id: Number(r.created_by), fullName: r.creator_name } : null;
      view.email = r.source === 'EMAIL' || r.email_message_id
        ? { mailboxId: num(r.mailbox_id), conversationId: r.email_conversation_id ?? null, messageId: r.email_message_id ?? null }
        : null;
    }
  }
  return view;
}

// ---------------------------------------------------------------------------------------------
// Rules for actions
// ---------------------------------------------------------------------------------------------

const STAFF_TARGETS: readonly TicketStatus[] = ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED'];

export interface StatusRuleInput {
  auth: AuthContext;
  ticket: RowDataPacket;
  target: TicketStatus;
  /** Days after completion a requester may reopen their own ticket. */
  requesterReopenDays: number;
  now: Date;
}

/**
 * Returns why the user may not move the ticket to `target`, or null if they may.
 *
 * Staff transitions (start, waiting, back to open, complete):
 *  - need tickets.update_status (tickets.complete for COMPLETED);
 *  - on a ticket assigned to someone else, also need tickets.assign (supervisor override);
 *  - an unassigned ticket is taken by the actor, who must be in an assignable role.
 * Reopen: tickets.reopen for any visible ticket, or tickets.reopen_own for the requester
 * within the configured number of days after completion.
 */
export function statusChangeProblem(i: StatusRuleInput): HttpError | null {
  const { auth, ticket, target } = i;
  const from = ticket.status as TicketStatus;
  if (from === target) return conflict(`Ticket is already ${target}`);
  if (!canTransition(from, target)) {
    return new HttpError(409, 'INVALID_TRANSITION', `A ${from} ticket cannot move to ${target}`, {
      allowed: TICKET_STATUS_TRANSITIONS[from],
    });
  }

  if (target === 'REOPENED') {
    if (hasPermission(auth, 'tickets.reopen')) return null;
    const own = ticket.requester_user_id != null && Number(ticket.requester_user_id) === auth.userId;
    if (!own || !hasPermission(auth, 'tickets.reopen_own')) return forbidden('You cannot reopen this ticket');
    const completed = ticket.completed_at as Date | null;
    const limit = completed ? completed.getTime() + i.requesterReopenDays * 86_400_000 : 0;
    if (!completed || i.now.getTime() > limit) {
      return conflict(`Tickets can be reopened within ${i.requesterReopenDays} days of completion; please raise a new ticket`);
    }
    return null;
  }

  if (!STAFF_TARGETS.includes(target)) return forbidden();
  const needed = target === 'COMPLETED' ? 'tickets.complete' : 'tickets.update_status';
  if (!hasPermission(auth, needed)) return forbidden();
  const assignee = ticket.assigned_to == null ? null : Number(ticket.assigned_to);
  if (assignee !== null && assignee !== auth.userId && !hasPermission(auth, 'tickets.assign')) {
    return forbidden('This ticket is assigned to another engineer');
  }
  if (assignee === null && target !== 'OPEN' && !isAssignableRole(auth.roles)) {
    return conflict('Assign this ticket to an engineer first');
  }
  return null;
}

export interface AllowedActions {
  edit: boolean;
  assign: boolean;
  transfer: boolean;
  statusChanges: TicketStatus[];
  addInternalNote: boolean;
  addInformation: boolean;
  viewHistory: boolean;
  viewInternalNotes: boolean;
  /** Draft and send email replies, reply-all and forwards (each send needs confirmation). */
  replyByEmail: boolean;
  uploadAttachment: boolean;
}

/** What the current user can do with this ticket now (for the UI; the server re-checks every action). */
export function allowedActions(auth: AuthContext, ticket: RowDataPacket, requesterReopenDays: number, now = new Date()): AllowedActions {
  const from = ticket.status as TicketStatus;
  const own = ticket.requester_user_id != null && Number(ticket.requester_user_id) === auth.userId;
  const open = from !== 'COMPLETED';
  return {
    edit: hasPermission(auth, 'tickets.edit'),
    assign: open && hasPermission(auth, 'tickets.assign'),
    transfer: open && hasPermission(auth, 'tickets.transfer') && ticket.assigned_to != null && Number(ticket.assigned_to) === auth.userId,
    statusChanges: TICKET_STATUS_TRANSITIONS[from].filter(
      (target) => statusChangeProblem({ auth, ticket, target, requesterReopenDays, now }) === null,
    ),
    addInternalNote: hasPermission(auth, 'tickets.notes_internal'),
    addInformation: open && own && hasPermission(auth, 'tickets.add_info'),
    viewHistory: hasPermission(auth, 'tickets.history_view') || (own && hasPermission(auth, 'tickets.history_view_own')),
    viewInternalNotes: hasPermission(auth, 'tickets.notes_internal'),
    replyByEmail: hasPermission(auth, 'tickets.reply_email'),
    uploadAttachment: hasPermission(auth, 'attachments.upload') && (isStaffViewer(auth) || (own && open)),
  };
}

/** Minutes from creation to completion (wall clock; business-hours SLA time is computed separately). */
export function resolutionMinutes(createdAt: Date, completedAt: Date): number {
  return Math.max(0, Math.round((completedAt.getTime() - createdAt.getTime()) / 60_000));
}

// ---------------------------------------------------------------------------------------------
// Catalogue and people
// ---------------------------------------------------------------------------------------------

export async function priorityId(db: Db, code: string): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT id FROM ticket_priorities WHERE code = ?', [code]);
  if (!rows[0]) throw badRequest(`Unknown priority ${code}`);
  return Number(rows[0].id);
}

export async function categoryId(db: Db, code: string): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT id, is_active FROM ticket_categories WHERE code = ?', [code]);
  if (!rows[0]) throw badRequest(`Unknown category ${code}`);
  if (!rows[0].is_active) throw badRequest(`Category ${code} is not active`);
  return Number(rows[0].id);
}

export interface Assignee {
  id: number;
  fullName: string;
}

/** An assignee must be an active, non-deleted Super Admin or IT engineer. */
export async function requireAssignee(db: Db, userId: number): Promise<Assignee> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT u.id, u.full_name FROM users u
     JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE u.id = ? AND u.deleted_at IS NULL AND u.status = 'ACTIVE' AND r.code IN ('IT_ENGINEER', 'SUPER_ADMIN')
     LIMIT 1`,
    [userId],
  );
  if (!rows[0]) throw badRequest('Tickets can only be assigned to an active IT engineer or Super Admin');
  return { id: Number(rows[0].id), fullName: rows[0].full_name };
}

export async function listAssignees(db: Db) {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT u.id, u.full_name, r.code AS role,
            COALESCE(ep.is_available, 1) AS is_available, ep.max_open_tickets,
            (SELECT COUNT(*) FROM tickets t WHERE t.assigned_to = u.id AND t.status <> 'COMPLETED') AS open_tickets,
            (SELECT JSON_ARRAYAGG(c.code) FROM engineer_categories ec JOIN ticket_categories c ON c.id = ec.category_id
             WHERE ec.user_id = u.id) AS categories
     FROM users u
     JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     LEFT JOIN engineer_profiles ep ON ep.user_id = u.id
     WHERE u.deleted_at IS NULL AND u.status = 'ACTIVE' AND r.code IN ('IT_ENGINEER', 'SUPER_ADMIN')
     ORDER BY FIELD(r.code, 'IT_ENGINEER', 'SUPER_ADMIN'), u.full_name, u.id`,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    fullName: r.full_name as string,
    role: r.role as string,
    isAvailable: !!r.is_available,
    maxOpenTickets: num(r.max_open_tickets),
    openTickets: Number(r.open_tickets),
    categories: ((r.categories as string[] | null) ?? []).sort(),
  }));
}

// ---------------------------------------------------------------------------------------------
// History (append-only)
// ---------------------------------------------------------------------------------------------

export interface HistoryEntry {
  action: string;
  field?: string;
  oldValue?: string | number | null;
  newValue?: string | number | null;
  internal?: boolean;
  metadata?: Record<string, unknown>;
}

const str = (v: string | number | null | undefined) => (v == null ? null : String(v));

/** Writes history rows in the caller's transaction, so a change and its record commit together. */
export async function addHistory(conn: PoolConnection, ticketId: number, actorUserId: number | null, entries: HistoryEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await conn.query(
    'INSERT INTO ticket_history (ticket_id, actor_user_id, action, field_name, old_value, new_value, is_internal, metadata) VALUES ?',
    [
      entries.map((e) => [
        ticketId,
        actorUserId,
        e.action,
        e.field ?? null,
        str(e.oldValue),
        str(e.newValue),
        e.internal ? 1 : 0,
        e.metadata ? JSON.stringify(e.metadata) : null,
      ]),
    ],
  );
}

// ---------------------------------------------------------------------------------------------
// Listing and search
// ---------------------------------------------------------------------------------------------

export interface TicketFilters {
  page: number;
  pageSize: number;
  status?: TicketStatus[];
  priority?: PriorityCode[];
  category?: CategoryCode[];
  source?: TicketSource;
  assignee?: 'me' | 'none' | number;
  requesterId?: number;
  departmentId?: number;
  scope?: 'assigned' | 'own';
  q?: string;
  createdFrom?: Date;
  createdTo?: Date;
  followUpDue?: boolean;
  /** Open and past the SLA resolution target or a follow-up date (matches the dashboard's Overdue). */
  overdue?: boolean;
  sort: 'created' | 'updated' | 'priority' | 'status' | 'number';
  order: 'asc' | 'desc';
}

const SORT_COLUMNS: Record<TicketFilters['sort'], string> = {
  created: 't.created_at',
  updated: 't.updated_at',
  priority: 'p.level',
  status: "FIELD(t.status, 'OPEN', 'REOPENED', 'IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED')",
  number: 't.id',
};

/** Words for a FULLTEXT boolean query, with operators stripped so input can't change its meaning. */
export function fulltextTerms(q: string): string | null {
  const words = q
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter((w) => w.length >= 3)
    .slice(0, 10);
  return words.length ? words.map((w) => `+${w}*`).join(' ') : null;
}

export async function listTickets(db: Db, auth: AuthContext, f: TicketFilters) {
  const vis = visibilityPredicate(auth);
  const where: string[] = [vis.sql];
  const params: unknown[] = [...vis.params];

  if (f.scope === 'assigned') { where.push('t.assigned_to = ?'); params.push(auth.userId); }
  if (f.scope === 'own') { where.push('t.requester_user_id = ?'); params.push(auth.userId); }
  if (f.status) { where.push('t.status IN (?)'); params.push(f.status); }
  if (f.priority) { where.push('p.code IN (?)'); params.push(f.priority); }
  if (f.category) { where.push('c.code IN (?)'); params.push(f.category); }
  if (f.source) { where.push('t.source = ?'); params.push(f.source); }
  if (f.assignee === 'none') where.push('t.assigned_to IS NULL');
  else if (f.assignee === 'me') { where.push('t.assigned_to = ?'); params.push(auth.userId); }
  else if (typeof f.assignee === 'number') { where.push('t.assigned_to = ?'); params.push(f.assignee); }
  if (f.requesterId) { where.push('t.requester_user_id = ?'); params.push(f.requesterId); }
  if (f.departmentId) { where.push('t.department_id = ?'); params.push(f.departmentId); }
  if (f.createdFrom) { where.push('t.created_at >= ?'); params.push(f.createdFrom); }
  if (f.createdTo) { where.push('t.created_at < ?'); params.push(f.createdTo); }
  if (f.followUpDue) { where.push("t.status = 'WAITING_FOR_RESPONSE' AND t.follow_up_at <= UTC_TIMESTAMP(3)"); }
  if (f.overdue) {
    where.push(`t.status <> 'COMPLETED' AND (s.resolution_due_at < UTC_TIMESTAMP(3)
                OR (t.status = 'WAITING_FOR_RESPONSE' AND t.follow_up_at < UTC_TIMESTAMP(3)))`);
  }
  if (f.q) {
    const number = parseTicketNumber(f.q.toUpperCase());
    if (number) {
      where.push('t.ticket_number = ?');
      params.push(f.q.toUpperCase());
    } else {
      const like = likeContains(f.q);
      const ft = fulltextTerms(f.q);
      const alts = ['t.title LIKE ?', 't.ticket_number LIKE ?', 't.requester_name LIKE ?', 't.requester_email LIKE ?'];
      params.push(like, like, like, like);
      if (ft) {
        alts.push('MATCH(t.title, t.description) AGAINST (? IN BOOLEAN MODE)');
        params.push(ft);
      }
      where.push(`(${alts.join(' OR ')})`);
    }
  }

  const from = `FROM tickets t
    JOIN ticket_priorities p ON p.id = t.priority_id
    JOIN ticket_categories c ON c.id = t.category_id
    LEFT JOIN users a ON a.id = t.assigned_to
    LEFT JOIN users cb ON cb.id = t.created_by
    LEFT JOIN departments d ON d.id = t.department_id
    LEFT JOIN ticket_sla s ON s.ticket_id = t.id
    WHERE ${where.join(' AND ')}`;
  const [count] = await db.query<RowDataPacket[]>(`SELECT COUNT(*) AS n ${from}`, params);
  const dir = f.order === 'asc' ? 'ASC' : 'DESC';
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT t.id, t.ticket_number, t.title, t.status, t.priority_id, t.category_id, t.category_source, t.source,
            t.requester_user_id, t.requester_name, t.requester_email, t.department_id, t.assigned_to, t.assigned_at,
            t.created_by, t.waiting_reason, t.follow_up_at, t.work_started_at, t.first_response_at, t.completed_at,
            t.resolution_minutes, t.reopened_count, t.last_reopened_at, t.row_version, t.created_at, t.updated_at,
            p.code AS priority_code, p.name AS priority_name, p.color AS priority_color, p.level AS priority_level,
            c.code AS category_code, c.name AS category_name,
            a.full_name AS assignee_name, cb.full_name AS creator_name, d.name AS department_name,
            s.first_response_due_at AS sla_fr_due, s.resolution_due_at AS sla_res_due, s.first_response_breached AS sla_fr_breached,
         s.resolution_breached AS sla_res_breached, s.is_paused AS sla_paused, s.policy_id AS sla_policy_id,
         s.first_response_target_minutes AS sla_fr_target, s.resolution_target_minutes AS sla_res_target,
         s.first_response_business_minutes AS sla_fr_minutes, s.resolution_business_minutes AS sla_res_minutes
     ${from}
     ORDER BY ${SORT_COLUMNS[f.sort]} ${dir}, t.id ${dir}
     LIMIT ? OFFSET ?`,
    [...params, f.pageSize, (f.page - 1) * f.pageSize],
  );
  return { items: rows.map((r) => toTicketView(r, auth, false)), total: Number(count[0]!.n) };
}

/** Ticket counts per status within what the user can see (for queue badges). */
export async function statusCounts(db: Db, auth: AuthContext): Promise<Record<TicketStatus, number>> {
  const vis = visibilityPredicate(auth);
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT t.status, COUNT(*) AS n FROM tickets t WHERE ${vis.sql} GROUP BY t.status`,
    vis.params,
  );
  const out: Record<TicketStatus, number> = { OPEN: 0, IN_PROGRESS: 0, WAITING_FOR_RESPONSE: 0, COMPLETED: 0, REOPENED: 0 };
  for (const r of rows) out[r.status as TicketStatus] = Number(r.n);
  return out;
}
