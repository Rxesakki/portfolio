import type { TicketStatus } from '@nexticket/shared';
import { addBusinessMinutes, businessMinutesBetween, type BusinessCalendar } from './calendar.js';

/**
 * SLA of one ticket as a pure function of its timeline (Module 12).
 *
 * First response: the clock runs in business minutes from creation until the first response
 * (first time support starts, parks or completes the ticket, or sends a reply). It never pauses.
 *
 * Resolution: the clock runs in business minutes from creation, but stops while the ticket is
 * COMPLETED (until it is reopened) and, when enabled, while it is WAITING_FOR_RESPONSE on the
 * requester. While paused, the due time shown is projected from now.
 *
 * Breach is strict: finishing exactly on the target is on time.
 */

export interface StatusChange {
  at: Date;
  to: TicketStatus;
}

export interface SlaInput {
  createdAt: Date;
  firstResponseAt: Date | null;
  /** Status changes in time order (from ticket history). */
  changes: StatusChange[];
  firstResponseTargetMinutes: number;
  resolutionTargetMinutes: number;
  pauseWhileWaiting: boolean;
  now: Date;
}

export interface SlaResult {
  firstResponseDueAt: Date | null;
  firstResponseBreached: boolean;
  /** Business minutes to the first response; null until there is one. */
  firstResponseBusinessMinutes: number | null;
  firstResponseElapsedPct: number;
  resolutionDueAt: Date | null;
  resolutionBreached: boolean;
  /** Business minutes the resolution clock has run (final once completed). */
  resolutionBusinessMinutes: number;
  resolutionElapsedPct: number;
  paused: boolean;
}

interface Segment {
  from: Date;
  to: Date | null; // null = still running
}

/** Periods during which the resolution clock runs. */
export function activeSegments(createdAt: Date, changes: StatusChange[], pauseWhileWaiting: boolean): Segment[] {
  const stops = (s: TicketStatus) => s === 'COMPLETED' || (pauseWhileWaiting && s === 'WAITING_FOR_RESPONSE');
  const segments: Segment[] = [];
  let runningSince: Date | null = createdAt;
  for (const c of changes) {
    if (c.at < createdAt) continue;
    if (stops(c.to)) {
      if (runningSince) segments.push({ from: runningSince, to: c.at });
      runningSince = null;
    } else if (!runningSince) {
      runningSince = c.at;
    }
  }
  if (runningSince) segments.push({ from: runningSince, to: null });
  return segments;
}

const round = (n: number) => Math.round(n);

export function computeSla(cal: BusinessCalendar, i: SlaInput): SlaResult {
  // First response.
  const frDue = addBusinessMinutes(cal, i.createdAt, i.firstResponseTargetMinutes);
  const frEnd = i.firstResponseAt ?? i.now;
  const frElapsed = businessMinutesBetween(cal, i.createdAt, frEnd);
  const frBreached = frDue !== null && frEnd.getTime() > frDue.getTime();

  // Resolution over the running periods.
  const segments = activeSegments(i.createdAt, i.changes, i.pauseWhileWaiting);
  const target = i.resolutionTargetMinutes;
  let used = 0;
  let due: Date | null = null;
  for (const seg of segments) {
    const end = seg.to ?? i.now;
    const len = businessMinutesBetween(cal, seg.from, end);
    if (due === null && used + len >= target) due = addBusinessMinutes(cal, seg.from, target - used);
    used += len;
  }
  const running = segments.length > 0 && segments[segments.length - 1]!.to === null;
  if (due === null) {
    // Target not reached yet: project the rest from where the clock is (or would resume, now).
    const from = running ? segments[segments.length - 1]!.from : i.now;
    const already = running ? used - businessMinutesBetween(cal, segments[segments.length - 1]!.from, i.now) : used;
    due = addBusinessMinutes(cal, from, target - already);
  }

  return {
    firstResponseDueAt: frDue,
    firstResponseBreached: frBreached,
    firstResponseBusinessMinutes: i.firstResponseAt ? round(frElapsed) : null,
    firstResponseElapsedPct: i.firstResponseTargetMinutes > 0 ? (frElapsed / i.firstResponseTargetMinutes) * 100 : 0,
    resolutionDueAt: due,
    resolutionBreached: used > target + 1e-9,
    resolutionBusinessMinutes: round(used),
    resolutionElapsedPct: target > 0 ? (used / target) * 100 : 0,
    paused: !running,
  };
}
