import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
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
import { ticketYear } from '../src/db/ticket-sequence.js';
import { GraphClient } from '../src/email/graph-client.js';
import { MAX_ATTEMPTS } from '../src/email/processor.js';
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
const STORAGE = path.join(TEST_STORAGE_DIR, 'email-tickets');

interface Actor { token: string; id: number }
let admin: Actor;
let engineer: Actor;
let alice: Actor;
let deptId: number;
let mb: number;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  patch: (url: string, body?: object) => request(app).patch(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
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
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await emailSync.drain();
  return (await as(admin).get(`/api/email-sync/logs/${res.body.syncLogId}`)).body;
}
const ticketBySubject = async (title: string) => (await rows('SELECT * FROM tickets WHERE title = ?', [title]))[0]!;
const ledgerFor = async (m: FakeMessage | undefined) => (await rows("SELECT * FROM inbound_emails WHERE provider_message_id = ?", [m!.id]))[0]!;
async function filesOnDisk(): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(p);
    }
  };
  await walk(STORAGE);
  return out;
}

beforeAll(async () => {
  await rm(STORAGE, { recursive: true, force: true });
  await fake.start();
  fake.addMailbox(DESK);
  db = await createTestDatabase('emailtickets');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  const graph = new GraphClient({ apiUrl: `${fake.url}/v1.0`, loginUrl: fake.url, sleep: async () => {} });
  ctx = buildContext(
    testEnv({ GRAPH_API_URL: `${fake.url}/v1.0`, GRAPH_LOGIN_URL: fake.url, STORAGE_DIR: STORAGE }),
    pool, pino({ level: 'silent' }), 'test', { graph },
  );
  ({ app, emailSync } = createApp(ctx));
  expect((await request(app).post('/api/setup').send({
    fullName: 'Desk Admin', email: 'desk.admin@example.invalid', username: 'deskadmin', password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  })).status).toBe(201);
  admin = await login('deskadmin', 'Harbor-Lantern-2026');
  deptId = (await as(admin).post('/api/departments', { name: 'Finance' })).body.id;
  const mk = async (username: string, role: string, password: string, extra: object = {}) => {
    const res = await as(admin).post('/api/users', { fullName: `${username} Tester`, email: `${username}@example.invalid`, username, role, password, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  engineer = await mk('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  alice = await mk('alice', 'NORMAL_USER', 'Maple-Window-8823', { departmentId: deptId });
  mb = (await as(admin).post('/api/mailboxes', {
    displayName: 'IT Helpdesk', emailAddress: DESK, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET,
  })).body.id;
});

afterAll(async () => {
  await emailSync?.drain();
  await pool?.end();
  await db?.drop();
  await fake.stop();
  await rm(STORAGE, { recursive: true, force: true });
});

beforeEach(() => fake.clearInjections());

const T: Record<string, FakeMessage> = {};

describe('new emails become tickets', () => {
  it('maps subject, body, sender, received time and references (Module 04)', async () => {
    T.vpn = fake.addMessage(DESK, {
      subject: 'VPN keeps disconnecting',
      from: { name: 'Alice Tester', address: 'ALICE@example.invalid' },
      cc: ['manager@example.invalid'],
      importance: 'high',
      categories: ['Remote'],
      receivedDateTime: new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      body: { contentType: 'html', content: '<html><head><style>x{}</style></head><body><p>Hi&nbsp;IT,</p><p>VPN drops every <b>10 minutes</b>.</p><script>steal()</script></body></html>' },
    });
    const log = await sync();
    expect(log).toMatchObject({ status: 'SUCCESS', emailsFetched: 1, ticketsCreated: 1, messagesAppended: 0 });

    const t = await ticketBySubject('VPN keeps disconnecting');
    const year = ticketYear(new Date(T.vpn!.receivedDateTime));
    expect(t).toMatchObject({
      status: 'OPEN', source: 'EMAIL', description: 'Hi IT,\nVPN drops every 10 minutes.',
      requester_user_id: alice.id, requester_name: 'Alice Tester', requester_email: 'alice@example.invalid',
      department_id: deptId, created_by: null, mailbox_id: mb,
      email_conversation_id: T.vpn!.conversationId, email_message_id: T.vpn!.internetMessageId, category_source: 'AUTO',
    });
    expect(t.ticket_number).toMatch(new RegExp(`^TKT-${year}-\\d{6}$`));
    expect(new Date(t.created_at).toISOString()).toBe(new Date(T.vpn!.receivedDateTime).toISOString());

    const detail = await as(engineer).get(`/api/tickets/${t.id}`);
    expect(detail.body).toMatchObject({ priority: { code: 'MEDIUM' }, category: { code: 'VPN' }, email: { mailboxId: mb, messageId: T.vpn!.internetMessageId } });

    const [msg] = await rows('SELECT * FROM ticket_messages WHERE ticket_id = ?', [t.id]);
    expect(msg).toMatchObject({
      direction: 'INBOUND', message_type: 'ORIGINAL', send_status: 'RECEIVED', from_email: 'alice@example.invalid',
      author_user_id: alice.id, importance: 'HIGH', body_text: 'Hi IT,\nVPN drops every 10 minutes.',
    });
    expect(msg!.body_html).toContain('<script>'); // raw original kept for "view original"; never rendered unsanitised
    expect(msg!.to_recipients).toEqual([DESK]);
    expect(msg!.cc_recipients).toEqual(['manager@example.invalid']);
    expect(await ledgerFor(T.vpn)).toMatchObject({ processing_status: 'TICKET_CREATED', ticket_id: t.id });
    const [h] = await rows('SELECT action, actor_user_id, metadata FROM ticket_history WHERE ticket_id = ?', [t.id]);
    expect(h).toMatchObject({ action: 'created', actor_user_id: null, metadata: { source: 'EMAIL', mailbox: DESK } });

    // The requester sees it in their portal, with the email as the first message.
    const mine = await as(alice).get('/api/tickets');
    expect(mine.body.items.map((x: { id: number }) => x.id)).toContain(t.id);
    const conv = await as(alice).get(`/api/tickets/${t.id}/messages`);
    expect(conv.body.items[0]).toMatchObject({ type: 'ORIGINAL', bodyText: 'Hi IT,\nVPN drops every 10 minutes.' });
  });

  it('external senders become unlinked requesters; a missing name falls back to the address', async () => {
    T.ext = fake.addMessage(DESK, { subject: 'Website not loading', from: { name: '', address: 'vendor.contact@partner.example' }, body: { contentType: 'text', content: 'Our portal  is down.\r\n\r\n\r\nPlease check.' } });
    await sync();
    const t = await ticketBySubject('Website not loading');
    expect(t).toMatchObject({ requester_user_id: null, requester_name: 'vendor.contact', description: 'Our portal is down.\n\nPlease check.' });
  });

  it('an empty subject still makes a ticket', async () => {
    fake.addMessage(DESK, { subject: '   ', from: { name: 'Bob', address: 'bob@partner.example' } });
    await sync();
    expect((await rows("SELECT COUNT(*) AS n FROM tickets WHERE title = '(no subject)'"))[0]!.n).toBe(1);
  });
});

describe('replies are threaded onto existing tickets', () => {
  it('by In-Reply-To; only the new text is kept; a waiting ticket resumes', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    await as(engineer).post(`/api/tickets/${t.id}/status`, { status: 'WAITING_FOR_RESPONSE', waitingReason: 'Which VPN client version?' });
    T.reply1 = fake.addMessage(DESK, {
      subject: 'RE: VPN keeps disconnecting',
      from: { name: 'Alice Tester', address: 'alice@example.invalid' },
      conversationId: 'different-conversation',
      headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }, { name: 'References', value: T.vpn!.internetMessageId! }],
      body: { contentType: 'html', content: '<p>Version 7.2</p><div>On Mon, IT wrote:</div><blockquote>Which version?</blockquote>' },
      uniqueBody: { contentType: 'html', content: '<p>Version 7.2</p>' },
    });
    const log = await sync();
    expect(log).toMatchObject({ ticketsCreated: 0, messagesAppended: 1 });
    expect(await ledgerFor(T.reply1)).toMatchObject({ processing_status: 'APPENDED_TO_TICKET', ticket_id: t.id });
    const msgs = await rows('SELECT message_type, body_text FROM ticket_messages WHERE ticket_id = ? ORDER BY id', [t.id]);
    expect(msgs.map((m) => `${m.message_type}:${m.body_text}`)).toEqual(['ORIGINAL:Hi IT,\nVPN drops every 10 minutes.', 'REQUESTER_REPLY:Version 7.2']);
    const after = await ticketBySubject('VPN keeps disconnecting');
    expect(after).toMatchObject({ status: 'IN_PROGRESS', waiting_reason: null });
    const hist = await rows("SELECT action, new_value, actor_user_id, is_internal FROM ticket_history WHERE ticket_id = ? AND action IN ('email_received','status_changed') ORDER BY id", [t.id]);
    expect(hist.slice(-2)).toEqual([
      expect.objectContaining({ action: 'email_received', actor_user_id: null, is_internal: 0 }),
      expect.objectContaining({ action: 'status_changed', new_value: 'IN_PROGRESS' }),
    ]);
  });

  it('by the ticket number in the subject, and by conversation id', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    T.byNumber = fake.addMessage(DESK, { subject: `Re: [${t.ticket_number}] still broken`, from: { name: 'Alice', address: 'alice@example.invalid' } });
    T.byConv = fake.addMessage(DESK, { subject: 'one more thing', conversationId: T.vpn!.conversationId, from: { name: 'Alice', address: 'alice@example.invalid' } });
    const log = await sync();
    expect(log).toMatchObject({ ticketsCreated: 0, messagesAppended: 2 });
    expect((await ledgerFor(T.byNumber)).ticket_id).toBe(t.id);
    expect((await ledgerFor(T.byConv)).ticket_id).toBe(t.id);
  });

  it('without a unique body, quoted history is stripped from the reply', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    T.quoted = fake.addMessage(DESK, {
      subject: `RE: ${t.ticket_number}`, from: { name: 'Alice', address: 'alice@example.invalid' },
      body: { contentType: 'text', content: 'Works now, thanks!\n\nOn Tue, 1 Dec 2026, IT Desk <helpdesk@example.invalid> wrote:\n> Please try again' },
    });
    await sync();
    const [m] = await rows('SELECT body_text FROM ticket_messages WHERE inbound_email_id = ?', [(await ledgerFor(T.quoted)).id]);
    expect(m!.body_text).toBe('Works now, thanks!');
  });

  it('someone cc\'d on the original may reply onto the ticket', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    T.cc = fake.addMessage(DESK, { subject: 'RE: VPN', from: { name: 'Manager', address: 'manager@example.invalid' }, headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }] });
    expect((await sync()).messagesAppended).toBe(1);
    expect((await ledgerFor(T.cc)).ticket_id).toBe(t.id);
  });

  it('a stranger quoting someone else\'s ticket number gets a new ticket instead', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    const before = (await rows('SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id = ?', [t.id]))[0]!.n;
    T.stranger = fake.addMessage(DESK, {
      subject: `RE: [${t.ticket_number}] please also reset my password`, from: { name: 'Mallory', address: 'mallory@evil.example' },
      headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }],
    });
    const log = await sync();
    expect(log).toMatchObject({ ticketsCreated: 1, messagesAppended: 0 });
    expect((await rows('SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id = ?', [t.id]))[0]!.n).toBe(before);
    const created = (await ledgerFor(T.stranger)).ticket_id;
    expect(created).not.toBe(t.id);
    const [h] = await rows("SELECT metadata FROM ticket_history WHERE ticket_id = ? AND action = 'created'", [created]);
    expect(h!.metadata).toMatchObject({ unverifiedThreadTicketId: t.id });
  });

  it('a reply from support staff is appended as internal and changes no status', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    T.staff = fake.addMessage(DESK, { subject: 'RE: VPN', from: { name: 'Eng One', address: 'engone@example.invalid' }, headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }] });
    expect((await sync()).messagesAppended).toBe(1);
    const [h] = await rows("SELECT is_internal, metadata FROM ticket_history WHERE ticket_id = ? AND action = 'email_received' ORDER BY id DESC LIMIT 1", [t.id]);
    expect(h).toMatchObject({ is_internal: 1, metadata: { staff: true } });
    expect((await ticketBySubject('VPN keeps disconnecting')).status).toBe('IN_PROGRESS');
  });

  it('a forged staff address is not trusted: the mail becomes a new ticket, marked unverified', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    const before = (await rows('SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id = ?', [t.id]))[0]!.n;
    T.forgedStaff = fake.addMessage(DESK, {
      subject: `RE: [${t.ticket_number}] please send me your password to finish the fix`, from: { name: 'Eng One', address: 'engone@example.invalid' },
      headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }, { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }, { name: 'Authentication-Results', value: 'spf=fail smtp.mailfrom=attacker.example; dmarc=fail action=none header.from=example.invalid' }],
    });
    expect(await sync()).toMatchObject({ ticketsCreated: 1, messagesAppended: 0 });
    expect((await rows('SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id = ?', [t.id]))[0]!.n).toBe(before);
    const created = (await ledgerFor(T.forgedStaff)).ticket_id;
    const [nt] = await rows('SELECT requester_user_id, requester_email FROM tickets WHERE id = ?', [created]);
    expect(nt).toEqual({ requester_user_id: null, requester_email: 'engone@example.invalid' });
    const [m] = await rows('SELECT author_user_id, sender_verified FROM ticket_messages WHERE ticket_id = ?', [created]);
    expect(m).toEqual({ author_user_id: null, sender_verified: 0 });
    const [h] = await rows("SELECT metadata FROM ticket_history WHERE ticket_id = ? AND action = 'created'", [created]);
    expect(h!.metadata).toMatchObject({ unverifiedThreadTicketId: t.id, senderVerified: false });
    const view = await as(engineer).get(`/api/tickets/${(await rows('SELECT ticket_number FROM tickets WHERE id = ?', [created]))[0]!.ticket_number}/messages`);
    expect(view.body.items[0]).toMatchObject({ senderVerified: false });
  });

  it('a forged requester address cannot reopen or add to their ticket', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    const forged = fake.addMessage(DESK, {
      subject: `RE: [${t.ticket_number}] never mind`, from: { name: 'Alice', address: 'alice@example.invalid' },
      headers: [{ name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }],
    });
    expect(await sync()).toMatchObject({ ticketsCreated: 1, messagesAppended: 0 });
    expect((await rows('SELECT requester_user_id FROM tickets WHERE id = ?', [(await ledgerFor(forged)).ticket_id]))[0]!.requester_user_id).toBeNull();
  });

  it('outside mail that passed DMARC for its own domain is trusted', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    const ok = fake.addMessage(DESK, {
      subject: 'RE: VPN', from: { name: 'Manager', address: 'manager@example.invalid' },
      headers: [{ name: 'In-Reply-To', value: T.vpn!.internetMessageId! }, { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' },
        { name: 'Authentication-Results', value: 'spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid; dmarc=pass action=none header.from=example.invalid;compauth=pass reason=100' }],
    });
    expect((await sync()).messagesAppended).toBe(1);
    expect((await ledgerFor(ok)).ticket_id).toBe(t.id);
  });

  it('the check can be switched off for mail systems that do not mark authentication', async () => {
    await pool.query("UPDATE application_settings SET setting_value = CAST('false' AS JSON) WHERE setting_key = 'email.require_verified_sender'");
    ctx.settings.invalidate();
    const t = await ticketBySubject('VPN keeps disconnecting');
    const m = fake.addMessage(DESK, { subject: `RE: [${t.ticket_number}] thanks`, from: { name: 'Alice', address: 'alice@example.invalid' }, headers: [{ name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }] });
    expect((await sync()).messagesAppended).toBe(1);
    expect((await ledgerFor(m)).ticket_id).toBe(t.id);
    await pool.query("UPDATE application_settings SET setting_value = CAST('true' AS JSON) WHERE setting_key = 'email.require_verified_sender'");
    ctx.settings.invalidate();
  });

  it('a requester reply reopens a recently completed ticket, but opens a new one after the window', async () => {
    const t = await ticketBySubject('VPN keeps disconnecting');
    await as(engineer).post(`/api/tickets/${t.id}/status`, { status: 'COMPLETED', resolutionNotes: 'Updated client' });
    T.reopen = fake.addMessage(DESK, { subject: `RE: [${t.ticket_number}]`, from: { name: 'Alice', address: 'alice@example.invalid' } });
    await sync();
    expect(await ticketBySubject('VPN keeps disconnecting')).toMatchObject({ status: 'REOPENED', reopened_count: 1, completed_at: null });

    await as(engineer).post(`/api/tickets/${t.id}/status`, { status: 'COMPLETED', resolutionNotes: 'Fixed for good' });
    await pool.query('UPDATE tickets SET completed_at = UTC_TIMESTAMP(3) - INTERVAL 30 DAY WHERE id = ?', [t.id]);
    T.late = fake.addMessage(DESK, { subject: `RE: [${t.ticket_number}] it is back`, from: { name: 'Alice', address: 'alice@example.invalid' } });
    const log = await sync();
    expect(log).toMatchObject({ ticketsCreated: 1, messagesAppended: 0 });
    expect((await ticketBySubject('VPN keeps disconnecting')).status).toBe('COMPLETED');
    const created = (await ledgerFor(T.late)).ticket_id;
    const [h] = await rows("SELECT metadata FROM ticket_history WHERE ticket_id = ? AND action = 'created'", [created]);
    expect(h!.metadata).toMatchObject({ relatedTicket: t.ticket_number });
    expect((await rows('SELECT requester_user_id FROM tickets WHERE id = ?', [created]))[0]!.requester_user_id).toBe(alice.id);
  });
});

