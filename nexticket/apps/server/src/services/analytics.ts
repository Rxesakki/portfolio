import type { Pool, RowDataPacket } from 'mysql2/promise';
import { DISPLAY_TIMEZONE, TICKET_STATUSES, type TicketStatus } from '@nexticket/shared';
import { badRequest } from '../lib/errors.js';
import { hasPermission, type AuthContext } from '../security/access.js';
import { visibilityPredicate } from './tickets.js';

/**
 * Dashboard and analytics (Modules 10, 11). Every figure is a query over real records,
 * restricted to the tickets the caller may see, and bucketed by India Standard Time
 * (UTC+05:30, no daylight saving, so a fixed offset is exact).
 */

const IST = "'+05:30'";
const istDay = (col: string) => `DATE(CONVERT_TZ(${col}, '+00:00', ${IST}))`;
const OPEN_STATUSES = "('OPEN','IN_PROGRESS','WAITING_FOR_RESPONSE','REOPENED')";

// ---------------------------------------------------------------------------------------------
// Date ranges
// ---------------------------------------------------------------------------------------------

export const RANGE_PRESETS = ['today', 'yesterday', 'last7', 'last30', 'thisMonth', 'prevMonth', 'custom'] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export interface DateRange {
  preset: RangePreset;
  /** Inclusive IST calendar dates. */
  fromDate: string;
  toDate: string;
  /** UTC instants: [from, to). */
  from: Date;
  to: Date;
  days: number;
}

/** Today's date in IST as YYYY-MM-DD. */
export function istToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DISPLAY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Adds days to a YYYY-MM-DD date. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const startOfIstDay = (date: string) => new Date(`${date}T00:00:00+05:30`);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export function resolveRange(preset: RangePreset, custom: { from?: string; to?: string } = {}, now = new Date()): DateRange {
  const today = istToday(now);
  let fromDate: string;
  let toDate: string;
  switch (preset) {
    case 'today': fromDate = toDate = today; break;
    case 'yesterday': fromDate = toDate = addDays(today, -1); break;
    case 'last7': fromDate = addDays(today, -6); toDate = today; break;
    case 'last30': fromDate = addDays(today, -29); toDate = today; break;
    case 'thisMonth': fromDate = `${today.slice(0, 7)}-01`; toDate = today; break;
    case 'prevMonth': {
      const firstThis = `${today.slice(0, 7)}-01`;
      toDate = addDays(firstThis, -1);
      fromDate = `${toDate.slice(0, 7)}-01`;
      break;
    }
    case 'custom': {
      if (!custom.from || !custom.to) throw badRequest('A custom range needs from and to (YYYY-MM-DD)');
      fromDate = custom.from;
      toDate = custom.to;
      if (fromDate > toDate) throw badRequest('from must be on or before to');
      if (daysBetween(fromDate, toDate) > 366) throw badRequest('A custom range can cover at most 366 days');
      break;
    }
  }
  return { preset, fromDate, toDate, from: startOfIstDay(fromDate), to: startOfIstDay(addDays(toDate, 1)), days: daysBetween(fromDate, toDate) + 1 };
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const n = (v: unknown) => Number(v ?? 0);
const avg = (v: unknown) => (v == null ? null : Math.round(Number(v)));

function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return addDays(date, -dow);
}

/** Last `count` months ending with the month of `date`, oldest first, as YYYY-MM. */
export function monthsEnding(date: string, count: number): string[] {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

const pct = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);

// ---------------------------------------------------------------------------------------------
// Dashboard (Module 10)
// ---------------------------------------------------------------------------------------------

export type DashboardKind = 'admin' | 'engineer' | 'requester';

export function dashboardKind(auth: AuthContext): DashboardKind {
  if (hasPermission(auth, 'analytics.view_all')) return 'admin';
  if (hasPermission(auth, 'tickets.view_all') || hasPermission(auth, 'tickets.view_assigned')) return 'engineer';
  return 'requester';
}

