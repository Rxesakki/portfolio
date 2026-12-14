import type { Express } from 'express';
import { SignJWT } from 'jose';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSION_CODES, DEFAULT_ROLE_PERMISSIONS } from '@nexticket/shared';
import { migrateUp } from '../src/db/migrator.js';
import { createPool } from '../src/db/pool.js';
import type { RouteRecord } from '../src/security/access.js';
import type { AppContext } from '../src/context.js';
import { buildTestApp, TEST_JWT_SECRET, TEST_SETUP_TOKEN } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let ctx: AppContext;
let routes: RouteRecord[];

const ADMIN = { fullName: 'Initial Admin', email: 'root.admin@example.invalid', username: 'rootadmin', password: 'Harbor-Lantern-2026' };
const PW = {
  engineer: 'Copper-Kettle-4471',
  user: 'Maple-Window-8823',
  userNew: 'River-Stone-5512',
  admin2: 'Silver-Compass-9031',
};

interface Session { accessToken: string; refreshToken: string; user: { id: number } }

async function login(identifier: string, password: string, expectStatus = 200): Promise<Session> {
  const res = await request(app).post('/api/auth/login').send({ identifier, password });
  expect(res.status, JSON.stringify(res.body)).toBe(expectStatus);
  return res.body as Session;
}
const as = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string, body?: object) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  put: (url: string, body?: object) => request(app).put(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  patch: (url: string, body?: object) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  delete: (url: string) => request(app).delete(url).set('Authorization', `Bearer ${token}`),
});
async function one<T = RowDataPacket>(sql: string, params: unknown[] = []): Promise<T> {
  const [rows] = await pool.query<RowDataPacket[]>(sql, params);
  return rows[0] as T;
}

let admin: Session;
let engineerId: number;
let userId: number;

