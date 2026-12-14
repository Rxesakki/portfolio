import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { HealthBadge, restoreCommand } from './SystemPages';
import { formatBytes } from '../lib/format';

describe('system pages', () => {
  it('health states are spelled out, not shown by colour alone', () => {
    render(<><HealthBadge status="HEALTHY" /><HealthBadge status="WARNING" /><HealthBadge status="FAILED" /></>);
    for (const label of ['Healthy', 'Warning', 'Failed']) expect(screen.getByText(label)).toBeTruthy();
  });
  it('the restore command names the backup and the database to confirm', () => {
    expect(restoreCommand(42, 'nexticket')).toBe('npm run backup:prod -- restore 42 --confirm nexticket');
  });
  it('sizes reach gigabytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(5 * 1024 ** 2)).toBe('5.0 MB');
    expect(formatBytes(3.5 * 1024 ** 3)).toBe('3.5 GB');
  });
});
