import { readFile } from 'node:fs/promises';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import { GraphError, type GraphClient, type OutboundAttachment } from '../email/graph-client.js';
import { credentialsOf, loadMailbox } from '../email/mailboxes.js';
import { HttpError, conflict, notFound } from '../lib/errors.js';
import { notify, staffIds } from '../notifications/service.js';
import type { SecretBox } from '../security/secret-box.js';
import { zonedInstant } from '../sla/calendar.js';
import type { AttachmentStore } from '../storage/attachment-store.js';
import { buildReportData, monthRange, periodLabel, previousMonthOf } from './data.js';
import { buildExcel } from './excel.js';
import { buildPdf } from './pdf.js';

/** Graph takes attachments inline in one request only up to about 3-4 MB. */
export const MAX_REPORT_ATTACHMENT_BYTES = 3 * 1024 * 1024;
/** Automatic delivery attempts for a scheduled report, and the wait before each retry. */
export const MAX_AUTO_ATTEMPTS = 3;
const RETRY_AFTER_MINUTES = [15, 60];

export type Trigger = 'SCHEDULED' | 'MANUAL' | 'RETRY';

export interface ScheduleRow extends RowDataPacket {
  id: number;
  name: string;
  is_enabled: number;
  day_of_month: number;
  time_of_day: string;
  timezone: string;
  sender_mailbox_id: number | null;
  sender_display_name: string | null;
  subject_template: string;
  body_template: string;
  attachment_format: 'PDF' | 'EXCEL' | 'BOTH';
  next_run_at: Date | null;
  last_run_at: Date | null;
}

export interface Recipients {
  to: string[];
  cc: string[];
  bcc: string[];
}

export function fileName(period: string, ext: 'pdf' | 'xlsx'): string {
  return `Monthly_Ticket_Report_${period.replace('-', '_')}.${ext}`;
}

/** "[Month] [Year]" placeholders (Module 15). */
export function fillTemplate(template: string, period: string): string {
  const { month, year } = periodLabel(period);
  return template.replace(/\[Month\]/g, month).replace(/\[Year\]/g, year);
}

/**
 * The next time the schedule fires strictly after `after`: day_of_month at time_of_day in the
 * schedule's time zone.
 */
export function nextOccurrence(s: Pick<ScheduleRow, 'day_of_month' | 'time_of_day' | 'timezone'>, after: Date): Date {
  const [h, m] = String(s.time_of_day).split(':').map(Number) as [number, number];
  const local = new Intl.DateTimeFormat('en-CA', { timeZone: s.timezone, year: 'numeric', month: '2-digit' }).format(after);
  let [y, mo] = local.split('-').map(Number) as [number, number];
  for (let i = 0; i < 3; i++) {
    const date = `${y}-${String(mo).padStart(2, '0')}-${String(s.day_of_month).padStart(2, '0')}`;
    const at = zonedInstant(date, h * 60 + m, s.timezone);
    if (at > after) return at;
    mo++;
    if (mo > 12) { mo = 1; y++; }
  }
  throw new Error('Could not compute the next report time');
}

export class ReportService {
  constructor(
    private readonly pool: Pool,
    private readonly graph: GraphClient,
    private readonly secrets: SecretBox,
    private readonly storage: AttachmentStore,
    private readonly logger: Logger,
  ) {}

  async schedule(): Promise<ScheduleRow> {
    const [rows] = await this.pool.query<ScheduleRow[]>("SELECT *, TIME_FORMAT(time_of_day, '%H:%i') AS time_of_day FROM report_schedules ORDER BY id LIMIT 1");
    if (!rows[0]) throw notFound('No report schedule is configured');
    return rows[0];
  }