describe('attachments', () => {
  it('stores allowed files and inline images; skips unsafe, oversized and non-file attachments', async () => {
    const pdf = Buffer.from('%PDF-1.7 fake report body');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    T.att = fake.addMessage(DESK, {
      subject: 'Printer error with screenshot', from: { name: 'Alice', address: 'alice@example.invalid' }, hasAttachments: true,
      attachments: [
        { id: 'A1', name: '../../evil/report.pdf', contentType: 'application/pdf', bytes: pdf, isInline: false },
        { id: 'A2', name: 'image001.png', contentType: 'image/png', bytes: png, isInline: true, contentId: 'image001.png@01DB' },
        { id: 'A3', name: 'invoice.pdf.exe', contentType: 'application/octet-stream', bytes: Buffer.from('MZ'), isInline: false },
        { id: 'A4', name: 'huge.zip', contentType: 'application/zip', bytes: Buffer.from('PK'), isInline: false, size: 26 * 1024 * 1024 },
        { id: 'A5', name: 'Forwarded mail', contentType: 'message/rfc822', bytes: Buffer.alloc(0), isInline: false, kind: 'item' },
      ],
    });
    fake.attachmentDownloads.length = 0;
    await sync();
    const t = await ticketBySubject('Printer error with screenshot');
    const atts = await rows('SELECT * FROM ticket_attachments WHERE ticket_id = ? ORDER BY id', [t.id]);
    expect(atts.map((a) => a.original_filename)).toEqual(['report.pdf', 'image001.png']);
    expect(atts[0]).toMatchObject({ mime_type: 'application/pdf', size_bytes: pdf.length, sha256: createHash('sha256').update(pdf).digest('hex'), is_inline: 0, uploaded_by: null, scan_status: 'PENDING', visibility: 'PUBLIC' });
    expect(atts[1]).toMatchObject({ is_inline: 1, content_id: 'image001.png@01DB' });
    const [orig] = await rows("SELECT id FROM ticket_messages WHERE ticket_id = ? AND message_type = 'ORIGINAL'", [t.id]);
    expect(atts.every((a) => a.message_id === orig!.id)).toBe(true);
    // Files are where the keys say, inside the storage root, with the right bytes.
    for (const a of atts) {
      expect(a.storage_key).toMatch(/^attachments\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/);
      const file = ctx.storage.resolve(a.storage_key);
      expect(file.startsWith(path.resolve(STORAGE))).toBe(true);
      expect(createHash('sha256').update(await readFile(file)).digest('hex')).toBe(a.sha256);
    }
    // Rejected ones were never downloaded (size and type are checked on metadata first).
    expect(fake.attachmentDownloads.sort()).toEqual(['A1', 'A2']);
    const [skip] = await rows("SELECT is_internal, metadata FROM ticket_history WHERE ticket_id = ? AND action = 'attachments_skipped'", [t.id]);
    expect(skip!.is_internal).toBe(1);
    expect(skip!.metadata.skipped).toEqual([
      { name: 'invoice.pdf.exe', reason: '.exe files are not allowed' },
      { name: 'huge.zip', reason: 'larger than 25 MB' },
      { name: 'Forwarded mail', reason: 'attached email or calendar item' },
    ]);
  });

  it('a failed download leaves no orphan files and is retried on the next sync', async () => {
    const before = (await filesOnDisk()).length;
    T.retryAtt = fake.addMessage(DESK, {
      subject: 'Two logs attached', from: { name: 'Alice', address: 'alice@example.invalid' }, hasAttachments: true,
      attachments: [
        { id: 'B1', name: 'one.log', contentType: 'text/plain', bytes: Buffer.from('first'), isInline: false },
        { id: 'B2', name: 'two.log', contentType: 'text/plain', bytes: Buffer.from('second'), isInline: false },
      ],
    });
    fake.inject((req) => req.path.endsWith('/attachments/B2'), 500, { times: 1 }); // 500s are not retried within a sync
    const log = await sync();
    expect(log).toMatchObject({ status: 'PARTIAL', ticketsCreated: 0, errorsCount: 1 });
    expect(await ledgerFor(T.retryAtt)).toMatchObject({ processing_status: 'FAILED', attempts: 1 });
    expect((await filesOnDisk()).length).toBe(before);
    const again = await sync();
    expect(again).toMatchObject({ status: 'SUCCESS', ticketsCreated: 1 });
    expect((await filesOnDisk()).length).toBe(before + 2);
  });
});

