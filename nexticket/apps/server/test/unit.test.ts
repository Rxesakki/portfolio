import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSION_CODES,
  canTransition,
  DEFAULT_ROLE_PERMISSIONS,
  formatTicketNumber,
  parseTicketNumber,
} from '@nexticket/shared';
import { ConfigError, parseEnv } from '../src/config/env.js';
import { ticketYear } from '../src/db/ticket-sequence.js';
import { hashPassword, needsRehash, passwordProblems, verifyPassword } from '../src/auth/passwords.js';
import type { RowDataPacket } from 'mysql2/promise';
import type { PermissionCode, RoleCode } from '@nexticket/shared';
import { categorize } from '../src/services/categorize.js';
import { allowedActions, canSeeTicket, fulltextTerms, resolutionMinutes, statusChangeProblem, visibilityPredicate } from '../src/services/tickets.js';
import type { AuthContext } from '../src/security/access.js';
import { istDate, likeContains } from '../src/lib/validation.js';

const validEnv = {
  DB_HOST: 'db',
  DB_USER: 'nexticket',
  DB_PASSWORD: 'x',
  DB_NAME: 'nexticket',
  NEXTICKET_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  JWT_ACCESS_SECRET: 'a'.repeat(43),
};

describe('ticket numbers', () => {
  it('formats TKT-YYYY-NNNNNN', () => {
    expect(formatTicketNumber(2026, 1)).toBe('TKT-2026-000001');
    expect(formatTicketNumber(2026, 123456)).toBe('TKT-2026-123456');
    expect(formatTicketNumber(2026, 1234567)).toBe('TKT-2026-1234567');
  });
  it('rejects invalid input', () => {
    expect(() => formatTicketNumber(2026, 0)).toThrow(RangeError);
    expect(() => formatTicketNumber(26, 1)).toThrow(RangeError);
  });
  it('parses round-trip', () => {
    expect(parseTicketNumber('TKT-2026-000042')).toEqual({ year: 2026, sequence: 42 });
    expect(parseTicketNumber('TKT-26-1')).toBeNull();
  });
  it('uses the Asia/Kolkata year', () => {
    // 2026-12-31 20:00 UTC is 2027-01-01 01:30 IST
    expect(ticketYear(new Date('2026-12-31T20:00:00Z'))).toBe(2027);
    expect(ticketYear(new Date('2026-12-31T18:00:00Z'))).toBe(2026);
  });
});

describe('status transitions', () => {
  it('allows the documented lifecycle', () => {
    expect(canTransition('OPEN', 'IN_PROGRESS')).toBe(true);
    expect(canTransition('IN_PROGRESS', 'WAITING_FOR_RESPONSE')).toBe(true);
    expect(canTransition('WAITING_FOR_RESPONSE', 'COMPLETED')).toBe(true);
    expect(canTransition('COMPLETED', 'REOPENED')).toBe(true);
    expect(canTransition('REOPENED', 'IN_PROGRESS')).toBe(true);
  });
  it('blocks invalid transitions', () => {
    expect(canTransition('COMPLETED', 'OPEN')).toBe(false);
    expect(canTransition('COMPLETED', 'IN_PROGRESS')).toBe(false);
    expect(canTransition('OPEN', 'REOPENED')).toBe(false);
  });
});

describe('default role permissions', () => {
  it('gives Super Admin everything', () => {
    expect([...DEFAULT_ROLE_PERMISSIONS.SUPER_ADMIN].sort()).toEqual([...ALL_PERMISSION_CODES].sort());
  });
  it('keeps normal users away from internal and admin capabilities', () => {
    const user = new Set(DEFAULT_ROLE_PERMISSIONS.NORMAL_USER);
    for (const p of [
      'tickets.view_all',
      'tickets.notes_internal',
      'tickets.history_view',
      'settings.manage',
      'settings.database',
      'analytics.view_all',
      'analytics.view_engineering',
      'users.view',
      'audit.view',
    ] as const) {
      expect(user.has(p), p).toBe(false);
    }
  });
  it('does not let engineers administer the system', () => {
    const eng = new Set(DEFAULT_ROLE_PERMISSIONS.IT_ENGINEER);
    for (const p of ['users.manage', 'roles.manage', 'settings.manage', 'settings.database', 'backups.manage'] as const) {
      expect(eng.has(p), p).toBe(false);
    }
  });
});

