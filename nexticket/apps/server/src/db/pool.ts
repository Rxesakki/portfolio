import { readFileSync } from 'node:fs';
import mysql, { type Pool, type PoolConnection, type PoolOptions } from 'mysql2/promise';
import type { Env } from '../config/env.js';

export type DbConfig = Pick<
  Env,
  'DB_HOST' | 'DB_PORT' | 'DB_USER' | 'DB_PASSWORD' | 'DB_NAME' | 'DB_POOL_SIZE' | 'DB_SSL'
> &
  Partial<Pick<Env, 'DB_SSL_CA' | 'DB_SSL_VERIFY_HOSTNAME'>>;

/**
 * TLS settings for MySQL. The server certificate is always verified against a CA: either
 * DB_SSL_CA (e.g. the server's own ca.pem) or the system trust store. MySQL's auto-generated
 * certificates don't name the host, so with a private CA the hostname check can be turned off
 * (DB_SSL_VERIFY_HOSTNAME=false). The chain is still verified, so a different key is rejected.
 *
 * TLS also matters for login: MySQL 8's default caching_sha2_password plugin refuses to send
 * a password over an unencrypted connection unless the server's RSA key is pinned.
 */
export function sslOptions(cfg: DbConfig): PoolOptions['ssl'] | undefined {
  if (!cfg.DB_SSL) return undefined;
  return {
    rejectUnauthorized: true,
    ...(cfg.DB_SSL_CA ? { ca: readFileSync(cfg.DB_SSL_CA, 'utf8') } : {}),
    ...(cfg.DB_SSL_VERIFY_HOSTNAME === false ? { checkServerIdentity: () => undefined } : {}),
  } as PoolOptions['ssl'];
}

export function poolOptions(cfg: DbConfig, overrides: Partial<PoolOptions> = {}): PoolOptions {
  return {
    host: cfg.DB_HOST,
    port: cfg.DB_PORT,
    user: cfg.DB_USER,
    password: cfg.DB_PASSWORD,
    database: cfg.DB_NAME,
    connectionLimit: cfg.DB_POOL_SIZE,
    waitForConnections: true,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    // All DATETIME values are UTC; mysql2 converts JS Dates using this offset.
    timezone: 'Z',
    dateStrings: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
    charset: 'utf8mb4_0900_ai_ci',
    // Prepared/escaped values only. multipleStatements stays off for the app pool;
    // only the migration runner opens a dedicated multi-statement connection.
    multipleStatements: false,
    ...(cfg.DB_SSL ? { ssl: sslOptions(cfg) } : {}),
    ...overrides,
  };
}

/**
 * Creates the application pool and pins every new connection's session time zone to UTC,
 * so CURRENT_TIMESTAMP defaults and NOW() agree with values written from Node.
 */
export function createPool(cfg: DbConfig, overrides: Partial<PoolOptions> = {}): Pool {
  const pool = mysql.createPool(poolOptions(cfg, overrides));
  // The underlying callback pool emits 'connection' for each new physical connection.
  pool.pool.on('connection', (conn) => {
    // Queries on a connection run in order, so this completes before the first app query.
    conn.query("SET time_zone = '+00:00'");
  });
  return pool;
}

/**
 * Runs fn inside a transaction on a dedicated connection. Commits on success, rolls back
 * on any error and always releases the connection.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (conn: PoolConnection) => Promise<T>,
): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // The original error is more useful than a rollback failure on a broken connection.
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function pingDatabase(pool: Pool): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = performance.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
