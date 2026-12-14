import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ALL_PERMISSION_CODES, DISPLAY_TIMEZONE, type PermissionCode, type TicketStatus } from '@nexticket/shared';
import { hasPermission, type AuthContext } from '../security/access.js';
import { addDays, analytics, resolveRange, type DateRange } from '../services/analytics.js';
import { visibilityPredicate } from '../services/tickets.js';

/**
 * Data for the monthly report (Module 14) and for analytics exports (Module 11), from MySQL only.
 *
 * Definitions (also printed in the report):
 *  - Received: tickets created in the period.
 *  - Completed: tickets completed during the period, whatever their creation date.
 *  - Open / In progress / Waiting / Pending: the whole backlog as it stood at the end of the
 *    period, from ticket history (a ticket that changed afterwards doesn't alter the report).
 *  - Overdue: pending at the end of the period and past its SLA resolution target.
 */

const OPEN_LIKE: TicketStatus[] = ['OPEN', 'REOPENED'];

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** The report runs as the system: every ticket, every section. */
export function systemAuth(): AuthContext {
  return {
    userId: 0, familyId: 'system', username: 'system', fullName: 'NexTicket', email: '', isProtected: false,
    mustChangePassword: false, roles: ['SUPER_ADMIN'], permissions: new Set<PermissionCode>(ALL_PERMISSION_CODES),
  };
}

