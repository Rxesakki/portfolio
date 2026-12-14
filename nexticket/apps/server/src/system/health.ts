import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { BackupSettings } from '../backup/service.js';
import { migrationStatusVia } from '../db/migrator.js';

/**
 * System Health (Module 21). Each check reports Healthy, Warning or Failed with a one-line
 * summary and, where useful, one item per part (worker, mailbox, disk). The evaluation rules
 * are plain functions so the thresholds are tested on their own.
 */

export type HealthStatus = 'HEALTHY' | 'WARNING' | 'FAILED';
export interface HealthItem { label: string; status: HealthStatus; detail: string; at?: Date | null }
export interface HealthCheck { key: string; label: string; status: HealthStatus; summary: string; items?: HealthItem[]; details?: Record<string, unknown> }
export interface HealthReport { status: HealthStatus; checkedAt: Date; checks: HealthCheck[] }

const RANK: Record<HealthStatus, number> = { HEALTHY: 0, WARNING: 1, FAILED: 2 };
export const worst = (s: HealthStatus[]): HealthStatus => s.reduce<HealthStatus>((a, b) => (RANK[b] > RANK[a] ? b : a), 'HEALTHY');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** Background workers and how often each is expected to run (seconds). */
export const EXPECTED_WORKERS: { name: string; label: string; interval: number }[] = [
  { name: 'email-sync', label: 'Email sync scheduler', interval: 15 },
  { name: 'notifications', label: 'Notifications', interval: 10 },
  { name: 'sla', label: 'SLA', interval: 60 },
  { name: 'reports', label: 'Report scheduler', interval: 60 },
  { name: 'backups', label: 'Backups', interval: 60 },
  { name: 'maintenance', label: 'Maintenance', interval: 300 },
  { name: 'malware-scan', label: 'Malware scanning', interval: 30 },
];