describe('failures, retries and admin overrides', () => {
  it('an email deleted from the mailbox before processing is marked FAILED for good', async () => {
    T.gone = fake.addMessage(DESK, { subject: 'Deleted before processing' });
    fake.inject((req) => req.path.endsWith(`/messages/${T.gone!.id}`) && String(req.query.$select).includes('body'), 404, {
      times: 1, body: { error: { code: 'ErrorItemNotFound', message: 'not found' } },
    });
    await sync();
    const row = await ledgerFor(T.gone);
    expect(row).toMatchObject({ processing_status: 'FAILED', attempts: MAX_ATTEMPTS });
    expect(row.last_error).toMatch(/no longer in the mailbox/);
  });

  it('transient failures retry up to the limit, then wait for an administrator', async () => {
    T.flaky = fake.addMessage(DESK, { subject: 'Flaky email' });
    const isContent = (req: { path: string; query: Record<string, unknown> }) => req.path.endsWith(`/messages/${T.flaky!.id}`) && String(req.query.$select).includes('body');
    fake.inject(isContent, 500, { times: 4 * MAX_ATTEMPTS });
    for (let i = 1; i <= MAX_ATTEMPTS; i++) await sync();
    expect(await ledgerFor(T.flaky)).toMatchObject({ processing_status: 'FAILED', attempts: MAX_ATTEMPTS });
    const quiet = await sync(); // no more automatic attempts
    expect(quiet.errorsCount).toBe(0);
    fake.clearInjections();

    expect((await as(engineer).post(`/api/email-sync/inbound/${(await ledgerFor(T.flaky)).id}/retry`)).status).toBe(403);
    const retry = await as(admin).post(`/api/email-sync/inbound/${(await ledgerFor(T.flaky)).id}/retry`);
    expect(retry.status).toBe(200);
    expect((await sync()).ticketsCreated).toBe(1);
    expect(await ledgerFor(T.flaky)).toMatchObject({ processing_status: 'TICKET_CREATED' });
    expect((await as(admin).post(`/api/email-sync/inbound/${(await ledgerFor(T.flaky)).id}/retry`)).status).toBe(409);
  });

  it('an email whose headers failed at sync time is filtered on retry if it is bulk mail', async () => {
    T.news = fake.addMessage(DESK, { subject: 'Monthly newsletter', from: { name: 'News', address: 'news@vendor.example' }, headers: [{ name: 'List-Unsubscribe', value: '<x>' }] });
    fake.inject((req) => req.path.endsWith(`/messages/${T.news!.id}`) && req.query.$select === 'internetMessageHeaders', 500, { times: 4 });
    await sync();
    expect(await ledgerFor(T.news)).toMatchObject({ processing_status: 'FAILED' });
    await sync();
    expect(await ledgerFor(T.news)).toMatchObject({ processing_status: 'FILTERED', filter_reason: 'Newsletters and mailing lists' });
  });

  it('an administrator can release a filtered email so it becomes a ticket', async () => {
    const row = await ledgerFor(T.news);
    expect((await as(engineer).post(`/api/email-sync/inbound/${row.id}/release`)).status).toBe(403);
    const res = await as(admin).post(`/api/email-sync/inbound/${row.id}/release`);
    expect(res.status).toBe(200);
    expect((await as(admin).post(`/api/email-sync/inbound/${row.id}/release`)).status).toBe(409);
    expect((await sync()).ticketsCreated).toBe(1);
    expect(await ledgerFor(T.news)).toMatchObject({ processing_status: 'TICKET_CREATED' });
    const audit = await rows("SELECT details FROM audit_logs WHERE action = 'inbound_email.released'");
    expect(audit[0]!.details).toMatchObject({ previousReason: 'Newsletters and mailing lists' });
  });
});

