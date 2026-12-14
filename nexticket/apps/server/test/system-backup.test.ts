import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildContext, createApp } from '../src/app.js';
import { createBackupWriter, readBackup, type BackupLine } from '../src/backup/format.js';
import { BackupService } from '../src/backup/service.js';
import type { AppContext } from '../src/context.js';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { createLogger } from '../src/lib/logger.js';
import { recordHeartbeat, releaseHeartbeats } from '../src/system/heartbeat.js';
import { backupStatus, diskStatus, EXPECTED_WORKERS, mailboxConnection, workerStatus } from '../src/system/health.js';
import { LogStore, sanitize, scrubText, toStoredLog } from '../src/system/log-store.js';
import { Maintenance } from '../src/system/maintenance.js';
import { IntervalWorker } from '../src/workers/runner.js';
import { TEST_SETUP_TOKEN, testEnv } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';
import { CLIENT, SECRET, TENANT } from './helpers/fake-graph.js';
import os from 'node:os';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
const ROOT = path.join(os.tmpdir(), `nexticket-p10-${process.pid}`);
const STORAGE = path.join(ROOT, 'storage');
const BACKUPS = path.join(ROOT, 'backups');

interface Actor { token: string; id: number }
let admin: Actor;
let eng: Actor;
let alice: Actor;
let ticketId: number;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  put: (url: string, body?: object) => request(app).put(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  upload: (url: string, bytes: Buffer) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).set('Content-Type', 'application/octet-stream').send(bytes),
});
async function rows(sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [r] = await pool.query<RowDataPacket[]>(sql, params);
  return r;
}
async function login(identifier: string, password: string): Promise<Actor> {
  const res = await request(app).post('/api/auth/login').send({ identifier, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { token: res.body.accessToken, id: res.body.user.id };
}
async function waitFor(id: number) {
  for (let i = 0; i < 200; i++) {
    const [b] = await rows('SELECT status, verification_status FROM backup_history WHERE id = ?', [id]);
    if (b && b.status !== 'RUNNING' && b.verification_status !== 'NOT_VERIFIED') return b;
    if (b?.status === 'FAILED') return b;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('backup did not finish');
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Everything a restore must bring back exactly. */
async function snapshot() {
  const tables = (await rows("SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME"))
    .map((r) => String(r.n)).filter((n) => !['backup_history', 'system_logs', 'job_locks', 'worker_heartbeats', 'audit_logs', 'notifications'].includes(n));
  const out: Record<string, string> = {};
  for (const t of tables) {
    const r = await rows(`SELECT * FROM \`${t}\``);
    out[t] = sha(Buffer.from(JSON.stringify(r, (_k, v) => (Buffer.isBuffer(v) ? v.toString('hex') : v)))) + `:${r.length}`;
  }
  return out;
}

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  db = await createTestDatabase('system');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ctx = buildContext(testEnv({ STORAGE_DIR: STORAGE, BACKUP_DIR: BACKUPS }), pool, pino({ level: 'silent' }), 'test');
  ({ app } = createApp(ctx));
  await request(app).post('/api/setup').send({
    fullName: 'System Admin', email: 'sys.admin@example.invalid', username: 'sysadmin', password: 'Granite-Harbor-5512', setupToken: TEST_SETUP_TOKEN,
  });
  admin = await login('sysadmin', 'Granite-Harbor-5512');
  const mk = async (username: string, role: string, password: string) => {
    const res = await as(admin).post('/api/users', { fullName: `${username} Tester`, email: `${username}@example.invalid`, username, role, password });
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  eng = await mk('engsys', 'IT_ENGINEER', 'Copper-Lantern-7781');
  alice = await mk('alicesys', 'NORMAL_USER', 'Maple-Harbor-2231');
  // Real records of every kind a backup must carry: tickets, an attachment file, an encrypted
  // mailbox secret (binary), JSON settings, generated columns.
  const t = await as(eng).post('/api/tickets', { title: 'Printer offline – 3rd floor “B” wing ✓', requester: { userId: alice.id }, category: 'HARDWARE' });
  ticketId = t.body.id;
  const up = await as(alice).upload(`/api/tickets/${ticketId}/attachments?filename=error.pdf`, Buffer.from('%PDF-1.7 printer error log'));
  expect(up.status, JSON.stringify(up.body)).toBe(201);
  const mb = await as(admin).post('/api/mailboxes', { displayName: 'IT Helpdesk', emailAddress: 'helpdesk@example.invalid', tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET });
  expect(mb.status, JSON.stringify(mb.body)).toBe(201);
  await pool.query(
    `INSERT INTO inbound_emails (mailbox_id, provider_message_id, internet_message_id, sender_email, subject, received_at, categories, processing_status, ticket_id)
     VALUES (?, 'AAMk-test-1', '<msg-1@example.invalid>', 'alicesys@example.invalid', 'Printer', UTC_TIMESTAMP(3), JSON_ARRAY('IT', 'Ünïcode'), 'TICKET_CREATED', ?)`,
    [mb.body.id, ticketId],
  );
  // A global filter rule exercises the virtual generated column (mailbox_scope).
  const rule = await as(admin).post('/api/email-filters', { ruleType: 'SENDER_EMAIL', pattern: 'newsletter@vendor.example', action: 'EXCLUDE', description: 'Vendor newsletter' });
  expect(rule.status, JSON.stringify(rule.body)).toBe(201);
}, 60_000);

afterAll(async () => {
  await pool?.end();
  await db?.drop();
  await rm(ROOT, { recursive: true, force: true });
});

describe('health rules', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const hb = (agoSec: number, extra: object = {}) => ({ last_finished_at: new Date(now.getTime() - agoSec * 1000), last_success_at: null, last_error: null, consecutive_failures: 0, interval_seconds: 60, ...extra });
  it('workers: healthy, late, stopped, failing, never ran', () => {
    expect(workerStatus(hb(30), 60, now).status).toBe('HEALTHY');
    expect(workerStatus(hb(119), 10, now).status).toBe('HEALTHY'); // at least 2 minutes' grace
    expect(workerStatus(hb(200), 60, now).status).toBe('WARNING');
    expect(workerStatus(hb(901), 60, now).status).toBe('FAILED');
    expect(workerStatus(hb(30, { last_error: 'boom', consecutive_failures: 1 }), 60, now)).toEqual({ status: 'WARNING', detail: 'Last run failed: boom' });
    expect(workerStatus(hb(30, { last_error: 'boom', consecutive_failures: 3 }), 60, now).status).toBe('FAILED');
    expect(workerStatus(null, 60, now).status).toBe('FAILED');
  });
  it('disk: warning under 10% or 2 GB free, failed under 5% or 512 MB', () => {
    const G = 1024 ** 3;
    expect(diskStatus(50 * G, 100 * G)).toBe('HEALTHY');
    expect(diskStatus(9 * G, 100 * G)).toBe('WARNING');
    expect(diskStatus(1.5 * G, 10 * G)).toBe('WARNING');
    expect(diskStatus(4 * G, 100 * G)).toBe('FAILED');
    expect(diskStatus(0.4 * G, 5 * G)).toBe('FAILED');
  });
  it('backups: age of the last verified backup, failures, switched off', () => {
    const h = (n: number) => new Date(now.getTime() - n * 3600_000);
    const ok = { status: 'SUCCESS' as const, started_at: h(1), error_message: null, verification_status: 'VALID' };
    expect(backupStatus({ enabled: true }, { latest: ok, lastGood: { finished_at: h(1) } }, now).status).toBe('HEALTHY');
    expect(backupStatus({ enabled: true }, { latest: ok, lastGood: { finished_at: h(30) } }, now).status).toBe('WARNING');
    expect(backupStatus({ enabled: true }, { latest: ok, lastGood: { finished_at: h(51) } }, now).status).toBe('FAILED');
    expect(backupStatus({ enabled: false }, { latest: ok, lastGood: { finished_at: h(1) } }, now)).toMatchObject({ status: 'WARNING', summary: expect.stringMatching(/off/) });
    expect(backupStatus({ enabled: true }, { latest: { ...ok, status: 'FAILED', error_message: 'disk full' }, lastGood: { finished_at: h(1) } }, now)).toMatchObject({ status: 'FAILED', summary: expect.stringMatching(/disk full/) });
    expect(backupStatus({ enabled: true }, { latest: { ...ok, verification_status: 'INVALID' }, lastGood: { finished_at: h(25) } }, now).status).toBe('FAILED');
    expect(backupStatus({ enabled: true }, { latest: null, lastGood: null }, now).status).toBe('WARNING');
  });
  it('mailbox connection follows the sync health', () => {
    const m = { email_address: 'a@x.invalid', sync_enabled: 1, has_credentials: 1, health_status: 'HEALTHY' as const, last_error: null, last_successful_sync_at: now, sync_interval_seconds: 120 };
    expect(mailboxConnection(m).status).toBe('HEALTHY');
    expect(mailboxConnection({ ...m, health_status: 'FAILED', last_error: 'AADSTS7000215' })).toMatchObject({ status: 'FAILED', detail: 'AADSTS7000215' });
    expect(mailboxConnection({ ...m, has_credentials: 0 }).status).toBe('WARNING');
  });
});

describe('application logs keep no credentials', () => {
  it('scrubs secrets from text and masks secret-looking fields', () => {
    expect(scrubText('GET failed: Authorization: Bearer abc.def-123 and client_secret=Sup3r~Secret&x=1')).toBe('GET failed: Authorization: Bearer [REDACTED] and client_secret=[REDACTED]&x=1');
    expect(scrubText('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')).toBe('token [REDACTED JWT]');
    expect(scrubText('mysql://nexticket:hunter2@db:3306/x')).toBe('mysql://nexticket:[REDACTED]@db:3306/x');
    expect(sanitize({ user: 'a', password: 'p', nested: { clientSecret: 's', apiKey: 'k', ok: 1 }, list: [{ refresh_token: 't' }] }))
      .toEqual({ user: 'a', password: '[REDACTED]', nested: { clientSecret: '[REDACTED]', apiKey: '[REDACTED]', ok: 1 }, list: [{ refresh_token: '[REDACTED]' }] });
  });
  it('keeps warnings and events, not per-request lines', () => {
    expect(toStoredLog(JSON.stringify({ level: 30, time: '2026-12-12T10:00:00Z', msg: 'request', status: 200 }))).toBeNull();
    expect(toStoredLog(JSON.stringify({ level: 20, msg: 'debug' }))).toBeNull();
    const e = toStoredLog(JSON.stringify({ level: 50, time: '2026-12-12T10:00:00Z', msg: 'Sync failed', worker: 'sla', requestId: 'r1', err: { type: 'Error', message: 'Bearer abcdef failed', stack: 'Error: x\n at y' } }))!;
    expect(e).toMatchObject({ level: 'ERROR', source: 'sla', message: 'Sync failed: Bearer [REDACTED] failed', requestId: 'r1' });
  });
  it('the logger writes to MySQL through the store, scrubbed', async () => {
    const store = new LogStore(10);
    store.attach(pool);
    const log = createLogger('fatal', false, store); // console quiet, store still gets info+
    log.warn({ worker: 'email-sync', password: 'hunter2', headers: { authorization: 'Bearer zzz' } }, 'Login to mailbox failed with client_secret=abc123');
    log.info({ method: 'GET', path: '/x', status: 200 }, 'request');
    await new Promise((r) => setTimeout(r, 50));
    await store.flush();
    const stored = await rows("SELECT level, source, message, CAST(context AS CHAR) AS context FROM system_logs WHERE source = 'email-sync'");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ level: 'WARN', message: 'Login to mailbox failed with client_secret=[REDACTED]' });
    expect(stored[0]!.context).not.toMatch(/hunter2|zzz|abc123/);
    expect(await rows("SELECT id FROM system_logs WHERE message = 'request'")).toHaveLength(0);
  });
  it('logs API: filters by level, source and text; for system health viewers only', async () => {
    await pool.query(
      `INSERT INTO system_logs (logged_at, level, source, message) VALUES
       (UTC_TIMESTAMP(3), 'INFO', 'backup', 'Backup completed'), (UTC_TIMESTAMP(3), 'ERROR', 'sla', 'SLA refresh failed'),
       (UTC_TIMESTAMP(3) - INTERVAL 3 DAY, 'WARN', 'api', 'Old 100% warning')`,
    );
    const all = await as(admin).get('/api/system/logs');
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThanOrEqual(4);
    expect(all.body.sources).toEqual(expect.arrayContaining(['api', 'backup', 'email-sync', 'sla']));
    const errors = await as(admin).get('/api/system/logs?level=ERROR');
    expect(errors.body.items.map((l: { message: string }) => l.message)).toEqual(['SLA refresh failed']);
    expect((await as(admin).get('/api/system/logs?q=100%25')).body.items.map((l: { message: string }) => l.message)).toEqual(['Old 100% warning']);
    expect((await as(admin).get('/api/system/logs?source=backup')).body.total).toBe(1);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    expect((await as(admin).get(`/api/system/logs?from=${today}`)).body.items.map((l: { message: string }) => l.message)).not.toContain('Old 100% warning');
    expect((await as(eng).get('/api/system/logs')).status).toBe(403);
    expect((await as(admin).get('/api/system/logs?level=DEBUG')).status).toBe(400);
  });
});