beforeAll(async () => {
  db = await createTestDatabase('auth');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app, ctx, routes } = buildTestApp(pool));
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('first-time setup', () => {
  it('reports that setup is required and needs the setup token', async () => {
    const res = await request(app).get('/api/setup/status');
    expect(res.body).toEqual({ setupRequired: true, setupTokenRequired: true });
  });

  it('rejects a missing or wrong setup token and weak passwords', async () => {
    expect((await request(app).post('/api/setup').send(ADMIN)).status).toBe(403);
    expect((await request(app).post('/api/setup').send({ ...ADMIN, setupToken: 'x'.repeat(40) })).status).toBe(403);
    const weak = await request(app).post('/api/setup').send({ ...ADMIN, setupToken: TEST_SETUP_TOKEN, password: 'short1' });
    expect(weak.status).toBe(400);
    expect(Number((await one('SELECT COUNT(*) AS n FROM users')).n)).toBe(0);
  });

  it('creates exactly one protected Super Admin even when two requests race', async () => {
    const body = { ...ADMIN, setupToken: TEST_SETUP_TOKEN };
    const [a, b] = await Promise.all([
      request(app).post('/api/setup').send(body),
      request(app).post('/api/setup').send({ ...body, email: 'racer@example.invalid', username: 'racer' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 404]);
    const users = await pool.query<RowDataPacket[]>('SELECT is_protected FROM users');
    expect(users[0]).toHaveLength(1);
    expect(users[0][0]!.is_protected).toBe(1);
  });

  it('is disabled afterwards', async () => {
    expect((await request(app).get('/api/setup/status')).body.setupRequired).toBe(false);
    const again = await request(app).post('/api/setup').send({ ...ADMIN, setupToken: TEST_SETUP_TOKEN, username: 'second', email: 's@example.invalid' });
    expect(again.status).toBe(404);
  });
});

describe('login', () => {
  it('signs in the Super Admin by username or email (case-insensitive)', async () => {
    const winner = await one('SELECT username FROM users');
    admin = await login(String(winner.username).toUpperCase(), ADMIN.password);
    expect(admin.accessToken).toBeTruthy();
    expect(admin.refreshToken).toBeTruthy();
    const me = await as(admin.accessToken).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('SUPER_ADMIN');
    expect(me.body.permissions).toEqual([...ALL_PERMISSION_CODES].sort());
    expect(me.body).not.toHaveProperty('password_hash');
    expect(JSON.stringify(me.body)).not.toMatch(/argon2/);
  });

  it('gives the same answer for a wrong password and an unknown user', async () => {
    const wrong = await request(app).post('/api/auth/login').send({ identifier: 'rootadmin', password: 'Wrong-Password-123' });
    const unknown = await request(app).post('/api/auth/login').send({ identifier: 'nobody', password: 'Wrong-Password-123' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe(unknown.body.error.code);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('records successes and failures in login history', async () => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT success, failure_reason FROM login_history ORDER BY id');
    expect(rows.some((r) => r.success === 1)).toBe(true);
    expect(rows.map((r) => r.failure_reason)).toEqual(expect.arrayContaining(['BAD_PASSWORD', 'UNKNOWN_USER']));
  });

  it('rate-limits repeated attempts per client and account', async () => {
    const { app: limited } = buildTestApp(pool, { LOGIN_RATE_LIMIT_PER_MINUTE: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await request(limited).post('/api/auth/login').send({ identifier: 'ratelimit', password: 'Whatever-1234' })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
  });
});

describe('access tokens', () => {
  it('rejects missing, malformed, tampered, foreign, unsigned and expired tokens', async () => {
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer not.a.jwt')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', `Basic ${admin.accessToken}`)).status).toBe(401);

    const [h, p, s] = admin.accessToken.split('.');
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), sub: '999' })).toString('base64url')}.${s}`;
    expect((await as(tampered).get('/api/auth/me')).status).toBe(401);

    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const foreign = await new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode('another-secret-another-secret-another-secret'));
    expect((await as(foreign).get('/api/auth/me')).status).toBe(401);

    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    expect((await as(none).get('/api/auth/me')).status).toBe(401);

    const expired = await ctx.tokens.signAccess(admin.user.id, payload.sid, new Date(Date.now() - 3_600_000));
    const res = await as(expired).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_INVALID');
    expect(TEST_JWT_SECRET).not.toBe('another-secret-another-secret-another-secret');
  });
});

describe('user management and RBAC', () => {
  let engineer: Session;
  let user: Session;

  it('lets the Super Admin create departments, engineers and normal users', async () => {
    const dep = await as(admin.accessToken).post('/api/departments', { name: 'Finance', code: 'FIN' });
    expect(dep.status).toBe(201);

    const eng = await as(admin.accessToken).post('/api/users', {
      fullName: 'Asha Engineer', email: 'asha.eng@example.invalid', username: 'asha.eng',
      role: 'IT_ENGINEER', password: PW.engineer,
      engineer: { skills: ['Networking', 'Windows'], categoryCodes: ['NETWORK', 'VPN'], maxOpenTickets: 15 },
    });
    expect(eng.status, JSON.stringify(eng.body)).toBe(201);
    expect(eng.body.user.role).toBe('IT_ENGINEER');
    expect(eng.body.user.engineerProfile).toEqual({ skills: ['Networking', 'Windows'], categories: ['NETWORK', 'VPN'], maxOpenTickets: 15, isAvailable: true });
    engineerId = eng.body.user.id;

    const nu = await as(admin.accessToken).post('/api/users', {
      fullName: 'Ravi User', email: 'ravi.user@example.invalid', username: 'ravi.user',
      role: 'NORMAL_USER', password: PW.user, departmentId: dep.body.id, designation: 'Accountant',
    });
    expect(nu.status).toBe(201);
    expect(nu.body.user.department.name).toBe('Finance');
    expect(nu.body.user.mustChangePassword).toBe(true);
    userId = nu.body.user.id;
  });

  it('validates input and reports duplicates clearly', async () => {
    const bad = await as(admin.accessToken).post('/api/users', { fullName: 'X', email: 'not-an-email', username: 'ok.name', role: 'NORMAL_USER', password: PW.user });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d: { path: string }) => d.path)).toContain('email');
    const dup = await as(admin.accessToken).post('/api/users', { fullName: 'Dup', email: 'RAVI.USER@example.invalid', username: 'other.name', role: 'NORMAL_USER', password: PW.user });
    expect(dup.status).toBe(409);
    const both = await as(admin.accessToken).post('/api/users', { fullName: 'Both', email: 'b@example.invalid', username: 'both.x', role: 'NORMAL_USER', password: PW.user, invite: true });
    expect(both.status).toBe(400);
  });

  it('treats search text as data, not SQL', async () => {
    const res = await as(admin.accessToken).get(`/api/users?q=${encodeURIComponent("' OR 1=1 -- %_")}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    const ok = await as(admin.accessToken).get('/api/users?q=asha&role=IT_ENGINEER');
    expect(ok.body.items.map((u: { username: string }) => u.username)).toEqual(['asha.eng']);
  });

  it('lets engineers view users but not administer anything', async () => {
    engineer = await login('asha.eng', PW.engineer);
    // Engineer was created with an initial password and must change it first
    expect((await as(engineer.accessToken).get('/api/users')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await as(engineer.accessToken).post('/api/auth/change-password', { currentPassword: PW.engineer, newPassword: 'Copper-Kettle-9999' })).status).toBe(204);

    const e = as(engineer.accessToken);
    expect((await e.get('/api/users')).status).toBe(200);
    expect((await e.get('/api/roles')).status).toBe(200);
    for (const [method, url, body] of [
      ['post', '/api/users', { fullName: 'X', email: 'x@example.invalid', username: 'xx.x', role: 'NORMAL_USER', invite: true }],
      ['put', `/api/users/${userId}/role`, { role: 'IT_ENGINEER' }],
      ['post', `/api/users/${userId}/deactivate`, {}],
      ['post', `/api/users/${userId}/reset-password`, { mode: 'link' }],
      ['get', '/api/audit-logs', undefined],
      ['get', '/api/login-history', undefined],
      ['get', '/api/roles/permissions', undefined],
      ['put', '/api/roles/NORMAL_USER/permissions', { permissions: [] }],
      ['post', '/api/departments', { name: 'Hackers' }],
    ] as const) {
      const res = await (e as never as Record<string, (u: string, b?: object) => request.Test>)[method]!(url, body);
      expect(res.status, `${method} ${url}`).toBe(403);
    }
  });

  it('keeps normal users out of every administrative endpoint', async () => {
    user = await login('ravi.user', PW.user);
    const u = as(user.accessToken);
    expect((await u.get('/api/users')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await u.get('/api/auth/me')).status).toBe(200);

    const weak = await u.post('/api/auth/change-password', { currentPassword: PW.user, newPassword: 'ravi.user12345' });
    expect(weak.status).toBe(400);
    const wrongCurrent = await u.post('/api/auth/change-password', { currentPassword: 'nope', newPassword: PW.userNew });
    expect(wrongCurrent.status).toBe(400);
    expect((await u.post('/api/auth/change-password', { currentPassword: PW.user, newPassword: PW.userNew })).status).toBe(204);

    for (const url of ['/api/users', `/api/users/${engineerId}`, '/api/roles', '/api/departments', '/api/login-history', '/api/audit-logs', `/api/users/${engineerId}/login-history`]) {
      const res = await u.get(url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    const own = await u.get('/api/auth/login-history');
    expect(own.status).toBe(200);
    expect(own.body.items.length).toBeGreaterThan(0);
    const me = await u.get('/api/auth/me');
    expect(me.body.permissions).toEqual([...DEFAULT_ROLE_PERMISSIONS.NORMAL_USER].sort());
  });

  it('audits denied access attempts', async () => {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT actor_user_id, details FROM audit_logs WHERE action = 'access.denied' AND outcome = 'DENIED'");
    const actors = new Set(rows.map((r) => Number(r.actor_user_id)));
    expect(actors.has(engineerId)).toBe(true);
    expect(actors.has(userId)).toBe(true);
  });

  it('applies role-permission changes immediately and keeps Super Admin fixed', async () => {
    const e = as(engineer.accessToken);
    const grant = await as(admin.accessToken).put('/api/roles/IT_ENGINEER/permissions', { permissions: [...DEFAULT_ROLE_PERMISSIONS.IT_ENGINEER, 'users.manage'] });
    expect(grant.status).toBe(200);
    // Same token, new permission: allowed to create a normal user...
    const created = await e.post('/api/users', { fullName: 'Temp Person', email: 'temp.p@example.invalid', username: 'temp.p', role: 'NORMAL_USER', invite: true });
    expect(created.status).toBe(201);
    // ...but not an engineer, which needs users.change_role
    const elevated = await e.post('/api/users', { fullName: 'Sneaky', email: 'sneak@example.invalid', username: 'sneaky', role: 'SUPER_ADMIN', invite: true });
    expect(elevated.status).toBe(403);
    await as(admin.accessToken).put('/api/roles/IT_ENGINEER/permissions', { permissions: [...DEFAULT_ROLE_PERMISSIONS.IT_ENGINEER] });
    expect((await e.post('/api/users', { fullName: 'Again', email: 'again@example.invalid', username: 'again', role: 'NORMAL_USER', invite: true })).status).toBe(403);

    expect((await as(admin.accessToken).put('/api/roles/SUPER_ADMIN/permissions', { permissions: [] })).status).toBe(409);
    expect((await as(admin.accessToken).put('/api/roles/IT_ENGINEER/permissions', { permissions: ['tickets.fly'] })).status).toBe(400);
  });

  it('applies role changes to existing sessions immediately', async () => {
    const u = as(user.accessToken);
    expect((await u.get('/api/users')).status).toBe(403);
    expect((await as(admin.accessToken).put(`/api/users/${userId}/role`, { role: 'IT_ENGINEER' })).status).toBe(200);
    expect((await u.get('/api/users')).status).toBe(200);
    const profile = await as(admin.accessToken).put(`/api/users/${userId}/engineer-profile`, { skills: ['ERP'], categoryCodes: ['ERP'], maxOpenTickets: null });
    expect(profile.body).toEqual({ skills: ['ERP'], categories: ['ERP'], maxOpenTickets: null, isAvailable: true });
    expect((await as(admin.accessToken).put(`/api/users/${userId}/role`, { role: 'NORMAL_USER' })).status).toBe(200);
    expect((await u.get('/api/users')).status).toBe(403);
  });

  it('cuts off a deactivated user at once and restores them on activation', async () => {
    const e = as(engineer.accessToken);
    expect((await as(admin.accessToken).post(`/api/users/${engineerId}/deactivate`)).status).toBe(200);
    const after = await e.get('/api/auth/me');
    expect(after.status).toBe(401);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: engineer.refreshToken })).status).toBe(401);
    const denied = await request(app).post('/api/auth/login').send({ identifier: 'asha.eng', password: 'Copper-Kettle-9999' });
    expect(denied.status).toBe(401); // same answer as a wrong password
    expect(denied.body.error.code).toBe('INVALID_CREDENTIALS');

    expect((await as(admin.accessToken).post(`/api/users/${engineerId}/activate`)).status).toBe(200);
    engineer = await login('asha.eng', 'Copper-Kettle-9999');
  });
});

