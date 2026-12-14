import type { Express } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import { GraphClient } from '../src/email/graph-client.js';
import { buildTestApp, TEST_SETUP_TOKEN } from './helpers/app.js';
import { CLIENT, FakeGraph, SECRET, TENANT } from './helpers/fake-graph.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

/** Phase 11 security fixes: sign-in, rate limits, sessions and account administration. */

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let adminToken: string;
let adminId: number;
const PW = 'Quartz-Harbor-6620';

const login = (identifier: string, password: string, a: Express = app) => request(a).post('/api/auth/login').send({ identifier, password });
const as = (token: string) => ({
  get: (u: string) => request(app).get(u).set('Authorization', `Bearer ${token}`),
  post: (u: string, b?: object) => request(app).post(u).set('Authorization', `Bearer ${token}`).send(b ?? {}),
  put: (u: string, b?: object) => request(app).put(u).set('Authorization', `Bearer ${token}`).send(b ?? {}),
  patch: (u: string, b?: object) => request(app).patch(u).set('Authorization', `Bearer ${token}`).send(b ?? {}),
  delete: (u: string) => request(app).delete(u).set('Authorization', `Bearer ${token}`),
});
async function rows(sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [r] = await pool.query<RowDataPacket[]>(sql, params);
  return r;
}
async function user(username: string, role = 'NORMAL_USER'): Promise<number> {
  const res = await as(adminToken).post('/api/users', { fullName: `${username} Person`, email: `${username}@example.invalid`, username, role, password: PW });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
  return res.body.user.id;
}

beforeAll(async () => {
  db = await createTestDatabase('hardening');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app } = buildTestApp(pool));
  await request(app).post('/api/setup').send({ fullName: 'Hard Admin', email: 'hard.admin@example.invalid', username: 'hardadmin', password: PW, setupToken: TEST_SETUP_TOKEN });
  const res = await login('hardadmin', PW);
  adminToken = res.body.accessToken;
  adminId = res.body.user.id;
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('sign-in lockout', () => {
  it('a burst of concurrent guesses gets only the allowed number of tries, whatever the spelling', async () => {
    const id = await user('burst');
    const variants = ['burst', ' burst', 'BURST', 'burst ', 'Burst', 'burst@example.invalid', 'BURST@EXAMPLE.INVALID'];
    const results = await Promise.all(Array.from({ length: 21 }, (_, i) => login(variants[i % variants.length]!, `Wrong-Guess-${i}xx`)));
    expect(new Set(results.map((r) => r.status))).toEqual(new Set([401]));
    const evaluated = await rows("SELECT COUNT(*) AS n FROM login_history WHERE user_id = ? AND failure_reason LIKE 'BAD_PASSWORD%'", [id]);
    expect(Number(evaluated[0]!.n)).toBe(5);
    // Locked now: even the right password is refused.
    expect((await login('burst', PW)).status).toBe(401);
    expect((await rows("SELECT failure_reason FROM login_history WHERE user_id = ? ORDER BY id DESC LIMIT 1", [id]))[0]!.failure_reason).toBe('LOCKED');
    // When the lock expires, the count starts again.
    await pool.query('UPDATE users SET locked_until = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE id = ?', [id]);
    expect((await login('burst', PW)).status).toBe(200);
    expect((await rows('SELECT failed_login_count, locked_until FROM users WHERE id = ?', [id]))[0]).toEqual({ failed_login_count: 0, locked_until: null });
  });

  it('unknown, wrong, locked and inactive accounts all get the same answer', async () => {
    const lockedId = await user('lockeduser');
    await pool.query('UPDATE users SET locked_until = UTC_TIMESTAMP(3) + INTERVAL 1 HOUR WHERE id = ?', [lockedId]);
    const inactiveId = await user('inactiveuser');
    await as(adminToken).post(`/api/users/${inactiveId}/deactivate`);
    await user('wronguser');
    const answers = await Promise.all([
      login('nobody-here', PW), login('wronguser', 'Not-The-Password-1'), login('lockeduser', PW), login('inactiveuser', PW),
    ]);
    for (const a of answers) {
      expect(a.status).toBe(401);
      expect({ ...a.body.error, requestId: undefined }).toEqual({ ...answers[0]!.body.error, requestId: undefined });
    }
    expect(answers[0]!.body.error.message).toMatch(/incorrect.*locked.*not active/i);
  });
});

