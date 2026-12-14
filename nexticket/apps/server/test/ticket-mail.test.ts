import { createHash } from 'node:crypto';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildContext, createApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { GraphClient } from '../src/email/graph-client.js';
import type { EmailSyncService } from '../src/email/sync.js';
import { TEST_SETUP_TOKEN, TEST_STORAGE_DIR, testEnv } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';
import { CLIENT, FakeGraph, SECRET, TENANT, type FakeMessage } from './helpers/fake-graph.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
let emailSync: EmailSyncService;
const fake = new FakeGraph();
const DESK = 'helpdesk@example.invalid';
const STORAGE = path.join(TEST_STORAGE_DIR, 'ticket-mail');

interface Actor { token: string; id: number }
let admin: Actor;
let eng1: Actor;
let eng2: Actor;
let alice: Actor;
let bob: Actor;
let mb: number;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  patch: (url: string, body?: object) => request(app).patch(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  delete: (url: string) => request(app).delete(url).set('Authorization', `Bearer ${a.token}`),
  upload: (url: string, bytes: Buffer, type = 'application/octet-stream') =>
    request(app).post(url).set('Authorization', `Bearer ${a.token}`).set('Content-Type', type).send(bytes),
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
async function sync() {
  const res = await as(admin).post(`/api/mailboxes/${mb}/sync`);
  expect(res.status).toBe(202);
  await emailSync.drain();
}
async function files(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(path.resolve(p));
    }
  };
  await walk(STORAGE);
  return out.sort();
}

let original: FakeMessage;
let ticketId: number;
let ticketNumber: string;
let manualTicketId: number;

beforeAll(async () => {
  await rm(STORAGE, { recursive: true, force: true });
  await fake.start();
  fake.addMailbox(DESK);
  db = await createTestDatabase('ticketmail');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  const graph = new GraphClient({ apiUrl: `${fake.url}/v1.0`, loginUrl: fake.url, sleep: async () => {} });
  ctx = buildContext(testEnv({ GRAPH_API_URL: `${fake.url}/v1.0`, GRAPH_LOGIN_URL: fake.url, STORAGE_DIR: STORAGE }), pool, pino({ level: 'silent' }), 'test', { graph });
  ({ app, emailSync } = createApp(ctx));
  expect((await request(app).post('/api/setup').send({
    fullName: 'Desk Admin', email: 'desk.admin@example.invalid', username: 'deskadmin', password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  })).status).toBe(201);
  admin = await login('deskadmin', 'Harbor-Lantern-2026');
  const mk = async (username: string, role: string, password: string) => {
    const res = await as(admin).post('/api/users', { fullName: `${username} Tester`, email: `${username}@example.invalid`, username, role, password });
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  eng1 = await mk('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  eng2 = await mk('engtwo', 'IT_ENGINEER', 'Silver-Compass-9031');
  alice = await mk('alice', 'NORMAL_USER', 'Maple-Window-8823');
  bob = await mk('bob', 'NORMAL_USER', 'River-Stone-5512');
  mb = (await as(admin).post('/api/mailboxes', { displayName: 'IT Helpdesk', emailAddress: DESK, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET })).body.id;

  original = fake.addMessage(DESK, {
    subject: 'VPN error 809',
    from: { name: 'Alice Tester', address: 'alice@example.invalid' },
    to: [DESK, 'colleague@example.invalid'],
    cc: ['manager@example.invalid'],
    hasAttachments: true,
    body: {
      contentType: 'html',
      content: `<html><head><style>body{background:url(https://evil.example/x)}</style><script>steal()</script></head><body>
        <p style="color:red;position:fixed">VPN fails with <b>error 809</b>.</p>
        <a href="javascript:alert(1)">click</a> <a href="https://intranet.example/help">help</a>
        <img src="https://tracker.example/pixel.gif" width="1"><img src="cid:shot1" onerror="alert(1)" alt="screenshot">
        <iframe src="https://evil.example"></iframe><form action="https://evil.example"><input name="p"></form></body></html>`,
    },
    attachments: [{ id: 'IMG1', name: 'shot1.png', contentType: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]), isInline: true, contentId: 'shot1' }],
  });
  await sync();
  const [t] = await rows('SELECT id, ticket_number FROM tickets WHERE title = ?', ['VPN error 809']);
  ticketId = Number(t!.id);
  ticketNumber = t!.ticket_number;
  manualTicketId = (await as(eng1).post('/api/tickets', { title: 'Laptop battery swelling', requester: { userId: alice.id } })).body.id;
});