describe('protected Super Admin', () => {
  let admin2: Session;

  it('cannot be deleted, deactivated or demoted, even by another Super Admin', async () => {
    const created = await as(admin.accessToken).post('/api/users', {
      fullName: 'Second Admin', email: 'second.admin@example.invalid', username: 'admin.two', role: 'SUPER_ADMIN', password: PW.admin2,
    });
    expect(created.status).toBe(201);
    admin2 = await login('admin.two', PW.admin2);
    await as(admin2.accessToken).post('/api/auth/change-password', { currentPassword: PW.admin2, newPassword: 'Silver-Compass-0000' });

    const a2 = as(admin2.accessToken);
    expect((await a2.delete(`/api/users/${admin.user.id}`)).status).toBe(409);
    expect((await a2.post(`/api/users/${admin.user.id}/deactivate`)).status).toBe(409);
    expect((await a2.put(`/api/users/${admin.user.id}/role`, { role: 'NORMAL_USER' })).status).toBe(409);
    expect((await as(admin.accessToken).get('/api/auth/me')).status).toBe(200);
  });

  it('stops admins from locking themselves out', async () => {
    const a2 = as(admin2.accessToken);
    expect((await a2.put(`/api/users/${created2()}/role`, { role: 'NORMAL_USER' })).status).toBe(409);
    expect((await a2.post(`/api/users/${created2()}/deactivate`)).status).toBe(409);
    expect((await a2.delete(`/api/users/${created2()}`)).status).toBe(409);
    // The protected admin can still demote the second admin
    expect((await as(admin.accessToken).put(`/api/users/${created2()}/role`, { role: 'NORMAL_USER' })).status).toBe(200);
  });

  function created2(): number {
    return admin2.user.id;
  }
});