export interface Heartbeat {
  last_finished_at: Date | null;
  last_success_at: Date | null;
  last_error: string | null;
  consecutive_failures: number;
  interval_seconds: number;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

export function workerStatus(hb: Heartbeat | null, intervalSeconds: number, now: Date): { status: HealthStatus; detail: string } {
  if (!hb?.last_finished_at) return { status: 'FAILED', detail: 'Has not run. Is the server started with WORKERS_ENABLED=true?' };
  const age = now.getTime() - new Date(hb.last_finished_at).getTime();
  const late = Math.max(intervalSeconds * 3, 120) * 1000;
  const stopped = Math.max(intervalSeconds * 10, 900) * 1000;
  if (age > stopped) return { status: 'FAILED', detail: `Stopped: last ran ${ago(age)}` };
  if (hb.consecutive_failures >= 3) return { status: 'FAILED', detail: `Failing (${hb.consecutive_failures} runs in a row): ${hb.last_error ?? ''}`.trim() };
  if (hb.last_error) return { status: 'WARNING', detail: `Last run failed: ${hb.last_error}` };
  if (age > late) return { status: 'WARNING', detail: `Late: last ran ${ago(age)}` };
  return { status: 'HEALTHY', detail: `Ran ${ago(age)}` };
}

export function diskStatus(freeBytes: number, totalBytes: number): HealthStatus {
  const pct = totalBytes > 0 ? freeBytes / totalBytes : 0;
  if (pct < 0.05 || freeBytes < 512 * MiB) return 'FAILED';
  if (pct < 0.1 || freeBytes < 2 * GiB) return 'WARNING';
  return 'HEALTHY';
}

export interface BackupFacts {
  latest: { status: 'RUNNING' | 'SUCCESS' | 'FAILED'; started_at: Date; error_message: string | null; verification_status: string } | null;
  lastGood: { finished_at: Date } | null;
}

export function backupStatus(settings: Pick<BackupSettings, 'enabled'>, f: BackupFacts, now: Date): { status: HealthStatus; summary: string } {
  if (f.latest?.status === 'FAILED') return { status: 'FAILED', summary: `The last backup failed: ${f.latest.error_message ?? 'see the logs'}` };
  if (f.latest?.status === 'SUCCESS' && f.latest.verification_status === 'INVALID') return { status: 'FAILED', summary: 'The last backup failed verification' };
  if (!f.lastGood) return { status: 'WARNING', summary: settings.enabled ? 'No verified backup yet' : 'Automatic backups are off and there is no verified backup' };
  const age = now.getTime() - new Date(f.lastGood.finished_at).getTime();
  const when = `Last good backup ${ago(age)}`;
  if (age > 50 * 3600_000) return { status: 'FAILED', summary: `${when}` };
  if (!settings.enabled) return { status: 'WARNING', summary: `Automatic backups are off. ${when}` };
  if (age > 26 * 3600_000) return { status: 'WARNING', summary: when };
  return { status: 'HEALTHY', summary: when };
}

export interface MailboxFacts {
  email_address: string;
  sync_enabled: number;
  has_credentials: number;
  health_status: 'HEALTHY' | 'WARNING' | 'FAILED' | 'UNKNOWN';
  last_error: string | null;
  last_successful_sync_at: Date | null;
  sync_interval_seconds: number;
}

export function mailboxConnection(m: MailboxFacts): HealthItem {
  if (!m.has_credentials) return { label: m.email_address, status: 'WARNING', detail: 'No Microsoft 365 credentials' };
  if (m.health_status === 'FAILED') return { label: m.email_address, status: 'FAILED', detail: m.last_error ?? 'Cannot connect' };
  if (m.health_status === 'WARNING') return { label: m.email_address, status: 'WARNING', detail: m.last_error ?? 'Connection problems' };
  if (m.health_status === 'UNKNOWN') return { label: m.email_address, status: 'WARNING', detail: 'Not checked yet' };
  return { label: m.email_address, status: 'HEALTHY', detail: 'Connected', at: m.last_successful_sync_at };
}

export function mailboxFreshness(m: MailboxFacts, now: Date): HealthItem {
  const limit = Math.max(m.sync_interval_seconds * 3, 900) * 1000;
  if (!m.last_successful_sync_at) return { label: m.email_address, status: 'WARNING', detail: 'Never synced' };
  const age = now.getTime() - new Date(m.last_successful_sync_at).getTime();
  return { label: m.email_address, status: age > limit ? 'WARNING' : 'HEALTHY', detail: `Last synced ${ago(age)}`, at: m.last_successful_sync_at };
}

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const processStarted = new Date(Date.now() - process.uptime() * 1000);

/** statfs needs an existing path; use the nearest existing parent of a not-yet-created folder. */
function existingAncestor(p: string): string {
  let cur = path.resolve(p);
  while (!existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}

export interface HealthDeps {
  pool: Pool;
  migrationsDir: string;
  version: string;
  storageDir: string;
  backupDir: string;
  backupSettings: () => Promise<BackupSettings>;
  scanner?: { ping(): Promise<boolean> } | null;
}

export async function collectHealth(deps: HealthDeps, now = new Date()): Promise<HealthReport> {
  const checks: HealthCheck[] = [];
  const { pool } = deps;
  const q = async <T extends RowDataPacket>(sql: string, params: unknown[] = []) => (await pool.query<T[]>(sql, params))[0];

  // Backend API
  const mem = process.memoryUsage();
  const p99 = loopDelay.percentile(99) / 1e6;
  loopDelay.reset();
  checks.push({
    key: 'api', label: 'Backend API', status: p99 > 500 ? 'WARNING' : 'HEALTHY',
    summary: p99 > 500 ? `Responding slowly (event loop delay ${Math.round(p99)} ms)` : `Running for ${ago(now.getTime() - processStarted.getTime()).replace(' ago', '')}`,
    details: { version: deps.version, node: process.version, startedAt: processStarted, memoryMb: Math.round(mem.rss / MiB), heapMb: Math.round(mem.heapUsed / MiB), eventLoopDelayMs: Math.round(p99) },
  });

  // MySQL
  let dbOk = false;
  try {
    const t0 = performance.now();
    const [v] = await q<RowDataPacket>('SELECT VERSION() AS v');
    const latency = Math.round(performance.now() - t0);
    dbOk = true;
    const mig = await migrationStatusVia(pool as never, deps.migrationsDir).catch(() => null);
    const problems: string[] = [];
    if (mig?.pending.length) problems.push(`${mig.pending.length} database update(s) not applied: run the migration`);
    if (mig?.checksumMismatches.length) problems.push(`${mig.checksumMismatches.length} applied migration file(s) were changed`);
    if (latency > 250) problems.push(`Slow: ${latency} ms`);
    checks.push({
      key: 'database', label: 'MySQL', status: problems.length ? 'WARNING' : 'HEALTHY', summary: problems[0] ?? `Connected (${latency} ms)`,
      details: { version: v?.v, latencyMs: latency, schemaVersion: mig?.applied.at(-1)?.version ?? null },
    });
  } catch (err) {
    checks.push({ key: 'database', label: 'MySQL', status: 'FAILED', summary: `Cannot reach the database: ${(err as Error).message}` });
  }

  if (dbOk) {
    // Outlook connection and email synchronization
    const boxes = await q<RowDataPacket & MailboxFacts>(
      `SELECT email_address, sync_enabled, client_secret_enc IS NOT NULL AS has_credentials, health_status, last_error,
              last_successful_sync_at, sync_interval_seconds
       FROM mailboxes WHERE provider = 'GRAPH' ORDER BY email_address`,
    );
    const syncing = boxes.filter((b) => Number(b.sync_enabled));
    const conn = boxes.map((b) => mailboxConnection({ ...b, has_credentials: Number(b.has_credentials) }));
    checks.push({
      key: 'outlook', label: 'Outlook connection', status: boxes.length ? worst(conn.map((c) => c.status)) : 'WARNING',
      summary: !boxes.length ? 'No mailbox connected' : conn.every((c) => c.status === 'HEALTHY') ? `${boxes.length} mailbox${boxes.length > 1 ? 'es' : ''} connected` : conn.find((c) => c.status !== 'HEALTHY')!.detail,
      items: conn,
    });

    const hbRows = await q<RowDataPacket>('SELECT * FROM worker_heartbeats');
    const hb = new Map(hbRows.map((r) => [String(r.worker_name), r as unknown as Heartbeat]));
    const syncWorker = workerStatus(hb.get('email-sync') ?? null, 15, now);
    const fresh = syncing.map((b) => mailboxFreshness(b, now));
    const [stuck] = await q<RowDataPacket>(
      "SELECT COUNT(*) AS n FROM ticket_messages WHERE send_status = 'QUEUED' AND approved_at < UTC_TIMESTAMP(3) - INTERVAL 10 MINUTE",
    );
    const stuckReplies = Number(stuck?.n ?? 0);
    const syncItems: HealthItem[] = [{ label: 'Scheduler', ...syncWorker }, ...fresh];
    if (stuckReplies) syncItems.push({ label: 'Replies', status: 'WARNING', detail: `${stuckReplies} approved repl${stuckReplies > 1 ? 'ies' : 'y'} not confirmed as sent for over 10 minutes` });
    const syncStatus = syncing.length || stuckReplies ? worst(syncItems.map((i) => i.status)) : 'WARNING';
    checks.push({
      key: 'email_sync', label: 'Email synchronization', status: syncStatus,
      summary: !syncing.length ? 'No mailbox is set to sync'
        : syncStatus === 'HEALTHY' ? `${syncing.length} mailbox${syncing.length > 1 ? 'es' : ''} up to date`
        : syncItems.find((i) => i.status === syncStatus)?.detail ?? syncWorker.detail,
      items: syncItems,
    });

    // Background workers
    const workers = EXPECTED_WORKERS.map((w) => ({ label: w.label, ...workerStatus(hb.get(w.name) ?? null, w.interval, now), at: hb.get(w.name)?.last_finished_at ?? null }));
    const wStatus = worst(workers.map((w) => w.status));
    checks.push({
      key: 'workers', label: 'Background workers', status: wStatus,
      summary: wStatus === 'HEALTHY' ? `All ${workers.length} running` : `${workers.filter((w) => w.status !== 'HEALTHY').map((w) => w.label).join(', ')}: ${workers.find((w) => w.status === wStatus)!.detail}`,
      items: workers,
    });

    // Report scheduler
    const [sched] = await q<RowDataPacket>('SELECT is_enabled, next_run_at FROM report_schedules ORDER BY id LIMIT 1');
    const [lastReport] = await q<RowDataPacket>(
      "SELECT report_period, generation_status, delivery_status, delivery_attempts FROM report_history WHERE trigger_type IN ('SCHEDULED','RETRY') ORDER BY id DESC LIMIT 1",
    );
    let rs: { status: HealthStatus; summary: string };
    if (!sched || !Number(sched.is_enabled)) rs = { status: 'WARNING', summary: 'The monthly report email is off' };
    else if (sched.next_run_at && new Date(sched.next_run_at).getTime() < now.getTime() - 3600_000) rs = { status: 'FAILED', summary: 'Missed its scheduled run' };
    else if (lastReport?.generation_status === 'FAILED') rs = { status: 'FAILED', summary: `The last report (${lastReport.report_period}) could not be generated` };
    else if (lastReport?.delivery_status === 'FAILED') {
      rs = Number(lastReport.delivery_attempts) >= 3
        ? { status: 'FAILED', summary: `The last report (${lastReport.report_period}) was not delivered` }
        : { status: 'WARNING', summary: `Delivering the last report (${lastReport.report_period}) failed; retrying` };
    } else rs = { status: 'HEALTHY', summary: sched.next_run_at ? 'Scheduled' : 'Waiting for the first run' };
    checks.push({ key: 'reports', label: 'Report scheduler', ...rs, details: { nextRunAt: sched?.next_run_at ?? null } });
  } else {
    for (const [key, label] of [['outlook', 'Outlook connection'], ['email_sync', 'Email synchronization'], ['workers', 'Background workers'], ['reports', 'Report scheduler']] as const) {
      checks.push({ key, label, status: 'FAILED', summary: 'Unknown: the database is unavailable' });
    }
  }

  // Disk storage
  const disks: HealthItem[] = [];
  for (const [label, dir] of [['Attachments and reports', deps.storageDir], ['Backups', deps.backupDir]] as const) {
    try {
      const st = await statfs(existingAncestor(dir));
      const total = Number(st.blocks) * Number(st.bsize);
      const free = Number(st.bavail) * Number(st.bsize);
      disks.push({ label, status: diskStatus(free, total), detail: `${(free / GiB).toFixed(1)} GB free of ${(total / GiB).toFixed(1)} GB (${Math.round((free / total) * 100)}%)` });
    } catch (err) {
      disks.push({ label, status: 'FAILED', detail: `Cannot read disk usage: ${(err as Error).message}` });
    }
  }
  const dStatus = worst(disks.map((d) => d.status));
  checks.push({ key: 'disk', label: 'Disk storage', status: dStatus, summary: disks.find((d) => d.status === dStatus)!.detail, items: disks });

  // Database backups
  if (dbOk) {
    const settings = await deps.backupSettings();
    const [latest] = await q<RowDataPacket>(
      "SELECT status, started_at, error_message, verification_status FROM backup_history WHERE backup_type <> 'PRE_RESTORE' AND status <> 'RUNNING' ORDER BY id DESC LIMIT 1",
    );
    const [lastGood] = await q<RowDataPacket>(
      "SELECT finished_at FROM backup_history WHERE status = 'SUCCESS' AND verification_status = 'VALID' AND deleted_at IS NULL ORDER BY finished_at DESC LIMIT 1",
    );
    const b = backupStatus(settings, { latest: (latest as BackupFacts['latest']) ?? null, lastGood: (lastGood as BackupFacts['lastGood']) ?? null }, now);
    checks.push({ key: 'backups', label: 'Database backups', ...b });
  } else {
    checks.push({ key: 'backups', label: 'Database backups', status: 'FAILED', summary: 'Unknown: the database is unavailable' });
  }

  // Malware scanning of attachments
  if (!deps.scanner) {
    checks.push({ key: 'malware', label: 'Malware scanning', status: 'WARNING', summary: 'Not configured: attachments are not scanned (set CLAMAV_HOST)' });
  } else {
    const up = await deps.scanner.ping().catch(() => false);
    const [waiting] = dbOk
      ? await q<RowDataPacket>(
          "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM ticket_attachments WHERE deleted_at IS NULL AND scan_status IN ('PENDING','ERROR')",
        )
      : [undefined];
    const n = Number(waiting?.n ?? 0);
    const stale = n > 0 && waiting?.oldest && now.getTime() - new Date(waiting.oldest).getTime() > 3600_000;
    checks.push({
      key: 'malware', label: 'Malware scanning',
      status: !up ? 'FAILED' : stale ? 'WARNING' : 'HEALTHY',
      summary: !up ? 'The ClamAV scanner is not answering' : stale ? `${n} file${n > 1 ? 's' : ''} waiting to be scanned for over an hour` : n ? `Scanning ${n} new file${n > 1 ? 's' : ''}` : 'Scanner answering; all files scanned',
    });
  }

  return { status: worst(checks.map((c) => c.status)), checkedAt: now, checks };
}
