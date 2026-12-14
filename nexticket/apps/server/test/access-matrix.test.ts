import type { Express } from 'express';
import type { Pool } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLE_PERMISSIONS, type PermissionCode } from '@nexticket/shared';
import { createPool } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrator.js';
import type { RouteRecord } from '../src/security/access.js';
import { buildTestApp, TEST_SETUP_TOKEN } from './helpers/app.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

/**
 * Black-box access matrix (Phase 11). Every registered API route is called as every role:
 *  - a role without the route's permission gets exactly 403, before any input is looked at;
 *  - no route answers 5xx to hostile input (bad ids, wrong types, huge paging, SQL-looking text).
 * New routes are covered automatically.
 */

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;
let app: Express;
let routes: RouteRecord[];
const ROLES = ['SUPER_ADMIN', 'IT_ENGINEER', 'NORMAL_USER'] as const;
type Role = (typeof ROLES)[number];
const tokens = {} as Record<Role, string>;
/** Reviewed in Phase 11: everything a requester may call (their own tickets, profile, notifications). */
const NORMAL_USER_ROUTES: string[] = [
  'GET /api/auth/login-history',
  'GET /api/auth/me',
  'GET /api/auth/sessions',
  'GET /api/catalog/categories',
  'GET /api/catalog/priorities',
  'GET /api/catalog/statuses',
  'GET /api/dashboard/',
  'GET /api/notifications/',
  'GET /api/notifications/unread-count',
  'GET /api/tickets/',
  'GET /api/tickets/:ref',
  'GET /api/tickets/:ref/attachments',
  'GET /api/tickets/:ref/attachments/:attachmentId/download',
  'GET /api/tickets/:ref/history',
  'GET /api/tickets/:ref/messages',
  'GET /api/tickets/:ref/messages/:messageId/original',
  'GET /api/tickets/summary',
  'POST /api/auth/change-password',
  'POST /api/auth/logout-all',
  'POST /api/notifications/:id/read',
  'POST /api/notifications/read-all',
  'POST /api/tickets/',
  'POST /api/tickets/:ref/attachments',
  'POST /api/tickets/:ref/messages',
  // Requesters may only reopen their own ticket within the reopen window (enforced in the handler).
  'POST /api/tickets/:ref/status',
];

const PARAM: Record<string, string> = { ref: 'TKT-2099-999999', code: 'NOPE', format: 'pdf', kind: 'pdf' };
const url = (path: string) => path.replace(/:([A-Za-z]+)/g, (_m, name: string) => PARAM[name] ?? '999999');
const call = (method: string, path: string, token: string | null, body?: unknown) => {
  const r = (request(app) as unknown as Record<string, (u: string) => request.Test>)[method.toLowerCase()]!(path);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return method === 'GET' ? r : r.send(body as object);
};

function allowed(role: Role, access: RouteRecord['access']): boolean {
  if (access === 'public') return true;
  const perms = new Set<PermissionCode>(DEFAULT_ROLE_PERMISSIONS[role]);
  if ('user' in access) return true;
  if ('permission' in access) return perms.has(access.permission);
  return access.anyPermission.some((p) => perms.has(p));
}