describe('sessions', () => {
  it('rotates refresh tokens and revokes the family when an old token is replayed', async () => {
    const s = await login('asha.eng', 'Copper-Kettle-9999');
    const r1 = await request(app).post('/api/auth/refresh').send({ refreshToken: s.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(s.refreshToken);
    // Old access token keeps working (same family) until the family is revoked
    expect((await as(s.accessToken).get('/api/auth/me')).status).toBe(200);

    const replay = await request(app).post('/api/auth/refresh').send({ refreshToken: s.refreshToken });
    expect(replay.status).toBe(401);
    // The legitimate newest token is now dead too, and so are its access tokens
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: r1.body.refreshToken })).status).toBe(401);
    const me = await as(r1.body.accessToken).get('/api/auth/me');
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('SESSION_REVOKED');
    const audit = await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.refresh_token_reuse'");
    expect(Number(audit.n)).toBe(1);
  });

  it('ends sessions on logout, logout-all and expiry', async () => {
    const a = await login('asha.eng', 'Copper-Kettle-9999');
    const b = await login('asha.eng', 'Copper-Kettle-9999');
    expect((await request(app).post('/api/auth/logout').send({ refreshToken: a.refreshToken })).status).toBe(204);
    expect((await as(a.accessToken).get('/api/auth/me')).status).toBe(401);
    expect((await as(b.accessToken).get('/api/auth/me')).status).toBe(200);

    const sessionsRes = await as(b.accessToken).get('/api/auth/sessions');
    expect(sessionsRes.body.items.filter((x: { current: boolean }) => x.current)).toHaveLength(1);

    expect((await as(b.accessToken).post('/api/auth/logout-all')).status).toBe(204);
    expect((await as(b.accessToken).get('/api/auth/me')).status).toBe(401);

    const c = await login('asha.eng', 'Copper-Kettle-9999');
    await pool.query('UPDATE user_sessions SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 MINUTE) WHERE user_id = ? AND revoked_at IS NULL', [c.user.id]);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: c.refreshToken })).status).toBe(401);
    expect((await as(c.accessToken).get('/api/auth/me')).status).toBe(401);
  });

  it('signs out other devices when the password changes', async () => {
    const a = await login('asha.eng', 'Copper-Kettle-9999');
    const b = await login('asha.eng', 'Copper-Kettle-9999');
    expect((await as(a.accessToken).post('/api/auth/change-password', { currentPassword: 'Copper-Kettle-9999', newPassword: 'Copper-Kettle-7777' })).status).toBe(204);
    expect((await as(a.accessToken).get('/api/auth/me')).status).toBe(200);
    expect((await as(b.accessToken).get('/api/auth/me')).status).toBe(401);
    await login('asha.eng', 'Copper-Kettle-9999', 401);
  });

  it('never stores refresh tokens in plain text', async () => {
    const s = await login('asha.eng', 'Copper-Kettle-7777');
    const [rows] = await pool.query<RowDataPacket[]>('SELECT refresh_token_hash FROM user_sessions');
    expect(rows.some((r) => r.refresh_token_hash === s.refreshToken)).toBe(false);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.refresh_token_hash))).toBe(true);
  });
});

