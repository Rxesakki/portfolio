import { writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildContext, createApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { createPool } from '../src/db/pool.js';
import { JobLock } from '../src/db/job-lock.js';
import { migrateUp } from '../src/db/migrator.js';
import { GraphClient } from '../src/email/graph-client.js';
import { SyncScheduler } from '../src/email/scheduler.js';
import { lockName, type EmailSyncService } from '../src/email/sync.js';
import { TEST_SETUP_TOKEN, testEnv } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';
import { CLIENT, FakeGraph, SECRET, TENANT } from './helpers/fake-graph.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
let emailSync: EmailSyncService;
const fake = new FakeGraph();
const logLines: string[] = [];

const DESK = 'helpdesk@example.invalid';
const DESK2 = 'it-support@example.invalid';
const ADMIN_PW = 'Harbor-Lantern-2026';

interface Actor { token: string; id: number }
let admin: Actor;
let engineer: Actor;
const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  patch: (url: string, body?: object) => request(app).patch(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  delete: (url: string) => request(app).delete(url).set('Authorization', `Bearer ${a.token}`),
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

/** Triggers a manual sync and waits for it to finish. */
async function syncNow(mailboxId: number) {
  const res = await as(admin).post(`/api/mailboxes/${mailboxId}/sync`);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await emailSync.drain();
  const log = await as(admin).get(`/api/email-sync/logs/${res.body.syncLogId}`);
  expect(log.status).toBe(200);
  return log.body;
}
const ledger = (mailboxId: number) =>
  rows('SELECT subject, sender_email, processing_status, filter_reason, in_reply_to, importance, categories FROM inbound_emails WHERE mailbox_id = ? ORDER BY id', [mailboxId]);

const mailboxBody = (over: object = {}) => ({
  displayName: 'IT Helpdesk', emailAddress: DESK, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, ...over,
});

let mb1: number;
let mb2: number;

beforeAll(async () => {
  await fake.start();
  fake.addMailbox(DESK);
  fake.addMailbox(DESK2);
  db = await createTestDatabase('email');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  const sink = new Writable({ write(chunk, _enc, cb) { logLines.push(String(chunk)); cb(); } });
  const graph = new GraphClient({ apiUrl: `${fake.url}/v1.0`, loginUrl: fake.url, sleep: async () => {} });
  ctx = buildContext(testEnv({ GRAPH_API_URL: `${fake.url}/v1.0`, GRAPH_LOGIN_URL: fake.url }), pool, pino({ level: 'debug' }, sink), 'test', { graph });
  ({ app, emailSync } = createApp(ctx));

  expect((await request(app).post('/api/setup').send({
    fullName: 'Mail Admin', email: 'mail.admin@example.invalid', username: 'mailadmin', password: ADMIN_PW, setupToken: TEST_SETUP_TOKEN,
  })).status).toBe(201);
  admin = await login('mailadmin', ADMIN_PW);
  const eng = await as(admin).post('/api/users', {
    fullName: 'Eng One', email: 'eng.one@example.invalid', username: 'engone', role: 'IT_ENGINEER', password: 'Copper-Kettle-4471',
  });
  await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [eng.body.user.id]);
  engineer = await login('engone', 'Copper-Kettle-4471');
});

afterAll(async () => {
  await emailSync?.drain();
  if (process.env.DUMP_LOG) writeFileSync(process.env.DUMP_LOG, logLines.join(''));
  await pool?.end();
  await db?.drop();
  await fake.stop();
});

beforeEach(() => {
  fake.clearInjections();
  fake.pageSize = 50;
  fake.deltaDelayMs = 0;
});

describe('mailbox configuration', () => {
  it('stores the client secret encrypted and never returns it', async () => {
    const res = await as(admin).post('/api/mailboxes', mailboxBody({ tenantId: TENANT.toUpperCase() }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    mb1 = res.body.id;
    expect(res.body).toMatchObject({ emailAddress: DESK, tenantId: TENANT, hasClientSecret: true, folder: { id: null, name: 'Inbox' }, syncEnabled: false, health: { status: 'UNKNOWN' } });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const [m] = await rows('SELECT client_secret_enc FROM mailboxes WHERE id = ?', [mb1]);
    expect(Buffer.from(m!.client_secret_enc).includes(Buffer.from(SECRET))).toBe(false);
    expect(ctx.secrets.decrypt(Buffer.from(m!.client_secret_enc), 'mailbox.client_secret')).toBe(SECRET);
    const audit = await rows("SELECT details FROM audit_logs WHERE action = 'mailbox.created'");
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    expect(JSON.stringify((await as(admin).get('/api/mailboxes')).body)).not.toContain(SECRET);
  });

  it('validates ids, rejects duplicates and unknown fields, and is admin-only', async () => {
    expect((await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: 'x@example.invalid', tenantId: '../../evil' }))).status).toBe(400);
    expect((await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: 'x@example.invalid', clientId: 'not-a-guid' }))).status).toBe(400);
    expect((await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: 'x@example.invalid', syncIntervalSeconds: 5 }))).status).toBe(400);
    expect((await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: 'x@example.invalid', deltaToken: 'x' }))).status).toBe(400);
    expect((await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: DESK.toUpperCase() }))).status).toBe(409);
    expect((await as(engineer).get('/api/mailboxes')).status).toBe(403);
    expect((await as(engineer).post('/api/mailboxes', mailboxBody({ emailAddress: 'y@example.invalid' }))).status).toBe(403);
  });

  it('tests the connection and lists folders for choosing one', async () => {
    const ok = await as(admin).post(`/api/mailboxes/${mb1}/test`);
    expect(ok.body).toMatchObject({ ok: true, folder: { id: 'AAMkInbox', displayName: 'Inbox', childFolderCount: 1 } });
    const top = await as(admin).get(`/api/mailboxes/${mb1}/folders`);
    expect(top.body.items.map((f: { displayName: string }) => f.displayName)).toEqual(['Inbox', 'Sent Items']);
    const kids = await as(admin).get(`/api/mailboxes/${mb1}/folders?parentId=AAMkInbox`);
    expect(kids.body.items.map((f: { id: string }) => f.id)).toEqual(['AAMkSupport']);
    expect((await as(admin).get(`/api/mailboxes/${mb1}/folders?parentId=../x`)).status).toBe(400);
  });

  it('reports bad credentials clearly without echoing secrets or Microsoft trace ids', async () => {
    const bad = await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: DESK2, displayName: 'IT Support', clientSecret: 'wrong-secret-value' }));
    mb2 = bad.body.id;
    const res = await as(admin).post(`/api/mailboxes/${mb2}/test`);
    // Same app registration as the working mailbox: its cached token must not be reused.
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatchObject({ kind: 'auth' });
    expect(res.body.error.message).toMatch(/invalid_client, AADSTS7000215\): the client secret is wrong or expired/);
    expect(JSON.stringify(res.body)).not.toMatch(/wrong-secret-value|Trace ID/);
  });

  it('replaces the secret and allows only one report sender', async () => {
    const res = await as(admin).patch(`/api/mailboxes/${mb2}`, { clientSecret: SECRET, isReportSender: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await as(admin).post(`/api/mailboxes/${mb2}/test`)).body.ok).toBe(true);
    await as(admin).patch(`/api/mailboxes/${mb1}`, { isReportSender: true });
    const flags = await rows('SELECT id, is_report_sender FROM mailboxes ORDER BY id');
    expect(flags.map((f) => f.is_report_sender)).toEqual([1, 0]);
    const audit = await rows("SELECT details FROM audit_logs WHERE action = 'mailbox.updated' ORDER BY id LIMIT 1");
    expect(audit[0]!.details).toMatchObject({ credentialRotated: true });
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    expect((await as(admin).patch(`/api/mailboxes/${mb1}`, { folderId: 'AAMkSupport' })).status).toBe(400); // name required
  });

  it('sends a test message through Graph', async () => {
    const res = await as(admin).post(`/api/mailboxes/${mb1}/test-send`, { to: 'Admin.Inbox@example.invalid' });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({
      mailbox: DESK,
      body: { message: { subject: 'NexTicket test message', toRecipients: [{ emailAddress: { address: 'admin.inbox@example.invalid' } }] }, saveToSentItems: true },
    });
  });
});

