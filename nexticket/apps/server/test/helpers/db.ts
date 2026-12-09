import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { sslOptions, type DbConfig } from '../../src/db/pool.js';

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/**
 * Integration tests need a disposable MySQL 8 server. Configure it with TEST_DB_* variables
 * (defaults match deploy/docker-compose.test.yml). Each test file creates and drops its own
 * nexticket_test_* database, so tests never touch a real NexTicket database.
 *
 * TEST_DB_SSL=true with TEST_DB_SSL_CA=<ca.pem> connects over verified TLS (hostname check off,
 * as with MySQL's auto-generated certificates) — the same code path production uses.
 */
function serverConfig(): Omit<DbConfig, 'DB_NAME'> {
  const ssl = process.env.TEST_DB_SSL === 'true';
  return {
    DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1',
    DB_PORT: Number(process.env.TEST_DB_PORT ?? 3307),
    DB_USER: process.env.TEST_DB_USER ?? 'root',
    DB_PASSWORD: process.env.TEST_DB_PASSWORD ?? 'nexticket_test_root',
    DB_POOL_SIZE: 20,
    DB_SSL: ssl,
    ...(ssl && process.env.TEST_DB_SSL_CA ? { DB_SSL_CA: process.env.TEST_DB_SSL_CA } : {}),
    DB_SSL_VERIFY_HOSTNAME: false,
  };
}

async function adminConnection() {
  const cfg = serverConfig();
  const ssl = sslOptions({ ...cfg, DB_NAME: 'unused' });
  return mysql.createConnection({
    host: cfg.DB_HOST,
    port: cfg.DB_PORT,
    user: cfg.DB_USER,
    password: cfg.DB_PASSWORD,
    ...(ssl ? { ssl } : {}),
  });
}

export async function createTestDatabase(suffix: string): Promise<DbConfig & { drop: () => Promise<void> }> {
  const name = `nexticket_test_${suffix}_${process.pid}`.replace(/[^A-Za-z0-9_]/g, '_');
  const admin = await adminConnection();
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.end();
  return {
    ...serverConfig(),
    DB_NAME: name,
    drop: async () => {
      const c = await adminConnection();
      await c.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await c.end();
    },
  };
}
