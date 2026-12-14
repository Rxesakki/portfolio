import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { JobLock, PROCESS_OWNER_ID } from '../db/job-lock.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { emailSchema, paged, paginationSchema, parseId, requiredString } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';
import { buildReportData, periodLabel, previousMonthOf } from '../reports/data.js';
import { buildExcel } from '../reports/excel.js';
import { buildPdf } from '../reports/pdf.js';
import { fileName, nextOccurrence } from '../reports/service.js';
import { RANGE_PRESETS, resolveRange } from '../services/analytics.js';
import { date } from './analytics.js';

const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');
const emails = z.array(emailSchema).max(50);

const ScheduleBody = z
  .object({
    isEnabled: z.boolean(),
    dayOfMonth: z.number().int().min(1).max(28),
    timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)'),
    senderMailboxId: z.number().int().positive().nullable(),
    senderDisplayName: z.string().trim().max(120).nullable().optional(),
    subjectTemplate: requiredString(255),
    bodyTemplate: requiredString(10_000),
    attachmentFormat: z.enum(['PDF', 'EXCEL', 'BOTH']),
    recipients: z.object({ to: emails, cc: emails.default([]), bcc: emails.default([]) }).strict(),
  })
  .strict();

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function sendFile(res: Response, bytes: Buffer, name: string, type: string) {
  res.setHeader('Content-Type', type);
  // Names are built by the server, but keep the header safe whatever goes into them.
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.end(bytes);
}