beforeAll(async () => {
  db = await createTestDatabase('matrix');
  await migrateUp(db, MIGRATIONS_DIR);
  pool = createPool(db);
  ({ app, routes } = buildTestApp(pool));
  await request(app).post('/api/setup').send({ fullName: 'Matrix Admin', email: 'matrix.admin@example.invalid', username: 'matrixadmin', password: 'Basalt-Meadow-3381', setupToken: TEST_SETUP_TOKEN });
  const login = async (identifier: string, password: string) => (await request(app).post('/api/auth/login').send({ identifier, password })).body.accessToken as string;
  tokens.SUPER_ADMIN = await login('matrixadmin', 'Basalt-Meadow-3381');
  for (const [username, role] of [['matrixeng', 'IT_ENGINEER'], ['matrixuser', 'NORMAL_USER']] as const) {
    const res = await call('POST', '/api/users', tokens.SUPER_ADMIN, { fullName: `${username} Tester`, email: `${username}@example.invalid`, username, role, password: 'Basalt-Meadow-3381' });
    await pool.query('UPDATE users SET must_change_password = 0 WHERE id = ?', [res.body.user.id]);
    tokens[role] = await login(username, 'Basalt-Meadow-3381');
  }
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('access matrix', () => {
  it('covers every route, each with a declared rule', () => {
    expect(routes.length).toBeGreaterThan(80);
    for (const r of routes) expect(r.access, `${r.method} ${r.path}`).toBeDefined();
  });

  for (const role of ROLES) {
    it(`${role}: every route it may not use answers 403 before looking at the input`, async () => {
      const denied = routes.filter((r) => !allowed(role, r.access));
      if (role !== 'SUPER_ADMIN') expect(denied.length).toBeGreaterThan(10);
      const wrong: string[] = [];
      for (const r of denied) {
        const res = await call(r.method, url(r.path), tokens[role], { anything: true });
        if (res.status !== 403) wrong.push(`${r.method} ${r.path} -> ${res.status}`);
      }
      expect(wrong).toEqual([]);
    }, 120_000);
  }

  it('every route has the reviewed access rule (changes need a deliberate snapshot update)', async () => {
    const rule = (a: RouteRecord['access']) =>
      a === 'public' ? 'PUBLIC' : 'user' in a ? 'ANY SIGNED-IN USER' : 'permission' in a ? a.permission : `any of: ${a.anyPermission.join(', ')}`;
    const lines = routes.map((r) => `${r.method.padEnd(6)} ${r.path.padEnd(58)} ${rule(r.access)}`).sort();
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('./__snapshots__/access-rules.txt');
  });

  it('a Normal User can reach exactly the reviewed set of routes', () => {
    const reachable = routes.filter((r) => r.access !== 'public' && allowed('NORMAL_USER', r.access)).map((r) => `${r.method} ${r.path}`).sort();
    expect(reachable).toEqual(NORMAL_USER_ROUTES);
  });

  it('the role permission catalogue gives Super Admins every route', () => {
    expect(routes.filter((r) => !allowed('SUPER_ADMIN', r.access))).toEqual([]);
  });
});

describe('hostile input never causes a server error', () => {
  const BODIES: unknown[] = [
    {},
    { id: "1' OR '1'='1", title: ['x'], status: { $ne: null }, page: -1, email: 'a@b', password: 12345, __proto__: { admin: true } },
    { title: 'x'.repeat(100_000), period: '9999-99', from: '2026-13-45', to: 'yesterday', recipients: 'not-an-object' },
  ];
  const QUERY = '?page=-5&pageSize=100000&q=%27%3B%20DROP%20TABLE%20users%3B--&sort=1%3BDROP&status=NOPE&from=2026-02-30&to=x&range=custom';

  for (const role of ROLES) {
    it(`${role}: no 5xx on any route it may use`, async () => {
      const usable = routes.filter((r) => allowed(role, r.access) && r.access !== 'public' && !/logout|password/.test(r.path));
      const failures: string[] = [];
      for (const r of usable) {
        const path = url(r.path);
        const variants = r.method === 'GET' ? [[path + QUERY, undefined], [path.replace(/999999/g, 'abc'), undefined]] : BODIES.map((b) => [path, b]);
        for (const [p, body] of variants) {
          const res = await call(r.method, p as string, tokens[role], body);
          if (res.status >= 500) failures.push(`${r.method} ${p} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        }
      }
      expect(failures).toEqual([]);
    }, 300_000);
  }

  it('public routes reject hostile input without a server error', async () => {
    for (const r of routes.filter((x) => x.access === 'public')) {
      for (const body of BODIES) {
        const res = await call(r.method, url(r.path), null, body);
        expect(res.status, `${r.method} ${r.path}`).toBeLessThan(500);
      }
    }
  });

  it('malformed JSON is a 400, not a crash', async () => {
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"identifier": "x", "password":');
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/at JSON\.parse|node_modules|\\\\src\\\\|\/src\//);
  });
});