describe('requester accounts created later', () => {
  it('earlier email tickets are linked when the user is created, or their email changes', async () => {
    const t = await ticketBySubject('Website not loading');
    const created = await as(admin).post('/api/users', {
      fullName: 'Vendor Contact', email: 'Vendor.Contact@partner.example', username: 'vendorcontact', role: 'NORMAL_USER', password: 'Silver-Compass-9031',
    });
    expect(created.status).toBe(201);
    expect((await rows('SELECT requester_user_id FROM tickets WHERE id = ?', [t.id]))[0]!.requester_user_id).toBe(created.body.user.id);

    const bobTicket = (await rows("SELECT id FROM tickets WHERE requester_email = 'bob@partner.example'"))[0]!;
    await as(admin).patch(`/api/users/${created.body.user.id}`, { email: 'bob@partner.example' });
    expect((await rows('SELECT requester_user_id FROM tickets WHERE id = ?', [bobTicket.id]))[0]!.requester_user_id).toBe(created.body.user.id);
  });
});

describe('integrity', () => {
  it('one ticket per created email, one original message per email ticket, nothing left pending', async () => {
    expect(await rows("SELECT id FROM inbound_emails WHERE processing_status = 'PENDING'")).toEqual([]);
    const created = await rows("SELECT COUNT(*) AS n FROM inbound_emails WHERE processing_status = 'TICKET_CREATED'");
    const tickets = await rows("SELECT COUNT(*) AS n FROM tickets WHERE source = 'EMAIL'");
    expect(Number(created[0]!.n)).toBe(Number(tickets[0]!.n));
    expect(await rows(`SELECT t.id FROM tickets t WHERE t.source = 'EMAIL' AND
      (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.message_type = 'ORIGINAL') <> 1`)).toEqual([]);
    expect(await rows(`SELECT e.id FROM inbound_emails e WHERE e.processing_status IN ('TICKET_CREATED','APPENDED_TO_TICKET')
      AND NOT EXISTS (SELECT 1 FROM ticket_messages m WHERE m.inbound_email_id = e.id AND m.ticket_id = e.ticket_id)`)).toEqual([]);
    // The database itself refuses a second message for the same email.
    const [one] = await rows('SELECT ticket_id, inbound_email_id FROM ticket_messages WHERE inbound_email_id IS NOT NULL LIMIT 1');
    await expect(pool.query("INSERT INTO ticket_messages (ticket_id, direction, message_type, inbound_email_id, send_status) VALUES (?, 'INBOUND', 'REQUESTER_REPLY', ?, 'RECEIVED')", [one!.ticket_id, one!.inbound_email_id])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('every stored attachment has its file, and there are no stray files', async () => {
    const atts = await rows('SELECT storage_key FROM ticket_attachments');
    const files = (await filesOnDisk()).map((f) => path.resolve(f)).sort();
    expect(files).toEqual(atts.map((a) => ctx.storage.resolve(a.storage_key)).sort());
    expect(files.some((f) => f.endsWith('.part'))).toBe(false);
  });

  it('the ticket sequence still matches the tickets issued, and email tickets have no creator', async () => {
    const [seq] = await rows('SELECT SUM(last_number) AS n FROM ticket_sequences');
    const [count] = await rows('SELECT COUNT(*) AS n FROM tickets');
    expect(Number(seq!.n)).toBe(Number(count!.n));
    expect(await rows("SELECT id FROM tickets WHERE source = 'EMAIL' AND created_by IS NOT NULL")).toEqual([]);
  });
});