export function monthRange(period: string): DateRange {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return resolveRange('custom', { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}` });
}

export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

/** The calendar month before the IST date of `at` (December 1 -> November). */
export function previousMonthOf(at: Date): string {
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: DISPLAY_TIMEZONE, year: 'numeric', month: '2-digit' }).format(at);
  return previousPeriod(local.slice(0, 7));
}

export function periodLabel(period: string): { month: string; year: string; label: string } {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const month = MONTHS[m - 1]!;
  return { month, year: String(y), label: `${month} ${y}` };
}

export interface ReportTicket {
  id: number;
  ticketNumber: string;
  title: string;
  requesterName: string;
  requesterEmail: string;
  department: string | null;
  category: string;
  priority: string;
  priorityLevel: number;
  assignee: string | null;
  source: string;
  createdAt: Date;
  firstResponseAt: Date | null;
  completedAt: Date | null;
  completedInPeriodAt: Date | null;
  resolutionMinutes: number | null;
  statusAtEnd: TicketStatus;
  received: boolean;
  firstResponseBreached: boolean | null;
  resolutionBreached: boolean | null;
  resolutionDueAt: Date | null;
}

export type ReportData = Awaited<ReturnType<typeof buildReportData>>;

export interface ReportScope {
  kind: 'monthly' | 'range';
  /** YYYY-MM for monthly reports. */
  period?: string;
  range: DateRange;
}

export async function buildReportData(pool: Pool, scope: ReportScope, auth: AuthContext = systemAuth(), now = new Date()) {
  const { range } = scope;
  const vis = visibilityPredicate(auth);
  const full = hasPermission(auth, 'analytics.view_all');
  const a = await analytics(pool, auth, range, now);

  // Candidates: anything received in the period, or that could be open or completed during it.
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT t.id, t.ticket_number, t.title, t.requester_name, t.requester_email, t.source, t.created_at, t.first_response_at,
            t.completed_at, t.resolution_minutes, d.name AS department, c.name AS category, p.name AS priority, p.level,
            a.full_name AS assignee, s.first_response_breached, s.resolution_breached, s.resolution_due_at, s.policy_id,
            COALESCE((SELECT h.new_value FROM ticket_history h WHERE h.ticket_id = t.id AND h.field_name = 'status'
                      AND h.created_at < ? ORDER BY h.created_at DESC, h.id DESC LIMIT 1), 'OPEN') AS status_at_end,
            (SELECT MAX(h.created_at) FROM ticket_history h WHERE h.ticket_id = t.id AND h.field_name = 'status'
              AND h.new_value = 'COMPLETED' AND h.created_at >= ? AND h.created_at < ?) AS completed_in_period_at
     FROM tickets t
     JOIN ticket_priorities p ON p.id = t.priority_id
     JOIN ticket_categories c ON c.id = t.category_id
     LEFT JOIN departments d ON d.id = t.department_id
     LEFT JOIN users a ON a.id = t.assigned_to
     LEFT JOIN ticket_sla s ON s.ticket_id = t.id
     WHERE ${vis.sql} AND t.created_at < ?
       AND (t.created_at >= ? OR t.status <> 'COMPLETED' OR t.completed_at >= ? OR t.last_reopened_at >= ?)
     ORDER BY t.created_at, t.id`,
    [range.to, range.from, range.to, ...vis.params, range.to, range.from, range.from, range.from],
  );
  const tickets: ReportTicket[] = rows.map((r) => ({
    id: Number(r.id),
    ticketNumber: r.ticket_number,
    title: r.title,
    requesterName: r.requester_name,
    requesterEmail: r.requester_email,
    department: r.department ?? null,
    category: r.category,
    priority: r.priority,
    priorityLevel: Number(r.level),
    assignee: r.assignee ?? null,
    source: r.source,
    createdAt: new Date(r.created_at),
    firstResponseAt: r.first_response_at ? new Date(r.first_response_at) : null,
    completedAt: r.completed_at ? new Date(r.completed_at) : null,
    completedInPeriodAt: r.completed_in_period_at ? new Date(r.completed_in_period_at) : null,
    resolutionMinutes: r.resolution_minutes == null ? null : Number(r.resolution_minutes),
    statusAtEnd: r.status_at_end as TicketStatus,
    received: new Date(r.created_at) >= range.from,
    firstResponseBreached: r.policy_id == null ? null : !!r.first_response_breached,
    resolutionBreached: r.policy_id == null ? null : !!r.resolution_breached,
    resolutionDueAt: r.resolution_due_at ? new Date(r.resolution_due_at) : null,
  }));

  const received = tickets.filter((t) => t.received);
  const pending = tickets.filter((t) => t.statusAtEnd !== 'COMPLETED');
  const completed = tickets.filter((t) => t.completedInPeriodAt);
  // Overdue as of the end of the period, or as of now for a period still in progress
  // (a ticket due later this month is not overdue yet).
  const asOf = range.to.getTime() < now.getTime() ? range.to : now;
  const overdue = pending.filter((t) => t.resolutionDueAt && t.resolutionDueAt < asOf);
  const byStatusAtEnd = (s: TicketStatus[]) => pending.filter((t) => s.includes(t.statusAtEnd));

  // Previous calendar month (monthly reports) for comparison.
  let previous: { label: string; received: number; completed: number; avgResolution: number | null; avgResponse: number | null; slaCompliance: number | null } | null = null;
  if (scope.kind === 'monthly' && scope.period) {
    const prevPeriod = previousPeriod(scope.period);
    const p = await analytics(pool, auth, monthRange(prevPeriod), now);
    previous = {
      label: periodLabel(prevPeriod).label,
      received: p.totals.created,
      completed: p.resolutionTime.tickets,
      avgResolution: p.resolutionTime.averageMinutes,
      avgResponse: p.responseTime.averageMinutes,
      slaCompliance: p.sla.compliancePct,
    };
  }

  // Requester analysis: every requester with tickets in the period (personal data: view_all only).
  let requesters: { name: string; email: string; received: number; completed: number; pendingAtEnd: number }[] | null = null;
  if (full) {
    const map = new Map<string, { name: string; email: string; received: number; completed: number; pendingAtEnd: number }>();
    for (const t of tickets) {
      if (!t.received && !t.completedInPeriodAt) continue;
      const r = map.get(t.requesterEmail) ?? { name: t.requesterName, email: t.requesterEmail, received: 0, completed: 0, pendingAtEnd: 0 };
      if (t.received) r.received++;
      if (t.completedInPeriodAt) r.completed++;
      if (t.received && t.statusAtEnd !== 'COMPLETED') r.pendingAtEnd++;
      map.set(t.requesterEmail, r);
    }
    requesters = [...map.values()].sort((x, y) => y.received - x.received || x.email.localeCompare(y.email));
  }

  // SLA by priority, for tickets received in the period that have an SLA.
  const slaByPriority = new Map<string, { priority: string; level: number; measured: number; responseMet: number; resolutionMet: number }>();
  for (const t of received) {
    if (t.firstResponseBreached === null) continue;
    const e = slaByPriority.get(t.priority) ?? { priority: t.priority, level: t.priorityLevel, measured: 0, responseMet: 0, resolutionMet: 0 };
    e.measured++;
    if (!t.firstResponseBreached) e.responseMet++;
    if (!t.resolutionBreached) e.resolutionMet++;
    slaByPriority.set(t.priority, e);
  }

  const org = (await pool.query<RowDataPacket[]>("SELECT setting_value AS v FROM application_settings WHERE setting_key = 'system.organization_name'"))[0][0]?.v;

  return {
    scope,
    title: scope.kind === 'monthly' ? 'Monthly IT Support Ticket Report' : 'IT Support Analytics',
    periodLabel: scope.kind === 'monthly' && scope.period ? periodLabel(scope.period).label : `${range.fromDate} to ${range.toDate}`,
    organization: typeof org === 'string' ? org : 'NexTicket',
    generatedAt: now,
    includesRequesters: full,
    summary: {
      received: received.length,
      completed: completed.length,
      openAtEnd: byStatusAtEnd(OPEN_LIKE).length,
      inProgressAtEnd: byStatusAtEnd(['IN_PROGRESS']).length,
      waitingAtEnd: byStatusAtEnd(['WAITING_FOR_RESPONSE']).length,
      pendingAtEnd: pending.length,
      overdueAtEnd: overdue.length,
      avgResolutionMinutes: a.resolutionTime.averageMinutes,
      avgFirstResponseMinutes: a.responseTime.averageMinutes,
      sla: a.sla,
    },
    previous,
    analytics: a,
    tickets: { all: received, open: byStatusAtEnd(OPEN_LIKE), inProgress: byStatusAtEnd(['IN_PROGRESS']), waiting: byStatusAtEnd(['WAITING_FOR_RESPONSE']), completed, overdue },
    requesters,
    slaByPriority: [...slaByPriority.values()].sort((x, y) => x.level - y.level),
    /** Previous period start (for labels). */
    previousFrom: addDays(range.fromDate, -range.days),
  };
}