afterAll(async () => {
  await emailSync?.drain();
  await pool?.end();
  await db?.drop();
  await fake.stop();
  await rm(STORAGE, { recursive: true, force: true });
});

beforeEach(() => fake.clearInjections());

const replies = (id = ticketId) => `/api/tickets/${id}/replies`;

describe('replies need a draft and an explicit confirmation', () => {
  let draft: number;

  it('a draft resolves recipients and subject, escapes the text, quotes the original, and sends nothing', async () => {
    fake.sent.length = 0;
    const res = await as(eng1).post(replies(), { type: 'REPLY', body: 'Hi Alice,\n\nPlease update to <b>v7.4</b> & retry.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    draft = res.body.id;
    expect(res.body).toMatchObject({
      type: 'REPLY', status: 'DRAFT', to: ['alice@example.invalid'], cc: [], bcc: [],
      subject: `RE: [${ticketNumber}] VPN error 809`, from: { email: DESK }, mailbox: { id: mb }, approvedAt: null,
    });
    expect(res.body.bodyHtml).toContain('<p>Hi Alice,</p>');
    expect(res.body.bodyHtml).toContain('&lt;b&gt;v7.4&lt;/b&gt; &amp; retry.');
    expect(res.body.bodyHtml).toMatch(/On .* \(IST\), Alice Tester &lt;alice@example.invalid&gt; wrote:/);
    expect(fake.sent).toEqual([]);
  });

  it('requesters cannot draft, and never see drafts', async () => {
    expect((await as(alice).post(replies(), { type: 'REPLY', body: 'x' })).status).toBe(403);
    const mine = await as(alice).get(`/api/tickets/${ticketId}/messages`);
    expect(mine.body.items.map((m: { direction: string }) => m.direction)).toEqual(['INBOUND']);
    const staff = await as(eng2).get(`/api/tickets/${ticketId}/messages`);
    expect(staff.body.items.map((m: { sendStatus: string }) => m.sendStatus)).toEqual(['RECEIVED', 'DRAFT']);
  });

  it('only the author or a supervisor may change it', async () => {
    expect((await as(eng2).patch(`${replies()}/${draft}`, { body: 'hijack' })).status).toBe(403);
    expect((await as(eng2).post(`${replies()}/${draft}/send`, { confirm: true })).status).toBe(403);
    const edited = await as(eng1).patch(`${replies()}/${draft}`, { body: 'Hi Alice, please update to v7.4.', bcc: ['audit@example.invalid', DESK] });
    expect(edited.body).toMatchObject({ bodyText: 'Hi Alice, please update to v7.4.', bcc: ['audit@example.invalid'] });
    expect((await as(admin).patch(`${replies()}/${draft}`, { cc: ['manager@example.invalid'] })).status).toBe(200);
  });

  it('sending without confirmation is refused', async () => {
    expect((await as(eng1).post(`${replies()}/${draft}/send`)).status).toBe(400);
    expect((await as(eng1).post(`${replies()}/${draft}/send`, { confirm: 'yes' })).status).toBe(400);
    expect(fake.sent).toEqual([]);
  });

  it('confirmed: replies on the original in Outlook, records approval and first response', async () => {
    expect((await rows('SELECT first_response_at FROM tickets WHERE id = ?', [ticketId]))[0]!.first_response_at).toBeNull();
    const res = await as(eng1).post(`${replies()}/${draft}/send`, { confirm: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'SENT', approvedBy: { id: eng1.id } });
    expect(res.body.sentAt).toBeTruthy();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({
      action: 'reply', messageId: original.id, mailbox: DESK,
      body: { message: {
        subject: `RE: [${ticketNumber}] VPN error 809`,
        toRecipients: [{ emailAddress: { address: 'alice@example.invalid' } }],
        ccRecipients: [{ emailAddress: { address: 'manager@example.invalid' } }],
        bccRecipients: [{ emailAddress: { address: 'audit@example.invalid' } }],
        body: { contentType: 'HTML' },
      } },
    });
    expect((await rows('SELECT first_response_at FROM tickets WHERE id = ?', [ticketId]))[0]!.first_response_at).toBeTruthy();
    const [h] = await rows("SELECT is_internal, actor_user_id, metadata FROM ticket_history WHERE ticket_id = ? AND action = 'reply_sent'", [ticketId]);
    expect(h).toMatchObject({ is_internal: 0, actor_user_id: eng1.id, metadata: { type: 'REPLY', to: ['alice@example.invalid'] } });
    expect(JSON.stringify(h!.metadata)).not.toContain('audit@'); // bcc stays out of what requesters can see
  });

  it('a sent reply cannot be sent again, edited or discarded', async () => {
    expect((await as(eng1).post(`${replies()}/${draft}/send`, { confirm: true })).status).toBe(409);
    expect((await as(eng1).patch(`${replies()}/${draft}`, { body: 'x' })).status).toBe(409);
    expect((await as(eng1).delete(`${replies()}/${draft}`)).status).toBe(409);
    expect(fake.sent).toHaveLength(1);
  });

  it('two simultaneous sends of one draft send it once', async () => {
    const d = (await as(eng1).post(replies(), { type: 'REPLY', body: 'Any update?' })).body.id;
    fake.sent.length = 0;
    const [a, b] = await Promise.all([
      as(eng1).post(`${replies()}/${d}/send`, { confirm: true }),
      as(eng1).post(`${replies()}/${d}/send`, { confirm: true }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(fake.sent).toHaveLength(1);
  });

  it('the requester sees sent replies (without bcc), and the database refuses unapproved sends', async () => {
    const mine = await as(alice).get(`/api/tickets/${ticketId}/messages`);
    const out = mine.body.items.filter((m: { direction: string }) => m.direction === 'OUTBOUND');
    expect(out).toHaveLength(2);
    expect(JSON.stringify(mine.body)).not.toContain('audit@example.invalid');
    const d = (await as(eng1).post(replies(), { type: 'REPLY', body: 'draft only' })).body.id;
    await expect(pool.query("UPDATE ticket_messages SET send_status = 'SENT' WHERE id = ?", [d])).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
    expect((await as(eng1).delete(`${replies()}/${d}`)).status).toBe(204);
    expect((await rows('SELECT id FROM ticket_messages WHERE id = ?', [d]))).toEqual([]);
  });
});

describe('reply all, forward and recipients', () => {
  it('reply all keeps everyone except NexTicket\'s own mailboxes', async () => {
    const res = await as(eng1).post(replies(), { type: 'REPLY_ALL', body: 'Thanks all.' });
    expect(res.body).toMatchObject({ to: ['alice@example.invalid', 'colleague@example.invalid'], cc: ['manager@example.invalid'] });
    fake.sent.length = 0;
    await as(eng1).post(`${replies()}/${res.body.id}/send`, { confirm: true });
    expect(fake.sent[0]).toMatchObject({ action: 'replyAll', messageId: original.id });
  });

  it('forward needs a recipient and uses an FW subject', async () => {
    expect((await as(eng1).post(replies(), { type: 'FORWARD', body: 'FYI' })).status).toBe(400);
    const res = await as(eng1).post(replies(), { type: 'FORWARD', body: 'Vendor, please check.', to: ['support@vendor.example'] });
    expect(res.body.subject).toBe(`FW: [${ticketNumber}] VPN error 809`);
    fake.sent.length = 0;
    await as(eng1).post(`${replies()}/${res.body.id}/send`, { confirm: true });
    expect(fake.sent[0]).toMatchObject({ action: 'forward', body: { message: { toRecipients: [{ emailAddress: { address: 'support@vendor.example' } }] } } });
    // Forwards go to third parties (often with internal notes): staff see them, the requester doesn't.
    const fwId = res.body.id;
    expect((await as(eng2).get(`/api/tickets/${ticketId}/messages`)).body.items.map((m: { id: number }) => m.id)).toContain(fwId);
    expect((await as(alice).get(`/api/tickets/${ticketId}/messages`)).body.items.map((m: { id: number }) => m.id)).not.toContain(fwId);
    expect((await as(alice).get(`/api/tickets/${ticketId}/messages/${fwId}/original`)).status).toBe(404);
  });

  it('validates recipients', async () => {
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', to: [DESK] })).status).toBe(400);
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', to: ['not-an-email'] })).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `u${i}@example.invalid`);
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', to: many })).status).toBe(400);
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: '   ' })).status).toBe(400);
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', replyToMessageId: 999999 })).status).toBe(400);
  });

  it('a ticket without an email gets a new email with the ticket number in the subject', async () => {
    const res = await as(eng1).post(replies(manualTicketId), { type: 'REPLY', body: 'Please bring the laptop to IT.' });
    expect(res.body).toMatchObject({ to: ['alice@example.invalid'], subject: expect.stringMatching(/^\[TKT-\d{4}-\d{6}\] Laptop battery swelling$/) });
    fake.sent.length = 0;
    await as(eng1).post(`${replies(manualTicketId)}/${res.body.id}/send`, { confirm: true });
    expect(fake.sent[0]!.action).toBeUndefined(); // sendMail, not a reply
    expect(fake.sent[0]).toMatchObject({ mailbox: DESK, body: { saveToSentItems: true } });
  });

  it('if the original was deleted in Outlook, the reply goes out as a new email in the thread', async () => {
    const other = fake.addMessage(DESK, { subject: 'Printer offline', from: { name: 'Alice', address: 'alice@example.invalid' } });
    await sync();
    const t = (await rows("SELECT id FROM tickets WHERE title = 'Printer offline'"))[0]!.id;
    const d = (await as(eng1).post(replies(t), { type: 'REPLY', body: 'Restarted the spooler.' })).body.id;
    fake.deleteMessage(DESK, other.id);
    fake.sent.length = 0;
    const res = await as(eng1).post(`${replies(t)}/${d}/send`, { confirm: true });
    expect(res.status).toBe(200);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.action).toBeUndefined();
    const [h] = await rows("SELECT metadata FROM ticket_history WHERE ticket_id = ? AND action = 'reply_sent'", [t]);
    expect(h!.metadata).toMatchObject({ sentAsNewEmail: true });
  });

  it('the requester answering our reply threads back onto the ticket by the subject token', async () => {
    const answer = fake.addMessage(DESK, { subject: `RE: RE: [${ticketNumber}] VPN error 809`, from: { name: 'Alice', address: 'alice@example.invalid' }, conversationId: 'new-conv' });
    await sync();
    expect((await rows('SELECT ticket_id, processing_status FROM inbound_emails WHERE provider_message_id = ?', [answer.id]))[0])
      .toMatchObject({ ticket_id: ticketId, processing_status: 'APPENDED_TO_TICKET' });
  });
});

