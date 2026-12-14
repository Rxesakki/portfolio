import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ticketYear } from '../src/db/ticket-sequence.js';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { buildTestApp, TEST_SETUP_TOKEN } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;

const YEAR = ticketYear(new Date());
const num = (n: number) => `TKT-${YEAR}-${String(n).padStart(6, '0')}`;

interface Actor { token: string; id: number }
const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  put: (url: string, body?: object) => request(app).put(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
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

let admin: Actor;
let eng1: Actor;
let eng2: Actor;
let alice: Actor;
let bob: Actor;
let deptId: number;

async function createUser(username: string, role: string, password: string, departmentId?: number): Promise<Actor> {
  const res = await as(admin).post('/api/users', {
    fullName: `${username[0]!.toUpperCase()}${username.slice(1)} Tester`,
    email: `${username}@example.invalid`,
    username,
    role,
    password,
    ...(departmentId ? { departmentId } : {}),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  // Test shortcut: skip the forced first-login password change (covered in auth.test.ts).
  await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
  return login(username, password);
}

beforeAll(async () => {
  db = await createTestDatabase('tickets');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app } = buildTestApp(pool));

  const setup = await request(app).post('/api/setup').send({
    fullName: 'Desk Admin', email: 'desk.admin@example.invalid', username: 'deskadmin',
    password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  });
  expect(setup.status).toBe(201);
  admin = await login('deskadmin', 'Harbor-Lantern-2026');
  const dept = await as(admin).post('/api/departments', { name: 'Finance' });
  expect(dept.status, JSON.stringify(dept.body)).toBe(201);
  deptId = dept.body.id;
  eng1 = await createUser('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  eng2 = await createUser('engtwo', 'IT_ENGINEER', 'Silver-Compass-9031');
  alice = await createUser('alice', 'NORMAL_USER', 'Maple-Window-8823', deptId);
  bob = await createUser('bob', 'NORMAL_USER', 'River-Stone-5512');
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

// Ticket ids shared across the ordered scenarios below.
const T: Record<string, number> = {};

describe('catalogue', () => {
  it('lists statuses with colours and transitions to any signed-in user', async () => {
    const res = await as(alice).get('/api/catalog/statuses');
    expect(res.status).toBe(200);
    expect(res.body.items.map((s: { code: string; color: string }) => `${s.code}:${s.color}`)).toEqual([
      'OPEN:red', 'IN_PROGRESS:orange', 'WAITING_FOR_RESPONSE:yellow', 'COMPLETED:green', 'REOPENED:blue',
    ]);
    const prio = await as(alice).get('/api/catalog/priorities');
    expect(prio.body.items.map((p: { code: string }) => p.code)).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
  });

  it('hides keyword rules from non-admins', async () => {
    const user = await as(alice).get('/api/catalog/categories');
    expect(user.body.items).toHaveLength(12);
    expect(user.body.items[0]).not.toHaveProperty('keywords');
    const adm = await as(admin).get('/api/catalog/categories');
    expect(adm.body.items.find((c: { code: string }) => c.code === 'VPN').keywords).toContain('vpn');
  });

  it('lets only administrators edit categories, and never deactivate the default', async () => {
    expect((await as(eng1).patch('/api/catalog/categories/CRM', { keywords: ['crm'] })).status).toBe(403);
    const upd = await as(admin).patch('/api/catalog/categories/crm', { keywords: ['CRM', 'Zoho', 'crm'] });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.keywords).toEqual(['crm', 'zoho']);
    expect((await as(admin).patch('/api/catalog/categories/OTHER', { isActive: false })).status).toBe(409);
    expect((await as(admin).patch('/api/catalog/categories/NOPE', { isActive: false })).status).toBe(400);
    const audit = await rows("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'category.updated'");
    expect(Number(audit[0]!.n)).toBe(1);
  });
});

describe('creating tickets', () => {
  it('a normal user raises a portal ticket for themselves with automatic category and default priority', async () => {
    const res = await as(alice).post('/api/tickets', {
      title: '  VPN not connecting from home\u0007 ',
      description: 'Since this morning the VPN client says "gateway unreachable".\nTried twice.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const t = res.body;
    T.aliceVpn = t.id;
    expect(t.ticketNumber).toBe(num(1));
    expect(t.title).toBe('VPN not connecting from home');
    expect(t.description).toContain('\nTried twice.');
    expect(t).toMatchObject({
      status: 'OPEN', statusColor: 'red', source: 'PORTAL',
      priority: { code: 'MEDIUM' }, category: { code: 'VPN' },
      requester: { userId: alice.id, email: 'alice@example.invalid' },
      department: { id: deptId, name: 'Finance' }, assignee: null, rowVersion: 1,
    });
    // Requesters don't see operational fields.
    expect(t.category).not.toHaveProperty('source');
    expect(t).not.toHaveProperty('createdBy');
    expect(t).not.toHaveProperty('email');
    expect(t.allowedActions).toMatchObject({ edit: false, assign: false, statusChanges: [], addInformation: true, addInternalNote: false });

    const h = await rows('SELECT action, actor_user_id FROM ticket_history WHERE ticket_id = ?', [t.id]);
    expect(h).toEqual([expect.objectContaining({ action: 'created', actor_user_id: alice.id })]);
  });

  it('falls back to the default category when nothing matches', async () => {
    const res = await as(bob).post('/api/tickets', { title: 'Coffee machine question' });
    expect(res.status).toBe(201);
    T.bobOther = res.body.id;
    expect(res.body.category.code).toBe('OTHER');
    expect(res.body.ticketNumber).toBe(num(2));
  });

  it('normal users cannot set priority, department, requester or assignee', async () => {
    expect((await as(alice).post('/api/tickets', { title: 'x', priority: 'CRITICAL' })).status).toBe(403);
    expect((await as(alice).post('/api/tickets', { title: 'x', departmentId: deptId })).status).toBe(403);
    expect((await as(alice).post('/api/tickets', { title: 'x', requester: { userId: bob.id } })).status).toBe(403);
    expect((await as(alice).post('/api/tickets', { title: 'x', assigneeId: eng1.id })).status).toBe(403);
    expect((await as(alice).post('/api/tickets', { title: '   ' })).status).toBe(400);
    expect((await as(alice).post('/api/tickets', { title: 'a'.repeat(501) })).status).toBe(400);
    // Rejected requests consumed no ticket numbers.
    expect(Number((await rows('SELECT last_number FROM ticket_sequences WHERE seq_year = ?', [YEAR]))[0]!.last_number)).toBe(2);
  });

  it('an engineer raises a ticket for an outside contact, linked when the email matches a user', async () => {
    const res = await as(eng1).post('/api/tickets', {
      title: 'Printer jammed on 3rd floor',
      priority: 'HIGH',
      category: 'HARDWARE',
      requester: { name: 'Bob from Finance', email: 'BOB@example.invalid' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    T.printer = res.body.id;
    expect(res.body).toMatchObject({
      source: 'MANUAL', priority: { code: 'HIGH' }, category: { code: 'HARDWARE', source: 'MANUAL' },
      requester: { userId: bob.id, name: 'Bob from Finance', email: 'bob@example.invalid' },
      createdBy: { id: eng1.id }, email: null,
    });
    const outside = await as(eng1).post('/api/tickets', {
      title: 'Visitor cannot reach the guest wifi',
      requester: { name: 'Visitor', email: 'visitor@example.invalid' },
    });
    expect(outside.body).toMatchObject({ requester: { userId: null }, category: { code: 'NETWORK', source: 'AUTO' } });
    T.visitor = outside.body.id;
  });

  it('an admin can assign at creation, but only to engineers or admins', async () => {
    const bad = await as(admin).post('/api/tickets', { title: 'Server disk full', assigneeId: alice.id });
    expect(bad.status).toBe(400);
    const res = await as(admin).post('/api/tickets', {
      title: 'Server disk full on file server', description: 'Disk D: at 99% on the main file server', assigneeId: eng1.id,
      requester: { userId: alice.id }, priority: 'CRITICAL',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    T.server = res.body.id;
    expect(res.body).toMatchObject({ assignee: { id: eng1.id }, category: { code: 'SERVER' }, priority: { code: 'CRITICAL' }, department: { id: deptId } });
    expect(res.body.assignedAt).toBeTruthy();
    // Engineers without tickets.assign can't assign at creation.
    expect((await as(eng1).post('/api/tickets', { title: 'x', assigneeId: eng2.id })).status).toBe(403);
  });

  it('allocates unique sequential numbers under concurrency', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => as(eng2).post('/api/tickets', { title: `Load test ticket ${i}`, category: 'OTHER' })),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    const numbers = results.map((r) => r.body.ticketNumber).sort();
    expect(new Set(numbers).size).toBe(8);
    const all = await rows('SELECT ticket_number FROM tickets ORDER BY id');
    expect(all.map((r) => r.ticket_number)).toEqual(Array.from({ length: all.length }, (_, i) => num(i + 1)));
  });
});

describe('visibility', () => {
  it('normal users see only tickets they requested, as 404 otherwise', async () => {
    const list = await as(bob).get('/api/tickets');
    expect(list.status).toBe(200);
    expect(list.body.items.map((t: { id: number }) => t.id).sort()).toEqual([T.bobOther, T.printer].sort());
    expect((await as(bob).get(`/api/tickets/${T.aliceVpn}`)).status).toBe(404);
    expect((await as(bob).get(`/api/tickets/${num(1)}`)).status).toBe(404);
    expect((await as(bob).get(`/api/tickets/${T.aliceVpn}/history`)).status).toBe(404);
    expect((await as(bob).get(`/api/tickets/${T.aliceVpn}/messages`)).status).toBe(404);
    expect((await as(bob).get('/api/tickets/999999')).status).toBe(404);
    expect((await as(bob).get('/api/tickets/not-a-ticket')).status).toBe(404);
  });

  it('looks tickets up by number as well as id', async () => {
    const res = await as(alice).get(`/api/tickets/${num(1).toLowerCase()}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(T.aliceVpn);
  });

  it('engineers see every ticket; status counts follow visibility', async () => {
    const all = await as(eng2).get('/api/tickets?pageSize=100');
    expect(all.body.total).toBe(13);
    expect((await as(eng2).get('/api/tickets/summary')).body.byStatus.OPEN).toBe(13);
    expect((await as(alice).get('/api/tickets/summary')).body.byStatus).toEqual({
      OPEN: 2, IN_PROGRESS: 0, WAITING_FOR_RESPONSE: 0, COMPLETED: 0, REOPENED: 0,
    });
  });

  it('without view_all an engineer sees only assigned tickets (permission changes apply immediately)', async () => {
    const roles = await as(admin).get('/api/roles');
    const engPerms: string[] = roles.body.items.find((r: { code: string }) => r.code === 'IT_ENGINEER').permissions;
    const restricted = engPerms.filter((p) => p !== 'tickets.view_all');
    expect((await as(admin).put('/api/roles/IT_ENGINEER/permissions', { permissions: restricted })).status).toBe(200);
    try {
      const list = await as(eng1).get('/api/tickets');
      expect(list.body.items.map((t: { id: number }) => t.id)).toEqual([T.server]);
      expect((await as(eng1).get(`/api/tickets/${T.printer}`)).status).toBe(404);
    } finally {
      expect((await as(admin).put('/api/roles/IT_ENGINEER/permissions', { permissions: engPerms })).status).toBe(200);
    }
    expect((await as(eng1).get(`/api/tickets/${T.printer}`)).status).toBe(200);
  });
});

describe('search and filters', () => {
  const ids = (res: request.Response) => res.body.items.map((t: { id: number }) => t.id);

  it('filters by status, priority, category, source and assignee', async () => {
    expect(ids(await as(admin).get('/api/tickets?priority=critical,high'))).toEqual([T.server, T.printer]);
    expect(ids(await as(admin).get('/api/tickets?category=VPN'))).toEqual([T.aliceVpn]);
    expect(ids(await as(admin).get('/api/tickets?source=PORTAL')).sort()).toEqual([T.aliceVpn, T.bobOther].sort());
    expect(ids(await as(eng1).get('/api/tickets?assignee=me'))).toEqual([T.server]);
    expect((await as(admin).get('/api/tickets?assignee=none')).body.total).toBe(12);
    expect((await as(admin).get(`/api/tickets?requesterId=${alice.id}`)).body.total).toBe(2);
    expect((await as(admin).get(`/api/tickets?departmentId=${deptId}`)).body.total).toBe(2);
    expect((await as(admin).get('/api/tickets?status=COMPLETED')).body.total).toBe(0);
  });

  it('searches ticket number, title, requester and description text', async () => {
    expect(ids(await as(admin).get(`/api/tickets?q=${num(3)}`))).toEqual([T.printer]);
    expect(ids(await as(admin).get('/api/tickets?q=jammed'))).toEqual([T.printer]);
    expect(ids(await as(admin).get('/api/tickets?q=visitor@example'))).toEqual([T.visitor]);
    expect(ids(await as(admin).get('/api/tickets?q=gateway unreachable'))).toEqual([T.aliceVpn]);
    // Wildcards and boolean operators are literal.
    expect((await as(admin).get('/api/tickets?q=%25')).body.total).toBe(0);
    expect(ids(await as(admin).get('/api/tickets?q=-printer'))).toEqual([T.printer]);
    // Search never widens visibility.
    expect((await as(bob).get('/api/tickets?q=VPN')).body.total).toBe(0);
  });

  it('sorts, paginates and filters by IST creation date', async () => {
    const byPriority = await as(admin).get('/api/tickets?sort=priority&order=asc&pageSize=2');
    expect(ids(byPriority)).toEqual([T.server, T.printer]);
    expect(byPriority.body).toMatchObject({ page: 1, pageSize: 2, total: 13, totalPages: 7 });
    const page2 = await as(admin).get('/api/tickets?sort=number&order=asc&pageSize=5&page=2');
    expect(page2.body.items[0].ticketNumber).toBe(num(6));
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    expect((await as(admin).get(`/api/tickets?createdFrom=${today}&createdTo=${today}`)).body.total).toBe(13);
    expect((await as(admin).get('/api/tickets?createdTo=2020-01-01')).body.total).toBe(0);
  });

  it('rejects malformed filters', async () => {
    for (const q of ['status=DONE', 'priority=URGENT', 'createdFrom=2026-02-31', 'pageSize=500', 'sort=title', 'assignee=-1', 'createdFrom=2026-05-02&createdTo=2026-05-01']) {
      expect((await as(admin).get(`/api/tickets?${q}`)).status, q).toBe(400);
    }
  });
});

describe('editing', () => {
  it('records every changed field in history and bumps the version', async () => {
    const res = await as(eng1).patch(`/api/tickets/${T.aliceVpn}`, {
      rowVersion: 1, priority: 'HIGH', category: 'NETWORK', title: 'VPN not connecting from home', departmentId: null,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ priority: { code: 'HIGH' }, category: { code: 'NETWORK', source: 'MANUAL' }, department: null, rowVersion: 2 });
    const h = await rows("SELECT field_name, old_value, new_value FROM ticket_history WHERE ticket_id = ? AND action = 'updated' ORDER BY id", [T.aliceVpn]);
    expect(h.map((r) => `${r.field_name}:${r.old_value}->${r.new_value}`)).toEqual([
      'priority:MEDIUM->HIGH', 'category:VPN->NETWORK', `department:${deptId}->null`,
    ]);
  });

  it('rejects stale versions, empty updates, unknown fields and non-staff', async () => {
    const stale = await as(eng2).patch(`/api/tickets/${T.aliceVpn}`, { rowVersion: 1, priority: 'LOW' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_TICKET');
    expect((await as(eng2).patch(`/api/tickets/${T.aliceVpn}`, { rowVersion: 2 })).status).toBe(400);
    expect((await as(eng2).patch(`/api/tickets/${T.aliceVpn}`, { rowVersion: 2, status: 'COMPLETED' })).status).toBe(400);
    expect((await as(eng2).patch(`/api/tickets/${T.aliceVpn}`, { priority: 'LOW' })).status).toBe(400);
    expect((await as(alice).patch(`/api/tickets/${T.aliceVpn}`, { rowVersion: 2, priority: 'LOW' })).status).toBe(403);
  });

  it('an unchanged value is a no-op', async () => {
    const res = await as(eng2).patch(`/api/tickets/${T.aliceVpn}`, { rowVersion: 2, priority: 'HIGH' });
    expect(res.status).toBe(200);
    expect(res.body.rowVersion).toBe(2);
  });
});

describe('assignment and transfer', () => {
  it('only holders of tickets.assign can assign; assignees must be engineers or admins', async () => {
    expect((await as(eng1).post(`/api/tickets/${T.printer}/assign`, { assigneeId: eng1.id })).status).toBe(403);
    expect((await as(admin).post(`/api/tickets/${T.printer}/assign`, { assigneeId: bob.id })).status).toBe(400);
    const res = await as(admin).post(`/api/tickets/${T.printer}/assign`, { assigneeId: eng1.id, reason: 'Hardware specialist' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignee).toEqual({ id: eng1.id, fullName: 'Engone Tester' });
    expect((await as(admin).post(`/api/tickets/${T.printer}/assign`, { assigneeId: eng1.id })).status).toBe(409);
  });

  it('lists assignable people with workload', async () => {
    const res = await as(eng1).get('/api/tickets/assignees');
    expect(res.status).toBe(200);
    const one = res.body.items.find((a: { id: number }) => a.id === eng1.id);
    expect(one).toMatchObject({ role: 'IT_ENGINEER', openTickets: 2, isAvailable: true });
    expect(res.body.items.some((a: { id: number }) => a.id === alice.id)).toBe(false);
    expect((await as(alice).get('/api/tickets/assignees')).status).toBe(403);
  });

  it('an engineer transfers only their own tickets, with a reason', async () => {
    expect((await as(eng2).post(`/api/tickets/${T.printer}/transfer`, { assigneeId: eng2.id, reason: 'mine now' })).status).toBe(403);
    expect((await as(eng1).post(`/api/tickets/${T.printer}/transfer`, { assigneeId: eng2.id })).status).toBe(400);
    expect((await as(eng1).post(`/api/tickets/${T.printer}/transfer`, { assigneeId: alice.id, reason: 'x' })).status).toBe(400);
    const res = await as(eng1).post(`/api/tickets/${T.printer}/transfer`, { assigneeId: eng2.id, reason: 'On leave tomorrow' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignee.id).toBe(eng2.id);
    const h = await rows("SELECT action, old_value, new_value, is_internal, metadata FROM ticket_history WHERE ticket_id = ? AND field_name = 'assigned_to' ORDER BY id", [T.printer]);
    expect(h.map((r) => r.action)).toEqual(['assigned', 'transferred']);
    expect(h[1]).toMatchObject({ old_value: String(eng1.id), new_value: String(eng2.id), is_internal: 1 });
    expect(h[1]!.metadata).toMatchObject({ reason: 'On leave tomorrow', fromName: 'Engone Tester', toName: 'Engtwo Tester' });
  });

  it('an admin can unassign', async () => {
    const res = await as(admin).post(`/api/tickets/${T.visitor}/assign`, { assigneeId: eng2.id });
    expect(res.status).toBe(200);
    const un = await as(admin).post(`/api/tickets/${T.visitor}/assign`, { assigneeId: null });
    expect(un.body.assignee).toBeNull();
  });
});

describe('status lifecycle', () => {
  it('starting work on an unassigned ticket assigns it and stamps work start and first response', async () => {
    const res = await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'IN_PROGRESS', rowVersion: 2 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'IN_PROGRESS', statusColor: 'orange', assignee: { id: eng1.id } });
    expect(res.body.workStartedAt).toBeTruthy();
    expect(res.body.firstResponseAt).toBeTruthy();
    expect(res.body.allowedActions.statusChanges).toEqual(['WAITING_FOR_RESPONSE', 'COMPLETED', 'OPEN']);
  });

  it('another engineer cannot change it; normal users cannot either', async () => {
    expect((await as(eng2).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: 'x' })).status).toBe(403);
    expect((await as(alice).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: 'x' })).status).toBe(403);
    expect((await as(bob).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: 'x' })).status).toBe(404);
  });

  it('waiting for response needs a reason and a future follow-up date', async () => {
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'WAITING_FOR_RESPONSE' })).status).toBe(400);
    const past = new Date(Date.now() - 86_400_000).toISOString();
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'WAITING_FOR_RESPONSE', waitingReason: 'x', followUpAt: past })).status).toBe(400);
    const followUpAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const res = await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, {
      status: 'WAITING_FOR_RESPONSE', waitingReason: 'Please send a screenshot of the error', followUpAt,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'WAITING_FOR_RESPONSE', statusColor: 'yellow', waitingReason: 'Please send a screenshot of the error' });
    expect(new Date(res.body.followUpAt).toISOString()).toBe(followUpAt);
  });

  it('the requester adding information puts a waiting ticket back in progress', async () => {
    expect((await as(bob).post(`/api/tickets/${T.aliceVpn}/messages`, { body: 'hi' })).status).toBe(404);
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/messages`, { body: 'hi' })).status).toBe(403);
    const res = await as(alice).post(`/api/tickets/${T.aliceVpn}/messages`, { body: 'Screenshot: error 809 when connecting.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.ticket).toMatchObject({ status: 'IN_PROGRESS', waitingReason: null, followUpAt: null });
    const msgs = await as(alice).get(`/api/tickets/${T.aliceVpn}/messages`);
    expect(msgs.body.items).toHaveLength(1);
    expect(msgs.body.items[0]).toMatchObject({ direction: 'INBOUND', type: 'PORTAL', bodyText: 'Screenshot: error 809 when connecting.', from: { email: 'alice@example.invalid' } });
    expect(msgs.body.items[0]).not.toHaveProperty('sendStatus');
    expect((await as(eng1).get(`/api/tickets/${T.aliceVpn}/messages`)).body.items[0].sendStatus).toBe('RECEIVED');
  });

  it('completion needs resolution notes and records completion time and duration', async () => {
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED' })).status).toBe(400);
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: '   ' })).status).toBe(400);
    const res = await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: 'Reinstalled the VPN client profile.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'COMPLETED', statusColor: 'green', resolutionNotes: 'Reinstalled the VPN client profile.' });
    expect(res.body.completedAt).toBeTruthy();
    expect(res.body.resolutionMinutes).toBeGreaterThanOrEqual(0);
    expect(res.body.allowedActions).toMatchObject({ assign: false, transfer: false, statusChanges: ['REOPENED'] });
  });

  it('completed tickets only move to REOPENED and accept no new information or assignment', async () => {
    const bad = await as(admin).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'IN_PROGRESS' });
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('INVALID_TRANSITION');
    expect((await as(alice).post(`/api/tickets/${T.aliceVpn}/messages`, { body: 'one more thing' })).status).toBe(409);
    expect((await as(admin).post(`/api/tickets/${T.aliceVpn}/assign`, { assigneeId: eng2.id })).status).toBe(409);
  });

  it('the requester reopens within the window; history keeps the earlier completion', async () => {
    expect((await as(alice).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'REOPENED' })).status).toBe(400);
    const res = await as(alice).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'REOPENED', reason: 'It disconnects again after an hour' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'REOPENED', statusColor: 'blue', reopenedCount: 1, completedAt: null, resolutionNotes: null, assignee: { id: eng1.id } });
    const h = await rows("SELECT metadata FROM ticket_history WHERE ticket_id = ? AND new_value = 'REOPENED'", [T.aliceVpn]);
    expect(h[0]!.metadata).toMatchObject({ reason: 'It disconnects again after an hour', previousResolutionNotes: 'Reinstalled the VPN client profile.' });
  });

  it('the requester cannot reopen after the window, but an engineer can', async () => {
    await as(eng1).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'COMPLETED', resolutionNotes: 'Updated the client to 7.4.' });
    await pool.query('UPDATE tickets SET completed_at = UTC_TIMESTAMP(3) - INTERVAL 8 DAY WHERE id = ?', [T.aliceVpn]);
    const late = await as(alice).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'REOPENED', reason: 'again' });
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/within 7 days/);
    const res = await as(eng2).post(`/api/tickets/${T.aliceVpn}/status`, { status: 'REOPENED', reason: 'Found the root cause' });
    expect(res.status).toBe(200);
    expect(res.body.reopenedCount).toBe(2);
  });

  it('an admin can act on an engineer\'s ticket without taking it over', async () => {
    const res = await as(admin).post(`/api/tickets/${T.server}/status`, { status: 'IN_PROGRESS' });
    expect(res.status).toBe(200);
    expect(res.body.assignee.id).toBe(eng1.id);
    const back = await as(eng1).post(`/api/tickets/${T.server}/status`, { status: 'OPEN', reason: 'Waiting for disk delivery' });
    expect(back.status).toBe(200);
    expect(back.body.status).toBe('OPEN');
    expect(back.body.workStartedAt).toBeTruthy();
  });

  it('concurrent completions: exactly one wins', async () => {
    await as(eng2).post(`/api/tickets/${T.printer}/status`, { status: 'IN_PROGRESS' });
    const [a, b] = await Promise.all([
      as(eng2).post(`/api/tickets/${T.printer}/status`, { status: 'COMPLETED', resolutionNotes: 'Cleared the jam' }),
      as(admin).post(`/api/tickets/${T.printer}/status`, { status: 'COMPLETED', resolutionNotes: 'Replaced the roller' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const h = await rows("SELECT COUNT(*) AS n FROM ticket_history WHERE ticket_id = ? AND new_value = 'COMPLETED'", [T.printer]);
    expect(Number(h[0]!.n)).toBe(1);
  });

  it('stale versions are rejected for status changes too', async () => {
    const t = await as(eng2).get(`/api/tickets/${T.bobOther}`);
    const res = await as(eng2).post(`/api/tickets/${T.bobOther}/status`, { status: 'IN_PROGRESS', rowVersion: t.body.rowVersion + 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('STALE_TICKET');
  });
});

describe('internal notes and history', () => {
  it('engineers add and read internal notes; requesters cannot', async () => {
    const before = await as(eng1).get(`/api/tickets/${T.aliceVpn}`);
    const res = await as(eng1).post(`/api/tickets/${T.aliceVpn}/notes`, { body: 'User is on an old laptop image; check BIOS.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // A note changes no ticket field, so an edit started before it is still valid.
    const after = await as(eng1).get(`/api/tickets/${T.aliceVpn}`);
    expect(after.body.rowVersion).toBe(before.body.rowVersion);
    expect(new Date(after.body.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(before.body.updatedAt).getTime());
    expect((await as(eng2).get(`/api/tickets/${T.aliceVpn}/notes`)).body.items).toHaveLength(1);
    expect((await as(alice).get(`/api/tickets/${T.aliceVpn}/notes`)).status).toBe(403);
    expect((await as(alice).post(`/api/tickets/${T.aliceVpn}/notes`, { body: 'x' })).status).toBe(403);
    expect((await as(eng1).post(`/api/tickets/${T.aliceVpn}/notes`, { body: '' })).status).toBe(400);
  });

  it('the requester sees their history without internal entries', async () => {
    const mine = await as(alice).get(`/api/tickets/${T.aliceVpn}/history`);
    expect(mine.status).toBe(200);
    const actions = mine.body.items.map((h: { action: string }) => h.action);
    expect(actions).toContain('created');
    expect(actions).toContain('status_changed');
    expect(actions).toContain('requester_responded');
    expect(actions).not.toContain('note_added');
    expect(actions).not.toContain('assigned');
    expect(mine.body.items[0]).not.toHaveProperty('isInternal');
    expect(JSON.stringify(mine.body)).not.toContain('BIOS');

    const full = await as(eng2).get(`/api/tickets/${T.aliceVpn}/history`);
    const fullActions = full.body.items.map((h: { action: string }) => h.action);
    expect(fullActions).toContain('note_added');
    expect(fullActions).toContain('assigned');
    expect(full.body.items.length).toBeGreaterThan(mine.body.items.length);
  });

  it('a user who is the requester of a ticket they did not create can view its history', async () => {
    const res = await as(bob).get(`/api/tickets/${T.printer}/history`);
    expect(res.status).toBe(200);
    expect(res.body.items[0].action).toBe('created');
  });
});

describe('database integrity after the scenarios', () => {
  it('every ticket has exactly one created entry and consistent lifecycle fields', async () => {
    const created = await rows(
      "SELECT t.id, (SELECT COUNT(*) FROM ticket_history h WHERE h.ticket_id = t.id AND h.action = 'created') AS n FROM tickets t",
    );
    expect(created.every((r) => Number(r.n) === 1)).toBe(true);
    const bad = await rows(`
      SELECT id FROM tickets WHERE
        (status = 'COMPLETED' AND (completed_at IS NULL OR resolution_notes IS NULL OR resolution_minutes IS NULL))
        OR (status <> 'COMPLETED' AND completed_at IS NOT NULL)
        OR (status = 'WAITING_FOR_RESPONSE' AND waiting_reason IS NULL)
        OR (status <> 'WAITING_FOR_RESPONSE' AND (waiting_reason IS NOT NULL OR follow_up_at IS NOT NULL))
        OR (assigned_to IS NULL AND assigned_at IS NOT NULL)
        OR (assigned_to IS NOT NULL AND assigned_at IS NULL)
        OR (status IN ('IN_PROGRESS','WAITING_FOR_RESPONSE','COMPLETED') AND first_response_at IS NULL)`);
    expect(bad).toEqual([]);
  });

  it('the year sequence matches the tickets issued', async () => {
    const seq = await rows('SELECT last_number FROM ticket_sequences WHERE seq_year = ?', [YEAR]);
    const count = await rows('SELECT COUNT(*) AS n FROM tickets');
    expect(Number(seq[0]!.last_number)).toBe(Number(count[0]!.n));
  });

  it('status history replays to the current status for every ticket', async () => {
    const tickets = await rows('SELECT id, status FROM tickets');
    for (const t of tickets) {
      const h = await rows("SELECT old_value, new_value FROM ticket_history WHERE ticket_id = ? AND field_name = 'status' ORDER BY id", [t.id]);
      let status = 'OPEN';
      for (const e of h) {
        expect(e.old_value, `ticket ${t.id}`).toBe(status);
        status = e.new_value;
      }
      expect(status, `ticket ${t.id}`).toBe(t.status);
    }
  });
});
