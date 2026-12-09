import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import type { DbConfig } from '../../src/db/pool.js';

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/**
 * Integration tests need a disposable MySQL 8 server. Configure it with TEST_DB_* variables
 * (defaults match deploy/docker-compose.test.yml). Each test file creates and drops its own
 * database, so tests never touch a real NexTicket database.
 */
export function testServerConfig() {
  return {
    host: process.env.TEST_DB_HOST ?? '127.0.0.1',
    port: Number(process.env.TEST_DB_PORT ?? 3307),
    user: process.env.TEST_DB_USER ?? 'root',
    password: process.env.TEST_DB_PASSWORD ?? 'nexticket_test_root',
  };
}

export async function createTestDatabase(suffix: string): Promise<DbConfig & { drop: () => Promise<void> }> {
  const server = testServerConfig();
  const name = `nexticket_test_${suffix}_${process.pid}`.replace(/[^A-Za-z0-9_]/g, '_');
  const admin = await mysql.createConnection({ ...server });
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.end();
  return {
    DB_HOST: server.host,
    DB_PORT: server.port,
    DB_USER: server.user,
    DB_PASSWORD: server.password,
    DB_NAME: name,
    DB_POOL_SIZE: 20,
    DB_SSL: false,
    drop: async () => {
      const c = await mysql.createConnection({ ...server });
      await c.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await c.end();
    },
  };
}
