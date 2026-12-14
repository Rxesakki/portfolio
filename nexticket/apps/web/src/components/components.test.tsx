import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DEFAULT_ROLE_PERMISSIONS, TICKET_STATUSES } from '@nexticket/shared';
import { PriorityBadge, StatusBadge } from './badges';
import { firstResponseState, resolutionState } from './sla';
import { visibleNav } from './layout';
import { formatBusinessMinutes, formatDateTime, formatMinutes, formatDay } from '../lib/format';

describe('navigation follows permissions', () => {
  const labels = (role: keyof typeof DEFAULT_ROLE_PERMISSIONS) => visibleNav(DEFAULT_ROLE_PERMISSIONS[role]).map((n) => n.label);
  it('shows each role only what it may use', () => {
    expect(labels('SUPER_ADMIN')).toEqual(['Dashboard', 'Tickets', 'Analytics', 'Reports', 'Notifications', 'Settings', 'System']);
    expect(labels('IT_ENGINEER')).toEqual(['Dashboard', 'Tickets', 'Analytics', 'Notifications']);
    expect(labels('NORMAL_USER')).toEqual(['Dashboard', 'Tickets', 'Notifications']);
    expect(visibleNav([]).map((n) => n.label)).toEqual(['Dashboard']);
  });
});

describe('badges never rely on colour alone', () => {
  it('every status shows its name', () => {
    for (const s of TICKET_STATUSES) render(<StatusBadge status={s} />);
    for (const label of ['Open', 'In Progress', 'Waiting', 'Completed', 'Reopened']) expect(screen.getByText(label)).toBeTruthy();
  });
  it('priority shows its name', () => {
    render(<PriorityBadge code="CRITICAL" name="Critical" />);
    expect(screen.getByText('Critical')).toBeTruthy();
  });
});

describe('formatting', () => {
  it('shows times in IST', () => {
    expect(formatDateTime('2026-12-12T20:00:00Z')).toMatch(/13 Dec 2026, 01:30/);
    expect(formatDay('2026-11-02')).toBe('02 Nov');
  });
  it('formats durations', () => {
    expect(formatMinutes(null)).toBe('—');
    expect(formatMinutes(45)).toBe('45m');
    expect(formatMinutes(95)).toBe('1h 35m');
    expect(formatMinutes(120)).toBe('2h');
    expect(formatMinutes(3000)).toBe('2d 2h');
    // Business time never becomes "days": 1440 business minutes is 24 working hours.
    expect(formatBusinessMinutes(1440)).toBe('24h');
    expect(formatBusinessMinutes(90)).toBe('1h 30m');
    expect(formatBusinessMinutes(45)).toBe('45m');
  });
});


describe('SLA states', () => {
  const now = Date.parse('2026-12-14T06:00:00Z');
  const sla = (over: object = {}) => ({
    firstResponse: { dueAt: '2026-12-14T06:30:00Z', targetMinutes: 60, breached: false, met: false, businessMinutes: null },
    resolution: { dueAt: '2026-12-14T12:00:00Z', targetMinutes: 480, breached: false, paused: false, businessMinutes: 30 },
    ...over,
  });
  it('describes due, met, missed and paused in words', () => {
    expect(firstResponseState(sla(), now)).toMatchObject({ label: 'Due in 30m', tone: 'warn' });
    expect(resolutionState(sla(), false, now)).toMatchObject({ label: 'Due in 6h', tone: 'muted' });
    expect(firstResponseState(sla({ firstResponse: { dueAt: null, targetMinutes: 60, breached: false, met: true, businessMinutes: 20 } }), now).label).toBe('Met');
    expect(resolutionState(sla({ resolution: { dueAt: '2026-12-14T04:00:00Z', targetMinutes: 480, breached: true, paused: false, businessMinutes: 500 } }), false, now))
      .toMatchObject({ label: 'Overdue 2h ago', tone: 'bad' });
    expect(resolutionState(sla({ resolution: { dueAt: null, targetMinutes: 480, breached: false, paused: true, businessMinutes: 30 } }), false, now).label).toBe('Paused');
    expect(resolutionState(sla(), true, now).label).toBe('Met');
  });
});