async function statusCounts(pool: Pool, where: string, params: unknown[]): Promise<Record<TicketStatus, number>> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT t.status, COUNT(*) AS c FROM tickets t WHERE ${where} GROUP BY t.status`, params);
  const out = Object.fromEntries(TICKET_STATUSES.map((s) => [s, 0])) as Record<TicketStatus, number>;
  for (const r of rows) out[r.status as TicketStatus] = n(r.c);
  return out;
}

/** Overdue = open tickets past their SLA resolution target (Phase 8 fills targets) or past their follow-up date. */
async function overdue(pool: Pool, where: string, params: unknown[]) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT
       COUNT(DISTINCT CASE WHEN s.resolution_due_at < UTC_TIMESTAMP(3) THEN t.id END) AS sla,
       COUNT(DISTINCT CASE WHEN t.status = 'WAITING_FOR_RESPONSE' AND t.follow_up_at < UTC_TIMESTAMP(3) THEN t.id END) AS follow_up,
       COUNT(DISTINCT CASE WHEN s.resolution_due_at < UTC_TIMESTAMP(3)
                            OR (t.status = 'WAITING_FOR_RESPONSE' AND t.follow_up_at < UTC_TIMESTAMP(3)) THEN t.id END) AS total
     FROM tickets t LEFT JOIN ticket_sla s ON s.ticket_id = t.id
     WHERE ${where} AND t.status IN ${OPEN_STATUSES}`,
    params,
  );
  return { total: n(rows[0]?.total), slaBreached: n(rows[0]?.sla), followUpDue: n(rows[0]?.follow_up) };
}

