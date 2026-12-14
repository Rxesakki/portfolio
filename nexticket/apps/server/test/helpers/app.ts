import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'mysql2/promise';
import { pino } from 'pino';
import { buildContext, createApp, type ContextEnv } from '../../src/app.js';
import type { GraphClient } from '../../src/email/graph-client.js';

export const TEST_SETUP_TOKEN = randomBytes(24).toString('base64url');
export const TEST_JWT_SECRET = randomBytes(32).toString('base64');
export const TEST_ENCRYPTION_KEY = randomBytes(32).toString('base64');
/** Per-process scratch directory for attachment files; never the real storage. */
export const TEST_STORAGE_DIR = path.join(os.tmpdir(), `nexticket-test-storage-${process.pid}`);
export const TEST_BACKUP_DIR = path.join(os.tmpdir(), `nexticket-test-backups-${process.pid}`);

// Per-process folders for stored files and backups; removed when the test process ends.
process.once('exit', () => {
  for (const dir of [TEST_STORAGE_DIR, TEST_BACKUP_DIR]) rmSync(dir, { recursive: true, force: true });
});

export function testEnv(overrides: Partial<ContextEnv> = {}): ContextEnv {
  return {
    NODE_ENV: 'test',
    CORS_ORIGINS: '',
    TRUST_PROXY_HOPS: 0,
    REFRESH_TOKEN_TTL_DAYS: 14,
    NEXTICKET_SETUP_TOKEN: TEST_SETUP_TOKEN,
    LOGIN_RATE_LIMIT_PER_MINUTE: 1000,
    LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE: 10_000,
    SESSION_MAX_AGE_DAYS: 30,
    JWT_ACCESS_SECRET: TEST_JWT_SECRET,
    ACCESS_TOKEN_TTL_SECONDS: 900,
    NEXTICKET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    // Unroutable by default: tests that need Graph pass the fake server's URLs.
    GRAPH_API_URL: 'http://127.0.0.1:9/v1.0',
    GRAPH_LOGIN_URL: 'http://127.0.0.1:9',
    APP_PUBLIC_URL: 'https://desk.example.invalid',
    STORAGE_DIR: TEST_STORAGE_DIR,
    BACKUP_DIR: TEST_BACKUP_DIR,
    ...overrides,
  };
}

export function buildTestApp(pool: Pool, overrides: Partial<ContextEnv> = {}, deps: { graph?: GraphClient } = {}) {
  const ctx = buildContext(testEnv(overrides), pool, pino({ level: 'silent' }), 'test', deps);
  return { ctx, ...createApp(ctx) };
}