describe('heartbeats and System Health', () => {
  it('a worker run records success, and failures are counted', async () => {
    let fail = false;
    const w = new IntervalWorker(pool, pino({ level: 'silent' }), 'test-worker', 60_000, async () => {
      if (fail) throw new Error('database said no');
    });
    await w.runOnce();
    expect((await rows("SELECT last_error, consecutive_failures, last_success_at IS NOT NULL AS ok FROM worker_heartbeats WHERE worker_name = 'test-worker'"))[0]).toMatchObject({ last_error: null, consecutive_failures: 0, ok: 1 });
    fail = true;
    await w.runOnce();
    await w.runOnce();
    expect((await rows("SELECT last_error, consecutive_failures, last_success_at IS NOT NULL AS ok FROM worker_heartbeats WHERE worker_name = 'test-worker'"))[0]).toMatchObject({ last_error: 'database said no', consecutive_failures: 2, ok: 1 });
    fail = false;
    await w.runOnce();
    expect((await rows("SELECT consecutive_failures FROM worker_heartbeats WHERE worker_name = 'test-worker'"))[0]!.consecutive_failures).toBe(0);
  });

  it('a clean shutdown releases only the workers of its own process', async () => {
    await recordHeartbeat(pool, 'mine-a', 60, { owner: 'host:1:abc', startedAt: new Date() });
    await recordHeartbeat(pool, 'mine-b', 60, { owner: 'host:1', startedAt: new Date() });
    await recordHeartbeat(pool, 'other', 60, { owner: 'host:12:def', startedAt: new Date() });
    await releaseHeartbeats(pool, 'host:1');
    expect(await rows("SELECT worker_name, owner_id FROM worker_heartbeats WHERE worker_name IN ('mine-a','mine-b','other') ORDER BY worker_name"))
      .toEqual([{ worker_name: 'mine-a', owner_id: null }, { worker_name: 'mine-b', owner_id: null }, { worker_name: 'other', owner_id: 'host:12:def' }]);
    await pool.query("DELETE FROM worker_heartbeats WHERE worker_name IN ('mine-a','mine-b','other')");
  });

  it('reports every check the spec lists, with workers failed until they run', async () => {
    const res = await as(admin).get('/api/system/health');
    expect(res.status).toBe(200);
    const keys = res.body.checks.map((c: { key: string }) => c.key);
    expect(keys).toEqual(['api', 'database', 'outlook', 'email_sync', 'workers', 'reports', 'disk', 'backups', 'malware']);
    const by = Object.fromEntries(res.body.checks.map((c: { key: string; status: string }) => [c.key, c]));
    expect(by.api.status).toBe('HEALTHY');
    const latest = Number((await rows('SELECT MAX(version) AS v FROM schema_migrations'))[0]!.v);
    expect(by.database).toMatchObject({ status: 'HEALTHY', details: { schemaVersion: latest } });
    expect(by.workers.status).toBe('FAILED');
    expect(by.outlook).toMatchObject({ status: 'WARNING', items: [{ label: 'helpdesk@example.invalid', detail: 'Not checked yet' }] });
    expect(by.reports).toMatchObject({ status: 'WARNING', summary: 'The monthly report email is off' });
    expect(by.backups.status).toBe('WARNING');
    expect(by.disk.items).toHaveLength(2);
    expect(res.body.status).toBe('FAILED');
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(SECRET));

    for (const w of EXPECTED_WORKERS) await recordHeartbeat(pool, w.name, w.interval, { owner: 'test', startedAt: new Date() });
    const after = await as(admin).get('/api/system/health');
    expect(after.body.checks.find((c: { key: string }) => c.key === 'workers')).toMatchObject({ status: 'HEALTHY', summary: `All ${EXPECTED_WORKERS.length} running` });
  });

  it('stuck replies show under email synchronization', async () => {
    const [msg] = await pool.query<RowDataPacket[] & { insertId: number }>(
      `INSERT INTO ticket_messages (ticket_id, direction, message_type, body_text, send_status, approved_by, approved_at)
       VALUES (?, 'OUTBOUND', 'REPLY', 'Hello', 'QUEUED', ?, UTC_TIMESTAMP(3) - INTERVAL 20 MINUTE)`,
      [ticketId, eng.id],
    );
    const res = await as(admin).get('/api/system/health');
    const sync = res.body.checks.find((c: { key: string }) => c.key === 'email_sync');
    expect(sync.items).toEqual(expect.arrayContaining([{ label: 'Replies', status: 'WARNING', detail: '1 approved reply not confirmed as sent for over 10 minutes' }]));
    await pool.query('DELETE FROM ticket_messages WHERE id = ?', [(msg as unknown as { insertId: number }).insertId]);
  });

  it('is for system health viewers only', async () => {
    expect((await as(eng).get('/api/system/health')).status).toBe(403);
    expect((await as(alice).get('/api/system/health')).status).toBe(403);
    expect((await request(app).get('/api/system/health')).status).toBe(401);
  });

  it('tells Super Admins once when a check fails, and again only after it recovered', async () => {
    await pool.query("DELETE FROM notifications WHERE type = 'SYSTEM_ALERT'");
    await pool.query("DELETE FROM worker_cursors WHERE name LIKE 'health:%'");
    await pool.query("UPDATE worker_heartbeats SET last_finished_at = UTC_TIMESTAMP(3) - INTERVAL 2 HOUR WHERE worker_name = 'sla'");
    const m = new Maintenance(pool, ctx.settings, ctx.health);
    expect((await m.run()).alerted).toEqual(['workers']);
    expect((await m.run()).alerted).toEqual([]);
    const alerts = await rows("SELECT user_id, title FROM notifications WHERE type = 'SYSTEM_ALERT'");
    expect(alerts).toEqual([{ user_id: admin.id, title: 'Background workers: failed' }]);
    await recordHeartbeat(pool, 'sla', 60, { owner: 'test', startedAt: new Date() });
    expect((await m.run()).alerted).toEqual([]);
    await pool.query("UPDATE worker_heartbeats SET last_finished_at = UTC_TIMESTAMP(3) - INTERVAL 2 HOUR WHERE worker_name = 'sla'");
    expect((await m.run()).alerted).toEqual(['workers']);
    await recordHeartbeat(pool, 'sla', 60, { owner: 'test', startedAt: new Date() });
  });

  it('maintenance removes logs past the retention period', async () => {
    await pool.query("INSERT INTO system_logs (logged_at, level, source, message) VALUES (UTC_TIMESTAMP(3) - INTERVAL 40 DAY, 'INFO', 'api', 'ancient')");
    const { logsDeleted } = await new Maintenance(pool, ctx.settings, ctx.health).run();
    expect(logsDeleted).toBeGreaterThanOrEqual(1);
    expect(await rows("SELECT id FROM system_logs WHERE message = 'ancient'")).toHaveLength(0);
    expect(await rows("SELECT id FROM system_logs WHERE message = 'Old 100% warning'")).toHaveLength(1);
  });
});