describe('syncing mail into the ledger', () => {
  it('records new mail, applies filters, pages through results and saves the delta link', async () => {
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    fake.addMessage(DESK, { subject: 'Laptop will not boot', from: { name: 'Alice', address: 'Alice@Example.invalid' }, importance: 'high', categories: ['IT'] });
    fake.addMessage(DESK, { subject: 'Re: VPN issue', from: { name: 'Bob', address: 'bob@example.invalid' }, headers: [{ name: 'In-Reply-To', value: '<orig-1@example.invalid>' }] });
    fake.addMessage(DESK, { subject: 'Weekly newsletter', from: { name: 'News', address: 'news@vendor.example' }, headers: [{ name: 'List-Unsubscribe', value: '<mailto:u@vendor.example>' }] });
    fake.addMessage(DESK, { subject: 'Your invoice', from: { name: 'Billing', address: 'noreply@vendor.example' } });
    fake.addMessage(DESK, { subject: 'Automatic reply: Laptop', from: { name: 'Carol', address: 'carol@example.invalid' }, headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }] });
    fake.addMessage(DESK, { subject: 'Disk usage report', from: { name: 'NAS', address: 'nas@example.invalid' }, headers: [{ name: 'Auto-Submitted', value: 'auto-generated' }] });
    fake.addMessage(DESK, { subject: 'You won a prize', from: { name: 'Spam', address: 'win@spam.example' }, headers: [{ name: 'X-MS-Exchange-Organization-SCL', value: '9' }] });
    fake.addMessage(DESK, { subject: 'Ticket update', from: { name: 'Helpdesk', address: DESK } });
    fake.addMessage(DESK, { subject: 'Ancient mail', receivedDateTime: old });
    fake.addMessage(DESK, { subject: 'Filed elsewhere', folderId: 'AAMkSupport' });
    fake.pageSize = 3;
    fake.requests.length = 0;

    const log = await syncNow(mb1);
    expect(log).toMatchObject({ status: 'SUCCESS', trigger: 'MANUAL', triggeredBy: { id: admin.id }, emailsFetched: 8, emailsFiltered: 6, duplicatesSkipped: 0, errorsCount: 0, ticketsCreated: 2 });

    const l = await ledger(mb1);
    expect(l.map((e) => `${e.subject}|${e.processing_status}`)).toEqual([
      'Laptop will not boot|TICKET_CREATED',
      'Re: VPN issue|TICKET_CREATED',
      'Weekly newsletter|FILTERED',
      'Your invoice|FILTERED',
      'Automatic reply: Laptop|FILTERED',
      'Disk usage report|FILTERED',
      'You won a prize|FILTERED',
      'Ticket update|FILTERED',
    ]);
    expect(l[0]).toMatchObject({ sender_email: 'alice@example.invalid', importance: 'HIGH', categories: ['IT'] });
    expect(l[1]!.in_reply_to).toBe('<orig-1@example.invalid>');
    expect(l.slice(2).map((e) => e.filter_reason)).toEqual([
      'Newsletters and mailing lists', 'Automated no-reply senders', 'Out-of-office auto replies', 'Automated message (Auto-Submitted)', 'Spam (SCL 9)', 'Sent by a NexTicket mailbox',
    ]);

    // Read-only: only token requests and GETs reached Microsoft; every Graph call carried a valid token.
    expect(fake.requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/token'))).toEqual([]);
    expect(fake.requests.filter((r) => r.path.startsWith('/v1.0')).every((r) => r.authorized)).toBe(true);
    expect(fake.requests.filter((r) => r.path.endsWith('/delta')).length).toBe(3); // 8 messages, pages of 3

    const [m] = await rows('SELECT delta_token, health_status, consecutive_failures, last_successful_sync_at FROM mailboxes WHERE id = ?', [mb1]);
    expect(m!.delta_token).toContain('$deltatoken=');
    expect(m).toMatchObject({ health_status: 'HEALTHY', consecutive_failures: 0 });
    expect(m!.last_successful_sync_at).toBeTruthy();
  });

  it('the next sync only picks up new mail; changed old mail is not recorded twice', async () => {
    const quiet = await syncNow(mb1);
    expect(quiet).toMatchObject({ status: 'SUCCESS', emailsFetched: 0 });
    const first = (await rows("SELECT provider_message_id FROM inbound_emails WHERE subject = 'Laptop will not boot'"))[0]!;
    fake.touch(DESK, first.provider_message_id, { isRead: true });
    fake.addMessage(DESK, { subject: 'Outlook crashes on start', from: { name: 'Dan', address: 'dan@example.invalid' } });
    const log = await syncNow(mb1);
    expect(log).toMatchObject({ status: 'SUCCESS', emailsFetched: 2, emailsFiltered: 0 });
    expect((await ledger(mb1)).length).toBe(9);
  });

  it('an email delivered to two mailboxes is recorded once', async () => {
    const shared = '<shared-123@example.invalid>';
    fake.addMessage(DESK, { subject: 'Printer offline (cc both desks)', internetMessageId: shared });
    fake.addMessage(DESK2, { subject: 'Printer offline (cc both desks)', internetMessageId: shared });
    expect((await syncNow(mb1)).emailsFetched).toBe(1);
    const log2 = await syncNow(mb2);
    expect(log2).toMatchObject({ status: 'SUCCESS', emailsFetched: 1, duplicatesSkipped: 1 });
    expect((await rows('SELECT COUNT(*) AS n FROM inbound_emails WHERE internet_message_id = ?', [shared]))[0]!.n).toBe(1);
  });

  it('only-unread mailboxes record read mail as filtered', async () => {
    await as(admin).patch(`/api/mailboxes/${mb2}`, { onlyUnread: true });
    fake.addMessage(DESK2, { subject: 'Already handled by phone', isRead: true });
    fake.addMessage(DESK2, { subject: 'Monitor flickers', isRead: false });
    const log = await syncNow(mb2);
    expect(log).toMatchObject({ emailsFetched: 2, emailsFiltered: 1 });
    const l = await ledger(mb2);
    expect(l.slice(-2).map((e) => e.processing_status)).toEqual(['FILTERED', 'TICKET_CREATED']);
  });
});