describe('rate limits', () => {
  it('sign-in limits ignore case and spaces in the identifier', async () => {
    const { app: limited } = buildTestApp(pool, { LOGIN_RATE_LIMIT_PER_MINUTE: 3 });
    const statuses = [];
    for (const ident of ['limitme', ' LimitMe', 'LIMITME ', 'limitme']) statuses.push((await login(ident, 'Wrong-Guess-1xx', limited)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
  });

  it('token refresh is limited per session, not per office network', async () => {
    const { app: limited } = buildTestApp(pool, { LOGIN_RATE_LIMIT_PER_MINUTE: 3 });
    const tokens: string[] = [];
    for (const name of ['nat1', 'nat2', 'nat3', 'nat4']) {
      await user(name);
      tokens.push((await login(name, PW, limited)).body.refreshToken);
    }
    // Four people behind one IP each refresh twice: nobody is refused.
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < tokens.length; i++) {
        const res = await request(limited).post('/api/auth/refresh').send({ refreshToken: tokens[i] });
        expect(res.status, `round ${round} user ${i}`).toBe(200);
        tokens[i] = res.body.refreshToken;
      }
    }
  });
});

describe('sessions and reset links', () => {
  it('changing the password voids reset links issued before', async () => {
    const id = await user('resetme');
    const link = await as(adminToken).post(`/api/users/${id}/reset-password`, { mode: 'link' });
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    const token = link.body.resetToken as string;
    const s = await login('resetme', PW);
    expect((await as(s.body.accessToken).post('/api/auth/change-password', { currentPassword: PW, newPassword: 'Cedar-Lantern-4410' })).status).toBe(204);
    const use = await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'Cedar-Lantern-9999' });
    expect(use.status).toBe(400);
    expect((await login('resetme', 'Cedar-Lantern-4410')).status).toBe(200);
  });

  it('a session ends after its absolute lifetime, however often it is refreshed', async () => {
    await user('longlived');
    const s = await login('longlived', PW);
    await pool.query("UPDATE user_sessions SET family_started_at = UTC_TIMESTAMP(3) - INTERVAL 31 DAY WHERE user_id = (SELECT id FROM users WHERE username = 'longlived')");
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: s.body.refreshToken })).status).toBe(401);
  });
});

describe('account administration respects the target', () => {
  let engToken: string;
  let engId: number;
  let otherAdminId: number;

  beforeAll(async () => {
    otherAdminId = await user('otheradmin', 'SUPER_ADMIN');
    engId = await user('delegated', 'IT_ENGINEER');
    // A plausible delegation: engineers may reset passwords and manage users.
    for (const p of ['users.reset_password', 'users.manage', 'users.view', 'users.change_role']) {
      await pool.query(
        "INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = 'IT_ENGINEER' AND p.code = ?",
        [p],
      );
    }
    engToken = (await login('delegated', PW)).body.accessToken;
  });

  it('a non-Super-Admin cannot reset, change, deactivate or delete a Super Admin', async () => {
    const e = as(engToken);
    for (const target of [adminId, otherAdminId]) {
      expect((await e.post(`/api/users/${target}/reset-password`, { mode: 'temporary', temporaryPassword: 'Taken-Over-1234' })).status, 'reset').toBe(403);
      expect((await e.patch(`/api/users/${target}`, { email: 'attacker@example.invalid' })).status, 'patch').toBe(403);
      expect((await e.post(`/api/users/${target}/deactivate`)).status, 'deactivate').toBe(403);
      expect((await e.delete(`/api/users/${target}`)).status, 'delete').toBe(403);
      expect((await e.put(`/api/users/${target}/role`, { role: 'NORMAL_USER' })).status, 'role').toBe(403);
    }
    expect((await login('hardadmin', PW)).status).toBe(200);
  });

  it('nobody changes their own role, and only Super Admins grant Super Admin', async () => {
    expect((await as(engToken).put(`/api/users/${engId}/role`, { role: 'SUPER_ADMIN' })).status).toBe(403);
    const someone = await user('someone');
    expect((await as(engToken).put(`/api/users/${someone}/role`, { role: 'SUPER_ADMIN' })).status).toBe(403);
    expect((await as(adminToken).put(`/api/users/${adminId}/role`, { role: 'IT_ENGINEER' })).status).toBeGreaterThanOrEqual(400);
    expect((await rows("SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?", [engId])).map((r) => r.code)).toEqual(['IT_ENGINEER']);
  });

  it('delegated user management still works on ordinary accounts', async () => {
    const plain = await user('plainuser');
    expect((await as(engToken).post(`/api/users/${plain}/reset-password`, { mode: 'link' })).status).toBe(200);
    expect((await as(engToken).post(`/api/users/${plain}/deactivate`)).status).toBe(200);
  });
});

