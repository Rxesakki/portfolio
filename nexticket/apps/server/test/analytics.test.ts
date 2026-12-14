import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { buildTestApp, TEST_SETUP_TOKEN } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

/**
 * Analytics over a fixed set of tickets in November 2025 (IST), so every figure can be checked
 * by hand. Ticket rows are created through the API, then dated and progressed directly in the
 * test database to place them on known days.
 */

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;

interface Actor { token: string; id: number }
let admin: Actor;
let eng1: Actor;
let eng2: Actor;
let alice: Actor;
let bob: Actor;
let finance: number;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
});
async function login(identifier: string, password: string): Promise<Actor> {
  const res = await request(app).post('/api/auth/login').send({ identifier, password });
  expect(res.status).toBe(200);
  return { token: res.body.accessToken, id: res.body.user.id };
}

interface Fixture {
  title: string;
  requester: Actor;
  /** UTC instant. */
  created: string;
  priority?: string;
  category?: string;
  status?: string;
  assignee?: Actor;
  firstResponseMinutes?: number;
  resolutionMinutes?: number;
  completed?: string;
  followUp?: string;
  sla?: { responseBreached: boolean; resolutionBreached: boolean; resolutionDue?: string };
  reopened?: number;
}

async function ticket(f: Fixture): Promise<number> {
  const res = await as(eng1).post('/api/tickets', {
    title: f.title, requester: { userId: f.requester.id }, priority: f.priority ?? 'MEDIUM', category: f.category ?? 'OTHER',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as number;
  const created = new Date(f.created);
  await pool.query(
    `UPDATE tickets SET created_at = ?, status = ?, assigned_to = ?, assigned_at = ?, first_response_at = ?, completed_at = ?,
            resolution_minutes = ?, resolution_notes = ?, waiting_reason = ?, follow_up_at = ?, reopened_count = ? WHERE id = ?`,
    [
      created, f.status ?? 'OPEN', f.assignee?.id ?? null, f.assignee ? created : null,
      f.firstResponseMinutes != null ? new Date(created.getTime() + f.firstResponseMinutes * 60_000) : null,
      f.completed ? new Date(f.completed) : null, f.resolutionMinutes ?? null, f.completed ? 'done' : null,
      f.status === 'WAITING_FOR_RESPONSE' ? 'Need info' : null, f.followUp ? new Date(f.followUp) : null, f.reopened ?? 0, id,
    ],
  );
  // The fixture controls SLA data exactly (creation already computed a live SLA row).
  await pool.query('DELETE FROM ticket_sla WHERE ticket_id = ?', [id]);
  if (f.sla) {
    await pool.query(
      'INSERT INTO ticket_sla (ticket_id, first_response_breached, resolution_breached, resolution_due_at) VALUES (?, ?, ?, ?)',
      [id, f.sla.responseBreached ? 1 : 0, f.sla.resolutionBreached ? 1 : 0, f.sla.resolutionDue ? new Date(f.sla.resolutionDue) : null],
    );
  }
  return id;
}

const NOV = '/api/analytics?range=custom&from=2025-11-01&to=2025-11-30';

beforeAll(async () => {
  db = await createTestDatabase('analytics');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app } = buildTestApp(pool));
  await request(app).post('/api/setup').send({
    fullName: 'Ana Admin', email: 'ana.admin@example.invalid', username: 'anaadmin', password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  });
  admin = await login('anaadmin', 'Harbor-Lantern-2026');
  finance = (await as(admin).post('/api/departments', { name: 'Finance' })).body.id;
  const mk = async (username: string, role: string, password: string, extra: object = {}) => {
    const res = await as(admin).post('/api/users', { fullName: `${username[0]!.toUpperCase()}${username.slice(1)}`, email: `${username}@example.invalid`, username, role, password, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  eng1 = await mk('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  eng2 = await mk('engtwo', 'IT_ENGINEER', 'Silver-Compass-9031');
  alice = await mk('alice', 'NORMAL_USER', 'Maple-Window-8823', { departmentId: finance });
  bob = await mk('bob', 'NORMAL_USER', 'River-Stone-5512');
  const carol = await as(admin).post('/api/users', { fullName: 'Carol', email: 'carol@example.invalid', username: 'carol', role: 'NORMAL_USER', password: 'Amber-Lattice-6120' });
  await as(admin).post(`/api/users/${carol.body.user.id}/deactivate`);

  // November 2025 (IST), well before any ticket dated relative to today. 2025-11-01T19:00Z is 02 Nov 00:30 IST.
  await ticket({ title: 'VPN down', requester: alice, created: '2025-11-01T19:00:00Z', priority: 'HIGH', category: 'VPN', status: 'COMPLETED', assignee: eng1, firstResponseMinutes: 30, resolutionMinutes: 120, completed: '2025-11-01T21:00:00Z', sla: { responseBreached: false, resolutionBreached: false } });
  await ticket({ title: 'Printer jam', requester: alice, created: '2025-11-02T05:00:00Z', category: 'HARDWARE', status: 'COMPLETED', assignee: eng1, firstResponseMinutes: 90, resolutionMinutes: 600, completed: '2025-11-02T15:00:00Z', sla: { responseBreached: true, resolutionBreached: false } });
  await ticket({ title: 'Email bounce', requester: bob, created: '2025-11-10T06:00:00Z', priority: 'LOW', category: 'EMAIL', status: 'COMPLETED', assignee: eng2, firstResponseMinutes: 60, resolutionMinutes: 300, completed: '2025-11-10T11:00:00Z', reopened: 1, sla: { responseBreached: false, resolutionBreached: true } });
  await ticket({ title: 'CRM slow', requester: bob, created: '2025-11-17T04:00:00Z', priority: 'CRITICAL', category: 'CRM', status: 'IN_PROGRESS', assignee: eng2, firstResponseMinutes: 15 });
  await ticket({ title: 'Last day of November', requester: alice, created: '2025-11-30T18:29:00Z', category: 'VPN' }); // 30 Nov 23:59 IST
  // Outside November.
  await ticket({ title: 'December ticket', requester: alice, created: '2025-11-30T18:31:00Z' }); // 1 Dec 00:01 IST
  await ticket({ title: 'October ticket', requester: bob, created: '2025-10-20T06:00:00Z', status: 'COMPLETED', assignee: eng1, resolutionMinutes: 60, completed: '2025-10-20T07:00:00Z' });
  await ticket({ title: 'October two', requester: bob, created: '2025-10-21T06:00:00Z' });
  // Open now, for aging, overdue and dashboards.
  const now = Date.now();
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  await ticket({ title: 'Fresh', requester: alice, created: ago(2), assignee: eng1 });
  await ticket({ title: 'Waiting overdue', requester: alice, created: ago(50), status: 'WAITING_FOR_RESPONSE', assignee: eng1, followUp: ago(1) });
  await ticket({ title: 'SLA breached', requester: bob, created: ago(24 * 10), status: 'IN_PROGRESS', assignee: eng2, sla: { responseBreached: false, resolutionBreached: true, resolutionDue: ago(24) } });
  await ticket({ title: 'Ancient', requester: bob, created: ago(24 * 45), status: 'REOPENED' });
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('dashboards come from real records, shaped by role', () => {
  it('Super Admin: users, ticket totals, overdue, workload, monthly growth', async () => {
    const res = await as(admin).get('/api/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('admin');
    expect(res.body.users).toEqual({ total: 6, active: 5, inactive: 1, engineers: 2, admins: 1, normalUsers: 3 });
    // open counts OPEN and REOPENED together (both wait for someone to pick them up).
    expect(res.body.tickets).toEqual({ total: 12, open: 5, inProgress: 2, waitingForResponse: 1, completed: 4, reopened: 1 });
    expect(res.body.overdue).toEqual({ total: 2, slaBreached: 1, followUpDue: 1 });
    expect(res.body.unassigned).toBe(4);
    const w = Object.fromEntries(res.body.workload.map((x: { fullName: string; total: number }) => [x.fullName, x]));
    expect(w.Engone).toMatchObject({ total: 2, open: 1, waitingForResponse: 1, inProgress: 0 });
    expect(w.Engtwo).toMatchObject({ total: 2, inProgress: 2 });
    expect(res.body.monthlyGrowth).toHaveLength(12);
    const [months] = await pool.query<RowDataPacket[]>(
      "SELECT DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+05:30'), '%Y-%m') AS m, COUNT(*) AS c FROM tickets GROUP BY m",
    );
    const expected = Object.fromEntries(months.map((m) => [m.m, Number(m.c)]));
    for (const m of res.body.monthlyGrowth as { month: string; count: number }[]) expect(m.count, m.month).toBe(expected[m.month] ?? 0);
    expect(res.body.monthlyGrowth.at(-1).count).toBeGreaterThan(0);
  });

  it('IT engineer: my queue, available tickets, average resolution, overdue', async () => {
    const res = await as(eng1).get('/api/dashboard');
    expect(res.body.kind).toBe('engineer');
    expect(res.body.mine).toMatchObject({ assigned: 2, open: 1, waitingForResponse: 1, inProgress: 0 });
    expect(res.body.availableTickets).toBe(4);
    expect(res.body.queue.total).toBe(12);
    expect(res.body.overdue.total).toBe(2);
    expect(res.body).not.toHaveProperty('users');
  });

  it('Normal user: only their own tickets and recent requests', async () => {
    const res = await as(alice).get('/api/dashboard');
    expect(res.body.kind).toBe('requester');
    expect(res.body.tickets).toEqual({ total: 6, open: 3, inProgress: 0, waitingForResponse: 1, completed: 2 });
    expect(res.body.recent).toHaveLength(5);
    expect(res.body).not.toHaveProperty('queue');
    expect(res.body).not.toHaveProperty('workload');
    expect(JSON.stringify(res.body)).not.toMatch(/CRM slow|Email bounce/);
  });
});

describe('analytics', () => {
  it('normal users have no access; engineers get no requester statistics', async () => {
    expect((await as(alice).get(NOV)).status).toBe(403);
    const eng = await as(eng1).get(NOV);
    expect(eng.status).toBe(200);
    expect(eng.body).not.toHaveProperty('requesters');
    expect((await as(admin).get(NOV)).body.requesters).toBeDefined();
  });

  it('daily, weekly and monthly volume in IST, zero-filled', async () => {
    const { body } = await as(admin).get(NOV);
    expect(body.range).toEqual({ preset: 'custom', from: '2025-11-01', to: '2025-11-30', days: 30, timezone: 'Asia/Kolkata' });
    expect(body.volume.daily).toHaveLength(30);
    const day = Object.fromEntries(body.volume.daily.map((d: { date: string; count: number }) => [d.date, d.count]));
    expect(day['2025-11-01']).toBe(0); // the 19:00 UTC ticket belongs to 2 Nov in IST
    expect(day['2025-11-02']).toBe(2);
    expect(day['2025-11-30']).toBe(1);
    expect(body.totals.created).toBe(5);
    // Weeks start on Monday: 27 Oct (covers 1-2 Nov), 3, 10, 17 and 24 Nov (covers 30 Nov).
    expect(body.volume.weekly.map((w: { weekStart: string; count: number }) => `${w.weekStart}:${w.count}`)).toEqual([
      '2025-10-27:2', '2025-11-03:0', '2025-11-10:1', '2025-11-17:1', '2025-11-24:1',
    ]);
    expect(body.volume.monthly).toEqual([{ month: '2025-11', count: 5 }]);
  });

  it('status, priority, category and department distributions', async () => {
    const { body } = await as(admin).get(NOV);
    const by = (list: { count: number }[], key: string) => Object.fromEntries(list.map((x: any) => [x[key], x.count]));
    expect(by(body.status, 'status')).toEqual({ OPEN: 1, IN_PROGRESS: 1, WAITING_FOR_RESPONSE: 0, COMPLETED: 3, REOPENED: 0 });
    expect(body.priority.map((p: { code: string }) => p.code)).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
    expect(by(body.priority, 'code')).toEqual({ CRITICAL: 1, HIGH: 1, MEDIUM: 2, LOW: 1 });
    expect(body.category[0]).toEqual({ code: 'VPN', name: 'VPN', count: 2 });
    expect(by(body.category, 'code')).toMatchObject({ HARDWARE: 1, EMAIL: 1, CRM: 1, NETWORK: 0 });
    expect(body.departments).toEqual([{ id: finance, name: 'Finance', count: 3 }, { id: null, name: 'No department', count: 2 }]);
  });

  it('engineer performance, response and resolution times, SLA compliance', async () => {
    const { body } = await as(admin).get(NOV);
    const e = Object.fromEntries(body.engineers.map((x: { fullName: string }) => [x.fullName, x]));
    expect(e.Engone).toMatchObject({ assigned: 2, completed: 2, averageResolutionMinutes: 360, averageFirstResponseMinutes: 60, openNow: 2, reopened: 0 });
    expect(e.Engtwo).toMatchObject({ assigned: 2, completed: 1, averageResolutionMinutes: 300, averageFirstResponseMinutes: 38, openNow: 2, reopened: 1 });
    expect(body.responseTime).toEqual({ averageMinutes: 49, tickets: 4 }); // (30 + 90 + 60 + 15) / 4 = 48.75
    expect(body.resolutionTime).toEqual({ averageMinutes: 340, tickets: 3 }); // (120 + 600 + 300) / 3
    expect(body.sla).toEqual({ available: true, measured: 3, met: 1, compliancePct: 33.3, firstResponsePct: 66.7, resolutionPct: 66.7 });
    const ok = await as(admin).get('/api/analytics?range=custom&from=2025-10-01&to=2025-10-31');
    expect(ok.body.sla).toMatchObject({ available: false, compliancePct: null });
  });

  it('requester statistics, aging of open tickets, growth against the previous period', async () => {
    const { body } = await as(admin).get(NOV);
    expect(body.requesters).toEqual([
      { email: 'alice@example.invalid', name: 'Alice', userId: alice.id, tickets: 3, open: 1 },
      { email: 'bob@example.invalid', name: 'Bob', userId: bob.id, tickets: 2, open: 1 },
    ]);
    const aging = Object.fromEntries(body.aging.map((a: { bucket: string; count: number }) => [a.bucket, a.count]));
    // Open now: CRM slow (Nov 17), Last day of Nov, December ticket, October two, Fresh, Waiting overdue, SLA breached, Ancient.
    expect(aging).toMatchObject({ under1d: 1, d1to3: 1, d7to14: 1 });
    expect(body.aging.reduce((a: number, b: { count: number }) => a + b.count, 0)).toBe(8);
    expect(body.growth).toMatchObject({ current: 5, previous: 2, previousFrom: '2025-10-02', previousTo: '2025-10-31', changePct: 150 });
    expect(body.growth.months.at(-1)).toEqual({ month: '2025-11', count: 5 });
  });

  it('presets and validation', async () => {
    expect((await as(admin).get('/api/analytics')).body.range.preset).toBe('last30');
    expect((await as(admin).get('/api/analytics?range=today')).body.range.days).toBe(1);
    for (const q of ['range=custom', 'range=custom&from=2025-11-31&to=2025-12-01', 'range=custom&from=2025-01-01&to=2026-06-01', 'range=week', 'range=today&x=1']) {
      expect((await as(admin).get(`/api/analytics?${q}`)).status, q).toBe(400);
    }
  });

  it('analytics never count tickets the caller cannot see', async () => {
    const roles = await as(admin).get('/api/roles');
    const perms: string[] = roles.body.items.find((r: { code: string }) => r.code === 'IT_ENGINEER').permissions;
    await request(app).put('/api/roles/IT_ENGINEER/permissions').set('Authorization', `Bearer ${admin.token}`)
      .send({ permissions: perms.filter((p) => p !== 'tickets.view_all') });
    try {
      const { body } = await as(eng2).get(NOV);
      expect(body.totals.created).toBe(2); // only tickets assigned to Engtwo
      const dash = await as(eng2).get('/api/dashboard');
      expect(dash.body.queue.total).toBe(3);
    } finally {
      await request(app).put('/api/roles/IT_ENGINEER/permissions').set('Authorization', `Bearer ${admin.token}`).send({ permissions: perms });
    }
  });
});

describe('data used by the checks above', () => {
  it('fixture sanity', async () => {
    const [r] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM tickets');
    expect(Number(r[0]!.n)).toBe(12);
  });
});
