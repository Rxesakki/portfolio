import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { PRIORITY_CODES } from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { paged, paginationSchema, parseId, requiredString } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';

// ---------------------------------------------------------------------------------------------
// Notification centre (Module 13): each user sees only their own notifications.
// ---------------------------------------------------------------------------------------------

export function registerNotificationRoutes(r: SecureRouter, ctx: AppContext): void {
  const Query = paginationSchema.extend({ unread: z.enum(['true', 'false']).transform((v) => v === 'true').optional() });

  r.get('/', { permission: 'notifications.view' }, async (req, res) => {
    const auth = requireAuth(req);
    const q = Query.parse(req.query);
    const where = `user_id = ?${q.unread ? ' AND is_read = 0' : ''}`;
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`, [auth.userId]);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, type, title, body, ticket_id, link, is_read, read_at, created_at FROM notifications
       WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [auth.userId, q.pageSize, (q.page - 1) * q.pageSize],
    );
    res.json(
      paged(
        rows.map((n) => ({
          id: Number(n.id), type: n.type, title: n.title, body: n.body ?? null, ticketId: n.ticket_id == null ? null : Number(n.ticket_id),
          link: n.link ?? null, isRead: !!n.is_read, readAt: n.read_at ?? null, createdAt: n.created_at,
        })),
        Number(count[0]!.n), q.page, q.pageSize,
      ),
    );
  });

  r.get('/unread-count', { permission: 'notifications.view' }, async (req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0', [requireAuth(req).userId]);
    res.json({ unread: Number(rows[0]!.n) });
  });

  r.post('/:id/read', { permission: 'notifications.view' }, async (req, res) => {
    const auth = requireAuth(req);
    const [r1] = await ctx.pool.query<ResultSetHeader>(
      'UPDATE notifications SET is_read = 1, read_at = COALESCE(read_at, UTC_TIMESTAMP(3)) WHERE id = ? AND user_id = ?',
      [parseId(req.params.id), auth.userId],
    );
    if (r1.affectedRows === 0) throw notFound('Notification not found');
    res.status(204).end();
  });

  r.post('/read-all', { permission: 'notifications.view' }, async (req, res) => {
    const [r1] = await ctx.pool.query<ResultSetHeader>(
      'UPDATE notifications SET is_read = 1, read_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND is_read = 0',
      [requireAuth(req).userId],
    );
    res.json({ marked: r1.affectedRows });
  });
}

// ---------------------------------------------------------------------------------------------
// SLA configuration (Module 12, Super Admin)
// ---------------------------------------------------------------------------------------------

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)');
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

const PolicyBody = z
  .object({
    firstResponseMinutes: z.number().int().min(1).max(525_600),
    resolutionMinutes: z.number().int().min(1).max(525_600),
    warningThresholdPct: z.number().int().min(1).max(99),
    isActive: z.boolean(),
  })
  .strict()
  .refine((b) => b.resolutionMinutes >= b.firstResponseMinutes, { message: 'Resolution target must be at least the first-response target', path: ['resolutionMinutes'] });

const HoursBody = z
  .object({ hours: z.array(z.object({ dayOfWeek: z.number().int().min(0).max(6), start: time, end: time }).strict()).max(50) })
  .strict()
  .superRefine((b, c) => {
    for (const [i, h] of b.hours.entries()) {
      if (toMin(h.end) <= toMin(h.start)) c.addIssue({ code: 'custom', path: ['hours', i, 'end'], message: 'must be after start' });
    }
    for (let d = 0; d <= 6; d++) {
      const day = b.hours.filter((h) => h.dayOfWeek === d).sort((x, y) => toMin(x.start) - toMin(y.start));
      for (let i = 1; i < day.length; i++) {
        if (toMin(day[i]!.start) < toMin(day[i - 1]!.end)) c.addIssue({ code: 'custom', path: ['hours'], message: `Working hours overlap on day ${d}` });
      }
    }
    if (!b.hours.length) c.addIssue({ code: 'custom', path: ['hours'], message: 'At least one working window is required' });
  });

const HolidayBody = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').refine((d) => new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'is not a valid date'),
  name: requiredString(120),
}).strict();

export function registerSlaRoutes(r: SecureRouter, ctx: AppContext): void {
  async function defaultCalendar() {
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT id, name, timezone FROM business_calendars ORDER BY is_default DESC, id LIMIT 1');
    if (!rows[0]) throw conflict('No business calendar is configured');
    return rows[0];
  }

  /** Calendar edits apply to open tickets; recompute them in the background. */
  function recomputeOpen() {
    ctx.sla.invalidateCalendars();
    ctx.settings.invalidate('sla.pause_while_waiting');
    void ctx.sla
      .markOpenTicketsStale()
      .then(() => ctx.sla.refresh())
      .catch((err) => ctx.logger.error({ err }, 'SLA recomputation after a configuration change failed'));
  }

  r.get('/', { permission: 'sla.manage' }, async (_req, res) => {
    const cal = await defaultCalendar();
    const [policies] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT p.code, p.name, s.first_response_minutes, s.resolution_minutes, s.warning_threshold_pct, s.is_active
       FROM ticket_priorities p LEFT JOIN sla_policies s ON s.priority_id = p.id ORDER BY p.level`,
    );
    const [hours] = await ctx.pool.query<RowDataPacket[]>(
      "SELECT day_of_week, TIME_FORMAT(start_time, '%H:%i') AS s, TIME_FORMAT(end_time, '%H:%i') AS e FROM business_hours WHERE calendar_id = ? ORDER BY day_of_week, start_time",
      [cal.id],
    );
    const [holidays] = await ctx.pool.query<RowDataPacket[]>(
      "SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, name FROM holidays WHERE calendar_id = ? ORDER BY holiday_date",
      [cal.id],
    );
    res.json({
      policies: policies.map((p) => ({
        priority: { code: p.code, name: p.name },
        firstResponseMinutes: p.first_response_minutes == null ? null : Number(p.first_response_minutes),
        resolutionMinutes: p.resolution_minutes == null ? null : Number(p.resolution_minutes),
        warningThresholdPct: p.warning_threshold_pct == null ? 80 : Number(p.warning_threshold_pct),
        isActive: !!p.is_active,
      })),
      calendar: {
        id: Number(cal.id), name: cal.name, timezone: cal.timezone,
        hours: hours.map((h) => ({ dayOfWeek: Number(h.day_of_week), start: h.s, end: h.e })),
        holidays: holidays.map((h) => ({ id: Number(h.id), date: h.d, name: h.name })),
      },
      pauseWhileWaiting: await ctx.settings.get<boolean>('sla.pause_while_waiting', true),
    });
  });

  r.put('/policies/:priority', { permission: 'sla.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const code = z.enum(PRIORITY_CODES).parse(String(req.params.priority).toUpperCase());
    const b = PolicyBody.parse(req.body);
    const cal = await defaultCalendar();
    await withTransaction(ctx.pool, async (conn) => {
      const [p] = await conn.query<RowDataPacket[]>('SELECT id FROM ticket_priorities WHERE code = ?', [code]);
      await conn.query(
        `INSERT INTO sla_policies (priority_id, calendar_id, first_response_minutes, resolution_minutes, warning_threshold_pct, is_active, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?) AS v
         ON DUPLICATE KEY UPDATE first_response_minutes = v.first_response_minutes, resolution_minutes = v.resolution_minutes,
           warning_threshold_pct = v.warning_threshold_pct, is_active = v.is_active, updated_by = v.updated_by`,
        [p[0]!.id, cal.id, b.firstResponseMinutes, b.resolutionMinutes, b.warningThresholdPct, b.isActive ? 1 : 0, auth.userId],
      );
      await writeAudit(conn, { actorUserId: auth.userId, action: 'sla.policy_updated', entityType: 'sla_policy', entityId: code, details: b, req });
    });
    // Targets are fixed per ticket: new values apply to new tickets and to priority changes.
    res.json({ priority: code, ...b });
  });

  r.put('/calendar/hours', { permission: 'sla.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = HoursBody.parse(req.body);
    const cal = await defaultCalendar();
    await withTransaction(ctx.pool, async (conn) => {
      await conn.query('DELETE FROM business_hours WHERE calendar_id = ?', [cal.id]);
      await conn.query('INSERT INTO business_hours (calendar_id, day_of_week, start_time, end_time) VALUES ?', [
        b.hours.map((h) => [cal.id, h.dayOfWeek, `${h.start}:00`, `${h.end}:00`]),
      ]);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'sla.hours_updated', entityType: 'business_calendar', entityId: cal.id, details: { hours: b.hours }, req });
    });
    recomputeOpen();
    res.json({ hours: b.hours });
  });

  r.post('/calendar/holidays', { permission: 'sla.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = HolidayBody.parse(req.body);
    const cal = await defaultCalendar();
    let id: number;
    try {
      const [ins] = await ctx.pool.query<ResultSetHeader>(
        'INSERT INTO holidays (calendar_id, holiday_date, name, created_by) VALUES (?, ?, ?, ?)', [cal.id, b.date, b.name, auth.userId],
      );
      id = ins.insertId;
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('That date is already a holiday');
      throw err;
    }
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'sla.holiday_added', entityType: 'holiday', entityId: id, details: b, req }, ctx.logger);
    recomputeOpen();
    res.status(201).json({ id, ...b });
  });

  r.delete('/calendar/holidays/:id', { permission: 'sla.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const [rows] = await ctx.pool.query<RowDataPacket[]>("SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, name FROM holidays WHERE id = ?", [id]);
    if (!rows[0]) throw notFound('Holiday not found');
    await ctx.pool.query('DELETE FROM holidays WHERE id = ?', [id]);
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'sla.holiday_removed', entityType: 'holiday', entityId: id, details: { date: rows[0].d, name: rows[0].name }, req }, ctx.logger);
    recomputeOpen();
    res.status(204).end();
  });

  r.put('/settings', { permission: 'sla.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = z.object({ pauseWhileWaiting: z.boolean() }).strict().parse(req.body);
    await ctx.pool.query(
      "UPDATE application_settings SET setting_value = CAST(? AS JSON), updated_by = ? WHERE setting_key = 'sla.pause_while_waiting'",
      [JSON.stringify(b.pauseWhileWaiting), auth.userId],
    );
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'sla.settings_updated', details: b, req }, ctx.logger);
    recomputeOpen();
    res.json(b);
  });

}