describe('resilience', () => {
  it('waits out throttling (429 Retry-After) and transient 503s', async () => {
    fake.addMessage(DESK, { subject: 'Keyboard missing keys' });
    fake.inject((req) => req.path.endsWith('/delta'), 429, { times: 2, headers: { 'Retry-After': '0' } });
    fake.inject((req) => req.path.includes('/messages/') && !req.path.endsWith('/delta'), 503, { times: 1 });
    const log = await syncNow(mb1);
    expect(log).toMatchObject({ status: 'SUCCESS', emailsFetched: 1 });
  });

  it('gets a new token when Microsoft revokes the current one (automatic reconnection)', async () => {
    fake.revokeTokens();
    fake.addMessage(DESK, { subject: 'Teams audio broken' });
    const log = await syncNow(mb1);
    expect(log).toMatchObject({ status: 'SUCCESS', emailsFetched: 1 });
  });

  it('restarts from the look-back window when Graph drops the sync state, without duplicates', async () => {
    const before = (await ledger(mb1)).length;
    fake.expireSyncState();
    fake.addMessage(DESK, { subject: 'Shared drive missing' });
    const log = await syncNow(mb1);
    expect(log.status).toBe('SUCCESS');
    // Everything in the window comes back, but only the new message is recorded.
    expect(log.emailsFetched).toBeGreaterThan(1);
    expect((await ledger(mb1)).length).toBe(before + 1);
    expect(logLines.some((l) => l.includes('Delta token expired'))).toBe(true);
  });

  it('a message whose headers cannot be read is recorded as FAILED and the run is PARTIAL', async () => {
    const msg = fake.addMessage(DESK, { subject: 'Scanner jam' });
    fake.inject((req) => req.path.endsWith(`/messages/${msg.id}`), 500, { times: 10 });
    const log = await syncNow(mb1);
    expect(log).toMatchObject({ status: 'PARTIAL', errorsCount: 1, emailsFetched: 1 });
    const [row] = await rows('SELECT processing_status, attempts, last_error FROM inbound_emails WHERE provider_message_id = ?', [msg.id]);
    expect(row).toMatchObject({ processing_status: 'FAILED', attempts: 1 });
    expect(row!.last_error).toMatch(/returned 500/);
    expect((await rows('SELECT health_status FROM mailboxes WHERE id = ?', [mb1]))[0]!.health_status).toBe('WARNING');
  });

  it('refuses to follow a paging link to another host', async () => {
    fake.pageSize = 1;
    fake.addMessage(DESK, { subject: 'one' });
    fake.addMessage(DESK, { subject: 'two' });
    fake.hijackNextLink = 'http://127.0.0.2:1/v1.0/steal';
    fake.requests.length = 0;
    const log = await syncNow(mb1);
    expect(log.status).toBe('FAILED');
    expect(log.errorMessage).toMatch(/outside Microsoft Graph/);
    expect(fake.requests.every((r) => r.host.startsWith('127.0.0.1'))).toBe(true);
    // The page before the bad link was saved; the next run resumes and finishes cleanly.
    fake.pageSize = 50;
    const next = await syncNow(mb1);
    expect(next.status).toBe('SUCCESS');
    expect((await rows("SELECT COUNT(*) AS n FROM inbound_emails WHERE subject IN ('one','two')"))[0]!.n).toBe(2);
  });

  it('failures back off, turn the mailbox FAILED after three, and recover once fixed', async () => {
    await as(admin).patch(`/api/mailboxes/${mb2}`, { clientSecret: 'expired-secret' });
    for (let i = 1; i <= 3; i++) {
      const log = await syncNow(mb2);
      expect(log.status).toBe('FAILED');
      expect(log.errorMessage).toMatch(/client secret is wrong or expired/);
      const [m] = await rows('SELECT health_status, consecutive_failures FROM mailboxes WHERE id = ?', [mb2]);
      expect(m).toMatchObject({ consecutive_failures: i, health_status: i < 3 ? 'WARNING' : 'FAILED' });
    }
    // Scheduler: enabled and failed 3 times -> waits interval * 2^3; not due 2 minutes after the last attempt.
    await pool.query("UPDATE mailboxes SET sync_enabled = 1, sync_interval_seconds = 60, last_sync_started_at = UTC_TIMESTAMP(3) - INTERVAL 120 SECOND WHERE id = ?", [mb2]);
    await pool.query('UPDATE mailboxes SET sync_enabled = 0 WHERE id = ?', [mb1]);
    const scheduler = new SyncScheduler(pool, emailSync, ctx.logger, 60_000);
    expect(await scheduler.tick()).toEqual([]);
    await pool.query('UPDATE mailboxes SET last_sync_started_at = UTC_TIMESTAMP(3) - INTERVAL 481 SECOND WHERE id = ?', [mb2]);
    expect(await scheduler.tick()).toEqual([mb2]);
    await emailSync.drain();
    const [reconnect] = await rows('SELECT trigger_type, status FROM email_sync_logs WHERE mailbox_id = ? ORDER BY id DESC LIMIT 1', [mb2]);
    expect(reconnect).toMatchObject({ trigger_type: 'RECONNECT', status: 'FAILED' });

    const fixed = await as(admin).patch(`/api/mailboxes/${mb2}`, { clientSecret: SECRET });
    expect(fixed.body.health).toMatchObject({ status: 'UNKNOWN', consecutiveFailures: 0 });
    expect(await scheduler.tick()).toEqual([]); // the interval still counts from the last attempt
    await pool.query('UPDATE mailboxes SET last_sync_started_at = UTC_TIMESTAMP(3) - INTERVAL 61 SECOND WHERE id = ?', [mb2]);
    expect(await scheduler.tick()).toEqual([mb2]);
    await emailSync.drain();
    const [m] = await rows('SELECT health_status, consecutive_failures, last_error FROM mailboxes WHERE id = ?', [mb2]);
    expect(m).toMatchObject({ health_status: 'HEALTHY', consecutive_failures: 0, last_error: null });
    await pool.query('UPDATE mailboxes SET sync_enabled = 0 WHERE id = ?', [mb2]);
  });

  it('a mailbox the app may not read reports an access error', async () => {
    fake.forbidden.add(DESK);
    try {
      const log = await syncNow(mb1);
      expect(log.status).toBe('FAILED');
      expect(log.errorMessage).toMatch(/Access denied \(ErrorAccessDenied\): grant the app Mail\.Read/);
    } finally {
      fake.forbidden.delete(DESK);
    }
    expect((await syncNow(mb1)).status).toBe('SUCCESS');
  });
});

