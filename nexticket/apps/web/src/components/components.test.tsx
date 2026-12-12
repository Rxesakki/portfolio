import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DEFAULT_ROLE_PERMISSIONS, TICKET_STATUSES } from '@nexticket/shared';
import { PriorityBadge, StatusBadge } from './badges';
import { visibleNav } from './layout';
import { formatDateTime, formatMinutes, formatDay } from '../lib/format';

describe('navigation follows permissions', () => {
  const labels = (role: keyof typeof DEFAULT_ROLE_PERMISSIONS) => visibleNav(DEFAULT_ROLE_PERMISSIONS[role]).map((n) => n.label);
  it('shows each role only what it may use', () => {
    expect(labels('SUPER_ADMIN')).toEqual(['Dashboard', 'Tickets', 'Analytics']);
    expect(labels('IT_ENGINEER')).toEqual(['Dashboard', 'Tickets', 'Analytics']);
    expect(labels('NORMAL_USER')).toEqual(['Dashboard', 'Tickets']);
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
  });
});
