import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import { poolOptions, type DbConfig } from './pool.js';

/**
 * Forward-only SQL migration runner.
 *
 * - Files in migrations/ named NNN_description.sql run in numeric order.
 * - Each applied file is recorded in schema_migrations with a SHA-256 checksum; editing an
 *   applied migration is detected and refused (write a new migration instead).
 * - A MySQL named lock serialises concurrent runners (e.g. two API replicas starting).
 * - MySQL DDL auto-commits, so a migration that fails part-way is NOT rolled back. The
 *   runner stops at the failing file and leaves it unrecorded; fix forward or restore
 *   from backup (see docs/BACKUP_AND_RECOVERY.md). Take a backup before migrating production.
 */

const MIGRATION_FILE = /^(\d{3,})_([a-z0-9_]+)\.sql$/;
const LOCK_NAME = 'nexticket_schema_migrations';

export interface MigrationFile {
  version: number;
  name: string;
  filename: string;
  checksum: string;
  sql: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  applied_at: Date;
  execution_ms: number;
}

export interface MigrationStatus {
  applied: AppliedMigration[];
  pending: MigrationFile[];
  checksumMismatches: { version: number; filename: string }[];
}

export class MigrationError extends Error {
  constructor(message: string, public readonly filename?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

export async function loadMigrationFiles(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  const seen = new Set<number>();
  for (const filename of entries) {
    const m = MIGRATION_FILE.exec(filename);
    if (!m) throw new MigrationError(`Invalid migration filename: ${filename}`, filename);
    const version = Number(m[1]);
    if (seen.has(version)) throw new MigrationError(`Duplicate migration version ${version}`, filename);
    seen.add(version);
    const raw = await readFile(path.join(dir, filename), 'utf8');
    // Normalise line endings so a Windows checkout and a Linux checkout hash identically.
    const sql = raw.replace(/\r\n/g, '\n');
    files.push({
      version,
      name: m[2]!,
      filename,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
  }
  return files.sort((a, b) => a.version - b.version);
}

async function openMigrationConnection(cfg: DbConfig): Promise<Connection> {
  const opts = poolOptions(cfg, { multipleStatements: true });
  const conn = await mysql.createConnection({
    host: opts.host,
    port: opts.port,
    user: opts.user,
    password: opts.password,
    database: opts.database,
    timezone: 'Z',
    charset: opts.charset,
    multipleStatements: true,
    ...(opts.ssl ? { ssl: opts.ssl } : {}),
  });
  await conn.query("SET time_zone = '+00:00'");
  return conn;
}

async function ensureMigrationsTable(conn: Connection): Promise<void> {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version       INT UNSIGNED  NOT NULL,
      name          VARCHAR(150)  NOT NULL,
      checksum      CHAR(64)      NOT NULL,
      applied_at    DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      execution_ms  INT UNSIGNED  NOT NULL,
      PRIMARY KEY (version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
}

async function readApplied(conn: Pick<Connection, 'query'>): Promise<AppliedMigration[]> {
  const [rows] = await conn.query<(RowDataPacket & AppliedMigration)[]>(
    'SELECT version, name, checksum, applied_at, execution_ms FROM schema_migrations ORDER BY version',
  );
  return rows.map((r) => ({ ...r, version: Number(r.version) }));
}

function diff(files: MigrationFile[], applied: AppliedMigration[]): MigrationStatus {
  const byVersion = new Map(applied.map((a) => [a.version, a]));
  const pending: MigrationFile[] = [];
  const checksumMismatches: MigrationStatus['checksumMismatches'] = [];
  for (const f of files) {
    const a = byVersion.get(f.version);
    if (!a) pending.push(f);
    else if (a.checksum !== f.checksum) checksumMismatches.push({ version: f.version, filename: f.filename });
  }
  return { applied, pending, checksumMismatches };
}

export async function migrationStatus(cfg: DbConfig, dir: string): Promise<MigrationStatus> {
  const files = await loadMigrationFiles(dir);
  const conn = await openMigrationConnection(cfg);
  try {
    await ensureMigrationsTable(conn);
    return diff(files, await readApplied(conn));
  } finally {
    await conn.end();
  }
}

/** Status read through the application pool (System Health); doesn't create the table. */
export async function migrationStatusVia(pool: Pick<Connection, 'query'>, dir: string): Promise<MigrationStatus> {
  return diff(await loadMigrationFiles(dir), await readApplied(pool));
}

export interface MigrateResult {
  applied: { version: number; filename: string; ms: number }[];
}

export async function migrateUp(
  cfg: DbConfig,
  dir: string,
  log: (msg: string) => void = () => {},
): Promise<MigrateResult> {
  const files = await loadMigrationFiles(dir);
  const conn = await openMigrationConnection(cfg);
  try {
    const [[lock]] = await conn.query<RowDataPacket[]>('SELECT GET_LOCK(?, 60) AS got', [LOCK_NAME]);
    if (!lock || Number(lock.got) !== 1) {
      throw new MigrationError('Timed out waiting for the migration lock (another runner is active)');
    }
    try {
      await ensureMigrationsTable(conn);
      const status = diff(files, await readApplied(conn));
      if (status.checksumMismatches.length > 0) {
        throw new MigrationError(
          `Applied migrations were modified after being applied: ${status.checksumMismatches
            .map((m) => m.filename)
            .join(', ')}. Restore the original files and add a new migration instead.`,
        );
      }
      const lastApplied = status.applied.at(-1)?.version ?? 0;
      const outOfOrder = status.pending.filter((p) => p.version < lastApplied);
      if (outOfOrder.length > 0) {
        throw new MigrationError(
          `Pending migrations are older than the latest applied version ${lastApplied}: ${outOfOrder
            .map((m) => m.filename)
            .join(', ')}`,
        );
      }

      const result: MigrateResult = { applied: [] };
      for (const file of status.pending) {
        log(`Applying ${file.filename} ...`);
        const started = performance.now();
        try {
          await conn.query(file.sql);
        } catch (err) {
          throw new MigrationError(
            `Migration ${file.filename} failed: ${err instanceof Error ? err.message : String(err)}`,
            file.filename,
            { cause: err },
          );
        }
        const ms = Math.round(performance.now() - started);
        await conn.query(
          'INSERT INTO schema_migrations (version, name, checksum, execution_ms) VALUES (?, ?, ?, ?)',
          [file.version, file.name, file.checksum, ms],
        );
        result.applied.push({ version: file.version, filename: file.filename, ms });
        log(`Applied ${file.filename} in ${ms} ms`);
      }
      return result;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
    }
  } finally {
    await conn.end();
  }
}