describe('locking and scheduling', () => {
  it('one sync per mailbox at a time, across processes', async () => {
    fake.deltaDelayMs = 300;
    const first = await as(admin).post(`/api/mailboxes/${mb1}/sync`);
    expect(first.status).toBe(202);
    const second = await as(admin).post(`/api/mailboxes/${mb1}/sync`);
    expect(second.status).toBe(409);
    expect((await rows('SELECT COUNT(*) AS n FROM job_locks WHERE lock_name = ?', [lockName(mb1)]))[0]!.n).toBe(1);
    await emailSync.drain();
    expect((await rows('SELECT COUNT(*) AS n FROM job_locks'))[0]!.n).toBe(0);
  });

  it('a lease held by another process blocks until it expires; then it is taken over', async () => {
    const other = new JobLock(pool, 'other-host:1:abcd');
    expect(await other.acquire(lockName(mb1), 300)).toBe(true);
    expect((await as(admin).post(`/api/mailboxes/${mb1}/sync`)).status).toBe(409);
    await pool.query('UPDATE job_locks SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE lock_name = ?', [lockName(mb1)]);
    expect((await as(admin).post(`/api/mailboxes/${mb1}/sync`)).status).toBe(202);
    await emailSync.drain();
    expect(await other.renew(lockName(mb1), 300)).toBe(false);
  });

  it('a run interrupted by a crash is marked FAILED by the next run', async () => {
    await pool.query("INSERT INTO email_sync_logs (mailbox_id, trigger_type, status, started_at) VALUES (?, 'SCHEDULED', 'RUNNING', UTC_TIMESTAMP(3) - INTERVAL 1 HOUR)", [mb1]);
    await syncNow(mb1);
    const stale = await rows("SELECT status, error_message FROM email_sync_logs WHERE mailbox_id = ? AND trigger_type = 'SCHEDULED' ORDER BY id DESC LIMIT 1", [mb1]);
    expect(stale[0]).toMatchObject({ status: 'FAILED', error_message: 'Interrupted: the server stopped during this sync' });
    expect((await rows("SELECT COUNT(*) AS n FROM email_sync_logs WHERE status = 'RUNNING'"))[0]!.n).toBe(0);
  });

  it('the scheduler starts only enabled mailboxes that are due, STARTUP first then SCHEDULED', async () => {
    await pool.query('UPDATE mailboxes SET sync_enabled = 1, sync_interval_seconds = 60, last_sync_started_at = NULL, consecutive_failures = 0 WHERE id = ?', [mb1]);
    const scheduler = new SyncScheduler(pool, emailSync, ctx.logger, 60_000);
    expect(await scheduler.tick()).toEqual([mb1]);
    await emailSync.drain();
    expect(await scheduler.tick()).toEqual([]); // just ran
    await pool.query('UPDATE mailboxes SET last_sync_started_at = UTC_TIMESTAMP(3) - INTERVAL 61 SECOND WHERE id = ?', [mb1]);
    expect(await scheduler.tick()).toEqual([mb1]);
    await emailSync.drain();
    const triggers = await rows('SELECT trigger_type FROM email_sync_logs WHERE mailbox_id = ? ORDER BY id DESC LIMIT 2', [mb1]);
    expect(triggers.map((t) => t.trigger_type)).toEqual(['SCHEDULED', 'STARTUP']);
    await pool.query('UPDATE mailboxes SET sync_enabled = 0 WHERE id = ?', [mb1]);
    expect(await scheduler.tick()).toEqual([]);
  });
});

