import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DeliveryStatus, parseAddresses, reportMonths } from './ReportsPage';

describe('reports page helpers', () => {
  it('offers the current month and the eleven before it, by the IST calendar', () => {
    // 31 Dec 20:00 UTC is already 1 January in India.
    const months = reportMonths(new Date('2026-12-31T20:00:00Z'));
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({ value: '2027-01', label: 'January 2027 (so far)' });
    expect(months[1]).toEqual({ value: '2026-12', label: 'December 2026' });
    expect(months[11]!.value).toBe('2026-02');
  });
  it('reads addresses separated by commas, semicolons, spaces or new lines', () => {
    expect(parseAddresses(' a@x.in, b@x.in;c@x.in\nd@x.in  ')).toEqual(['a@x.in', 'b@x.in', 'c@x.in', 'd@x.in']);
    expect(parseAddresses('  ')).toEqual([]);
  });
  it('delivery status is spelled out, not shown by colour alone', () => {
    render(<><DeliveryStatus status="SENT" /><DeliveryStatus status="FAILED" /><DeliveryStatus status="NOT_REQUESTED" /></>);
    for (const label of ['Sent', 'Failed', 'Not sent']) expect(screen.getByText(label)).toBeTruthy();
  });
});
