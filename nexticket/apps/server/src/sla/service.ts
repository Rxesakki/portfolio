import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { TicketStatus } from '@nexticket/shared';
import { notify, staffIds } from '../notifications/service.js';
import type { SettingsService } from '../services/settings.js';
import { calendarFromRows, type BusinessCalendar } from './calendar.js';
import { computeSla, type SlaResult } from './compute.js';

const CALENDAR_TTL_MS = 60_000;
const istFmt = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

interface PolicyRow extends RowDataPacket {
  id: number;
  calendar_id: number;
  first_response_minutes: number;
  resolution_minutes: number;
  warning_threshold_pct: number;
}

export interface SlaEvents {
  computed: number;
  approaching: number;
  breached: number;
}

/**
 * Keeps ticket_sla current (Module 12). Targets come from the policy for the ticket's priority
 * and are fixed on the ticket: set when it is first computed and reset only when the priority
 * changes, so later policy edits never rewrite past results. Calendar and holiday changes do
 * apply to open tickets (callers mark them for recomputation).
 */
export class SlaService {
  private readonly calendars = new Map<number, { cal: BusinessCalendar; at: number }>();

  constructor(
    private readonly pool: Pool,
    private readonly settings: SettingsService,
    private readonly logger: Logger,
  ) {}

  invalidateCalendars(): void {
    this.calendars.clear();
  }

  async calendar(id: number): Promise<BusinessCalendar> {
    const hit = this.calendars.get(id);
    if (hit && Date.now() - hit.at < CALENDAR_TTL_MS) return hit.cal;
    const [[c], [hours], [holidays]] = await Promise.all([
      this.pool.query<RowDataPacket[]>('SELECT timezone FROM business_calendars WHERE id = ?', [id]),
      this.pool.query<RowDataPacket[]>("SELECT day_of_week, TIME_FORMAT(start_time, '%H:%i:%s') AS start_time, TIME_FORMAT(end_time, '%H:%i:%s') AS end_time FROM business_hours WHERE calendar_id = ?", [id]),
      this.pool.query<RowDataPacket[]>("SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d FROM holidays WHERE calendar_id = ?", [id]),
    ]);
    const cal = calendarFromRows(String(c[0]?.timezone ?? 'Asia/Kolkata'), hours as never, holidays.map((h) => String(h.d)));
    this.calendars.set(id, { cal, at: Date.now() });
    return cal;
  }

  /** Marks open tickets for recomputation (after a calendar, holiday or pause-setting change). */
  async markOpenTicketsStale(): Promise<void> {
    await this.pool.query(
      "UPDATE ticket_sla s JOIN tickets t ON t.id = s.ticket_id SET s.computed_at = NULL WHERE t.status <> 'COMPLETED'",
    );
  }