describe('failed sends', () => {
  it('a Graph failure marks the reply FAILED; editing withdraws approval; a confirmed resend works', async () => {
    const d = (await as(eng1).post(replies(), { type: 'REPLY', body: 'Retry test' })).body.id;
    fake.inject((req) => req.method === 'POST' && req.path.endsWith('/reply'), 500, { times: 1 });
    const failed = await as(eng1).post(`${replies()}/${d}/send`, { confirm: true });
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('SEND_FAILED');
    expect(failed.body.error.details.reply).toMatchObject({ status: 'FAILED', sendError: expect.stringMatching(/returned 500/) });
    const [h] = await rows("SELECT is_internal FROM ticket_history WHERE ticket_id = ? AND action = 'reply_failed'", [ticketId]);
    expect(h!.is_internal).toBe(1);
    const edited = await as(eng1).patch(`${replies()}/${d}`, { body: 'Retry test (edited)' });
    expect(edited.body).toMatchObject({ status: 'DRAFT', approvedAt: null, sendError: null });
    const ok = await as(eng1).post(`${replies()}/${d}/send`, { confirm: true });
    expect(ok.body.status).toBe('SENT');
  });

  it('expired credentials fail the send without leaking anything', async () => {
    const d = (await as(eng1).post(replies(), { type: 'REPLY', body: 'Creds test' })).body.id;
    await as(admin).patch(`/api/mailboxes/${mb}`, { clientSecret: 'expired-secret-value' });
    const res = await as(eng1).post(`${replies()}/${d}/send`, { confirm: true });
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('expired-secret-value');
    await as(admin).patch(`/api/mailboxes/${mb}`, { clientSecret: SECRET });
    expect((await as(eng1).post(`${replies()}/${d}/send`, { confirm: true })).body.status).toBe('SENT');
  });
});

