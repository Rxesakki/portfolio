import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { HistoryNotifier } from '../src/notifications/from-history.js';
import { notify } from '../src/notifications/service.js';
import { zonedInstant } from '../src/sla/calendar.js';
import { buildTestApp, TEST_SETUP_TOKEN } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
let notifier: HistoryNotifier;

interface Actor { token: string; id: number }
let admin: Actor;
let eng1: Actor;
let eng2: Actor;
let alice: Actor;

const as = (a: Actor) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${a.token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
  put: (url: string, body?: object) => request(app).put(url).set('Authorization', `Bearer ${a.token}`).send(body ?? {}),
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
/** IST wall-clock time as a Date, e.g. ist('2025-12-01 10:00'). */
const ist = (s: string) => zonedInstant(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)), 'Asia/Kolkata');
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const sla = async (id: number) => (await rows('SELECT * FROM ticket_sla WHERE ticket_id = ?', [id]))[0]!;

/** Creates a ticket and pins its creation (and creation history) to an IST time. */
async function ticketAt(when: string, body: object, by: Actor = admin): Promise<number> {
  const res = await as(by).post('/api/tickets', body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await pool.query('UPDATE tickets SET created_at = ? WHERE id = ?', [ist(when), res.body.id]);
  await pool.query("UPDATE ticket_history SET created_at = ? WHERE ticket_id = ? AND action = 'created'", [ist(when), res.body.id]);
  return res.body.id;
}
/** Moves the most recent status change of a ticket to an IST time. */
async function lastStatusAt(id: number, when: string) {
  await pool.query(
    "UPDATE ticket_history SET created_at = ? WHERE ticket_id = ? AND field_name = 'status' ORDER BY id DESC LIMIT 1",
    [ist(when), id],
  );
}
const notes = async (userId: number) =>
  rows('SELECT type, title, body, ticket_id, dedupe_key FROM notifications WHERE user_id = ? ORDER BY id', [userId]);

beforeAll(async () => {
  db = await createTestDatabase('sla');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app, ctx } = buildTestApp(pool));
  notifier = new HistoryNotifier(pool, pino({ level: 'silent' }), 0);
  await request(app).post('/api/setup').send({
    fullName: 'Sla Admin', email: 'sla.admin@example.invalid', username: 'slaadmin', password: 'Harbor-Lantern-2026', setupToken: TEST_SETUP_TOKEN,
  });
  admin = await login('slaadmin', 'Harbor-Lantern-2026');
  const mk = async (username: string, role: string, password: string) => {
    const res = await as(admin).post('/api/users', { fullName: `${username[0]!.toUpperCase()}${username.slice(1)}`, email: `${username}@example.invalid`, username, role, password });
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    return login(username, password);
  };
  eng1 = await mk('engone', 'IT_ENGINEER', 'Copper-Kettle-4471');
  eng2 = await mk('engtwo', 'IT_ENGINEER', 'Silver-Compass-9031');
  alice = await mk('alice', 'NORMAL_USER', 'Maple-Window-8823');
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('SLA engine', () => {
  let t1: number;

  it('fixes targets from the priority policy and computes business-hours due times', async () => {
    // CRITICAL: first response 60, resolution 480 business minutes. Mon 1 Dec 2025, 10:00 IST.
    t1 = await ticketAt('2025-12-01 10:00', { title: 'Core switch down', priority: 'CRITICAL', requester: { userId: alice.id } });
    const r = await ctx.sla.computeTicket(t1, ist('2025-12-01 10:30'));
    expect(r).toMatchObject({ firstResponseBreached: false, resolutionBreached: false, resolutionBusinessMinutes: 30, paused: false });
    const s = await sla(t1);
    expect(s).toMatchObject({ first_response_target_minutes: 60, resolution_target_minutes: 480, is_paused: 0 });
    expect(iso(s.first_response_due_at)).toBe(ist('2025-12-01 11:00').toISOString());
    expect(iso(s.resolution_due_at)).toBe(ist('2025-12-01 18:00').toISOString());
  });

  it('staff see SLA on the ticket; requesters do not', async () => {
    const staff = await as(eng1).get(`/api/tickets/${t1}`);
    expect(staff.body.sla).toMatchObject({ firstResponse: { targetMinutes: 60 }, resolution: { targetMinutes: 480 } });
    const mine = await as(alice).get(`/api/tickets/${t1}`);
    expect(mine.body).not.toHaveProperty('sla');
    const list = await as(eng1).get('/api/tickets');
    expect(list.body.items[0]).toHaveProperty('sla');
  });

  it('policy edits apply to new tickets, not to ones already running', async () => {
    const res = await as(admin).put('/api/sla/policies/critical', { firstResponseMinutes: 30, resolutionMinutes: 240, warningThresholdPct: 75, isActive: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await ctx.sla.computeTicket(t1, ist('2025-12-01 10:30'));
    expect(await sla(t1)).toMatchObject({ first_response_target_minutes: 60, resolution_target_minutes: 480 });
    const t2 = await ticketAt('2025-12-01 10:00', { title: 'Second outage', priority: 'CRITICAL' });
    await ctx.sla.computeTicket(t2, ist('2025-12-01 10:05'));
    expect(await sla(t2)).toMatchObject({ first_response_target_minutes: 30, resolution_target_minutes: 240 });
  });

  it('changing the priority re-targets the ticket', async () => {
    const t = (await as(eng1).get(`/api/tickets/${t1}`)).body;
    const res = await as(eng1).patch(`/api/tickets/${t1}`, { rowVersion: t.rowVersion, priority: 'LOW' });
    expect(res.status).toBe(200);
    await ctx.sla.computeTicket(t1, ist('2025-12-01 10:30'));
    expect(await sla(t1)).toMatchObject({ first_response_target_minutes: 1440, resolution_target_minutes: 4320 });
  });

  it('waiting on the requester pauses the resolution clock; the setting can turn that off', async () => {
    const t = await ticketAt('2025-12-01 10:00', { title: 'Need a screenshot', priority: 'HIGH', requester: { userId: alice.id } }); // 240 / 1440
    await as(eng1).post(`/api/tickets/${t}/status`, { status: 'IN_PROGRESS' });
    await lastStatusAt(t, '2025-12-01 10:30');
    await pool.query('UPDATE tickets SET first_response_at = ? WHERE id = ?', [ist('2025-12-01 10:30'), t]);
    await as(eng1).post(`/api/tickets/${t}/status`, { status: 'WAITING_FOR_RESPONSE', waitingReason: 'Please send a screenshot' });
    await lastStatusAt(t, '2025-12-01 12:00');
    await ctx.sla.computeTicket(t, ist('2025-12-03 12:00'));
    expect(await sla(t)).toMatchObject({ is_paused: 1, resolution_business_minutes: 120, resolution_breached: 0 });
    // 1320 left, projected from now: Wed 12-18 (360), Thu (540), Fri 09-16 (420).
    expect(iso((await sla(t)).resolution_due_at)).toBe(ist('2025-12-05 16:00').toISOString());

    expect((await as(admin).put('/api/sla/settings', { pauseWhileWaiting: false })).status).toBe(200);
    ctx.settings.invalidate();
    await ctx.sla.computeTicket(t, ist('2025-12-03 12:00'));
    // Clock never stopped: Mon 10-18 (480) + Tue (540) + Wed 09-12 (180).
    expect(await sla(t)).toMatchObject({ is_paused: 0, resolution_business_minutes: 480 + 540 + 180, resolution_breached: 0 });
    await as(admin).put('/api/sla/settings', { pauseWhileWaiting: true });
    ctx.settings.invalidate();
  });

  it('holidays and business-hours changes move open tickets’ due times', async () => {
    const t = await ticketAt('2025-12-01 17:00', { title: 'Printer offline', priority: 'HIGH' }); // 240 min: 60 Mon + 180 Tue -> Tue 12:00
    await ctx.sla.computeTicket(t, ist('2025-12-01 17:10'));
    expect(iso((await sla(t)).first_response_due_at)).toBe(ist('2025-12-02 12:00').toISOString());

    const hol = await as(admin).post('/api/sla/calendar/holidays', { date: '2025-12-02', name: 'Test holiday' });
    expect(hol.status).toBe(201);
    expect((await as(admin).post('/api/sla/calendar/holidays', { date: '2025-12-02', name: 'Again' })).status).toBe(409);
    await ctx.sla.computeTicket(t, ist('2025-12-01 17:10'));
    expect(iso((await sla(t)).first_response_due_at)).toBe(ist('2025-12-03 12:00').toISOString());

    const hours = [1, 2, 3, 4, 5].map((d) => ({ dayOfWeek: d, start: '08:00', end: '20:00' }));
    expect((await as(admin).put('/api/sla/calendar/hours', { hours })).status).toBe(200);
    ctx.sla.invalidateCalendars();
    await ctx.sla.computeTicket(t, ist('2025-12-01 17:10'));
    expect(iso((await sla(t)).first_response_due_at)).toBe(ist('2025-12-03 09:00').toISOString()); // 180 Mon + 60 Wed

    expect((await as(admin).delete(`/api/sla/calendar/holidays/${hol.body.id}`)).status).toBe(204);
    await as(admin).put('/api/sla/calendar/hours', { hours: [1, 2, 3, 4, 5].map((d) => ({ dayOfWeek: d, start: '09:00', end: '18:00' })) });
    ctx.sla.invalidateCalendars();
  });

  it('validates configuration and is for administrators only', async () => {
    const bad = async (body: object) => (await as(admin).put('/api/sla/calendar/hours', body)).status;
    expect(await bad({ hours: [] })).toBe(400);
    expect(await bad({ hours: [{ dayOfWeek: 1, start: '18:00', end: '09:00' }] })).toBe(400);
    expect(await bad({ hours: [{ dayOfWeek: 1, start: '09:00', end: '13:00' }, { dayOfWeek: 1, start: '12:00', end: '18:00' }] })).toBe(400);
    expect(await bad({ hours: [{ dayOfWeek: 7, start: '09:00', end: '18:00' }] })).toBe(400);
    expect(await bad({ hours: [{ dayOfWeek: 1, start: '9:00', end: '18:00' }] })).toBe(400);
    expect((await as(admin).put('/api/sla/policies/HIGH', { firstResponseMinutes: 600, resolutionMinutes: 300, warningThresholdPct: 80, isActive: true })).status).toBe(400);
    expect((await as(admin).put('/api/sla/policies/URGENT', { firstResponseMinutes: 60, resolutionMinutes: 300, warningThresholdPct: 80, isActive: true })).status).toBe(400);
    expect((await as(admin).post('/api/sla/calendar/holidays', { date: '2025-02-30', name: 'x' })).status).toBe(400);
    expect((await as(eng1).get('/api/sla')).status).toBe(403);
    expect((await as(eng1).put('/api/sla/settings', { pauseWhileWaiting: false })).status).toBe(403);
    const cfg = await as(admin).get('/api/sla');
    expect(cfg.body.policies.map((p: { priority: { code: string } }) => p.priority.code)).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
    expect(cfg.body.calendar).toMatchObject({ timezone: 'Asia/Kolkata', hours: expect.arrayContaining([{ dayOfWeek: 1, start: '09:00', end: '18:00' }]) });
    expect(cfg.body.pauseWhileWaiting).toBe(true);
    const audit = await rows("SELECT action FROM audit_logs WHERE action LIKE 'sla.%'");
    expect(audit.map((a) => a.action).sort()).toEqual([
      'sla.holiday_added', 'sla.holiday_removed', 'sla.hours_updated', 'sla.hours_updated', 'sla.policy_updated', 'sla.settings_updated', 'sla.settings_updated',
    ]);
  });

  it('a priority without an active policy has no SLA', async () => {
    await as(admin).put('/api/sla/policies/medium', { firstResponseMinutes: 480, resolutionMinutes: 2880, warningThresholdPct: 80, isActive: false });
    const t = await ticketAt('2025-12-01 10:00', { title: 'No SLA here', priority: 'MEDIUM' });
    expect(await ctx.sla.computeTicket(t, ist('2025-12-01 11:00'))).toBeNull();
    expect((await as(eng1).get(`/api/tickets/${t}`)).body.sla).toBeNull();
    await as(admin).put('/api/sla/policies/medium', { firstResponseMinutes: 480, resolutionMinutes: 2880, warningThresholdPct: 80, isActive: true });
  });
});

describe('SLA alerts', () => {
  let t: number;

  it('warns the assignee once when a target is close, then reports a breach once to assignee and admins', async () => {
    await notifier.run(); // start the history cursor (first run only records the position)
    t = await ticketAt('2025-12-08 10:00', { title: 'Payroll export failing', priority: 'CRITICAL', assigneeId: eng1.id }); // 30 / 240 since the edit above
    // The worker pass covers every open ticket; look at this ticket's alerts only.
    const mine = async (userId: number) => (await notes(userId)).filter((n) => Number(n.ticket_id) === t);
    await ctx.sla.refresh(ist('2025-12-08 10:10')); // 10 of 30 minutes
    expect(await mine(eng1.id)).toEqual([]);
    await ctx.sla.refresh(ist('2025-12-08 10:25')); // 25 of 30 (>= 75%)
    await ctx.sla.refresh(ist('2025-12-08 10:26'));
    expect((await mine(eng1.id)).map((n) => n.type)).toEqual(['SLA_APPROACHING']);
    expect((await mine(eng1.id))[0]!.body).toMatch(/First response due 08 Dec(ember)?, 10:30 IST/);

    await ctx.sla.refresh(ist('2025-12-08 11:00'));
    const firstAlert = (await sla(t)).breach_notified_at;
    expect(firstAlert).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    await ctx.sla.refresh(ist('2025-12-08 11:30'));
    expect((await sla(t)).breach_notified_at).toEqual(firstAlert); // not raised again
    expect((await mine(eng1.id)).map((n) => n.type)).toEqual(['SLA_APPROACHING', 'SLA_BREACHED']);
    expect((await mine(admin.id)).map((n) => n.type)).toEqual(['SLA_BREACHED']);
    expect(await mine(eng2.id)).toEqual([]); // assigned to someone else
    expect(await mine(alice.id)).toEqual([]); // requesters never get SLA alerts
  });

  it('breached open tickets appear in the overdue filter and the dashboard', async () => {
    const list = await as(eng1).get('/api/tickets?overdue=true');
    expect(list.body.items.map((x: { id: number }) => x.id)).toContain(t);
    const dash = await as(admin).get('/api/dashboard');
    expect(dash.body.overdue.slaBreached).toBeGreaterThan(0);
  });

  it('the worker keeps completed tickets’ results and skips them afterwards', async () => {
    await as(eng1).post(`/api/tickets/${t}/status`, { status: 'COMPLETED', resolutionNotes: 'Fixed' });
    await ctx.sla.refresh(new Date());
    const s = await sla(t);
    expect(s).toMatchObject({ is_paused: 1, first_response_breached: 1 });
    const before = s.computed_at;
    await ctx.sla.refresh(new Date(Date.now() + 60_000));
    expect((await sla(t)).computed_at).toEqual(before);
  });
});

describe('notifications from ticket events', () => {
  it('turns each kind of ticket change into the right notifications, never for the actor', async () => {
    await notifier.run();
    await pool.query('DELETE FROM notifications');

    const t = (await as(alice).post('/api/tickets', { title: 'Monitor flickers' })).body.id;
    await notifier.run();
    for (const u of [eng1, eng2, admin]) expect((await notes(u.id)).map((n) => n.type)).toEqual(['TICKET_CREATED']);
    expect(await notes(alice.id)).toEqual([]);

    await as(admin).post(`/api/tickets/${t}/assign`, { assigneeId: eng1.id });
    await as(admin).post(`/api/tickets/${t}/assign`, { assigneeId: eng2.id, reason: 'Hardware queue' });
    await notifier.run();
    expect((await notes(eng1.id)).map((n) => n.type)).toEqual(['TICKET_CREATED', 'TICKET_ASSIGNED', 'TICKET_REASSIGNED']);
    expect((await notes(eng1.id))[2]!.title).toMatch(/moved to Engtwo/);
    expect((await notes(eng2.id)).map((n) => n.type)).toEqual(['TICKET_CREATED', 'TICKET_ASSIGNED']);
    expect((await notes(admin.id)).map((n) => n.type)).toEqual(['TICKET_CREATED']); // the admin acted

    await as(eng2).post(`/api/tickets/${t}/status`, { status: 'IN_PROGRESS' });
    await as(eng2).post(`/api/tickets/${t}/status`, { status: 'WAITING_FOR_RESPONSE', waitingReason: 'Which monitor model is it?' });
    await notifier.run();
    const aliceNotes = await notes(alice.id);
    expect(aliceNotes.map((n) => n.type)).toEqual(['TICKET_STATUS_CHANGED', 'TICKET_STATUS_CHANGED']);
    expect(aliceNotes[1]).toMatchObject({ title: expect.stringMatching(/waiting for your response/), body: 'Which monitor model is it?' });

    await as(alice).post(`/api/tickets/${t}/messages`, { body: 'Dell P2422H' });
    await notifier.run();
    expect((await notes(eng2.id)).at(-1)!.type).toBe('REQUESTER_RESPONSE');
    expect((await notes(alice.id))).toHaveLength(2); // no notice about her own reply moving the ticket on

    await as(eng2).post(`/api/tickets/${t}/status`, { status: 'COMPLETED', resolutionNotes: 'Replaced the cable' });
    await notifier.run();
    expect((await notes(alice.id)).at(-1)!.type).toBe('TICKET_COMPLETED');

    await as(alice).post(`/api/tickets/${t}/status`, { status: 'REOPENED', reason: 'Flickers again' });
    await notifier.run();
    expect((await notes(eng2.id)).at(-1)).toMatchObject({ type: 'TICKET_REOPENED', body: 'Flickers again' });
  });

  it('the engineer who raises or picks up a ticket is not told about it', async () => {
    const t = (await as(eng1).post('/api/tickets', { title: 'Projector bulb', requester: { userId: alice.id } })).body.id;
    await as(eng1).post(`/api/tickets/${t}/status`, { status: 'IN_PROGRESS' }); // takes it: assigned to self
    await notifier.run();
    const forTicket = async (u: Actor) => (await notes(u.id)).filter((n) => Number(n.ticket_id) === t).map((n) => n.type);
    expect(await forTicket(eng1)).toEqual([]);
    expect(await forTicket(eng2)).toEqual([]); // already picked up when the worker saw it
    expect(await forTicket(alice)).toEqual(['TICKET_STATUS_CHANGED']);
  });

  it('a recipient deactivated before delivery gets nothing', async () => {
    const t = (await as(alice).post('/api/tickets', { title: 'Docking station' })).body.id;
    await as(admin).post(`/api/tickets/${t}/assign`, { assigneeId: eng1.id });
    await as(admin).post(`/api/users/${eng1.id}/deactivate`);
    await notifier.run();
    expect((await notes(eng1.id)).filter((n) => Number(n.ticket_id) === t)).toEqual([]);
    await as(admin).post(`/api/users/${eng1.id}/activate`);
    eng1 = await login('engone', 'Copper-Kettle-4471');
  });

  it('writing the same notification twice is a no-op, not an error', async () => {
    const n = { userIds: [alice.id], type: 'TICKET_CREATED' as const, title: 'x', dedupeKey: 'test:dedupe' };
    expect(await notify(pool, n)).toBe(1);
    expect(await notify(pool, n)).toBe(0);
    expect((await rows("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = 'test:dedupe'"))[0]!.n).toBe(1);
    await pool.query("DELETE FROM notifications WHERE dedupe_key = 'test:dedupe'");
  });

  it('is exactly-once: rerunning or restarting the cursor creates no duplicates', async () => {
    await notifier.run();
    const mark = Number((await rows("SELECT position FROM worker_cursors WHERE name = 'notifications.history'"))[0]!.position);
    const t = (await as(alice).post('/api/tickets', { title: 'Mouse double-clicks' })).body.id;
    await as(admin).post(`/api/tickets/${t}/assign`, { assigneeId: eng2.id });
    await notifier.run();
    const count = async () => Number((await rows('SELECT COUNT(*) AS n FROM notifications'))[0]!.n);
    const before = await count();
    await notifier.run();
    expect(await count()).toBe(before);
    await pool.query("UPDATE worker_cursors SET position = ? WHERE name = 'notifications.history'", [mark]);
    await notifier.run(); // replays the same events; the dedupe keys absorb them
    expect(await count()).toBe(before);
  });

  it('waits for history to settle, and skips deactivated users', async () => {
    const slow = new HistoryNotifier(pool, pino({ level: 'silent' }), 60);
    await as(admin).post(`/api/users/${eng1.id}/deactivate`);
    const t = (await as(alice).post('/api/tickets', { title: 'Keyboard missing keys' })).body.id;
    expect(await slow.run()).toBe(0); // too fresh
    await notifier.run();
    const got = await rows('SELECT user_id FROM notifications WHERE ticket_id = ? AND type = ?', [t, 'TICKET_CREATED']);
    expect(got.map((g) => Number(g.user_id)).sort()).toEqual([admin.id, eng2.id].sort());
    await as(admin).post(`/api/users/${eng1.id}/activate`);
    eng1 = await login('engone', 'Copper-Kettle-4471');
  });
});

describe('notification centre API', () => {
  it('each user sees, counts and marks only their own notifications', async () => {
    const mine = await as(alice).get('/api/notifications');
    expect(mine.status).toBe(200);
    expect(mine.body.items.length).toBeGreaterThan(0);
    expect(mine.body.items[0]).toMatchObject({ isRead: false, link: expect.stringMatching(/^\/tickets\/TKT-/) });
    const count = (await as(alice).get('/api/notifications/unread-count')).body.unread;
    expect(count).toBe(mine.body.total);

    const theirs = (await rows('SELECT id FROM notifications WHERE user_id = ? LIMIT 1', [eng2.id]))[0]!.id;
    expect((await as(alice).post(`/api/notifications/${theirs}/read`)).status).toBe(404);
    expect((await as(alice).post(`/api/notifications/${mine.body.items[0].id}/read`)).status).toBe(204);
    expect((await as(alice).get('/api/notifications/unread-count')).body.unread).toBe(count - 1);
    expect((await as(alice).get('/api/notifications?unread=true')).body.total).toBe(count - 1);
    const all = await as(alice).post('/api/notifications/read-all');
    expect(all.body.marked).toBe(count - 1);
    expect((await as(alice).get('/api/notifications/unread-count')).body.unread).toBe(0);
    expect((await as(eng2).get('/api/notifications/unread-count')).body.unread).toBeGreaterThan(0);
  });
});