describe('account lockout', () => {
  it('locks after the configured failures, even for the right password, until an admin unlocks', async () => {
    for (let i = 0; i < 5; i++) await login('asha.eng', `Bad-Password-${i}xx`, 401);
    const locked = await request(app).post('/api/auth/login').send({ identifier: 'asha.eng', password: 'Copper-Kettle-7777' });
    expect(locked.status).toBe(401);
    expect(locked.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(Number((await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.account_locked'")).n)).toBe(1);
    const view = await as(admin.accessToken).get(`/api/users/${engineerId}`);
    expect(view.body.isLocked).toBe(true);

    expect((await as(admin.accessToken).post(`/api/users/${engineerId}/unlock`)).status).toBe(200);
    await login('asha.eng', 'Copper-Kettle-7777');
  });
});

describe('invitations and password resets', () => {
  it('lets an invited user set a password once', async () => {
    const res = await as(admin.accessToken).post('/api/users', { fullName: 'Invited Person', email: 'invitee@example.invalid', username: 'invitee', role: 'NORMAL_USER', invite: true });
    expect(res.status).toBe(201);
    expect(res.body.user.status).toBe('INVITED');
    const token = res.body.invitation.token as string;
    await login('invitee', 'Anything-12345', 401);

    const stored = await one('SELECT token_hash FROM password_reset_tokens WHERE user_id = ?', [res.body.user.id]);
    expect(stored.token_hash).not.toBe(token);

    expect((await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'short' })).status).toBe(400);
    expect((await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'Garden-Lamp-3141' })).status).toBe(204);
    expect((await request(app).post('/api/auth/password-reset').send({ token, newPassword: 'Garden-Lamp-2718' })).status).toBe(400);
    const s = await login('invitee', 'Garden-Lamp-3141');
    expect((await as(s.accessToken).get('/api/auth/me')).body.status).toBe('ACTIVE');
  });

  it('admin reset link revokes sessions and replaces the password', async () => {
    const before = await login('invitee', 'Garden-Lamp-3141');
    const link = await as(admin.accessToken).post(`/api/users/${before.user.id}/reset-password`, { mode: 'link' });
    expect(link.status).toBe(200);
    expect((await as(before.accessToken).get('/api/auth/me')).status).toBe(401);
    expect((await request(app).post('/api/auth/password-reset').send({ token: link.body.resetToken, newPassword: 'Garden-Lamp-1618' })).status).toBe(204);
    await login('invitee', 'Garden-Lamp-3141', 401);
    await login('invitee', 'Garden-Lamp-1618');
  });

  it('temporary passwords force a change at next sign-in', async () => {
    const id = (await one("SELECT id FROM users WHERE username = 'invitee'")).id;
    const res = await as(admin.accessToken).post(`/api/users/${id}/reset-password`, { mode: 'temporary', temporaryPassword: 'Temp-Pass-90210' });
    expect(res.body).toEqual({ mustChangePassword: true });
    const s = await login('invitee', 'Temp-Pass-90210');
    expect((await as(s.accessToken).get('/api/auth/me')).body.mustChangePassword).toBe(true);
  });

  it('soft-deleted users cannot sign in but remain in history', async () => {
    const id = (await one("SELECT id FROM users WHERE username = 'invitee'")).id;
    expect((await as(admin.accessToken).delete(`/api/users/${id}`)).status).toBe(204);
    await login('invitee', 'Temp-Pass-90210', 401);
    expect((await as(admin.accessToken).get(`/api/users/${id}`)).body.deletedAt).toBeTruthy();
    expect(Number((await one('SELECT COUNT(*) AS n FROM login_history WHERE user_id = ?', [id])).n)).toBeGreaterThan(0);
  });
});