describe('backups', () => {
  let firstId: number;
  let before: Record<string, string>;

  it('a manual backup runs in the background, is encrypted, verified and complete', async () => {
    before = await snapshot();
    const res = await as(admin).post('/api/system/backups', {});
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    firstId = res.body.id;
    expect(await waitFor(firstId)).toMatchObject({ status: 'SUCCESS', verification_status: 'VALID' });
    const list = await as(admin).get('/api/system/backups');
    expect(list.body).toMatchObject({ location: path.resolve(BACKUPS), settings: { enabled: true, dailyTime: '02:00', retentionDays: 30, includeAttachments: true, keepMinimum: 3 } });
    const b = list.body.items.find((x: { id: number }) => x.id === firstId);
    expect(b).toMatchObject({ type: 'MANUAL', status: 'SUCCESS', verification: 'VALID', includesAttachments: true, triggeredBy: { id: admin.id } });
    expect(b.fileName).toMatch(/^nexticket_\d{4}-\d{2}-\d{2}_\d{6}_\d+\.ntbk$/);
    expect(b.contents.files).toBe(1);
    const [{ n }] = (await rows('SELECT COUNT(*) AS n FROM tickets')) as [{ n: number }];
    expect(b.contents.tables.tickets).toBe(Number(n));
    expect(b.contents.tables.system_logs).toBe(0); // logs and backup history are not part of the data

    const bytes = await readFile(path.join(BACKUPS, b.fileName));
    expect(bytes.subarray(0, 4).toString()).toBe('NTBK');
    expect(bytes.includes(Buffer.from('Printer offline'))).toBe(false);
    expect(bytes.includes(Buffer.from('%PDF-1.7'))).toBe(false);
    if (process.platform !== 'win32') expect((await stat(path.join(BACKUPS, b.fileName))).mode & 0o777).toBe(0o600);
  });

  it('only one backup runs at a time', async () => {
    const a = await ctx.backups.begin({ type: 'MANUAL', userId: null });
    const second = await as(admin).post('/api/system/backups', {});
    expect(second.status).toBe(409);
    await a!.done;
  });

  it('verification catches a changed file and a different encryption key', async () => {
    const [b] = await rows('SELECT storage_path FROM backup_history WHERE id = ?', [firstId]);
    const file = String(b!.storage_path);
    const original = await readFile(file);
    const changed = Buffer.from(original);
    changed[Math.floor(changed.length / 2)]! ^= 0xff;
    await writeFile(file, changed);
    const bad = await as(admin).post(`/api/system/backups/${firstId}/verify`);
    expect(bad.body.valid).toBe(false);
    expect(bad.body.problems.join(' ')).toMatch(/checksum differs/);
    expect((await rows('SELECT verification_status FROM backup_history WHERE id = ?', [firstId]))[0]!.verification_status).toBe('INVALID');
    // A copy whose checksum isn't on record: the authentication tag still catches it.
    const loose = path.join(ROOT, 'loose.ntbk');
    await writeFile(loose, changed);
    expect((await ctx.backups.verify(loose)).problems.join(' ')).toMatch(/changed or damaged/);
    await writeFile(file, original);
    expect((await as(admin).post(`/api/system/backups/${firstId}/verify`)).body).toEqual({ valid: true, problems: [] });
    const otherKey = new BackupService(pool, ctx.settings, ctx.storage, BACKUPS, Buffer.alloc(32, 7).toString('base64'), pino({ level: 'silent' }), 'test');
    await writeFile(loose, original);
    expect((await otherKey.verify(loose)).valid).toBe(false);
    expect((await rows("SELECT type FROM notifications WHERE type = 'BACKUP_FAILED' AND user_id = ?", [admin.id])).length).toBeGreaterThanOrEqual(1);
  });

  it('verification checks contents against the end marker, and an archive cut short', async () => {
    const key = Buffer.from(testEnv().NEXTICKET_ENCRYPTION_KEY, 'base64');
    const write = async (file: string, lines: BackupLine[]) => {
      const w = createBackupWriter(file, key);
      for (const l of lines) await w.write(l);
      await w.finish();
    };
    const header: BackupLine = { type: 'header', format: 'nexticket-backup', version: 1, createdAt: new Date().toISOString(), appVersion: 'test', schemaVersion: 12, includesAttachments: false };
    const table: BackupLine = { type: 'table', name: 't', create: 'CREATE TABLE t (a INT)', columns: ['a'], rowsIncluded: true };
    const rowsLine: BackupLine = { type: 'rows', table: 't', rows: [['1'], ['2']] };
    const short = path.join(ROOT, 'short.ntbk');
    await write(short, [header, table, rowsLine, { type: 'end', tables: { t: 3 }, files: 0, fileBytes: 0 }]);
    expect((await ctx.backups.verify(short)).problems).toEqual(['Table t: 2 rows read, 3 expected']);
    const cut = path.join(ROOT, 'cut.ntbk');
    await write(cut, [header, table, rowsLine]);
    expect((await ctx.backups.verify(cut)).problems).toEqual(['The backup is incomplete (no end marker)']);
    const good = path.join(ROOT, 'good.ntbk');
    await write(good, [header, table, rowsLine, { type: 'end', tables: { t: 2 }, files: 0, fileBytes: 0 }]);
    expect((await ctx.backups.verify(good)).valid).toBe(true);
  });

  it('text in any script survives the archive byte for byte, and verification checks content', async () => {
    const key = Buffer.from(testEnv().NEXTICKET_ENCRYPTION_KEY, 'base64');
    // Long enough that the decompressor hands it over in several chunks, so 3- and 4-byte
    // characters are certain to be split across chunk boundaries.
    const text = 'தமிழ் हिन्दी 😀 – “quotes” '.repeat(4000);
    const file = path.join(ROOT, 'unicode.ntbk');
    const w = createBackupWriter(file, key);
    await w.write({ type: 'header', format: 'nexticket-backup', version: 1, createdAt: new Date().toISOString(), appVersion: 'test', schemaVersion: 12, includesAttachments: false });
    await w.write({ type: 'table', name: 't', create: 'CREATE TABLE t (a TEXT)', columns: ['a'], rowsIncluded: true });
    await w.write({ type: 'rows', table: 't', rows: [[text], [text.slice(1)]] });
    await w.finish();
    const got: string[] = [];
    await readBackup(file, key, (line) => {
      if (line.type === 'rows') for (const r of line.rows) got.push(r[0] as string);
    });
    expect(got).toEqual([text, text.slice(1)]);

    // Same row count, different content: verification now catches it.
    const forged = path.join(ROOT, 'forged.ntbk');
    const f = createBackupWriter(forged, key);
    await f.write({ type: 'header', format: 'nexticket-backup', version: 1, createdAt: new Date().toISOString(), appVersion: 'test', schemaVersion: 12, includesAttachments: false });
    await f.write({ type: 'table', name: 't', create: 'CREATE TABLE t (a TEXT)', columns: ['a'], rowsIncluded: true });
    await f.write({ type: 'rows', table: 't', rows: [['a'], ['b']] });
    await f.write({ type: 'end', tables: { t: 2 }, files: 0, fileBytes: 0, hashes: { t: '0'.repeat(64) } });
    await f.finish();
    expect((await ctx.backups.verify(forged)).problems).toEqual(['Table t: contents differ from when the backup was written']);
  });

  it('restore needs the database name typed exactly and changes nothing otherwise', async () => {
    await expect(ctx.backups.restore(firstId, { confirmDatabase: 'nexticket' })).rejects.toThrow(/type the database name/);
    expect(await snapshot()).toEqual(before);
  });

  it('restore refuses a backup from another database version', async () => {
    const latest = Number((await rows('SELECT MAX(version) AS v FROM schema_migrations'))[0]!.v);
    await pool.query("INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES (999, 'future', 'x', 0)");
    try {
      await expect(ctx.backups.restore(firstId, { confirmDatabase: db.DB_NAME })).rejects.toThrow(new RegExp(`database version ${latest} .* has 999`));
    } finally {
      await pool.query('DELETE FROM schema_migrations WHERE version = 999');
    }
  });

  it('restore brings back every record and file exactly, after a safety backup', async () => {
    // Damage the data in several ways after the backup.
    await pool.query("UPDATE tickets SET title = 'changed after backup' WHERE id = ?", [ticketId]);
    await as(admin).post('/api/users', { fullName: 'Late Joiner', email: 'late@example.invalid', username: 'late', role: 'NORMAL_USER', password: 'Willow-Canyon-8890' });
    await pool.query("UPDATE application_settings SET setting_value = CAST('99' AS JSON) WHERE setting_key = 'backups.retention_days'");
    const [att] = await rows('SELECT storage_key, sha256 FROM ticket_attachments WHERE ticket_id = ?', [ticketId]);
    await rm(ctx.storage.resolve(att!.storage_key));
    const historyBefore = (await rows('SELECT id FROM backup_history ORDER BY id')).map((r) => r.id);

    const result = await ctx.backups.restore(firstId, { confirmDatabase: db.DB_NAME, userId: admin.id });
    expect(result.tables).toBeGreaterThan(20);
    expect(result.filesWritten).toBe(1);
    expect(await snapshot()).toEqual(before);
    expect((await rows('SELECT title FROM tickets WHERE id = ?', [ticketId]))[0]!.title).toBe('Printer offline – 3rd floor “B” wing ✓');
    expect(await rows("SELECT id FROM users WHERE username = 'late'")).toHaveLength(0);
    expect(sha(await readFile(ctx.storage.resolve(att!.storage_key)))).toBe(att!.sha256);
    // The encrypted mailbox secret (binary) still decrypts with the server key.
    const [m] = await rows('SELECT client_secret_enc FROM mailboxes LIMIT 1');
    expect(ctx.secrets.decrypt(m!.client_secret_enc, 'mailbox.client_secret')).toBe(SECRET);
    // Backup history is kept, plus the safety backup of the data from before.
    const history = await rows('SELECT id, backup_type, status, verification_status FROM backup_history ORDER BY id');
    expect(history.map((h) => h.id)).toEqual([...historyBefore, result.safetyBackupId]);
    expect(history.at(-1)).toMatchObject({ backup_type: 'PRE_RESTORE', status: 'SUCCESS', verification_status: 'VALID' });
    expect((await rows("SELECT actor_user_id FROM audit_logs WHERE action = 'backup.restored'"))[0]!.actor_user_id).toBe(admin.id);
    // Sign-in still works with the restored data.
    await login('sysadmin', 'Granite-Harbor-5512');
  }, 60_000);

  it('the safety backup takes the data back to how it was before the restore', async () => {
    const [safety] = await rows("SELECT id FROM backup_history WHERE backup_type = 'PRE_RESTORE' ORDER BY id DESC LIMIT 1");
    await ctx.backups.restore(Number(safety!.id), { confirmDatabase: db.DB_NAME, safetyBackup: false });
    expect(await rows("SELECT id FROM users WHERE username = 'late'")).toHaveLength(1);
    expect((await rows('SELECT title FROM tickets WHERE id = ?', [ticketId]))[0]!.title).toBe('changed after backup');
    await ctx.backups.restore(firstId, { confirmDatabase: db.DB_NAME, safetyBackup: false });
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it('the daily schedule runs once a day, retries a failure once after 30 minutes, and notifies', async () => {
    await as(admin).put('/api/system/backups/settings', { enabled: true, dailyTime: '00:00', retentionDays: 30, includeAttachments: false, keepMinimum: 3 });
    const now = new Date();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
    // A backup folder that can't be created makes the run fail.
    const blocker = path.join(ROOT, 'blocked');
    await writeFile(blocker, 'not a folder');
    const broken = new BackupService(pool, ctx.settings, ctx.storage, path.join(blocker, 'sub'), testEnv().NEXTICKET_ENCRYPTION_KEY, pino({ level: 'silent' }), 'test');
    await pool.query("DELETE FROM notifications WHERE type = 'BACKUP_FAILED'");
    await broken.tick(now);
    expect(await rows('SELECT run_key, status FROM backup_history WHERE run_key LIKE ?', [`backup:${today}%`])).toEqual([{ run_key: `backup:${today}`, status: 'FAILED' }]);
    expect(await rows("SELECT user_id FROM notifications WHERE type = 'BACKUP_FAILED'")).toEqual([{ user_id: admin.id }]);
    await broken.tick(new Date(now.getTime() + 10 * 60_000));
    expect(await rows('SELECT id FROM backup_history WHERE run_key LIKE ?', [`backup:${today}%`])).toHaveLength(1);
    await ctx.backups.tick(new Date(now.getTime() + 31 * 60_000));
    expect(await rows('SELECT run_key, status, includes_attachments FROM backup_history WHERE run_key LIKE ? ORDER BY id', [`backup:${today}%`])).toEqual([
      { run_key: `backup:${today}`, status: 'FAILED', includes_attachments: 0 },
      { run_key: `backup:${today}:retry`, status: 'SUCCESS', includes_attachments: 0 },
    ]);
    await ctx.backups.tick(new Date(now.getTime() + 90 * 60_000));
    expect(await rows('SELECT id FROM backup_history WHERE run_key LIKE ?', [`backup:${today}%`])).toHaveLength(2);
    // Switched off: nothing runs.
    await pool.query('DELETE FROM backup_history WHERE run_key LIKE ?', [`backup:${today}%`]);
    await as(admin).put('/api/system/backups/settings', { enabled: false, dailyTime: '00:00', retentionDays: 30, includeAttachments: true, keepMinimum: 3 });
    expect((await ctx.backups.tick(now)).started).toBeNull();
  }, 60_000);

  it('retention removes expired backups but always keeps the newest good ones', async () => {
    await as(admin).put('/api/system/backups/settings', { enabled: true, dailyTime: '02:00', retentionDays: 7, includeAttachments: true, keepMinimum: 2 });
    await pool.query('DELETE FROM backup_history');
    await mkdir(BACKUPS, { recursive: true });
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      const f = path.join(BACKUPS, `old-${i}.ntbk`);
      await writeFile(f, 'x');
      const [r] = await pool.query<RowDataPacket[] & { insertId: number }>(
        `INSERT INTO backup_history (backup_type, status, storage_path, verification_status, started_at, finished_at, expires_at)
         VALUES ('SCHEDULED', 'SUCCESS', ?, 'VALID', UTC_TIMESTAMP(3) - INTERVAL ? DAY, UTC_TIMESTAMP(3) - INTERVAL ? DAY, UTC_TIMESTAMP(3))`,
        [f, 20 - i, 20 - i],
      );
      ids.push((r as unknown as { insertId: number }).insertId);
    }
    // Saving the settings recomputed expiry from the retention (7 days): all four are past it.
    // (Daily backups off here so the scheduler pass only applies retention.)
    await as(admin).put('/api/system/backups/settings', { enabled: false, dailyTime: '02:00', retentionDays: 7, includeAttachments: true, keepMinimum: 2 });
    await pool.query("INSERT INTO backup_history (backup_type, status, started_at) VALUES ('MANUAL', 'RUNNING', UTC_TIMESTAMP(3) - INTERVAL 7 HOUR)");
    await ctx.backups.tick();
    const removed = (await rows('SELECT id FROM backup_history WHERE deleted_at IS NOT NULL ORDER BY id')).map((r) => r.id);
    expect(removed).toEqual([ids[0], ids[1]]);
    expect(existsSync(path.join(BACKUPS, 'old-0.ntbk'))).toBe(false);
    expect(existsSync(path.join(BACKUPS, 'old-3.ntbk'))).toBe(true);
    expect((await rows('SELECT deleted_at IS NOT NULL AS gone FROM backup_history WHERE id IN (?) ORDER BY id', [ids])).map((r) => r.gone)).toEqual([1, 1, 0, 0]);
    expect(await rows("SELECT error_message FROM backup_history WHERE status = 'FAILED'")).toEqual([{ error_message: 'Interrupted (the server stopped during the backup)' }]);
  });

  it('settings are validated and audited; backups are for backup managers only', async () => {
    expect((await as(admin).put('/api/system/backups/settings', { enabled: true, dailyTime: '25:00', retentionDays: 7, includeAttachments: true, keepMinimum: 2 })).status).toBe(400);
    expect((await as(admin).put('/api/system/backups/settings', { enabled: true, dailyTime: '02:00', retentionDays: 0, includeAttachments: true, keepMinimum: 2 })).status).toBe(400);
    expect((await rows("SELECT id FROM audit_logs WHERE action = 'backup.settings_updated'")).length).toBeGreaterThan(0);
    expect((await as(eng).get('/api/system/backups')).status).toBe(403);
    expect((await as(eng).post('/api/system/backups', {})).status).toBe(403);
    expect((await as(alice).post('/api/system/backups/1/verify')).status).toBe(403);
  });
});