  async recipients(scheduleId: number): Promise<Recipients> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT recipient_type, email FROM report_recipients WHERE schedule_id = ? ORDER BY is_primary DESC, id', [scheduleId],
    );
    const pick = (t: string) => rows.filter((r) => r.recipient_type === t).map((r) => String(r.email));
    return { to: pick('TO'), cc: pick('CC'), bcc: pick('BCC') };
  }

  /**
   * Generates the PDF and Excel files for a month and records them in report_history.
   * Scheduled runs pass a dedupe key: the unique index means a month is generated once,
   * even with several server processes. Returns the history id, or null if already done.
   */
  async generate(opts: { period: string; trigger: Trigger; userId: number | null; dedupeKey?: string; now?: Date }): Promise<number | null> {
    const schedule = await this.schedule();
    const range = monthRange(opts.period);
    const fmt = schedule.attachment_format;
    let historyId: number;
    try {
      const [ins] = await this.pool.query<ResultSetHeader>(
        `INSERT INTO report_history (schedule_id, report_period, period_start, period_end, dedupe_key, trigger_type, triggered_by,
                                     generation_status, pdf_status, excel_status, delivery_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, 'NOT_REQUESTED')`,
        [schedule.id, opts.period, range.from, range.to, opts.dedupeKey ?? null, opts.trigger, opts.userId,
          fmt === 'EXCEL' ? 'SKIPPED' : 'PENDING', fmt === 'PDF' ? 'SKIPPED' : 'PENDING'],
      );
      historyId = ins.insertId;
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') return null; // this month was already generated
      throw err;
    }

    try {
      const data = await buildReportData(this.pool, { kind: 'monthly', period: opts.period, range }, undefined, opts.now ?? new Date());
      const set: Record<string, unknown> = { generation_status: 'SUCCESS', generated_at: new Date() };
      if (fmt !== 'EXCEL') {
        const f = await this.storage.put(await buildPdf(data), new Date(), 'reports');
        Object.assign(set, { pdf_status: 'GENERATED', pdf_storage_key: f.storageKey });
      }
      if (fmt !== 'PDF') {
        const f = await this.storage.put(await buildExcel(data), new Date(), 'reports');
        Object.assign(set, { excel_status: 'GENERATED', excel_storage_key: f.storageKey });
      }
      set.summary = JSON.stringify({
        ...data.summary,
        previous: data.previous,
        engineers: data.analytics.engineers.length,
        topCategories: data.analytics.category.filter((c) => c.count > 0).slice(0, 5).map((c) => ({ name: c.name, count: c.count })),
      });
      await this.pool.query('UPDATE report_history SET ? WHERE id = ?', [set, historyId]);
      await notify(this.pool, {
        userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'REPORT_GENERATED',
        title: `Report ready: ${periodLabel(opts.period).label}`, body: `${data.summary.received} tickets received`,
        link: `/reports/${historyId}`, dedupeKey: `report:${historyId}:generated`,
      });
      return historyId;
    } catch (err) {
      this.logger.error({ err, period: opts.period }, 'Report generation failed');
      await this.pool.query(
        `UPDATE report_history SET generation_status = 'FAILED',
           pdf_status = IF(pdf_status = 'PENDING', 'FAILED', pdf_status), excel_status = IF(excel_status = 'PENDING', 'FAILED', excel_status),
           error_message = ? WHERE id = ?`,
        ['Report generation failed (see server log)', historyId],
      );
      await notify(this.pool, {
        userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'REPORT_FAILED',
        title: `Report failed: ${periodLabel(opts.period).label}`, body: 'The report could not be generated', link: `/reports/${historyId}`,
        dedupeKey: `report:${historyId}:generation-failed`,
      });
      return historyId;
    }
  }

  private async file(storageKey: string | null): Promise<Buffer | null> {
    return storageKey ? readFile(this.storage.resolve(storageKey)) : null;
  }

  /**
   * Emails a generated report from the configured sender mailbox to the configured recipients,
   * logging every attempt in report_delivery_logs. Throws 409 when it can't be attempted.
   */
  async deliver(historyId: number, trigger: Trigger, userId: number | null): Promise<'SENT' | 'FAILED'> {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT * FROM report_history WHERE id = ?', [historyId]);
    const h = rows[0];
    if (!h) throw notFound('Report not found');
    if (h.generation_status !== 'SUCCESS') throw conflict('This report was not generated successfully; generate it again');
    const schedule = await this.schedule();
    if (!schedule.sender_mailbox_id) throw conflict('Choose a sender mailbox in the report settings first');
    const recipients = await this.recipients(schedule.id);
    if (!recipients.to.length) throw conflict('Add at least one receiver in the report settings first');

    // Claim the attempt number under a row lock so two sends never share one.
    const attempt = await (async () => {
      const conn = await this.pool.getConnection();
      try {
        await conn.beginTransaction();
        const [l] = await conn.query<RowDataPacket[]>(
          `SELECT delivery_attempts, delivery_status, updated_at < UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE AS stale
           FROM report_history WHERE id = ? FOR UPDATE`,
          [historyId],
        );
        // A send that has been "in progress" for 10 minutes was interrupted (server restart); allow a new one.
        if (l[0]!.delivery_status === 'PENDING' && !Number(l[0]!.stale)) throw conflict('This report is being sent right now');
        const n = Number(l[0]!.delivery_attempts) + 1;
        await conn.query("UPDATE report_history SET delivery_status = 'PENDING', delivery_attempts = ? WHERE id = ?", [n, historyId]);
        await conn.commit();
        return n;
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    })();

    const period = String(h.report_period);
    let senderEmail: string | null = null;
    let error: string | null = null;
    try {
      const mailbox = await loadMailbox(this.pool, Number(schedule.sender_mailbox_id));
      senderEmail = mailbox.email_address;
      const attachments: OutboundAttachment[] = [];
      const pdf = await this.file(h.pdf_storage_key);
      const xlsx = await this.file(h.excel_storage_key);
      if (pdf) attachments.push({ name: fileName(period, 'pdf'), contentType: 'application/pdf', bytes: pdf });
      if (xlsx) attachments.push({ name: fileName(period, 'xlsx'), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: xlsx });
      const total = attachments.reduce((n, a) => n + a.bytes.length, 0);
      if (total > MAX_REPORT_ATTACHMENT_BYTES) {
        throw new HttpError(409, 'TOO_LARGE', `The report files total ${(total / 1024 / 1024).toFixed(1)} MB; Outlook accepts up to 3 MB in one message. Send PDF only, or share the Excel file another way.`);
      }
      await this.graph.sendMail(credentialsOf(mailbox, this.secrets), mailbox.email_address, {
        to: recipients.to, cc: recipients.cc, bcc: recipients.bcc,
        subject: fillTemplate(schedule.subject_template, period),
        text: fillTemplate(schedule.body_template, period),
        attachments,
      });
    } catch (err) {
      error = err instanceof GraphError || err instanceof HttpError ? err.message : 'Sending failed (see server log)';
      if (!(err instanceof GraphError || err instanceof HttpError)) this.logger.error({ err, historyId }, 'Report delivery failed');
    }

    const status = error ? 'FAILED' : 'SENT';
    await this.pool.query(
      `INSERT INTO report_delivery_logs (report_history_id, attempt_no, status, sender_email, recipients, error_message, triggered_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [historyId, attempt, status, senderEmail, JSON.stringify(recipients), error?.slice(0, 2000) ?? null, userId],
    );
    await this.pool.query(
      `UPDATE report_history SET delivery_status = ?, last_delivery_at = UTC_TIMESTAMP(3), sender_email = ?, recipients_snapshot = ?, error_message = ?
       WHERE id = ?`,
      [status, senderEmail, JSON.stringify(recipients), error?.slice(0, 2000) ?? null, historyId],
    );
    if (error) {
      await notify(this.pool, {
        userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'REPORT_FAILED',
        title: `Report not delivered: ${periodLabel(period).label}`, body: error.slice(0, 300), link: `/reports/${historyId}`,
        dedupeKey: `report:${historyId}:delivery-failed:${attempt}`,
      });
    }
    void trigger;
    return status;
  }

  /** Sends a short test message from the sender mailbox to the configured receivers. */
  async testEmail(): Promise<Recipients & { sender: string }> {
    const schedule = await this.schedule();
    if (!schedule.sender_mailbox_id) throw conflict('Choose a sender mailbox first');
    const recipients = await this.recipients(schedule.id);
    if (!recipients.to.length) throw conflict('Add at least one receiver first');
    const mailbox = await loadMailbox(this.pool, Number(schedule.sender_mailbox_id));
    try {
      await this.graph.sendMail(credentialsOf(mailbox, this.secrets), mailbox.email_address, {
        ...recipients,
        subject: 'NexTicket report delivery test',
        text: 'This is a test of the monthly report delivery settings. The monthly report will come from this address.',
      });
    } catch (err) {
      if (err instanceof GraphError) throw new HttpError(502, 'MAILBOX_ERROR', err.message);
      throw err;
    }
    return { ...recipients, sender: mailbox.email_address };
  }

  /**
   * Scheduler pass (every minute):
   *  1. If the schedule is due, generate last month's report once and send it, then move to next month.
   *     A server that was down at the scheduled time catches up when it starts.
   *  2. Retry failed deliveries of scheduled reports (after 15, then 60 minutes; 3 attempts in all).
   */
  async tick(now = new Date()): Promise<{ generated: number | null; retried: number }> {
    let generated: number | null = null;
    const s = await this.schedule().catch(() => null);
    if (s?.is_enabled) {
      if (!s.next_run_at) {
        await this.pool.query('UPDATE report_schedules SET next_run_at = ? WHERE id = ?', [nextOccurrence(s, now), s.id]);
      } else if (new Date(s.next_run_at) <= now) {
        const period = previousMonthOf(new Date(s.next_run_at));
        const id = await this.generate({ period, trigger: 'SCHEDULED', userId: null, dedupeKey: `schedule:${s.id}:${period}`, now });
        if (id) {
          generated = id;
          const [h] = await this.pool.query<RowDataPacket[]>('SELECT generation_status FROM report_history WHERE id = ?', [id]);
          if (h[0]?.generation_status === 'SUCCESS') await this.deliver(id, 'SCHEDULED', null).catch((err) => this.markUndeliverable(id, err));
        }
        await this.pool.query('UPDATE report_schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?', [now, nextOccurrence(s, now), s.id]);
      }
    }

    let retried = 0;
    const [failed] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, delivery_attempts, last_delivery_at FROM report_history
       WHERE trigger_type IN ('SCHEDULED','RETRY') AND generation_status = 'SUCCESS' AND delivery_status = 'FAILED' AND delivery_attempts < ?`,
      [MAX_AUTO_ATTEMPTS],
    );
    for (const f of failed) {
      const wait = RETRY_AFTER_MINUTES[Math.min(Number(f.delivery_attempts) - 1, RETRY_AFTER_MINUTES.length - 1)]!;
      if (f.last_delivery_at && new Date(f.last_delivery_at).getTime() + wait * 60_000 > now.getTime()) continue;
      await this.deliver(Number(f.id), 'RETRY', null).catch((err) => this.logger.error({ err, historyId: f.id }, 'Report retry could not start'));
      retried++;
    }
    return { generated, retried };
  }

  /** A scheduled report that couldn't even be attempted (no sender or receivers) is marked failed. */
  private async markUndeliverable(historyId: number, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : 'Delivery could not start';
    await this.pool.query(
      "UPDATE report_history SET delivery_status = 'FAILED', delivery_attempts = ?, error_message = ? WHERE id = ?",
      [MAX_AUTO_ATTEMPTS, message.slice(0, 2000), historyId],
    );
    await notify(this.pool, {
      userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'REPORT_FAILED', title: 'Report not delivered', body: message.slice(0, 300),
      link: `/reports/${historyId}`, dedupeKey: `report:${historyId}:undeliverable`,
    });
  }
}