describe('forgot password', () => {
  const fake = new FakeGraph();
  let mailApp: Express;
  const forgot = (identifier: string) => request(mailApp).post('/api/auth/forgot-password').send({ identifier });
  const sentTo = (addr: string) => fake.sent.filter((m) => JSON.stringify(m.body).includes(addr));
  const waitForMail = async (addr: string) => {
    for (let i = 0; i < 100 && !sentTo(addr).length; i++) await new Promise((r) => setTimeout(r, 20));
    return sentTo(addr);
  };

  beforeAll(async () => {
    await fake.start();
    fake.addMailbox('helpdesk@example.invalid');
    const graph = new GraphClient({ apiUrl: `${fake.url}/v1.0`, loginUrl: fake.url, sleep: async () => {} });
    ({ app: mailApp } = buildTestApp(pool, { GRAPH_API_URL: `${fake.url}/v1.0`, GRAPH_LOGIN_URL: fake.url }, { graph }));
    const mb = await as(adminToken).post('/api/mailboxes', { displayName: 'IT Helpdesk', emailAddress: 'helpdesk@example.invalid', tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET });
    expect(mb.status, JSON.stringify(mb.body)).toBe(201);
  });
  afterAll(() => fake.stop());

  it('emails a single-use link that sets a new password, and signs out other sessions', async () => {
    await user('forgetful');
    const before = await login('forgetful', PW);
    const res = await forgot('  Forgetful ');
    expect(res.status).toBe(202);
    const [mail] = await waitForMail('forgetful@example.invalid');
    expect(mail).toBeDefined();
    const text = mail!.body.message.body.content as string;
    const token = /reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(text).toContain('https://desk.example.invalid/reset-password#token=');
    expect(token).toBeTruthy();
    expect((await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'Willow-Harbor-5521' })).status).toBe(204);
    expect((await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'Willow-Harbor-9999' })).status).toBe(400);
    expect((await login('forgetful', 'Willow-Harbor-5521')).status).toBe(200);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: before.body.refreshToken })).status).toBe(401);
    expect((await rows("SELECT action FROM audit_logs WHERE action = 'auth.password_reset_requested'")).length).toBe(1);
  });

  it('answers the same for unknown, inactive and real accounts, and only real ones get mail', async () => {
    const inactive = await user('gone');
    await as(adminToken).post(`/api/users/${inactive}/deactivate`);
    await user('present');
    fake.sent.length = 0;
    const answers = await Promise.all([forgot('nobody@example.invalid'), forgot('gone'), forgot('present')]);
    for (const a of answers) expect({ status: a.status, body: a.body }).toEqual({ status: 202, body: { ok: true } });
    expect(await waitForMail('present@example.invalid')).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(sentTo('gone@example.invalid')).toHaveLength(0);
    expect(fake.sent).toHaveLength(1);
  });

  it('a newer link replaces an older one', async () => {
    await user('twice');
    fake.sent.length = 0;
    await forgot('twice');
    const first = /#token=([A-Za-z0-9_-]+)/.exec((await waitForMail('twice@example.invalid'))[0]!.body.message.body.content)![1];
    fake.sent.length = 0;
    await forgot('twice');
    await waitForMail('twice@example.invalid');
    expect((await request(app).post('/api/auth/password-reset').send({ token: first, newPassword: 'Willow-Harbor-5521' })).status).toBe(400);
  });
});