  /** Recomputes one ticket and stores the result. Returns null when its priority has no active policy. */
  async computeTicket(ticketId: number, now = new Date()): Promise<SlaResult | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT t.id, t.status, t.priority_id, t.created_at, t.first_response_at,
              s.ticket_id AS has_sla, s.policy_id, s.first_response_target_minutes, s.resolution_target_minutes,
              p.id AS current_policy_id, p.calendar_id, p.first_response_minutes, p.resolution_minutes, p.is_active
       FROM tickets t
       LEFT JOIN ticket_sla s ON s.ticket_id = t.id
       LEFT JOIN sla_policies p ON p.priority_id = t.priority_id
       WHERE t.id = ?`,
      [ticketId],
    );
    const t = rows[0];
    if (!t) return null;

    // Fix the targets on first computation and whenever the priority (hence policy) changes.
    let policyId = t.policy_id == null ? null : Number(t.policy_id);
    let frTarget = t.first_response_target_minutes == null ? null : Number(t.first_response_target_minutes);
    let resTarget = t.resolution_target_minutes == null ? null : Number(t.resolution_target_minutes);
    const currentPolicy = t.current_policy_id != null && t.is_active ? Number(t.current_policy_id) : null;
    if (!t.has_sla || policyId !== currentPolicy || frTarget == null) {
      policyId = currentPolicy;
      frTarget = currentPolicy ? Number(t.first_response_minutes) : null;
      resTarget = currentPolicy ? Number(t.resolution_minutes) : null;
    }

    if (policyId == null || frTarget == null || resTarget == null) {
      await this.pool.query(
        `INSERT INTO ticket_sla (ticket_id, policy_id, first_response_target_minutes, resolution_target_minutes, first_response_due_at,
                                 resolution_due_at, first_response_breached, resolution_breached, computed_at)
         VALUES (?, NULL, NULL, NULL, NULL, NULL, 0, 0, UTC_TIMESTAMP(3)) AS v
         ON DUPLICATE KEY UPDATE policy_id = NULL, first_response_target_minutes = NULL, resolution_target_minutes = NULL,
           first_response_due_at = NULL, resolution_due_at = NULL, first_response_breached = 0, resolution_breached = 0, computed_at = v.computed_at`,
        [ticketId],
      );
      return null;
    }

    const [changes] = await this.pool.query<RowDataPacket[]>(
      "SELECT new_value, created_at FROM ticket_history WHERE ticket_id = ? AND field_name = 'status' ORDER BY created_at, id",
      [ticketId],
    );
    const [policy] = await this.pool.query<PolicyRow[]>('SELECT * FROM sla_policies WHERE id = ?', [policyId]);
    const cal = await this.calendar(Number(policy[0]?.calendar_id ?? t.calendar_id));
    const r = computeSla(cal, {
      createdAt: new Date(t.created_at),
      firstResponseAt: t.first_response_at ? new Date(t.first_response_at) : null,
      changes: changes.map((c) => ({ at: new Date(c.created_at), to: c.new_value as TicketStatus })),
      firstResponseTargetMinutes: frTarget,
      resolutionTargetMinutes: resTarget,
      pauseWhileWaiting: await this.settings.get<boolean>('sla.pause_while_waiting', true),
      now,
    });

    // computed_at uses the database clock: it is compared with tickets.updated_at (also database
    // time). Mixing in the app server's clock would make tickets look stale forever under clock skew.
    await this.pool.query(
      `INSERT INTO ticket_sla (ticket_id, policy_id, first_response_target_minutes, resolution_target_minutes, first_response_due_at,
          resolution_due_at, first_response_breached, resolution_breached, first_response_business_minutes,
          resolution_business_minutes, is_paused, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3)) AS v
       ON DUPLICATE KEY UPDATE
         -- New targets (priority changed) may alert again. Assigned before policy_id on purpose:
         -- MySQL applies these left to right, so policy_id here is still the old one.
         approaching_notified_at = IF(ticket_sla.policy_id <=> v.policy_id, ticket_sla.approaching_notified_at, NULL),
         breach_notified_at = IF(ticket_sla.policy_id <=> v.policy_id, ticket_sla.breach_notified_at, NULL),
         policy_id = v.policy_id, first_response_target_minutes = v.first_response_target_minutes,
         resolution_target_minutes = v.resolution_target_minutes, first_response_due_at = v.first_response_due_at,
         resolution_due_at = v.resolution_due_at,
         first_response_breached = v.first_response_breached, resolution_breached = v.resolution_breached,
         first_response_business_minutes = v.first_response_business_minutes,
         resolution_business_minutes = v.resolution_business_minutes, is_paused = v.is_paused, computed_at = v.computed_at`,
      [
        ticketId, policyId, frTarget, resTarget, r.firstResponseDueAt, r.resolutionDueAt,
        r.firstResponseBreached ? 1 : 0, r.resolutionBreached ? 1 : 0, r.firstResponseBusinessMinutes,
        r.resolutionBusinessMinutes, r.paused ? 1 : 0,
      ],
    );
    return r;
  }

  /**
   * Worker pass: recompute open tickets and any ticket changed since it was last computed,
   * then raise "approaching" and "breached" notifications once per ticket.
   */
  async refresh(now = new Date(), limit = 1000): Promise<SlaEvents> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT t.id FROM tickets t LEFT JOIN ticket_sla s ON s.ticket_id = t.id
       WHERE t.status <> 'COMPLETED' OR s.ticket_id IS NULL OR s.computed_at IS NULL OR s.computed_at < t.updated_at
       ORDER BY s.computed_at IS NOT NULL, s.computed_at, t.id LIMIT ?`,
      [limit],
    );
    const events: SlaEvents = { computed: 0, approaching: 0, breached: 0 };
    for (const r of rows) {
      try {
        const result = await this.computeTicket(Number(r.id), now);
        events.computed++;
        if (result) {
          const sent = await this.alert(Number(r.id), result);
          events.approaching += sent.approaching;
          events.breached += sent.breached;
        }
      } catch (err) {
        this.logger.error({ err, ticketId: r.id }, 'SLA computation failed');
      }
    }
    return events;
  }

  private async alert(ticketId: number, r: SlaResult): Promise<{ approaching: number; breached: number }> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT t.ticket_number, t.title, t.status, t.assigned_to, t.first_response_at,
              s.first_response_breached, s.resolution_breached, s.approaching_notified_at, s.breach_notified_at,
              p.warning_threshold_pct
       FROM tickets t JOIN ticket_sla s ON s.ticket_id = t.id LEFT JOIN sla_policies p ON p.id = s.policy_id WHERE t.id = ?`,
      [ticketId],
    );
    const t = rows[0];
    const out = { approaching: 0, breached: 0 };
    if (!t || t.status === 'COMPLETED') return out;
    const link = `/tickets/${t.ticket_number}`;
    const owners = t.assigned_to ? [Number(t.assigned_to)] : await staffIds(this.pool);

    const breached = !!t.first_response_breached || !!t.resolution_breached;
    if (breached && !t.breach_notified_at) {
      const which = t.resolution_breached ? 'Resolution' : 'First response';
      const admins = await staffIds(this.pool, ['SUPER_ADMIN']);
      await notify(this.pool, {
        userIds: [...owners, ...admins], type: 'SLA_BREACHED', ticketId, link,
        title: `SLA breached: ${t.ticket_number}`, body: `${which} target missed · ${t.title}`, dedupeKey: `sla-breached:${ticketId}`,
      });
      await this.pool.query('UPDATE ticket_sla SET breach_notified_at = UTC_TIMESTAMP(3) WHERE ticket_id = ?', [ticketId]);
      out.breached = 1;
      return out;
    }
    const warn = Number(t.warning_threshold_pct ?? 80);
    const frClose = !t.first_response_at && r.firstResponseElapsedPct >= warn;
    const resClose = !r.paused && r.resolutionElapsedPct >= warn;
    if (!breached && !t.approaching_notified_at && (frClose || resClose)) {
      const due = frClose ? r.firstResponseDueAt : r.resolutionDueAt;
      await notify(this.pool, {
        userIds: owners, type: 'SLA_APPROACHING', ticketId, link,
        title: `SLA due soon: ${t.ticket_number}`,
        body: `${frClose ? 'First response' : 'Resolution'} due ${due ? istFmt.format(due) : 'soon'} IST · ${t.title}`,
        dedupeKey: `sla-approaching:${ticketId}`,
      });
      await this.pool.query('UPDATE ticket_sla SET approaching_notified_at = UTC_TIMESTAMP(3) WHERE ticket_id = ?', [ticketId]);
      out.approaching = 1;
    }
    return out;
  }
}
