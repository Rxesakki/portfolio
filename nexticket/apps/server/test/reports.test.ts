import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildContext, createApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { JobLock } from '../src/db/job-lock.js';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { GraphClient } from '../src/email/graph-client.js';
import { periodLabel, previousMonthOf } from '../src/reports/data.js';
import { winAnsiSafe } from '../src/reports/pdf.js';
import { fileName, fillTemplate, nextOccurrence } from '../src/reports/service.js';
import { TEST_SETUP_TOKEN, TEST_STORAGE_DIR, testEnv } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';
import { CLIENT, FakeGraph, SECRET, TENANT } from './helpers/fake-graph.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
const fake = new FakeGraph();
const DESK = 'helpdesk@example.invalid';
const STORAGE = path.join(TEST_STORAGE_DIR, 'reports');

interface Actor { token: string; id: number }
let admin: Actor;
let eng: Actor;
let alice: Actor;
let mb: number;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  put: (url: string, body?: object) => request(app).put(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  binary: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  }),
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
async function workbook(bytes: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  return wb;
}
/** Status changes pinned to UTC instants. */
async function ticket(title: string, created: string, changes: [string, string][] = [], extra: object = {}): Promise<number> {
  const res = await as(eng).post('/api/tickets', { title, requester: { userId: alice.id }, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as number;
  await pool.query('UPDATE tickets SET created_at = ? WHERE id = ?', [new Date(created), id]);
  await pool.query("UPDATE ticket_history SET created_at = ? WHERE ticket_id = ?", [new Date(created), id]);
  let last = 'OPEN';
  for (const [status, at] of changes) {
    await pool.query(
      "INSERT INTO ticket_history (ticket_id, actor_user_id, action, field_name, old_value, new_value, created_at) VALUES (?, ?, 'status_changed', 'status', ?, ?, ?)",
      [id, eng.id, last, status, new Date(at)],
    );
    last = status;
  }
  const completed = [...changes].reverse().find(([s]) => s === 'COMPLETED');
  await pool.query(
    'UPDATE tickets SET status = ?, assigned_to = ?, assigned_at = ?, completed_at = ?, resolution_minutes = ?, resolution_notes = ? WHERE id = ?',
    [last, eng.id, new Date(created), last === 'COMPLETED' && completed ? new Date(completed[1]) : null,
      last === 'COMPLETED' && completed ? Math.round((Date.parse(completed[1]) - Date.parse(created)) / 60000) : null,
      last === 'COMPLETED' ? 'done' : null, id],
  );
  await pool.query('DELETE FROM ticket_sla WHERE ticket_id = ?', [id]);
  return id;
}

beforeAll(async () => {
  await rm(STORAGE, { recursive: true, force: true });
  await fake.start();
  fake.addMailbox(DESK);
  db = await createTestDatabase('reports');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  const graph = new GraphClient({ apiUrl: `${fake.url}/v1.0`, loginUrl: fake.url, sleep: async () => {} });
  ctx = buildContext(testEnv({ GRAPH_API_URL: `${fake.url}/v1.0`, GRAPH_LOGIN_URL: fake.url, STORAGE_DIR: STORAGE }), pool, pino({ level: 'silent' }), 'test', { graph });
  ({ app } = createApp(ctx));
  await request(app).post('/api/setup').send({
    fullName: 'Report Admin', email: 'report.admin@example.invalid', username: 'reportadmin', password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  });
  admin = await login('reportadmin', 'Harbor-Lantern-2026');
  const mk = async (username: string, role: string, password: string) => {
    const res = await as(admin).post('/api/users', { fullName: `${username[0]!.toUpperCase()}${username.slice(1)} Tester`, email: `${username}@example.invalid`, username, role, password });
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  eng = await mk('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  alice = await mk('alice', 'NORMAL_USER', 'Maple-Window-8823');
  mb = (await as(admin).post('/api/mailboxes', { displayName: 'IT Helpdesk', emailAddress: DESK, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET })).body.id;

  // November 2025 (IST). Status changes are dated so "status at month end" can be checked.
  await ticket('VPN keeps dropping', '2025-11-03T05:00:00Z', [['IN_PROGRESS', '2025-11-03T06:00:00Z'], ['COMPLETED', '2025-11-04T06:00:00Z']], { category: 'VPN', priority: 'HIGH' });
  await ticket('=HYPERLINK("http://evil.example","click")', '2025-11-10T05:00:00Z', [['IN_PROGRESS', '2025-11-10T06:00:00Z']], { category: 'SOFTWARE' });
  await ticket('Printer offline', '2025-11-20T05:00:00Z', [['WAITING_FOR_RESPONSE', '2025-11-21T06:00:00Z']], { category: 'HARDWARE' });
  // Open at the end of November, completed in December: still "open" in November's report.
  await ticket('Shared drive full', '2025-11-25T05:00:00Z', [['COMPLETED', '2025-12-03T06:00:00Z']], { category: 'SERVER', priority: 'CRITICAL' });
  // Raised in October, still open at the end of November: part of the backlog, not "received".
  await ticket('Old laptop request', '2025-10-15T05:00:00Z', [], { category: 'HARDWARE' });
  // Raised in October, completed in November: counts as completed in November.
  await ticket('Email signature', '2025-10-20T05:00:00Z', [['COMPLETED', '2025-11-02T06:00:00Z']], { category: 'EMAIL' });
  // December: outside the report.
  await ticket('December issue', '2025-12-05T05:00:00Z', [], { category: 'OTHER' });
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
  await fake.stop();
  await rm(STORAGE, { recursive: true, force: true });
});

beforeEach(() => fake.clearInjections());

describe('report helpers', () => {
  it('schedules the 1st at 09:00 IST and reports the previous month', () => {
    const s = { day_of_month: 1, time_of_day: '09:00', timezone: 'Asia/Kolkata' };
    expect(nextOccurrence(s, new Date('2026-11-15T00:00:00Z')).toISOString()).toBe('2026-12-01T03:30:00.000Z');
    expect(nextOccurrence(s, new Date('2026-12-01T03:29:00Z')).toISOString()).toBe('2026-12-01T03:30:00.000Z');
    expect(nextOccurrence(s, new Date('2026-12-01T03:30:00Z')).toISOString()).toBe('2027-01-01T03:30:00.000Z');
    // 23:45 IST on 28 Feb is 18:15 UTC, so at 18:00 UTC it is still ahead; at 18:15 it moves to March.
    expect(nextOccurrence({ ...s, day_of_month: 28, time_of_day: '23:45' }, new Date('2026-02-28T18:00:00Z')).toISOString()).toBe('2026-02-28T18:15:00.000Z');
    expect(nextOccurrence({ ...s, day_of_month: 28, time_of_day: '23:45' }, new Date('2026-02-28T18:15:00Z')).toISOString()).toBe('2026-03-28T18:15:00.000Z');
    expect(previousMonthOf(new Date('2026-12-01T03:30:00Z'))).toBe('2026-11');
    expect(previousMonthOf(new Date('2027-01-01T03:30:00Z'))).toBe('2026-12');
    // 31 Dec 20:00 UTC is already 1 January in India.
    expect(previousMonthOf(new Date('2026-12-31T20:00:00Z'))).toBe('2026-12');
  });
  it('fills placeholders and names files as specified', () => {
    expect(fillTemplate('Monthly IT Support Ticket Report - [Month] [Year]', '2025-11')).toBe('Monthly IT Support Ticket Report - November 2025');
    expect(fileName('2025-11', 'pdf')).toBe('Monthly_Ticket_Report_2025_11.pdf');
    expect(fileName('2025-11', 'xlsx')).toBe('Monthly_Ticket_Report_2025_11.xlsx');
    expect(periodLabel('2026-01').label).toBe('January 2026');
  });
  it('keeps PDF text printable without a Unicode font', () => {
    expect(winAnsiSafe('Café – “ok” ₹ தமிழ் €')).toBe('Café – “ok” ? ????? €');
  });
});

describe('generating a report from real records', () => {
  let id: number;

  it('builds the PDF and the 10-sheet Excel workbook with month-end figures', async () => {
    const res = await as(admin).post('/api/reports/generate', { period: '2025-11' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    id = res.body.id;
    expect(res.body).toMatchObject({ period: '2025-11', periodLabel: 'November 2025', trigger: 'MANUAL', generationStatus: 'SUCCESS', pdfStatus: 'GENERATED', excelStatus: 'GENERATED', deliveryStatus: 'NOT_REQUESTED' });
    expect(res.body.summary).toMatchObject({
      received: 4, completed: 2, openAtEnd: 2, inProgressAtEnd: 1, waitingAtEnd: 1, pendingAtEnd: 4,
    });

    const pdf = await as(admin).binary(`/api/reports/history/${id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toBe('attachment; filename="Monthly_Ticket_Report_2025_11.pdf"');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const xlsx = await as(admin).binary(`/api/reports/history/${id}/excel`);
    expect(xlsx.headers['content-disposition']).toBe('attachment; filename="Monthly_Ticket_Report_2025_11.xlsx"');
    const wb = await workbook(xlsx.body as Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Monthly Summary', 'All Tickets', 'Open Tickets', 'In Progress', 'Waiting for Response', 'Completed',
      'Engineer Analysis', 'Requester Analysis', 'Category Analysis', 'SLA Analysis',
    ]);
    const titles = (name: string) => wb.getWorksheet(name)!.getColumn(3).values.slice(2).map(String);
    expect(titles('All Tickets').sort()).toEqual(['=HYPERLINK("http://evil.example","click")', 'Printer offline', 'Shared drive full', 'VPN keeps dropping']);
    expect(titles('Open Tickets').sort()).toEqual(['Old laptop request', 'Shared drive full']); // backlog included
    expect(titles('In Progress')).toEqual(['=HYPERLINK("http://evil.example","click")']);
    expect(titles('Waiting for Response')).toEqual(['Printer offline']);
    expect(titles('Completed').sort()).toEqual(['Email signature', 'VPN keeps dropping']);
    // Completed in December, so open in November's report.
    const shared = wb.getWorksheet('All Tickets')!.getRows(2, 4)!.find((r) => r.getCell(3).value === 'Shared drive full')!;
    expect(shared.getCell(9).value).toBe('Open');
    // A formula-looking subject is stored as text, never as a formula.
    const evil = wb.getWorksheet('All Tickets')!.getRows(2, 4)!.find((r) => String(r.getCell(3).value).startsWith('='))!;
    expect(evil.getCell(3).type).toBe(ExcelJS.ValueType.String);
    expect(evil.getCell(3).formula).toBeUndefined();
    // Summary sheet figures.
    const summary = wb.getWorksheet('Monthly Summary')!;
    const value = (label: string) => summary.getRows(1, summary.rowCount)!.find((r) => r.getCell(1).value === label)?.getCell(2).value;
    expect(value('Tickets received')).toBe(4);
    expect(value('Pending at period end (all open work)')).toBe(4);
    // Created time is IST wall-clock: 05:00 UTC on 3 Nov is 10:30 IST.
    const vpn = wb.getWorksheet('All Tickets')!.getRows(2, 4)!.find((r) => r.getCell(3).value === 'VPN keeps dropping')!;
    expect((vpn.getCell(2).value as Date).toISOString()).toBe('2025-11-03T10:30:00.000Z');
  });

  it('report files are stored outside the database and the history has a preview', async () => {
    const [h] = await rows('SELECT pdf_storage_key, excel_storage_key FROM report_history WHERE id = ?', [id]);
    expect(h!.pdf_storage_key).toMatch(/^reports\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/);
    expect(existsSync(ctx.storage.resolve(h!.pdf_storage_key))).toBe(true);
    const detail = await as(admin).get(`/api/reports/history/${id}`);
    expect(detail.body).toMatchObject({ deliveryLogs: [], summary: { received: 4, previous: { label: 'October 2025', received: 2 } } });
  });

  it('refuses future months and a second generation of a month already being built', async () => {
    expect((await as(admin).post('/api/reports/generate', { period: '2099-01' })).status).toBe(400);
    expect((await as(admin).post('/api/reports/generate', { period: '2025-13' })).status).toBe(400);
    const other = new JobLock(pool, 'other-server:1:x');
    expect(await other.acquire('report:2025-10', 60)).toBe(true);
    const busy = await as(admin).post('/api/reports/generate', { period: '2025-10' });
    expect(busy.status).toBe(409);
    await other.release('report:2025-10');
  });

  it('is for report permissions only', async () => {
    expect((await as(eng).get('/api/reports/history')).status).toBe(403);
    expect((await as(eng).post('/api/reports/generate', {})).status).toBe(403);
    expect((await as(alice).get(`/api/reports/history/${id}/pdf`)).status).toBe(403);
    expect((await as(eng).get('/api/reports/schedule')).status).toBe(403);
  });
});

describe('report settings and delivery', () => {
  const settings = (over: object = {}) => ({
    isEnabled: true, dayOfMonth: 1, timeOfDay: '09:00', senderMailboxId: mb, senderDisplayName: 'IT Support',
    subjectTemplate: 'Monthly IT Support Ticket Report - [Month] [Year]',
    bodyTemplate: 'Dear Team,\n\nPlease find attached the monthly IT Support Ticket Report for [Month] [Year].\n\nRegards,\nIT Support Team',
    attachmentFormat: 'BOTH', recipients: { to: ['cio@example.invalid', 'ops@example.invalid'], cc: ['audit@example.invalid', 'CIO@example.invalid'], bcc: [] },
    ...over,
  });

  it('validates and saves the schedule; the next run is the 1st at 09:00 IST', async () => {
    expect((await as(admin).put('/api/reports/schedule', settings({ senderMailboxId: null }))).status).toBe(400);
    expect((await as(admin).put('/api/reports/schedule', settings({ recipients: { to: [], cc: [], bcc: [] } }))).status).toBe(400);
    expect((await as(admin).put('/api/reports/schedule', settings({ dayOfMonth: 31 }))).status).toBe(400);
    expect((await as(admin).put('/api/reports/schedule', settings({ timeOfDay: '9am' }))).status).toBe(400);
    expect((await as(admin).put('/api/reports/schedule', settings({ senderMailboxId: 999 }))).status).toBe(400);
    const res = await as(admin).put('/api/reports/schedule', settings());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(new Date(res.body.nextRunAt).toISOString()).toMatch(/-01T03:30:00\.000Z$/);
    const got = await as(admin).get('/api/reports/schedule');
    expect(got.body).toMatchObject({ isEnabled: true, timeOfDay: '09:00', senderMailboxId: mb, recipients: { to: ['cio@example.invalid', 'ops@example.invalid'], cc: ['audit@example.invalid'] } });
    expect(got.body.mailboxes).toEqual([{ id: mb, displayName: 'IT Helpdesk', emailAddress: DESK, ready: true }]);
  });

  it('sends a test email to the receivers', async () => {
    fake.sent.length = 0;
    const res = await as(admin).post('/api/reports/schedule/test-email');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.sent[0]).toMatchObject({ mailbox: DESK, body: { message: { subject: 'NexTicket report delivery test', toRecipients: [{ emailAddress: { address: 'cio@example.invalid' } }, { emailAddress: { address: 'ops@example.invalid' } }] } } });
  });

  it('the scheduler generates last month once, sends both files, and moves to next month', async () => {
    await pool.query("UPDATE report_schedules SET next_run_at = '2025-12-01 03:30:00.000'");
    await pool.query('DELETE FROM notifications');
    fake.sent.length = 0;
    const now = new Date('2025-12-01T03:31:00Z');
    // Two servers ticking at once: the month is still generated and sent once.
    const [a, b] = await Promise.all([ctx.reports.tick(now), ctx.reports.tick(now)]);
    expect([a.generated, b.generated].filter(Boolean)).toHaveLength(1);
    const scheduled = await rows("SELECT * FROM report_history WHERE trigger_type = 'SCHEDULED'");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ report_period: '2025-11', dedupe_key: expect.stringMatching(/:2025-11$/), delivery_status: 'SENT', delivery_attempts: 1 });
    expect(fake.sent).toHaveLength(1);
    const msg = fake.sent[0]!.body.message;
    expect(msg.subject).toBe('Monthly IT Support Ticket Report - November 2025');
    expect(msg.body.content).toContain('monthly IT Support Ticket Report for November 2025');
    expect(msg.attachments.map((x: { name: string }) => x.name)).toEqual(['Monthly_Ticket_Report_2025_11.pdf', 'Monthly_Ticket_Report_2025_11.xlsx']);
    expect(msg.ccRecipients).toEqual([{ emailAddress: { address: 'audit@example.invalid' } }]);
    const [s] = await rows('SELECT next_run_at FROM report_schedules');
    expect(new Date(s!.next_run_at).toISOString()).toBe('2026-01-01T03:30:00.000Z');
    expect((await rows("SELECT type FROM notifications WHERE user_id = ?", [admin.id])).map((n) => n.type)).toEqual(['REPORT_GENERATED']);

    // Due again for the same month (e.g. a restored clock): nothing is generated twice.
    await pool.query("UPDATE report_schedules SET next_run_at = '2025-12-01 03:30:00.000'");
    expect((await ctx.reports.tick(now)).generated).toBeNull();
    expect(await rows("SELECT id FROM report_history WHERE trigger_type = 'SCHEDULED'")).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
  });

  it('a failed delivery is logged, notified and retried automatically with backoff', async () => {
    await pool.query("UPDATE report_schedules SET next_run_at = '2026-01-01 03:30:00.000'");
    fake.inject((req) => req.method === 'POST' && req.path.endsWith('/sendMail'), 500, { times: 1 });
    const jan = new Date('2026-01-01T03:31:00Z');
    await ctx.reports.tick(jan);
    const [h] = await rows("SELECT * FROM report_history WHERE report_period = '2025-12' AND trigger_type = 'SCHEDULED'");
    expect(h).toMatchObject({ delivery_status: 'FAILED', delivery_attempts: 1 });
    expect(h!.error_message).toMatch(/returned 500/);
    expect((await rows("SELECT type FROM notifications WHERE type = 'REPORT_FAILED'"))).toHaveLength(1);

    await ctx.reports.tick(new Date(Date.now() + 5 * 60_000)); // too soon (attempts are stamped with the database clock)
    expect((await rows('SELECT delivery_attempts FROM report_history WHERE id = ?', [h!.id]))[0]!.delivery_attempts).toBe(1);
    await ctx.reports.tick(new Date(Date.now() + 16 * 60_000)); // after the 15-minute wait
    const logs = await as(admin).get(`/api/reports/history/${h!.id}`);
    expect(logs.body).toMatchObject({ deliveryStatus: 'SENT', deliveryAttempts: 2 });
    expect(logs.body.deliveryLogs.map((l: { status: string; by: string }) => `${l.status}:${l.by}`)).toEqual(['FAILED:Scheduler', 'SENT:Scheduler']);
  });

  it('stops retrying after three attempts; an administrator can resend', async () => {
    const res = await as(admin).post('/api/reports/generate', { period: '2025-10', send: false });
    const id = res.body.id;
    fake.inject((req) => req.method === 'POST' && req.path.endsWith('/sendMail'), 500, { times: 10 });
    await pool.query("UPDATE report_history SET trigger_type = 'RETRY' WHERE id = ?", [id]);
    expect((await as(admin).post(`/api/reports/history/${id}/send`)).body.deliveryStatus).toBe('FAILED');
    for (let i = 0; i < 4; i++) await ctx.reports.tick(new Date(Date.now() + (i + 1) * 70 * 60_000));
    expect((await rows('SELECT delivery_attempts FROM report_history WHERE id = ?', [id]))[0]!.delivery_attempts).toBe(3);
    fake.clearInjections();
    const resend = await as(admin).post(`/api/reports/history/${id}/send`);
    expect(resend.body).toMatchObject({ deliveryStatus: 'SENT', deliveryAttempts: 4 });
    expect(resend.body.deliveryLogs.at(-1)).toMatchObject({ status: 'SENT', by: 'Report Admin' });
  });

  it('does not send files larger than Outlook accepts, and says why', async () => {
    const res = await as(admin).post('/api/reports/generate', { period: '2025-08' });
    const [h] = await rows('SELECT pdf_storage_key FROM report_history WHERE id = ?', [res.body.id]);
    await writeFile(ctx.storage.resolve(h!.pdf_storage_key), Buffer.alloc(3 * 1024 * 1024));
    const before = fake.sent.length;
    const out = await as(admin).post(`/api/reports/history/${res.body.id}/send`);
    expect(out.body).toMatchObject({ deliveryStatus: 'FAILED', error: expect.stringMatching(/up to 3 MB/) });
    expect(out.body.deliveryLogs).toEqual([expect.objectContaining({ status: 'FAILED', error: expect.stringMatching(/up to 3 MB/) })]);
    expect(fake.sent.length).toBe(before);
  });

  it('history lists every run with sender, receivers and statuses', async () => {
    const res = await as(admin).get('/api/reports/history');
    expect(res.body.total).toBeGreaterThanOrEqual(4);
    const sent = res.body.items.find((x: { trigger: string; deliveryStatus: string }) => x.trigger === 'SCHEDULED' && x.deliveryStatus === 'SENT');
    expect(sent).toMatchObject({ sender: DESK, recipients: { to: ['cio@example.invalid', 'ops@example.invalid'], cc: ['audit@example.invalid'], bcc: [] }, pdfStatus: 'GENERATED', excelStatus: 'GENERATED' });
  });

  it('PDF-only schedules skip the Excel file', async () => {
    await as(admin).put('/api/reports/schedule', settings({ attachmentFormat: 'PDF' }));
    const res = await as(admin).post('/api/reports/generate', { period: '2025-09' });
    expect(res.body).toMatchObject({ pdfStatus: 'GENERATED', excelStatus: 'SKIPPED' });
    expect((await as(admin).get(`/api/reports/history/${res.body.id}/excel`)).status).toBe(404);
  });
});

describe('analytics export', () => {
  const q = '/api/analytics/export?range=custom&from=2025-11-01&to=2025-11-30';
  it('admins get every section; engineers get no requester data; normal users get nothing', async () => {
    const full = await workbook((await as(admin).binary(`${q}&format=xlsx`)).body as Buffer);
    expect(full.worksheets.map((w) => w.name)).toContain('Requester Analysis');
    expect(full.worksheets[0]!.name).toBe('Summary');
    const engRes = await as(eng).binary(`${q}&format=xlsx`);
    expect(engRes.headers['content-disposition']).toBe('attachment; filename="NexTicket_Analytics_2025-11-01_to_2025-11-30.xlsx"');
    expect((await workbook(engRes.body as Buffer)).worksheets.map((w) => w.name)).not.toContain('Requester Analysis');
    const pdf = await as(eng).binary(`${q}&format=pdf`);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await as(alice).get(`${q}&format=pdf`)).status).toBe(403);
    expect((await as(admin).get(`${q}&format=docx`)).status).toBe(400);
    // Dates are validated like the Analytics page (no server error, nothing odd in the file name).
    expect((await as(admin).get('/api/analytics/export?format=xlsx&range=custom&from=2026-02-30&to=2026-03-01')).status).toBe(400);
    expect((await as(admin).get('/api/analytics/export?format=pdf&range=custom&from=2026-01-01%22x&to=2026-03-01')).status).toBe(400);
  });
});

describe('a month still in progress', () => {
  it('counts as overdue only tickets already past their due time, not ones due later this month', async () => {
    const { buildReportData, monthRange } = await import('../src/reports/data.js');
    const period = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(new Date());
    const res = await as(eng).post('/api/tickets', { title: 'Due later this month', requester: { userId: alice.id }, priority: 'LOW' });
    const id = res.body.id as number;
    // Due in an hour: not overdue yet, even though that is before the end of the month.
    await pool.query('UPDATE ticket_sla SET resolution_due_at = UTC_TIMESTAMP(3) + INTERVAL 1 HOUR WHERE ticket_id = ?', [id]);
    const report = () => buildReportData(pool, { kind: 'monthly', period, range: monthRange(period) });
    const before = (await report()).summary.overdueAtEnd;
    await pool.query('UPDATE ticket_sla SET resolution_due_at = UTC_TIMESTAMP(3) - INTERVAL 1 HOUR WHERE ticket_id = ?', [id]);
    expect((await report()).summary.overdueAtEnd).toBe(before + 1);
    await pool.query('DELETE FROM ticket_history WHERE ticket_id = ?', [id]);
    await pool.query('DELETE FROM ticket_sla WHERE ticket_id = ?', [id]);
    await pool.query('DELETE FROM tickets WHERE id = ?', [id]);
  });
});
