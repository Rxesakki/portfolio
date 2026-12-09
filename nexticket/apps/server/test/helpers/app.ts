import { randomBytes } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { pino } from 'pino';
import { buildContext, createApp, type ContextEnv } from '../../src/app.js';

export const TEST_SETUP_TOKEN = randomBytes(24).toString('base64url');
export const TEST_JWT_SECRET = randomBytes(32).toString('base64');

export function testEnv(overrides: Partial<ContextEnv> = {}): ContextEnv {
  return {
    NODE_ENV: 'test',
    CORS_ORIGINS: '',
    TRUST_PROXY_HOPS: 0,
    REFRESH_TOKEN_TTL_DAYS: 14,
    NEXTICKET_SETUP_TOKEN: TEST_SETUP_TOKEN,
    LOGIN_RATE_LIMIT_PER_MINUTE: 1000,
    JWT_ACCESS_SECRET: TEST_JWT_SECRET,
    ACCESS_TOKEN_TTL_SECONDS: 900,
    ...overrides,
  };
}

export function buildTestApp(pool: Pool, overrides: Partial<ContextEnv> = {}) {
  const ctx = buildContext(testEnv(overrides), pool, pino({ level: 'silent' }), 'test');
  return { ctx, ...createApp(ctx) };
}
