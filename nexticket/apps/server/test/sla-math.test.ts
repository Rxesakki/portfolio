import { describe, expect, it } from 'vitest';
import { addBusinessMinutes, businessMinutesBetween, calendarFromRows, zonedInstant } from '../src/sla/calendar.js';
import { activeSegments, computeSla } from '../src/sla/compute.js';

// Mon–Fri 09:00–18:00 IST (the seeded default), plus a holiday on Thu 2026-12-24.
const ist = calendarFromRows(
  'Asia/Kolkata',
  [1, 2, 3, 4, 5].map((d) => ({ day_of_week: d, start_time: '09:00:00', end_time: '18:00:00' })),
  ['2026-12-24'],
);
const at = (local: string) => zonedInstant(local.slice(0, 10), Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16)), 'Asia/Kolkata');
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe('business calendar', () => {
  it('converts IST wall-clock time to UTC', () => {
    expect(iso(at('2026-12-14 09:00'))).toBe('2026-12-14T03:30:00.000Z');
  });

  it('adds business minutes within a day, across nights, weekends and holidays', () => {
    expect(iso(addBusinessMinutes(ist, at('2026-12-14 10:00'), 60))).toBe(iso(at('2026-12-14 11:00')));
    // Mon 17:30 + 60 min -> 30 min Monday, 30 min Tuesday morning.
    expect(iso(addBusinessMinutes(ist, at('2026-12-14 17:30'), 60))).toBe(iso(at('2026-12-15 09:30')));
    // Fri 17:00 + 120 min -> Mon 10:00 (weekend skipped).
    expect(iso(addBusinessMinutes(ist, at('2026-12-18 17:00'), 120))).toBe(iso(at('2026-12-21 10:00')));
    // Wed 17:00 + 120 -> Thu is a holiday -> Fri 10:00.
    expect(iso(addBusinessMinutes(ist, at('2026-12-23 17:00'), 120))).toBe(iso(at('2026-12-25 10:00')));
    // Created on Saturday night: the clock starts Monday 09:00.
    expect(iso(addBusinessMinutes(ist, at('2026-12-19 23:00'), 60))).toBe(iso(at('2026-12-21 10:00')));
    // Zero minutes = first working moment.
    expect(iso(addBusinessMinutes(ist, at('2026-12-19 23:00'), 0))).toBe(iso(at('2026-12-21 09:00')));
  });

  it('counts business minutes between two instants', () => {
    expect(businessMinutesBetween(ist, at('2026-12-18 17:00'), at('2026-12-21 10:00'))).toBe(120);
    expect(businessMinutesBetween(ist, at('2026-12-21 10:00'), at('2026-12-18 17:00'))).toBe(0);
    expect(businessMinutesBetween(ist, at('2026-12-14 00:00'), at('2026-12-21 00:00'))).toBe(5 * 540);
    expect(businessMinutesBetween(ist, at('2026-12-21 00:00'), at('2026-12-28 00:00'))).toBe(4 * 540); // holiday week
  });

  it('handles split windows (lunch break) and daylight-saving zones', () => {
    const lunch = calendarFromRows('Asia/Kolkata', [
      { day_of_week: 1, start_time: '09:00:00', end_time: '13:00:00' },
      { day_of_week: 1, start_time: '14:00:00', end_time: '18:00:00' },
    ], []);
    expect(iso(addBusinessMinutes(lunch, at('2026-12-14 12:30'), 60))).toBe(iso(at('2026-12-14 14:30')));
    // London moves to BST on 29 Mar 2026: Monday 30 Mar 09:00 local is 08:00 UTC.
    const london = calendarFromRows('Europe/London', [{ day_of_week: 1, start_time: '09:00:00', end_time: '17:00:00' }], []);
    expect(iso(addBusinessMinutes(london, new Date('2026-03-27T12:00:00Z'), 30))).toBe('2026-03-30T08:30:00.000Z');
    expect(iso(addBusinessMinutes(london, new Date('2026-03-20T12:00:00Z'), 30))).toBe('2026-03-23T09:30:00.000Z');
  });

  it('a calendar with no working time gives no due date instead of looping', () => {
    const none = calendarFromRows('Asia/Kolkata', [], []);
    expect(addBusinessMinutes(none, at('2026-12-14 10:00'), 60)).toBeNull();
  });
});

