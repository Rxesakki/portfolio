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