describe('view original email', () => {
  it('returns sanitised HTML: no scripts, handlers, forms, frames or remote images; inline images mapped', async () => {
    const [m] = await rows("SELECT id FROM ticket_messages WHERE ticket_id = ? AND message_type = 'ORIGINAL'", [ticketId]);
    const res = await as(alice).get(`/api/tickets/${ticketId}/messages/${m!.id}/original`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain('sandbox');
    const html: string = res.body.html;
    for (const bad of ['<script', 'steal()', 'onerror', 'javascript:', '<iframe', '<form', '<input', '<style', 'tracker.example', 'position:fixed', 'evil.example']) {
      expect(html, bad).not.toContain(bad);
    }
    expect(html).toContain('<b>error 809</b>');
    expect(html).toContain('style="color:red"');
    expect(html).toContain('href="https://intranet.example/help" target="_blank" rel="noopener noreferrer nofollow"');
    expect(html).toContain('src="cid:shot1"');
    expect(res.body.blockedRemoteImages).toBe(1);
    const [att] = await rows("SELECT id FROM ticket_attachments WHERE content_id = 'shot1'");
    expect(res.body.inlineImages).toEqual([{ contentId: 'shot1', attachmentId: Number(att!.id) }]);
    expect(res.body).not.toHaveProperty('bcc');
  });

  it('only people who can see the ticket can view it; requesters never see drafts', async () => {
    const [m] = await rows("SELECT id FROM ticket_messages WHERE ticket_id = ? AND message_type = 'ORIGINAL'", [ticketId]);
    expect((await as(bob).get(`/api/tickets/${ticketId}/messages/${m!.id}/original`)).status).toBe(404);
    const d = (await as(eng1).post(replies(), { type: 'REPLY', body: 'unsent' })).body.id;
    expect((await as(alice).get(`/api/tickets/${ticketId}/messages/${d}/original`)).status).toBe(404);
    expect((await as(eng2).get(`/api/tickets/${ticketId}/messages/${d}/original`)).status).toBe(200);
    await as(eng1).delete(`${replies()}/${d}`);
  });
});

describe('attachments', () => {
  const pdf = Buffer.from('%PDF-1.7 quarterly report');
  let attId: number;

  it('a requester uploads to their own ticket and downloads it back intact', async () => {
    const up = await as(alice).upload(`/api/tickets/${ticketId}/attachments?filename=${encodeURIComponent('../../Quarterly Report.pdf')}`, pdf);
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    attId = up.body.id;
    expect(up.body).toMatchObject({ name: 'Quarterly Report.pdf', sizeBytes: pdf.length, scanStatus: 'PENDING', uploadedBy: { id: alice.id } });
    expect(up.body).not.toHaveProperty('visibility');
    const dl = await as(alice).get(`/api/tickets/${ticketId}/attachments/${attId}/download`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(dl.status).toBe(200);
    expect(Buffer.compare(dl.body as Buffer, pdf)).toBe(0);
    expect(dl.headers['content-type']).toBe('application/octet-stream');
    expect(dl.headers['content-disposition']).toBe(`attachment; filename="Quarterly Report.pdf"; filename*=UTF-8''Quarterly%20Report.pdf`);
    expect(dl.headers['content-security-policy']).toContain('sandbox');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(dl.headers['x-nexticket-sha256']).toBe(createHash('sha256').update(pdf).digest('hex'));
    const [h] = await rows("SELECT is_internal FROM ticket_history WHERE ticket_id = ? AND action = 'attachment_uploaded'", [ticketId]);
    expect(h!.is_internal).toBe(0);
  });

  it('refuses disallowed types, disguised executables, empty files and the wrong content type', async () => {
    const url = (name: string) => `/api/tickets/${ticketId}/attachments?filename=${encodeURIComponent(name)}`;
    expect((await as(alice).upload(url('tool.exe'), Buffer.from('hello'))).status).toBe(400);
    const disguised = await as(alice).upload(url('invoice.pdf'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]));
    expect(disguised.status).toBe(400);
    expect(disguised.body.error.message).toMatch(/executable/);
    expect((await as(alice).upload(url('elf.log'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]))).status).toBe(400);
    expect((await as(alice).upload(url('empty.txt'), Buffer.alloc(0))).status).toBe(400);
    expect((await as(alice).upload(url('x.txt'), Buffer.from('{}'), 'application/json')).status).toBe(415);
    expect((await as(alice).upload(`/api/tickets/${ticketId}/attachments`, Buffer.from('x'))).status).toBe(400);
  });

  it('applies the configured size limit', async () => {
    await pool.query("UPDATE application_settings SET setting_value = CAST('1' AS JSON) WHERE setting_key = 'attachments.max_size_mb'");
    ctx.settings.invalidate();
    try {
      const big = await as(alice).upload(`/api/tickets/${ticketId}/attachments?filename=big.zip`, Buffer.alloc(1_100_000, 1));
      expect(big.status).toBe(400);
      expect(big.body.error.message).toMatch(/larger than 1 MB/);
    } finally {
      await pool.query("UPDATE application_settings SET setting_value = CAST('25' AS JSON) WHERE setting_key = 'attachments.max_size_mb'");
      ctx.settings.invalidate();
    }
  });

  it('internal files are for staff only; other users see nothing', async () => {
    const internal = await as(eng1).upload(`/api/tickets/${ticketId}/attachments?filename=diag.log&visibility=INTERNAL`, Buffer.from('trace'));
    expect(internal.status).toBe(201);
    expect(internal.body.visibility).toBe('INTERNAL');
    const aliceList = await as(alice).get(`/api/tickets/${ticketId}/attachments`);
    expect(aliceList.body.items.map((a: { name: string }) => a.name)).not.toContain('diag.log');
    expect((await as(alice).get(`/api/tickets/${ticketId}/attachments/${internal.body.id}/download`)).status).toBe(404);
    expect((await as(alice).upload(`/api/tickets/${ticketId}/attachments?filename=a.txt&visibility=INTERNAL`, Buffer.from('x'))).status).toBe(403);
    expect((await as(bob).get(`/api/tickets/${ticketId}/attachments`)).status).toBe(404);
    expect((await as(bob).get(`/api/tickets/${ticketId}/attachments/${attId}/download`)).status).toBe(404);
    expect((await as(bob).upload(`/api/tickets/${ticketId}/attachments?filename=b.txt`, Buffer.from('x'))).status).toBe(404);
    const [h] = await rows("SELECT is_internal FROM ticket_history WHERE ticket_id = ? AND action = 'attachment_uploaded' ORDER BY id DESC LIMIT 1", [ticketId]);
    expect(h!.is_internal).toBe(1);
  });

  it('images can be shown inline; everything else is always a download', async () => {
    const [img] = await rows("SELECT id FROM ticket_attachments WHERE content_id = 'shot1'");
    // Even an image is an opaque download unless inline display is asked for.
    const plain = await as(alice).get(`/api/tickets/${ticketId}/attachments/${img!.id}/download`);
    expect(plain.headers['content-type']).toBe('application/octet-stream');
    expect(plain.headers['content-disposition']).toMatch(/^attachment;/);
    const inline = await as(alice).get(`/api/tickets/${ticketId}/attachments/${img!.id}/download?inline=1`);
    expect(inline.headers['content-type']).toBe('image/png');
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);
    const pdfInline = await as(alice).get(`/api/tickets/${ticketId}/attachments/${attId}/download?inline=1`);
    expect(pdfInline.headers['content-type']).toBe('application/octet-stream');
    expect(pdfInline.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('attaches ticket files to a reply, within the size limit and only from this ticket', async () => {
    const d = await as(eng1).post(replies(), { type: 'REPLY', body: 'Report attached.', attachmentIds: [attId] });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    expect(d.body.attachments).toEqual([{ id: attId, name: 'Quarterly Report.pdf', sizeBytes: pdf.length }]);
    fake.sent.length = 0;
    await as(eng1).post(`${replies()}/${d.body.id}/send`, { confirm: true });
    const sentAtt = fake.sent[0]!.body.message.attachments[0];
    expect(sentAtt).toMatchObject({ '@odata.type': '#microsoft.graph.fileAttachment', name: 'Quarterly Report.pdf' });
    expect(Buffer.from(sentAtt.contentBytes, 'base64').equals(pdf)).toBe(true);

    const otherTicketFile = await as(eng1).upload(`/api/tickets/${manualTicketId}/attachments?filename=other.txt`, Buffer.from('other'));
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', attachmentIds: [otherTicketFile.body.id] })).status).toBe(400);
    const big = await as(eng1).upload(`/api/tickets/${ticketId}/attachments?filename=big.zip`, Buffer.alloc(3_200_000, 7));
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', attachmentIds: [big.body.id] })).status).toBe(400);
  });

  it('a tampered file is refused on download; an infected one is blocked everywhere', async () => {
    const victim = await as(eng1).upload(`/api/tickets/${ticketId}/attachments?filename=notes.txt`, Buffer.from('original'));
    const [row] = await rows('SELECT storage_key FROM ticket_attachments WHERE id = ?', [victim.body.id]);
    await writeFile(ctx.storage.resolve(row!.storage_key), 'tampered');
    const res = await as(eng1).get(`/api/tickets/${ticketId}/attachments/${victim.body.id}/download`);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('ATTACHMENT_CORRUPT');

    await pool.query("UPDATE ticket_attachments SET scan_status = 'INFECTED' WHERE id = ?", [attId]);
    const blocked = await as(alice).get(`/api/tickets/${ticketId}/attachments/${attId}/download`);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('ATTACHMENT_BLOCKED');
    expect((await as(eng1).post(replies(), { type: 'REPLY', body: 'x', attachmentIds: [attId] })).status).toBe(400);
    await pool.query("UPDATE ticket_attachments SET scan_status = 'PENDING' WHERE id = ?", [attId]);
  });

  it('staff can remove a file (kept on disk for audit); requesters cannot; completed tickets refuse requester uploads', async () => {
    expect((await as(alice).delete(`/api/tickets/${ticketId}/attachments/${attId}`)).status).toBe(403);
    expect((await as(eng1).delete(`/api/tickets/${ticketId}/attachments/${attId}`)).status).toBe(204);
    expect((await as(alice).get(`/api/tickets/${ticketId}/attachments`)).body.items.map((a: { id: number }) => a.id)).not.toContain(attId);
    expect((await as(alice).get(`/api/tickets/${ticketId}/attachments/${attId}/download`)).status).toBe(404);
    const [row] = await rows('SELECT deleted_at, storage_key FROM ticket_attachments WHERE id = ?', [attId]);
    expect(row!.deleted_at).toBeTruthy();
    expect(await files()).toContain(ctx.storage.resolve(row!.storage_key));

    await as(eng1).post(`/api/tickets/${manualTicketId}/status`, { status: 'COMPLETED', resolutionNotes: 'Battery replaced' });
    expect((await as(alice).upload(`/api/tickets/${manualTicketId}/attachments?filename=late.txt`, Buffer.from('x'))).status).toBe(409);
  });
});

describe('integrity', () => {
  it('every sent reply was approved and has a send time; nothing is stuck queued', async () => {
    expect(await rows("SELECT id FROM ticket_messages WHERE direction = 'OUTBOUND' AND send_status = 'QUEUED'")).toEqual([]);
    expect(await rows("SELECT id FROM ticket_messages WHERE send_status = 'SENT' AND (approved_at IS NULL OR approved_by IS NULL OR sent_at IS NULL)")).toEqual([]);
    const sent = await rows("SELECT COUNT(*) AS n FROM ticket_messages WHERE direction = 'OUTBOUND' AND send_status = 'SENT'");
    const history = await rows("SELECT COUNT(*) AS n FROM ticket_history WHERE action = 'reply_sent'");
    expect(Number(sent[0]!.n)).toBe(Number(history[0]!.n));
  });

  it('files on disk match the attachment rows exactly', async () => {
    const atts = await rows('SELECT storage_key FROM ticket_attachments');
    expect(await files()).toEqual(atts.map((a) => ctx.storage.resolve(a.storage_key)).sort());
  });
});