describe('SLA for one ticket', () => {
  const base = { firstResponseTargetMinutes: 60, resolutionTargetMinutes: 480, pauseWhileWaiting: true };
  const created = at('2026-12-14 10:00');

  it('open ticket within target', () => {
    const r = computeSla(ist, { ...base, createdAt: created, firstResponseAt: null, changes: [], now: at('2026-12-14 10:30') });
    expect(iso(r.firstResponseDueAt)).toBe(iso(at('2026-12-14 11:00')));
    expect(r.firstResponseBreached).toBe(false);
    expect(r.firstResponseElapsedPct).toBe(50);
    expect(iso(r.resolutionDueAt)).toBe(iso(at('2026-12-14 18:00')));
    expect(r).toMatchObject({ resolutionBreached: false, resolutionBusinessMinutes: 30, paused: false });
  });

  it('first response late, resolution on time; finishing exactly on target is not a breach', () => {
    const r = computeSla(ist, {
      ...base, createdAt: created, firstResponseAt: at('2026-12-14 11:30'),
      changes: [{ at: at('2026-12-14 11:30'), to: 'IN_PROGRESS' }, { at: at('2026-12-14 18:00'), to: 'COMPLETED' }],
      now: at('2026-12-15 12:00'),
    });
    expect(r).toMatchObject({ firstResponseBreached: true, firstResponseBusinessMinutes: 90, resolutionBreached: false, resolutionBusinessMinutes: 480, paused: true });
  });

  it('waiting on the requester pauses the resolution clock (and only when enabled)', () => {
    const changes = [
      { at: at('2026-12-14 11:00'), to: 'WAITING_FOR_RESPONSE' as const },
      { at: at('2026-12-15 11:00'), to: 'IN_PROGRESS' as const }, // paused for a full business day
    ];
    const paused = computeSla(ist, { ...base, createdAt: created, firstResponseAt: at('2026-12-14 11:00'), changes, now: at('2026-12-15 12:00') });
    expect(paused.resolutionBusinessMinutes).toBe(120); // 10-11 Mon, 11-12 Tue
    expect(iso(paused.resolutionDueAt)).toBe(iso(at('2026-12-15 18:00'))); // 60 used Mon + 420 from Tue 11:00
    const notPaused = computeSla(ist, { ...base, pauseWhileWaiting: false, createdAt: created, firstResponseAt: at('2026-12-14 11:00'), changes, now: at('2026-12-15 12:00') });
    expect(notPaused.resolutionBusinessMinutes).toBe(660);
    expect(notPaused.resolutionBreached).toBe(true);
  });

  it('while paused the due time is projected from now', () => {
    const r = computeSla(ist, {
      ...base, createdAt: created, firstResponseAt: at('2026-12-14 11:00'),
      changes: [{ at: at('2026-12-14 12:00'), to: 'WAITING_FOR_RESPONSE' }], now: at('2026-12-16 10:00'),
    });
    expect(r).toMatchObject({ paused: true, resolutionBusinessMinutes: 120, resolutionBreached: false });
    expect(iso(r.resolutionDueAt)).toBe(iso(at('2026-12-16 16:00'))); // 360 minutes left from now
  });

  it('a completed then reopened ticket resumes from where it stopped and can breach', () => {
    const r = computeSla(ist, {
      ...base, createdAt: created, firstResponseAt: at('2026-12-14 10:10'),
      changes: [
        { at: at('2026-12-14 16:00'), to: 'COMPLETED' }, // 360 used
        { at: at('2026-12-21 09:00'), to: 'REOPENED' }, // a week later
      ],
      now: at('2026-12-21 12:00'), // +180 -> 540 > 480
    });
    expect(r).toMatchObject({ resolutionBusinessMinutes: 540, resolutionBreached: true, paused: false });
    expect(iso(r.resolutionDueAt)).toBe(iso(at('2026-12-21 11:00')));
  });

  it('builds running periods from status history', () => {
    const segs = activeSegments(created, [
      { at: at('2026-12-14 11:00'), to: 'WAITING_FOR_RESPONSE' },
      { at: at('2026-12-14 12:00'), to: 'WAITING_FOR_RESPONSE' },
      { at: at('2026-12-14 13:00'), to: 'IN_PROGRESS' },
      { at: at('2026-12-14 14:00'), to: 'IN_PROGRESS' },
    ], true);
    expect(segs.map((s) => [iso(s.from), iso(s.to)])).toEqual([
      [iso(created), iso(at('2026-12-14 11:00'))],
      [iso(at('2026-12-14 13:00')), null],
    ]);
  });
});