describe('sync visibility and filter rules', () => {
  it('engineers can see sync status, logs and the ledger, but cannot trigger syncs', async () => {
    const status = await as(engineer).get('/api/email-sync/status');
    expect(status.status).toBe(200);
    expect(status.body.items[0]).toMatchObject({ id: mb1, health: { status: expect.any(String) } });
    expect(status.body.items[0]).not.toHaveProperty('tenantId');
    // Accepted mail is turned into tickets in the same run, so nothing is left waiting.
    expect(status.body.items.find((m: { id: number }) => m.id === mb1).pendingEmails).toBe(0);
    const logs = await as(engineer).get(`/api/email-sync/logs?mailboxId=${mb1}&status=FAILED`);
    expect(logs.body.items.every((l: { status: string }) => l.status === 'FAILED')).toBe(true);
    const inbound = await as(engineer).get('/api/email-sync/inbound?status=FILTERED&q=newsletter');
    expect(inbound.body.items).toHaveLength(1);
    expect(inbound.body.items[0]).toMatchObject({ status: 'FILTERED', filterReason: 'Newsletters and mailing lists' });
    expect((await as(engineer).post(`/api/mailboxes/${mb1}/sync`)).status).toBe(403);
    expect((await as(engineer).get('/api/email-filters')).status).toBe(403);
  });

  it('manages filter rules with validation, and tests a sample email against them', async () => {
    expect((await as(admin).get('/api/email-filters')).body.items).toHaveLength(12);
    const evil = await as(admin).post('/api/email-filters', { ruleType: 'SUBJECT_REGEX', pattern: '(a+)+$' });
    expect(evil.status).toBe(400);
    expect(evil.body.error.message).toMatch(/must not repeat a group/);
    expect((await as(admin).post('/api/email-filters', { ruleType: 'SENDER_DOMAIN', pattern: 'not a domain' })).status).toBe(400);
    expect((await as(admin).post('/api/email-filters', { ruleType: 'HEADER_PRESENT', pattern: 'Bad: header' })).status).toBe(400);
    // Global rules (no mailbox) are unique too, case-insensitively (migration 009).
    expect((await as(admin).post('/api/email-filters', { ruleType: 'SENDER_CONTAINS', pattern: 'NoReply' })).status).toBe(409);
    expect((await as(admin).post('/api/email-filters', { ruleType: 'SENDER_CONTAINS', pattern: 'x', mailboxId: 999 })).status).toBe(400);

    const allow = await as(admin).post('/api/email-filters', { ruleType: 'SENDER_EMAIL', pattern: 'noreply@monitoring.example', action: 'INCLUDE', description: 'Monitoring alerts become tickets' });
    expect(allow.status, JSON.stringify(allow.body)).toBe(201);
    const mbRule = await as(admin).post('/api/email-filters', { ruleType: 'SUBJECT_REGEX', pattern: '^\\[TEST\\]', mailboxId: mb2 });
    expect(mbRule.status).toBe(201);

    const t = (body: object) => as(admin).post('/api/email-filters/test', body).then((r) => r.body);
    expect(await t({ from: 'noreply@monitoring.example', subject: 'Disk 95%', headers: { 'Auto-Submitted': 'auto-generated' } })).toMatchObject({ createsTicket: true, ruleId: allow.body.id });
    expect(await t({ from: 'noreply@other.example', subject: 'x' })).toMatchObject({ createsTicket: false, reason: 'Automated no-reply senders' });
    expect(await t({ from: 'user@example.invalid', subject: '[TEST] hello' })).toMatchObject({ createsTicket: true });
    expect(await t({ from: 'user@example.invalid', subject: '[TEST] hello', mailboxId: mb2 })).toMatchObject({ createsTicket: false, ruleId: mbRule.body.id });

    const off = await as(admin).patch(`/api/email-filters/${allow.body.id}`, { isActive: false });
    expect(off.body.isActive).toBe(false);
    expect(await t({ from: 'noreply@monitoring.example', subject: 'Disk 95%' })).toMatchObject({ createsTicket: false });
    expect((await as(admin).patch(`/api/email-filters/${mbRule.body.id}`, { pattern: '(x|y)+' })).status).toBe(400);
    expect((await as(admin).delete(`/api/email-filters/${allow.body.id}`)).status).toBe(204);
    expect((await as(admin).delete(`/api/email-filters/${allow.body.id}`)).status).toBe(404);
    const audit = await rows("SELECT action FROM audit_logs WHERE action LIKE 'email_filter.%' ORDER BY id");
    expect(audit.map((a) => a.action)).toEqual(['email_filter.created', 'email_filter.created', 'email_filter.updated', 'email_filter.deleted']);
  });

  it('new rules apply on the next sync', async () => {
    fake.addMessage(DESK2, { subject: '[TEST] ignore me', from: { name: 'QA', address: 'qa@example.invalid' } });
    const log = await syncNow(mb2);
    expect(log).toMatchObject({ emailsFetched: 1, emailsFiltered: 1 });
  });

  it('a mailbox that has synced cannot be deleted; an unused one can', async () => {
    expect((await as(admin).delete(`/api/mailboxes/${mb1}`)).status).toBe(409);
    const spare = await as(admin).post('/api/mailboxes', mailboxBody({ emailAddress: 'spare@example.invalid', displayName: 'Spare' }));
    expect((await as(admin).delete(`/api/mailboxes/${spare.body.id}`)).status).toBe(204);
  });
});

describe('integrity and secrecy', () => {
  it('ledger has no duplicates and every sync log is finished with consistent counts', async () => {
    expect(await rows('SELECT mailbox_id, provider_message_id FROM inbound_emails GROUP BY mailbox_id, provider_message_id HAVING COUNT(*) > 1')).toEqual([]);
    expect(await rows('SELECT internet_message_id FROM inbound_emails WHERE internet_message_id IS NOT NULL GROUP BY internet_message_id HAVING COUNT(*) > 1')).toEqual([]);
    expect(await rows("SELECT id FROM email_sync_logs WHERE status = 'RUNNING' OR finished_at IS NULL")).toEqual([]);
    expect(await rows('SELECT id FROM email_sync_logs WHERE emails_filtered + duplicates_skipped > emails_fetched')).toEqual([]);
    expect(await rows("SELECT id FROM inbound_emails WHERE processing_status = 'FILTERED' AND filter_reason IS NULL")).toEqual([]);
  });

  it('no secret or access token ever reached the logs', async () => {
    const all = logLines.join('\n');
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('expired-secret');
    for (const token of fake.issuedTokens) expect(all).not.toContain(token);
    expect(all).not.toMatch(/tok-[0-9a-f]{32}/);
  });
});