describe('password policy and hashing', () => {
  it('accepts strong passwords and explains weak ones', () => {
    expect(passwordProblems('Harbor-Lantern-2026')).toEqual([]);
    expect(passwordProblems('short1')).toContain('must be at least 12 characters');
    expect(passwordProblems('onlyletterslong')).toContain('must contain a digit');
    expect(passwordProblems('123456789012345')).toContain('must contain a letter');
    expect(passwordProblems('Password12345')).toContain('is too common');
    expect(passwordProblems('ravi.kumar-2026', { username: 'ravi.kumar' })).toContain('must not contain your username or email');
    expect(passwordProblems('xx-jdoe-2026-yy', { email: 'jdoe@example.com' })).toContain('must not contain your username or email');
  });
  it('hashes with Argon2id and verifies', async () => {
    const h = await hashPassword('Harbor-Lantern-2026');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(needsRehash(h)).toBe(false);
    expect(await verifyPassword(h, 'Harbor-Lantern-2026')).toBe(true);
    expect(await verifyPassword(h, 'harbor-lantern-2026')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});

describe('environment validation', () => {
  it('accepts a complete configuration with defaults', () => {
    const env = parseEnv(validEnv);
    expect(env.PORT).toBe(4000);
    expect(env.DB_PORT).toBe(3306);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
  });
  it('rejects missing secrets without echoing values', () => {
    const { JWT_ACCESS_SECRET: _omit, ...rest } = validEnv;
    try {
      parseEnv({ ...rest, DB_PASSWORD: 'super-secret-value' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain('JWT_ACCESS_SECRET');
      expect((err as Error).message).not.toContain('super-secret-value');
    }
  });
  it('requires a setup token in production', () => {
    expect(() => parseEnv({ ...validEnv, NODE_ENV: 'production' })).toThrow(/NEXTICKET_SETUP_TOKEN/);
    expect(parseEnv({ ...validEnv, NODE_ENV: 'production', NEXTICKET_SETUP_TOKEN: 'x'.repeat(32) }).NODE_ENV).toBe('production');
  });
  it('rejects a short encryption key and unsafe database names', () => {
    expect(() => parseEnv({ ...validEnv, NEXTICKET_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow(ConfigError);
    expect(() => parseEnv({ ...validEnv, DB_NAME: 'nex;DROP' })).toThrow(ConfigError);
  });
});

// --- Phase 3: ticket rules (pure functions) -------------------------------------------------

function authFor(role: RoleCode, userId = 10, extra: PermissionCode[] = []): AuthContext {
  return {
    userId, familyId: 'f', username: 'u', fullName: 'U', email: 'u@example.invalid', isProtected: false,
    mustChangePassword: false, roles: [role], permissions: new Set([...DEFAULT_ROLE_PERMISSIONS[role], ...extra]),
  };
}
const ticket = (over: Record<string, unknown> = {}) =>
  ({ status: 'OPEN', assigned_to: null, requester_user_id: 99, completed_at: null, ...over }) as unknown as RowDataPacket;

describe('automatic categorisation', () => {
  const rules = [
    { code: 'VPN', keywords: ['vpn', 'remote access'] },
    { code: 'CRM', keywords: ['crm'] },
    { code: 'HARDWARE', keywords: ['laptop'] },
  ];
  it('matches whole words and phrases, first rule wins', () => {
    expect(categorize('VPN down on my laptop', rules)).toBe('VPN');
    expect(categorize('Need REMOTE   access please', rules)).toBe('VPN');
    expect(categorize('Laptop screen flickers', rules)).toBe('HARDWARE');
    expect(categorize('crm: leads missing', rules)).toBe('CRM');
  });
  it('does not match inside other words', () => {
    expect(categorize('vpnclient update', rules)).toBeNull();
    expect(categorize('Our scrumboard is slow', rules)).toBeNull();
    expect(categorize('', rules)).toBeNull();
  });
  it('treats regex characters in keywords literally', () => {
    expect(categorize('C++ build fails', [{ code: 'SOFTWARE', keywords: ['c++'] }])).toBe('SOFTWARE');
    expect(categorize('cxx build fails', [{ code: 'SOFTWARE', keywords: ['c.+'] }])).toBeNull();
  });
});

describe('ticket visibility', () => {
  it('admins and engineers see everything, users only their own', () => {
    expect(visibilityPredicate(authFor('SUPER_ADMIN')).sql).toBe('1=1');
    expect(visibilityPredicate(authFor('IT_ENGINEER')).sql).toBe('1=1');
    const u = visibilityPredicate(authFor('NORMAL_USER', 7));
    expect(u).toEqual({ sql: '(t.requester_user_id = ?)', params: [7] });
    expect(canSeeTicket(authFor('NORMAL_USER', 7), { assigned_to: null, requester_user_id: 7 })).toBe(true);
    expect(canSeeTicket(authFor('NORMAL_USER', 7), { assigned_to: 7, requester_user_id: 8 })).toBe(false);
  });
  it('no view permission means no tickets', () => {
    const none = { ...authFor('NORMAL_USER'), permissions: new Set<PermissionCode>() };
    expect(visibilityPredicate(none).sql).toBe('1=0');
    expect(canSeeTicket(none, { assigned_to: 10, requester_user_id: 10 })).toBe(false);
  });
});

describe('status change rules', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const rule = (auth: AuthContext, t: RowDataPacket, target: Parameters<typeof statusChangeProblem>[0]['target']) =>
    statusChangeProblem({ auth, ticket: t, target, requesterReopenDays: 7, now });

  it('rejects transitions the lifecycle does not allow', () => {
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'COMPLETED' }), 'IN_PROGRESS')?.code).toBe('INVALID_TRANSITION');
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'OPEN' }), 'REOPENED')?.code).toBe('INVALID_TRANSITION');
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'OPEN' }), 'OPEN')?.status).toBe(409);
  });
  it('engineers work unassigned tickets and their own, not other engineers\'', () => {
    const eng = authFor('IT_ENGINEER', 10);
    expect(rule(eng, ticket(), 'IN_PROGRESS')).toBeNull();
    expect(rule(eng, ticket({ assigned_to: 10 }), 'COMPLETED')).toBeNull();
    expect(rule(eng, ticket({ assigned_to: 11 }), 'IN_PROGRESS')?.status).toBe(403);
    expect(rule(authFor('SUPER_ADMIN', 1), ticket({ assigned_to: 11 }), 'IN_PROGRESS')).toBeNull();
  });
  it('normal users can only reopen their own ticket within the window', () => {
    const user = authFor('NORMAL_USER', 99);
    expect(rule(user, ticket(), 'IN_PROGRESS')?.status).toBe(403);
    const recent = ticket({ status: 'COMPLETED', completed_at: new Date(now.getTime() - 2 * 86_400_000) });
    expect(rule(user, recent, 'REOPENED')).toBeNull();
    const old = ticket({ status: 'COMPLETED', completed_at: new Date(now.getTime() - 8 * 86_400_000) });
    expect(rule(user, old, 'REOPENED')?.status).toBe(409);
    expect(rule(authFor('NORMAL_USER', 5), recent, 'REOPENED')?.status).toBe(403);
    expect(rule(authFor('IT_ENGINEER'), old, 'REOPENED')).toBeNull();
  });
  it('allowedActions mirrors the rules', () => {
    const a = allowedActions(authFor('NORMAL_USER', 99), ticket({ status: 'WAITING_FOR_RESPONSE' }), 7, now);
    expect(a).toMatchObject({ edit: false, assign: false, statusChanges: [], addInformation: true, addInternalNote: false, viewHistory: true });
    const e = allowedActions(authFor('IT_ENGINEER', 10), ticket({ assigned_to: 10 }), 7, now);
    expect(e).toMatchObject({ edit: true, assign: false, transfer: true, addInternalNote: true, addInformation: false });
    expect(e.statusChanges).toEqual(['IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED']);
  });
});

describe('ticket helpers', () => {
  it('computes resolution minutes', () => {
    expect(resolutionMinutes(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T02:30:20Z'))).toBe(150);
  });
  it('builds safe FULLTEXT terms', () => {
    expect(fulltextTerms('printer +jam -"tray" (2)')).toBe('+printer* +jam* +tray*');
    expect(fulltextTerms('a b')).toBeNull();
    expect(fulltextTerms('>@~*')).toBeNull();
  });
  it('escapes LIKE wildcards', () => {
    expect(likeContains('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
  it('parses IST calendar dates and rejects impossible ones', () => {
    expect(istDate.parse('2026-04-01').toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(istDate.safeParse('2026-02-31').success).toBe(false);
    expect(istDate.safeParse('01-04-2026').success).toBe(false);
  });
});
