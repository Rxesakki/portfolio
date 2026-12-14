import type { Pool, RowDataPacket } from 'mysql2/promise';
import { notify, staffIds } from '../notifications/service.js';
import type { SettingsService } from '../services/settings.js';
import type { HealthReport, HealthStatus } from './health.js';

const LEVEL: Record<HealthStatus, number> = { HEALTHY: 0, WARNING: 1, FAILED: 2 };

/**
 * Periodic housekeeping (every 5 minutes):
 *  - deletes stored application logs older than the retention period;
 *  - tells Super Admins when a System Health check becomes Failed (once per failure: the
 *    last status of each check is kept in worker_cursors).
 */
export class Maintenance {
  constructor(
    private readonly pool: Pool,
    private readonly settings: SettingsService,
    private readonly health: () => Promise<HealthReport>,
  ) {}

  async run(): Promise<{ logsDeleted: number; alerted: string[] }> {
    const days = await this.settings.getNumber('system.log_retention_days', 30);
    let logsDeleted = 0;
    // Batches keep each delete short.
    for (;;) {
      const [r] = await this.pool.query<RowDataPacket[] & { affectedRows?: number }>(
        'DELETE FROM system_logs WHERE logged_at < UTC_TIMESTAMP(3) - INTERVAL ? DAY LIMIT 5000',
        [days],
      );
      const n = Number((r as unknown as { affectedRows: number }).affectedRows ?? 0);
      logsDeleted += n;
      if (n < 5000) break;
    }
    return { logsDeleted, alerted: await this.alerts() };
  }

  async alerts(): Promise<string[]> {
    const report = await this.health();
    const [prev] = await this.pool.query<RowDataPacket[]>("SELECT name, position FROM worker_cursors WHERE name LIKE 'health:%'");
    const before = new Map(prev.map((p) => [String(p.name).slice(7), Number(p.position)]));
    const alerted: string[] = [];
    for (const c of report.checks) {
      const now = LEVEL[c.status];
      const was = before.get(c.key) ?? 0;
      if (now === was && before.has(c.key)) continue;
      await this.pool.query(
        'INSERT INTO worker_cursors (name, position) VALUES (?, ?) ON DUPLICATE KEY UPDATE position = VALUES(position)',
        [`health:${c.key}`, now],
      );
      if (now === LEVEL.FAILED && was < LEVEL.FAILED) {
        alerted.push(c.key);
        await notify(this.pool, {
          userIds: await staffIds(this.pool, ['SUPER_ADMIN']),
          type: 'SYSTEM_ALERT',
          title: `${c.label}: failed`,
          body: c.summary.slice(0, 300),
          link: '/system',
          dedupeKey: `health:${c.key}:${report.checkedAt.getTime()}`,
        });
      }
    }
    return alerted;
  }
}