async function monthlyCounts(pool: Pool, where: string, params: unknown[], months: string[]) {
  const from = startOfIstDay(`${months[0]}-01`);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(CONVERT_TZ(t.created_at, '+00:00', ${IST}), '%Y-%m') AS m, COUNT(*) AS c
     FROM tickets t WHERE ${where} AND t.created_at >= ? GROUP BY m`,
    [...params, from],
  );
  const byMonth = new Map(rows.map((r) => [String(r.m), n(r.c)]));
  return months.map((month) => ({ month, count: byMonth.get(month) ?? 0 }));
}

export async function dashboard(pool: Pool, auth: AuthContext, now = new Date()) {
  const kind = dashboardKind(auth);
  const vis = visibilityPredicate(auth);

  if (kind === 'requester') {
    const where = 't.requester_user_id = ?';
    const p = [auth.userId];
    const s = await statusCounts(pool, where, p);
    const [recent] = await pool.query<RowDataPacket[]>(
      `SELECT t.id, t.ticket_number, t.title, t.status, t.created_at, t.updated_at FROM tickets t
       WHERE ${where} ORDER BY t.updated_at DESC, t.id DESC LIMIT 5`,
      p,
    );
    return {
      kind,
      tickets: {
        total: Object.values(s).reduce((a, b) => a + b, 0),
        open: s.OPEN + s.REOPENED,
        inProgress: s.IN_PROGRESS,
        waitingForResponse: s.WAITING_FOR_RESPONSE,
        completed: s.COMPLETED,
      },
      recent: recent.map((r) => ({ id: n(r.id), ticketNumber: r.ticket_number, title: r.title, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at })),
    };
  }

  const all = await statusCounts(pool, vis.sql, vis.params);
  const queue = {
    total: Object.values(all).reduce((a, b) => a + b, 0),
    open: all.OPEN + all.REOPENED,
    inProgress: all.IN_PROGRESS,
    waitingForResponse: all.WAITING_FOR_RESPONSE,
    completed: all.COMPLETED,
    reopened: all.REOPENED,
  };

  if (kind === 'engineer') {
    const mine = await statusCounts(pool, `${vis.sql} AND t.assigned_to = ?`, [...vis.params, auth.userId]);
    const [extra] = await pool.query<RowDataPacket[]>(
      `SELECT
         (SELECT COUNT(*) FROM tickets t WHERE ${vis.sql} AND t.assigned_to IS NULL AND t.status IN ${OPEN_STATUSES}) AS available,
         (SELECT AVG(t.resolution_minutes) FROM tickets t WHERE t.assigned_to = ? AND t.completed_at >= ?) AS avg_resolution,
         (SELECT COUNT(*) FROM tickets t WHERE t.assigned_to = ? AND t.completed_at >= ?) AS completed_30,
         (SELECT MIN(t.created_at) FROM tickets t WHERE t.assigned_to = ? AND t.status IN ${OPEN_STATUSES}) AS oldest_open`,
      [...vis.params, auth.userId, new Date(now.getTime() - 30 * 86_400_000), auth.userId, new Date(now.getTime() - 30 * 86_400_000), auth.userId],
    );
    const e = extra[0]!;
    return {
      kind,
      mine: {
        assigned: mine.OPEN + mine.REOPENED + mine.IN_PROGRESS + mine.WAITING_FOR_RESPONSE,
        open: mine.OPEN + mine.REOPENED,
        inProgress: mine.IN_PROGRESS,
        waitingForResponse: mine.WAITING_FOR_RESPONSE,
        completedLast30Days: n(e.completed_30),
        averageResolutionMinutes: avg(e.avg_resolution),
        oldestOpenSince: e.oldest_open ?? null,
      },
      availableTickets: n(e.available),
      queue,
      overdue: await overdue(pool, vis.sql, vis.params),
    };
  }

  // admin
  const [users] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS total,
            SUM(u.status = 'ACTIVE') AS active,
            SUM(u.status <> 'ACTIVE') AS inactive,
            SUM(r.code = 'IT_ENGINEER') AS engineers,
            SUM(r.code = 'SUPER_ADMIN') AS admins,
            SUM(r.code = 'NORMAL_USER') AS normal_users
     FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
     WHERE u.deleted_at IS NULL`,
  );
  const [workload] = await pool.query<RowDataPacket[]>(
    `SELECT u.id, u.full_name,
            SUM(t.status IN ('OPEN','REOPENED')) AS open_count,
            SUM(t.status = 'IN_PROGRESS') AS in_progress,
            SUM(t.status = 'WAITING_FOR_RESPONSE') AS waiting,
            COUNT(t.id) AS total
     FROM users u
     JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id AND r.code IN ('IT_ENGINEER','SUPER_ADMIN')
     LEFT JOIN tickets t ON t.assigned_to = u.id AND t.status IN ${OPEN_STATUSES}
     WHERE u.deleted_at IS NULL AND u.status = 'ACTIVE'
     GROUP BY u.id, u.full_name
     ORDER BY total DESC, u.full_name`,
  );
  const u = users[0]!;
  return {
    kind,
    users: { total: n(u.total), active: n(u.active), inactive: n(u.inactive), engineers: n(u.engineers), admins: n(u.admins), normalUsers: n(u.normal_users) },
    tickets: queue,
    overdue: await overdue(pool, vis.sql, vis.params),
    unassigned: n((await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS c FROM tickets t WHERE ${vis.sql} AND t.assigned_to IS NULL AND t.status IN ${OPEN_STATUSES}`, vis.params))[0][0]?.c),
    workload: workload.map((w) => ({
      id: n(w.id), fullName: w.full_name, open: n(w.open_count), inProgress: n(w.in_progress), waitingForResponse: n(w.waiting), total: n(w.total),
    })),
    monthlyGrowth: await monthlyCounts(pool, vis.sql, vis.params, monthsEnding(istToday(now), 12)),
  };
}

// ---------------------------------------------------------------------------------------------
// Analytics (Module 11)
// ---------------------------------------------------------------------------------------------

export const AGING_BUCKETS = [
  { key: 'under1d', label: '< 1 day', maxHours: 24 },
  { key: 'd1to3', label: '1–3 days', maxHours: 72 },
  { key: 'd3to7', label: '3–7 days', maxHours: 168 },
  { key: 'd7to14', label: '1–2 weeks', maxHours: 336 },
  { key: 'd14to30', label: '2–4 weeks', maxHours: 720 },
  { key: 'over30d', label: '> 30 days', maxHours: Infinity },
] as const;

export async function analytics(pool: Pool, auth: AuthContext, range: DateRange, now = new Date()) {
  const vis = visibilityPredicate(auth);
  const created = `${vis.sql} AND t.created_at >= ? AND t.created_at < ?`;
  const cp = [...vis.params, range.from, range.to];
  const full = hasPermission(auth, 'analytics.view_all');

  // Volume (daily, weekly from Monday, monthly), zero-filled.
  const [daily] = await pool.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(${istDay('t.created_at')}, '%Y-%m-%d') AS d, COUNT(*) AS c FROM tickets t WHERE ${created} GROUP BY d`, cp,
  );
  const byDay = new Map(daily.map((r) => [String(r.d), n(r.c)]));
  const days: { date: string; count: number }[] = [];
  for (let d = range.fromDate; d <= range.toDate; d = addDays(d, 1)) days.push({ date: d, count: byDay.get(d) ?? 0 });
  const weekly = new Map<string, number>();
  for (const d of days) weekly.set(mondayOf(d.date), (weekly.get(mondayOf(d.date)) ?? 0) + d.count);
  const monthly = new Map<string, number>();
  for (const d of days) monthly.set(d.date.slice(0, 7), (monthly.get(d.date.slice(0, 7)) ?? 0) + d.count);
  const totalCreated = days.reduce((a, d) => a + d.count, 0);

  const [status] = await pool.query<RowDataPacket[]>(`SELECT t.status, COUNT(*) AS c FROM tickets t WHERE ${created} GROUP BY t.status`, cp);
  const statusMap = new Map(status.map((r) => [r.status as string, n(r.c)]));
  const [priority] = await pool.query<RowDataPacket[]>(
    `SELECT p.code, p.name, p.level, COUNT(t.id) AS c FROM ticket_priorities p
     LEFT JOIN tickets t ON t.priority_id = p.id AND ${created} GROUP BY p.id ORDER BY p.level`, cp,
  );
  const [category] = await pool.query<RowDataPacket[]>(
    `SELECT c.code, c.name, COUNT(t.id) AS cnt FROM ticket_categories c
     LEFT JOIN tickets t ON t.category_id = c.id AND ${created}
     GROUP BY c.id HAVING cnt > 0 OR MAX(c.is_active) = 1 ORDER BY cnt DESC, c.sort_order`, cp,
  );
  const [departments] = await pool.query<RowDataPacket[]>(
    `SELECT d.id, COALESCE(d.name, 'No department') AS name, COUNT(*) AS c FROM tickets t
     LEFT JOIN departments d ON d.id = t.department_id WHERE ${created} GROUP BY d.id, d.name ORDER BY c DESC, name`, cp,
  );

  // Engineer performance: work assigned in the range, completed in the range, open now.
  const [engineers] = await pool.query<RowDataPacket[]>(
    `SELECT u.id, u.full_name,
            (SELECT COUNT(*) FROM tickets t WHERE ${created} AND t.assigned_to = u.id) AS assigned,
            (SELECT COUNT(*) FROM tickets t WHERE ${vis.sql} AND t.assigned_to = u.id AND t.completed_at >= ? AND t.completed_at < ?) AS completed,
            (SELECT AVG(t.resolution_minutes) FROM tickets t WHERE ${vis.sql} AND t.assigned_to = u.id AND t.completed_at >= ? AND t.completed_at < ?) AS avg_resolution,
            (SELECT AVG(TIMESTAMPDIFF(MINUTE, t.created_at, t.first_response_at)) FROM tickets t
              WHERE ${created} AND t.assigned_to = u.id AND t.first_response_at IS NOT NULL) AS avg_response,
            (SELECT COUNT(*) FROM tickets t WHERE ${vis.sql} AND t.assigned_to = u.id AND t.status IN ${OPEN_STATUSES}) AS open_now,
            (SELECT COALESCE(SUM(t.reopened_count), 0) FROM tickets t WHERE ${created} AND t.assigned_to = u.id) AS reopened
     FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id AND r.code IN ('IT_ENGINEER','SUPER_ADMIN')
     WHERE u.deleted_at IS NULL
     ORDER BY u.full_name`,
    [...cp, ...vis.params, range.from, range.to, ...vis.params, range.from, range.to, ...cp, ...vis.params, ...cp],
  );

  const [times] = await pool.query<RowDataPacket[]>(
    `SELECT
       (SELECT AVG(TIMESTAMPDIFF(MINUTE, t.created_at, t.first_response_at)) FROM tickets t WHERE ${created} AND t.first_response_at IS NOT NULL) AS avg_response,
       (SELECT COUNT(*) FROM tickets t WHERE ${created} AND t.first_response_at IS NOT NULL) AS responded,
       (SELECT AVG(t.resolution_minutes) FROM tickets t WHERE ${vis.sql} AND t.completed_at >= ? AND t.completed_at < ?) AS avg_resolution,
       (SELECT COUNT(*) FROM tickets t WHERE ${vis.sql} AND t.completed_at >= ? AND t.completed_at < ?) AS resolved,
       (SELECT COUNT(*) FROM tickets t WHERE ${vis.sql} AND t.last_reopened_at >= ? AND t.last_reopened_at < ?) AS reopened`,
    [...cp, ...cp, ...vis.params, range.from, range.to, ...vis.params, range.from, range.to, ...vis.params, range.from, range.to],
  );
  const tm = times[0]!;

  // SLA compliance from ticket_sla (targets are computed by the SLA engine, Phase 8).
  const [sla] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS measured,
            SUM(s.first_response_breached = 0 AND s.resolution_breached = 0) AS met,
            SUM(s.first_response_breached = 0) AS response_met,
            SUM(s.resolution_breached = 0) AS resolution_met
     FROM tickets t JOIN ticket_sla s ON s.ticket_id = t.id WHERE ${created}`, cp,
  );
  const measured = n(sla[0]?.measured);

  // Aging of tickets still open now (not limited to the range: it is a snapshot).
  const [open] = await pool.query<RowDataPacket[]>(
    `SELECT TIMESTAMPDIFF(HOUR, t.created_at, ?) AS h FROM tickets t WHERE ${vis.sql} AND t.status IN ${OPEN_STATUSES}`,
    [now, ...vis.params],
  );
  const aging = AGING_BUCKETS.map((b) => ({ bucket: b.key, label: b.label, count: 0 }));
  for (const r of open) {
    const i = AGING_BUCKETS.findIndex((b) => n(r.h) < b.maxHours);
    aging[i === -1 ? aging.length - 1 : i]!.count++;
  }

  // Growth: this range against the equally long range just before it, plus 12 months to the range end.
  const prevTo = range.from;
  const prevFrom = startOfIstDay(addDays(range.fromDate, -range.days));
  const [prev] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS c FROM tickets t WHERE ${vis.sql} AND t.created_at >= ? AND t.created_at < ?`, [...vis.params, prevFrom, prevTo],
  );
  const previous = n(prev[0]?.c);

  let requesters: unknown[] | undefined;
  if (full) {
    const [rq] = await pool.query<RowDataPacket[]>(
      `SELECT t.requester_email, MAX(t.requester_name) AS name, MAX(t.requester_user_id) AS user_id, COUNT(*) AS c,
              SUM(t.status IN ${OPEN_STATUSES}) AS open_count
       FROM tickets t WHERE ${created} GROUP BY t.requester_email ORDER BY c DESC, t.requester_email LIMIT 20`, cp,
    );
    requesters = rq.map((r) => ({ email: r.requester_email, name: r.name, userId: r.user_id == null ? null : n(r.user_id), tickets: n(r.c), open: n(r.open_count) }));
  }

  return {
    range: { preset: range.preset, from: range.fromDate, to: range.toDate, days: range.days, timezone: DISPLAY_TIMEZONE },
    totals: { created: totalCreated, resolved: n(tm.resolved), reopened: n(tm.reopened) },
    volume: {
      daily: days,
      weekly: [...weekly].map(([weekStart, count]) => ({ weekStart, count })),
      monthly: [...monthly].map(([month, count]) => ({ month, count })),
    },
    status: TICKET_STATUSES.map((s) => ({ status: s, count: statusMap.get(s) ?? 0 })),
    priority: priority.map((p) => ({ code: p.code, name: p.name, count: n(p.c) })),
    category: category.map((c) => ({ code: c.code, name: c.name, count: n(c.cnt) })),
    departments: departments.map((d) => ({ id: d.id == null ? null : n(d.id), name: d.name, count: n(d.c) })),
    engineers: engineers
      .map((e) => ({
        id: n(e.id), fullName: e.full_name, assigned: n(e.assigned), completed: n(e.completed), openNow: n(e.open_now), reopened: n(e.reopened),
        averageResolutionMinutes: avg(e.avg_resolution), averageFirstResponseMinutes: avg(e.avg_response),
      }))
      .filter((e) => e.assigned + e.completed + e.openNow > 0),
    ...(requesters ? { requesters } : {}),
    responseTime: { averageMinutes: avg(tm.avg_response), tickets: n(tm.responded) },
    resolutionTime: { averageMinutes: avg(tm.avg_resolution), tickets: n(tm.resolved) },
    sla: measured
      ? {
          available: true, measured, met: n(sla[0]?.met), compliancePct: pct(n(sla[0]?.met), measured),
          firstResponsePct: pct(n(sla[0]?.response_met), measured), resolutionPct: pct(n(sla[0]?.resolution_met), measured),
        }
      : { available: false, measured: 0, met: 0, compliancePct: null, firstResponsePct: null, resolutionPct: null },
    aging,
    growth: {
      current: totalCreated,
      previous,
      previousFrom: addDays(range.fromDate, -range.days),
      previousTo: addDays(range.fromDate, -1),
      changePct: previous === 0 ? null : Math.round(((totalCreated - previous) / previous) * 1000) / 10,
      months: await monthlyCounts(pool, vis.sql, vis.params, monthsEnding(range.toDate, 12)),
    },
  };
}