export function registerReportRoutes(r: SecureRouter, ctx: AppContext): void {
  const lock = new JobLock(ctx.pool);

  async function historyView(id: number, withLogs = false) {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT h.*, u.full_name AS triggered_by_name FROM report_history h LEFT JOIN users u ON u.id = h.triggered_by WHERE h.id = ?`, [id],
    );
    const h = rows[0];
    if (!h) throw notFound('Report not found');
    const view = {
      id: Number(h.id),
      period: h.report_period,
      periodLabel: periodLabel(h.report_period).label,
      trigger: h.trigger_type,
      triggeredBy: h.triggered_by ? { id: Number(h.triggered_by), fullName: h.triggered_by_name } : null,
      generationStatus: h.generation_status,
      pdfStatus: h.pdf_status,
      excelStatus: h.excel_status,
      deliveryStatus: h.delivery_status,
      deliveryAttempts: Number(h.delivery_attempts),
      lastDeliveryAt: h.last_delivery_at ?? null,
      sender: h.sender_email ?? null,
      recipients: h.recipients_snapshot ?? null,
      summary: h.summary ?? null,
      error: h.error_message ?? null,
      generatedAt: h.generated_at ?? null,
      createdAt: h.created_at,
    };
    if (!withLogs) return view;
    const [logs] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT l.attempt_no, l.status, l.sender_email, l.recipients, l.error_message, l.created_at, u.full_name
       FROM report_delivery_logs l LEFT JOIN users u ON u.id = l.triggered_by WHERE l.report_history_id = ? ORDER BY l.attempt_no`,
      [id],
    );
    return {
      ...view,
      deliveryLogs: logs.map((l) => ({
        attempt: Number(l.attempt_no), status: l.status, sender: l.sender_email ?? null, recipients: l.recipients ?? null,
        error: l.error_message ?? null, by: l.full_name ?? 'Scheduler', at: l.created_at,
      })),
    };
  }

  // --- Settings (Module 15) ----------------------------------------------------------------

  r.get('/schedule', { permission: 'reports.manage' }, async (_req, res) => {
    const s = await ctx.reports.schedule();
    const recipients = await ctx.reports.recipients(s.id);
    const [mailboxes] = await ctx.pool.query<RowDataPacket[]>(
      "SELECT id, display_name, email_address, client_secret_enc IS NOT NULL AS ready FROM mailboxes WHERE provider = 'GRAPH' ORDER BY display_name",
    );
    res.json({
      id: Number(s.id),
      name: s.name,
      isEnabled: !!s.is_enabled,
      dayOfMonth: Number(s.day_of_month),
      timeOfDay: s.time_of_day,
      timezone: s.timezone,
      senderMailboxId: s.sender_mailbox_id == null ? null : Number(s.sender_mailbox_id),
      senderDisplayName: s.sender_display_name ?? null,
      subjectTemplate: s.subject_template,
      bodyTemplate: s.body_template,
      attachmentFormat: s.attachment_format,
      recipients,
      nextRunAt: s.next_run_at ?? null,
      lastRunAt: s.last_run_at ?? null,
      mailboxes: mailboxes.map((m) => ({ id: Number(m.id), displayName: m.display_name, emailAddress: m.email_address, ready: !!Number(m.ready) })),
    });
  });

  r.put('/schedule', { permission: 'reports.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = ScheduleBody.parse(req.body);
    const dedupe = (list: string[]) => [...new Set(list.map((e) => e.toLowerCase()))];
    const to = dedupe(b.recipients.to);
    const cc = dedupe(b.recipients.cc).filter((e) => !to.includes(e));
    const bcc = dedupe(b.recipients.bcc).filter((e) => !to.includes(e) && !cc.includes(e));
    if (to.length + cc.length + bcc.length > 50) throw badRequest('At most 50 receivers in total');
    if (b.senderMailboxId) {
      const [m] = await ctx.pool.query<RowDataPacket[]>("SELECT client_secret_enc IS NOT NULL AS ready FROM mailboxes WHERE id = ? AND provider = 'GRAPH'", [b.senderMailboxId]);
      if (!m[0]) throw badRequest('Sender mailbox does not exist');
      if (!Number(m[0].ready)) throw badRequest('The sender mailbox has no Microsoft 365 credentials');
    }
    if (b.isEnabled && (!b.senderMailboxId || !to.length)) throw badRequest('To turn the schedule on, choose a sender mailbox and at least one receiver');

    const s = await ctx.reports.schedule();
    const next = b.isEnabled ? nextOccurrence({ day_of_month: b.dayOfMonth, time_of_day: b.timeOfDay, timezone: s.timezone }, new Date()) : null;
    await withTransaction(ctx.pool, async (conn) => {
      await conn.query(
        `UPDATE report_schedules SET is_enabled = ?, day_of_month = ?, time_of_day = ?, sender_mailbox_id = ?, sender_display_name = ?,
           sender_email = (SELECT email_address FROM mailboxes WHERE id = ?), subject_template = ?, body_template = ?, attachment_format = ?,
           next_run_at = ?, updated_by = ? WHERE id = ?`,
        [b.isEnabled ? 1 : 0, b.dayOfMonth, `${b.timeOfDay}:00`, b.senderMailboxId, b.senderDisplayName || null, b.senderMailboxId,
          b.subjectTemplate, b.bodyTemplate, b.attachmentFormat, next, auth.userId, s.id],
      );
      await conn.query('DELETE FROM report_recipients WHERE schedule_id = ?', [s.id]);
      const rows = [
        ...to.map((e, i) => [s.id, 'TO', i === 0 ? 1 : 0, e]),
        ...cc.map((e) => [s.id, 'CC', 0, e]),
        ...bcc.map((e) => [s.id, 'BCC', 0, e]),
      ];
      if (rows.length) await conn.query('INSERT INTO report_recipients (schedule_id, recipient_type, is_primary, email) VALUES ?', [rows]);
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'report.schedule_updated', entityType: 'report_schedule', entityId: s.id,
        details: { ...b, recipients: { to, cc, bcc } }, req,
      });
    });
    res.json({ ok: true, nextRunAt: next });
  });

  r.post('/schedule/test-email', { permission: 'reports.send' }, async (req, res) => {
    const auth = requireAuth(req);
    const out = await ctx.reports.testEmail();
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'report.test_email', details: { ...out }, req }, ctx.logger);
    res.json(out);
  });

  // --- Generate, send, history (Modules 14, 16) -----------------------------------------

  r.post('/generate', { permission: 'reports.send' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = z.object({ period: period.optional(), send: z.boolean().default(false) }).strict().parse(req.body ?? {});
    const p = b.period ?? previousMonthOf(new Date());
    const current = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(new Date());
    if (p > current) throw badRequest('That month has not started yet');
    // One generation of a month at a time (a double click must not build it twice).
    const owner = `${PROCESS_OWNER_ID}:${randomBytes(3).toString('hex')}`;
    if (!(await lock.acquire(`report:${p}`, 600, owner))) throw conflict(`The ${periodLabel(p).label} report is already being generated`);
    try {
      const id = (await ctx.reports.generate({ period: p, trigger: 'MANUAL', userId: auth.userId }))!;
      await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'report.generated', entityType: 'report', entityId: id, details: { period: p, send: b.send }, req }, ctx.logger);
      const view = await historyView(id);
      if (b.send && view.generationStatus === 'SUCCESS') await ctx.reports.deliver(id, 'MANUAL', auth.userId);
      res.status(201).json(await historyView(id, true));
    } finally {
      await lock.release(`report:${p}`, owner);
    }
  });

  r.get('/history', { permission: 'reports.view' }, async (req, res) => {
    const q = paginationSchema.parse(req.query);
    const [count] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM report_history');
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT id FROM report_history ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?', [q.pageSize, (q.page - 1) * q.pageSize]);
    res.json(paged(await Promise.all(rows.map((x) => historyView(Number(x.id)))), Number(count[0]!.n), q.page, q.pageSize));
  });

  r.get('/history/:id', { permission: 'reports.view' }, async (req, res) => {
    res.json(await historyView(parseId(req.params.id), true));
  });

  r.get('/history/:id/:format', { permission: 'reports.view' }, async (req, res) => {
    const id = parseId(req.params.id);
    const format = z.enum(['pdf', 'excel']).parse(req.params.format);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT report_period, pdf_storage_key, excel_storage_key FROM report_history WHERE id = ?', [id]);
    if (!rows[0]) throw notFound('Report not found');
    const key = format === 'pdf' ? rows[0].pdf_storage_key : rows[0].excel_storage_key;
    if (!key) throw notFound(`This report has no ${format === 'pdf' ? 'PDF' : 'Excel'} file`);
    const bytes = await readFile(ctx.storage.resolve(key));
    sendFile(res, bytes, fileName(rows[0].report_period, format === 'pdf' ? 'pdf' : 'xlsx'), format === 'pdf' ? 'application/pdf' : XLSX);
  });

  /** Send again (resend after success, or retry after a failure). */
  r.post('/history/:id/send', { permission: 'reports.send' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const status = await ctx.reports.deliver(id, 'MANUAL', auth.userId);
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'report.sent', entityType: 'report', entityId: id, outcome: status === 'SENT' ? 'SUCCESS' : 'FAILURE', req }, ctx.logger);
    res.json(await historyView(id, true));
  });
}

/** PDF / Excel export of the analytics for any date range (Module 11), respecting the caller's access. */
export function registerAnalyticsExport(r: SecureRouter, ctx: AppContext): void {
  const Query = z.object({
    format: z.enum(['pdf', 'xlsx']),
    range: z.enum(RANGE_PRESETS).default('last30'),
    from: date.optional(),
    to: date.optional(),
  }).strict();
  r.get('/export', { anyPermission: ['analytics.view_all', 'analytics.view_engineering'] }, async (req, res) => {
    const auth = requireAuth(req);
    const q = Query.parse(req.query);
    const range = resolveRange(q.range, { from: q.from, to: q.to });
    const data = await buildReportData(ctx.pool, { kind: 'range', range }, auth);
    const name = `NexTicket_Analytics_${range.fromDate}_to_${range.toDate}.${q.format}`;
    if (q.format === 'pdf') sendFile(res, await buildPdf(data), name, 'application/pdf');
    else sendFile(res, await buildExcel(data), name, XLSX);
  });
}