describe('deny by default', () => {
  const PUBLIC = [
    'GET /api/setup/status',
    'POST /api/setup/',
    'POST /api/auth/login',
    'POST /api/auth/refresh',
    'POST /api/auth/logout',
    'POST /api/auth/password-reset',
    'POST /api/auth/forgot-password',
  ];

  it('has exactly the intended public routes', () => {
    const publicRoutes = routes.filter((r) => r.access === 'public').map((r) => `${r.method} ${r.path}`);
    expect(publicRoutes.sort()).toEqual([...PUBLIC].sort());
  });

  it('answers 401 on every protected route without a token', async () => {
    const protectedRoutes = routes.filter((r) => r.access !== 'public');
    expect(protectedRoutes.length).toBeGreaterThan(20);
    for (const r of protectedRoutes) {
      const url = r.path.replace(':id', '1').replace(':code', 'IT_ENGINEER');
      const res = await (request(app) as unknown as Record<string, (u: string) => request.Test>)[r.method.toLowerCase()]!(url);
      expect(res.status, `${r.method} ${url}`).toBe(401);
    }
  });

  it('never returns password hashes or token hashes from user endpoints', async () => {
    const list = await as(admin.accessToken).get('/api/users?pageSize=200&includeDeleted=true');
    const text = JSON.stringify(list.body);
    expect(text).not.toMatch(/password_hash|passwordHash|argon2|refresh_token|token_hash/);
  });
});
