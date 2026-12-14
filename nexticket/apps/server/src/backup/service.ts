import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import { JobLock, PROCESS_OWNER_ID } from '../db/job-lock.js';
import { conflict, notFound } from '../lib/errors.js';
import { notify, staffIds } from '../notifications/service.js';
import { writeAudit } from '../security/audit.js';
import type { SettingsService } from '../services/settings.js';
import { zonedInstant } from '../sla/calendar.js';
import type { AttachmentStore } from '../storage/attachment-store.js';
import { scrubText } from '../system/log-store.js';
import { createBackupWriter, fileSha256, readBackup, type BackupLine, type Cell } from './format.js';

/** Tables whose rows are not backed up (operational state) and which a restore leaves as they are. */
export const KEEP_ON_RESTORE = new Set(['backup_history', 'system_logs', 'job_locks', 'worker_heartbeats']);
const ROW_BATCH = 500;
const FILE_CHUNK = 768 * 1024;
const STORED_FILE = /^(attachments|reports)\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/;
const LOCK = 'backup';
const IST = 'Asia/Kolkata';

export type BackupType = 'SCHEDULED' | 'MANUAL' | 'PRE_RESTORE';

export interface BackupSettings {
  enabled: boolean;
  dailyTime: string;
  retentionDays: number;
  includeAttachments: boolean;
  keepMinimum: number;
}

export interface VerifyResult {
  valid: boolean;
  problems: string[];
  header: Extract<BackupLine, { type: 'header' }> | null;
  contents: { tables: Record<string, number>; files: number; fileBytes: number; hashes?: Record<string, string> } | null;
}

/** SHA-256 over a table's rows as serialised, so verification checks content as well as counts. */
const rowHasher = () => createHash('sha256');

export interface RestoreResult {
  tables: number;
  rows: number;
  filesWritten: number;
  filesUnchanged: number;
  safetyBackupId: number | null;
}

const istDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const istStamp = (d: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}_${p.hour}${p.minute}${p.second}`;
};
const q = (name: string) => `\`${name.replace(/`/g, '``')}\``;
const message = (err: unknown) => scrubText(err instanceof Error ? err.message : String(err)).slice(0, 2000);

const BINARY_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob']);

/** mysql2 type cast returning every value exactly as MySQL formats it; binary columns as base64. */
function rawCellFor(binaryColumns: Set<string>) {
  return (field: { type: string; name: string; string(encoding?: string): string | null; buffer(): Buffer | null }): Cell => {
    if (binaryColumns.has(field.name)) {
      const b = field.buffer();
      return b == null ? null : { b: b.toString('base64') };
    }
    return field.type === 'JSON' ? field.string('utf8') : field.string();
  };
}

export class BackupService {
  private readonly lock: JobLock;
  private readonly masterKey: Buffer;

  constructor(
    private readonly pool: Pool,
    private readonly settings: SettingsService,
    private readonly storage: AttachmentStore,
    readonly backupDir: string,
    encryptionKeyBase64: string,
    private readonly logger: Logger,
    private readonly appVersion: string,
  ) {
    this.lock = new JobLock(pool);
    this.masterKey = Buffer.from(encryptionKeyBase64, 'base64');
  }

  async getSettings(): Promise<BackupSettings> {
    return {
      enabled: await this.settings.get('backups.enabled', true),
      dailyTime: await this.settings.get('backups.daily_time', '02:00'),
      retentionDays: await this.settings.getNumber('backups.retention_days', 30),
      includeAttachments: await this.settings.get('backups.include_attachments', true),
      keepMinimum: await this.settings.getNumber('backups.keep_minimum', 3),
    };
  }

  async schemaVersion(db: Pool | PoolConnection = this.pool): Promise<number> {
    const [r] = await db.query<RowDataPacket[]>('SELECT MAX(version) AS v FROM schema_migrations');
    return Number(r[0]?.v ?? 0);
  }

  /**
   * Starts a backup and returns its history id at once; `done` settles when it has finished
   * (and been verified). Only one backup runs at a time across all server processes.
   * A scheduled run passes a run key; a second run with the same key returns null.
   */
  async begin(opts: { type: BackupType; userId: number | null; includeAttachments?: boolean; runKey?: string }): Promise<{ id: number; done: Promise<'SUCCESS' | 'FAILED'> } | null> {
    const owner = `${PROCESS_OWNER_ID}:${randomBytes(3).toString('hex')}`;
    if (!(await this.lock.acquire(LOCK, 3600, owner))) throw conflict('A backup is already running');
    const s = await this.getSettings();
    const include = opts.includeAttachments ?? s.includeAttachments;
    let id: number;
    try {
      const [ins] = await this.pool.query<ResultSetHeader>(
        `INSERT INTO backup_history (backup_type, run_key, includes_attachments, status, triggered_by, expires_at)
         VALUES (?, ?, ?, 'RUNNING', ?, UTC_TIMESTAMP(3) + INTERVAL ? DAY)`,
        [opts.type, opts.runKey ?? null, include ? 1 : 0, opts.userId, s.retentionDays],
      );
      id = ins.insertId;
    } catch (err) {
      await this.lock.release(LOCK, owner);
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') return null;
      throw err;
    }
    const done = this.run(id, include).finally(() => this.lock.release(LOCK, owner));
    return { id, done };
  }

  /** Convenience for callers that want to wait (CLI, scheduler, tests). */
  async create(opts: Parameters<BackupService['begin']>[0]): Promise<number | null> {
    const started = await this.begin(opts);
    if (!started) return null;
    await started.done;
    return started.id;
  }

  private async run(id: number, includeAttachments: boolean): Promise<'SUCCESS' | 'FAILED'> {
    const startedAt = new Date();
    const fileName = `nexticket_${istStamp(startedAt)}_${id}.ntbk`;
    const finalPath = path.resolve(this.backupDir, fileName);
    const tmp = `${finalPath}.part`;
    try {
      await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
      const writer = createBackupWriter(tmp, this.masterKey);
      let contents: { tables: Record<string, number>; files: number; fileBytes: number };
      let schemaVersion: number;
      try {
        ({ contents, schemaVersion } = await this.dump(writer, includeAttachments, startedAt));
      } catch (err) {
        writer.abort();
        throw err;
      }
      const { sizeBytes, sha256 } = await writer.finish();
      await rename(tmp, finalPath);
      await this.pool.query(
        `UPDATE backup_history SET status = 'SUCCESS', storage_path = ?, file_name = ?, size_bytes = ?, sha256 = ?, schema_version = ?,
           contents = ?, finished_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [finalPath, fileName, sizeBytes, sha256, schemaVersion, JSON.stringify(contents), id],
      );
      // Integrity validation straight away: a backup nobody can read is not a backup.
      const check = await this.verify(id);
      if (!check.valid) throw new Error(`The new backup failed verification: ${check.problems.join('; ')}`);
      this.logger.info({ source: 'backup', backupId: id, sizeBytes, tables: Object.keys(contents.tables).length, files: contents.files }, 'Backup completed');
      return 'SUCCESS';
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      this.logger.error({ source: 'backup', backupId: id, err }, 'Backup failed');
      await this.pool.query("UPDATE backup_history SET status = 'FAILED', error_message = ?, finished_at = UTC_TIMESTAMP(3) WHERE id = ?", [message(err), id]);
      await notify(this.pool, {
        userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'BACKUP_FAILED', title: 'Backup failed',
        body: message(err).slice(0, 300), link: '/system/backups', dedupeKey: `backup:${id}:failed`,
      }).catch(() => {});
      return 'FAILED';
    }
  }

  /** Consistent snapshot of every table (one REPEATABLE READ transaction), then the stored files. */
  private async dump(writer: ReturnType<typeof createBackupWriter>, includeAttachments: boolean, at: Date) {
    const conn = await this.pool.getConnection();
    const tables: Record<string, number> = {};
    const hashes: Record<string, string> = {};
    let schemaVersion = 0;
    try {
      await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      schemaVersion = await this.schemaVersion(conn);
      await writer.write({ type: 'header', format: 'nexticket-backup', version: 1, createdAt: at.toISOString(), appVersion: this.appVersion, schemaVersion, includesAttachments: includeAttachments });
      const [names] = await conn.query<RowDataPacket[]>(
        "SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
      );
      for (const { n } of names) {
        const name = String(n);
        const [createRows] = await conn.query<RowDataPacket[]>(`SHOW CREATE TABLE ${q(name)}`);
        const [cols] = await conn.query<RowDataPacket[]>(
          `SELECT COLUMN_NAME AS c, DATA_TYPE AS t, GENERATION_EXPRESSION <> '' AS g FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
          [name],
        );
        // Generated columns (VIRTUAL/STORED) are recomputed by MySQL on restore, so they are left out.
        // (Not EXTRA LIKE '%GENERATED%': that also matches DEFAULT_GENERATED timestamp columns.)
        const columns = cols.filter((c) => !c.g).map((c) => String(c.c));
        const binary = new Set(cols.filter((c) => !c.g && BINARY_TYPES.has(String(c.t).toLowerCase())).map((c) => String(c.c)));
        const rowsIncluded = !KEEP_ON_RESTORE.has(name);
        await writer.write({ type: 'table', name, create: String(createRows[0]!['Create Table']), columns, rowsIncluded });
        tables[name] = 0;
        if (!rowsIncluded) continue;
        // The callback-style connection underneath streams rows with back-pressure.
        const stream = (conn.connection as unknown as { query(o: object): { stream(): AsyncIterable<Cell[]> } })
          .query({ sql: `SELECT ${columns.map(q).join(', ')} FROM ${q(name)}`, rowsAsArray: true, typeCast: rawCellFor(binary) as never })
          .stream();
        let batch: Cell[][] = [];
        const h = rowHasher();
        for await (const row of stream) {
          batch.push(row);
          h.update(JSON.stringify(row)).update('\n');
          tables[name]++;
          if (batch.length >= ROW_BATCH) {
            await writer.write({ type: 'rows', table: name, rows: batch });
            batch = [];
          }
        }
        if (batch.length) await writer.write({ type: 'rows', table: name, rows: batch });
        hashes[name] = h.digest('hex');
      }
      await conn.query('COMMIT');
    } finally {
      conn.release();
    }

    let files = 0;
    let fileBytes = 0;
    if (includeAttachments) {
      for (const key of await this.storedFiles()) {
        const full = this.storage.resolve(key);
        const { size } = await stat(full);
        const sha256 = await fileSha256(full);
        await writer.write({ type: 'file', key, size, sha256 });
        for await (const chunk of createReadStream(full, { highWaterMark: FILE_CHUNK })) {
          await writer.write({ type: 'chunk', data: (chunk as Buffer).toString('base64') });
        }
        files++;
        fileBytes += size;
      }
    }
    const contents = { tables, files, fileBytes };
    await writer.write({ type: 'end', ...contents, hashes });
    return { contents, schemaVersion };
  }

  /** Every stored attachment/report file (only names the store itself generates). */
  private async storedFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string) => {
      let entries;
      try {
        entries = await readdir(path.join(this.storage.root, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile() && STORED_FILE.test(r)) out.push(r);
      }
    };
    await walk('attachments');
    await walk('reports');
    return out.sort();
  }

  /** Path of a backup by history id, or a file path given directly (CLI). */
  async locate(ref: number | string): Promise<{ id: number | null; file: string; sha256: string | null }> {
    if (typeof ref === 'number') {
      const [r] = await this.pool.query<RowDataPacket[]>('SELECT storage_path, sha256, status, deleted_at FROM backup_history WHERE id = ?', [ref]);
      if (!r[0]) throw notFound('Backup not found');
      if (r[0].status !== 'SUCCESS' || !r[0].storage_path) throw conflict('This backup did not complete');
      if (r[0].deleted_at) throw conflict('This backup was removed by the retention policy');
      return { id: ref, file: String(r[0].storage_path), sha256: r[0].sha256 ?? null };
    }
    return { id: null, file: path.resolve(ref), sha256: null };
  }

  /**
   * Integrity validation: the file's checksum matches the one recorded, it decrypts and
   * authenticates with this server's key, every line parses, and the row counts, file sizes
   * and file checksums match the trailer.
   */
  async verify(ref: number | string, opts: { file?: string } = {}): Promise<VerifyResult> {
    const problems: string[] = [];
    let header: VerifyResult['header'] = null;
    let trailer: VerifyResult['contents'] = null;
    let located;
    try {
      located = await this.locate(ref);
    } catch (err) {
      return { valid: false, problems: [message(err)], header, contents: null };
    }
    try {
      const source = opts.file ?? located.file;
      if (located.sha256 && (await fileSha256(source)) !== located.sha256) problems.push('The file is not the one that was written (checksum differs)');
      const counted: Record<string, number> = {};
      const contentHash: Record<string, ReturnType<typeof createHash>> = {};
      let file: { key: string; size: number; sha256: string; seen: number; hash: ReturnType<typeof createHash> } | null = null;
      let files = 0;
      let fileBytes = 0;
      const closeFile = () => {
        if (!file) return;
        if (file.seen !== file.size || file.hash.digest('hex') !== file.sha256) problems.push(`File ${file.key} is incomplete or damaged`);
        file = null;
      };
      await readBackup(source, this.masterKey, (line) => {
        if (line.type !== 'chunk') closeFile();
        switch (line.type) {
          case 'header':
            header = line;
            break;
          case 'table':
            counted[line.name] = 0;
            contentHash[line.name] = rowHasher();
            break;
          case 'rows':
            counted[line.table] = (counted[line.table] ?? 0) + line.rows.length;
            for (const r of line.rows) (contentHash[line.table] ??= rowHasher()).update(JSON.stringify(r)).update('\n');
            break;
          case 'file':
            file = { ...line, seen: 0, hash: createHash('sha256') };
            files++;
            fileBytes += line.size;
            break;
          case 'chunk': {
            if (!file) throw new Error('File data without a file');
            const b = Buffer.from(line.data, 'base64');
            (file as { seen: number }).seen += b.length;
            (file as { hash: ReturnType<typeof createHash> }).hash.update(b);
            break;
          }
          case 'end':
            trailer = { tables: line.tables, files: line.files, fileBytes: line.fileBytes, hashes: line.hashes };
            break;
        }
      });
      closeFile();
      if (!header) problems.push('Missing header');
      if (!trailer) problems.push('The backup is incomplete (no end marker)');
      else {
        const t = trailer as NonNullable<VerifyResult['contents']>;
        for (const [name, n] of Object.entries(t.tables)) if (counted[name] !== n) problems.push(`Table ${name}: ${counted[name] ?? 0} rows read, ${n} expected`);
        for (const [name, expected] of Object.entries(t.hashes ?? {})) {
          // A count mismatch is already reported; the content check is for same-size changes.
          if (counted[name] === t.tables[name] && contentHash[name]?.digest('hex') !== expected) problems.push(`Table ${name}: contents differ from when the backup was written`);
        }
        if (t.files !== files || t.fileBytes !== fileBytes) problems.push(`Files: ${files} read, ${t.files} expected`);
      }
    } catch (err) {
      problems.push(message(err));
    }
    const valid = problems.length === 0;
    if (located.id) {
      await this.pool.query('UPDATE backup_history SET verification_status = ?, verified_at = UTC_TIMESTAMP(3) WHERE id = ?', [valid ? 'VALID' : 'INVALID', located.id]);
      if (!valid) {
        this.logger.error({ source: 'backup', backupId: located.id, problems }, 'Backup failed verification');
        await notify(this.pool, {
          userIds: await staffIds(this.pool, ['SUPER_ADMIN']), type: 'BACKUP_FAILED', title: 'Backup failed verification',
          body: problems[0]!.slice(0, 300), link: '/system/backups', dedupeKey: `backup:${located.id}:invalid:${Date.now()}`,
        }).catch(() => {});
      }
    }
    return { valid, problems, header, contents: trailer };
  }

  /**
   * Retention: removes backup files past their expiry date, but always keeps the newest
   * `keepMinimum` verified backups. Also closes runs left RUNNING by a crashed process.
   */
  async prune(): Promise<{ removed: number[] }> {
    const s = await this.getSettings();
    await this.pool.query(
      `UPDATE backup_history SET status = 'FAILED', error_message = 'Interrupted (the server stopped during the backup)', finished_at = UTC_TIMESTAMP(3)
       WHERE status = 'RUNNING' AND started_at < UTC_TIMESTAMP(3) - INTERVAL 6 HOUR`,
    );
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, storage_path, verification_status, expires_at <= UTC_TIMESTAMP(3) AS expired
       FROM backup_history WHERE status = 'SUCCESS' AND deleted_at IS NULL ORDER BY started_at DESC, id DESC`,
    );
    const removed: number[] = [];
    let keptGood = 0;
    for (const r of rows) {
      const good = r.verification_status === 'VALID';
      if (good && keptGood < s.keepMinimum) {
        keptGood++;
        continue;
      }
      if (!Number(r.expired)) continue;
      await unlink(String(r.storage_path)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      await this.pool.query('UPDATE backup_history SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [r.id]);
      removed.push(Number(r.id));
    }
    if (removed.length) this.logger.info({ source: 'backup', removed }, 'Old backups removed by the retention policy');
    return { removed };
  }

  /**
   * Scheduler pass (every minute): the daily backup once the IST time has passed today, one
   * automatic retry 30 minutes after a failed daily backup, then retention.
   */
  async tick(now = new Date()): Promise<{ started: number | null }> {
    const s = await this.getSettings();
    let started: number | null = null;
    if (s.enabled) {
      const today = istDate(now);
      const [h, m] = s.dailyTime.split(':').map(Number) as [number, number];
      if (now >= zonedInstant(today, h * 60 + m, IST)) {
        const [runs] = await this.pool.query<RowDataPacket[]>(
          "SELECT run_key, status, finished_at FROM backup_history WHERE run_key IN (?, ?) ORDER BY id",
          [`backup:${today}`, `backup:${today}:retry`],
        );
        const first = runs.find((r) => r.run_key === `backup:${today}`);
        const retry = runs.find((r) => r.run_key === `backup:${today}:retry`);
        let key: string | null = null;
        if (!first) key = `backup:${today}`;
        else if (first.status === 'FAILED' && !retry && first.finished_at && new Date(first.finished_at).getTime() + 30 * 60_000 <= now.getTime()) key = `backup:${today}:retry`;
        if (key) {
          try {
            started = await this.create({ type: 'SCHEDULED', userId: null, runKey: key });
          } catch (err) {
            if (!(err as { status?: number }).status) throw err; // 409: a manual backup is running; try next minute
          }
        }
      }
    }
    await this.prune();
    return { started };
  }

  /**
   * Replaces the database's contents (and restores stored files) from a backup. Destructive:
   * the caller must pass the exact database name as confirmation, the backup must verify, and
   * by default a safety backup of the current data is taken first. Files are added or
   * repaired, never deleted. Backup history, logs and worker state are left as they are.
   */
  async restore(ref: number | string, opts: { confirmDatabase: string; userId?: number | null; safetyBackup?: boolean; log?: (m: string) => void }): Promise<RestoreResult> {
    const log = opts.log ?? (() => {});
    const [dbRow] = await this.pool.query<RowDataPacket[]>('SELECT DATABASE() AS db');
    const database = String(dbRow[0]!.db);
    if (opts.confirmDatabase !== database) throw new Error(`Confirmation does not match: type the database name "${database}" to restore into it`);

    // Work from a private copy: the bytes that are verified are exactly the bytes restored,
    // even if someone changes the file in the backup folder meanwhile.
    const located = await this.locate(ref);
    const work = await mkdtemp(path.join(os.tmpdir(), 'nexticket-restore-'));
    const copy = path.join(work, 'backup.ntbk');
    try {
      await copyFile(located.file, copy);
      await chmod(copy, 0o600);
      return await this.restoreCopy(ref, copy, path.basename(located.file), opts);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  private async restoreCopy(ref: number | string, file: string, fileName: string, opts: { userId?: number | null; safetyBackup?: boolean; log?: (m: string) => void }): Promise<RestoreResult> {
    const log = opts.log ?? (() => {});
    log('Verifying the backup…');
    const check = await this.verify(ref, { file });
    if (!check.valid) throw new Error(`The backup failed verification, nothing was changed: ${check.problems.join('; ')}`);
    const current = await this.schemaVersion();
    if (check.header!.schemaVersion !== current) {
      throw new Error(
        `The backup has database version ${check.header!.schemaVersion} and this server has ${current}. ` +
          'Restore it with the NexTicket version that made it, then upgrade. Nothing was changed.',
      );
    }
    let safetyBackupId: number | null = null;
    if (opts.safetyBackup !== false) {
      log('Taking a safety backup of the current data…');
      safetyBackupId = await this.create({ type: 'PRE_RESTORE', userId: opts.userId ?? null });
      const [sb] = await this.pool.query<RowDataPacket[]>('SELECT status, verification_status FROM backup_history WHERE id = ?', [safetyBackupId]);
      if (sb[0]?.status !== 'SUCCESS' || sb[0]?.verification_status !== 'VALID') throw new Error('The safety backup failed, so nothing was restored');
    }

    log('Restoring tables…');
    const conn = await this.pool.getConnection();
    const result: RestoreResult = { tables: 0, rows: 0, filesWritten: 0, filesUnchanged: 0, safetyBackupId };
    let columns: string[] = [];
    let skipping = false;
    let file$: { key: string; size: number; sha256: string; tmp: string; out: ReturnType<typeof createWriteStream>; hash: ReturnType<typeof createHash>; skip: boolean } | null = null;
    const closeFile = async () => {
      const f = file$;
      if (!f) return;
      file$ = null;
      if (f.skip) return;
      await new Promise<void>((resolve, reject) => f.out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      if (f.hash.digest('hex') !== f.sha256) throw new Error(`File ${f.key} is damaged in the backup`);
      await rename(f.tmp, this.storage.resolve(f.key));
      result.filesWritten++;
    };
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      await conn.query('SET UNIQUE_CHECKS = 0');
      await readBackup(file, this.masterKey, async (line) => {
        if (line.type !== 'chunk') await closeFile();
        switch (line.type) {
          case 'table':
            skipping = KEEP_ON_RESTORE.has(line.name);
            if (skipping) return;
            await conn.query(`DROP TABLE IF EXISTS ${q(line.name)}`);
            await conn.query(line.create);
            columns = line.columns;
            result.tables++;
            return;
          case 'rows': {
            if (skipping || !line.rows.length) return;
            const one = `(${columns.map(() => '?').join(', ')})`;
            const params = line.rows.flatMap((r) => r.map((c) => (c && typeof c === 'object' ? Buffer.from(c.b, 'base64') : c)));
            await conn.query(`INSERT INTO ${q(line.table)} (${columns.map(q).join(', ')}) VALUES ${line.rows.map(() => one).join(', ')}`, params);
            result.rows += line.rows.length;
            return;
          }
          case 'file': {
            const full = this.storage.resolve(line.key); // rejects anything but store-generated keys
            const same = await stat(full).then((st) => st.size === line.size).catch(() => false) && (await fileSha256(full)) === line.sha256;
            if (same) {
              result.filesUnchanged++;
              file$ = { ...line, tmp: '', out: null as never, hash: null as never, skip: true };
              return;
            }
            await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
            const tmp = `${full}.restore-${randomBytes(4).toString('hex')}`;
            file$ = { ...line, tmp, out: createWriteStream(tmp, { mode: 0o600, flags: 'wx' }), hash: createHash('sha256'), skip: false };
            return;
          }
          case 'chunk': {
            const f = file$;
            if (!f || f.skip) return;
            const b = Buffer.from(line.data, 'base64');
            f.hash.update(b);
            if (!f.out.write(b)) await new Promise((r) => f.out.once('drain', r));
            return;
          }
          default:
        }
      });
      await closeFile();
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
      await conn.query('SET UNIQUE_CHECKS = 1');
      // Backup history is kept as it is; people who no longer exist after the restore are cleared.
      await conn.query('UPDATE backup_history b LEFT JOIN users u ON u.id = b.triggered_by SET b.triggered_by = NULL WHERE b.triggered_by IS NOT NULL AND u.id IS NULL');
    } catch (err) {
      const f = file$ as { tmp: string; skip: boolean } | null;
      if (f && !f.skip) await rm(f.tmp, { force: true }).catch(() => {});
      this.logger.error({ source: 'backup', err, safetyBackupId }, 'Restore failed');
      throw new Error(`Restore failed part-way: ${message(err)}. ${safetyBackupId ? `Restore the safety backup (#${safetyBackupId}) to return to the data from before.` : ''}`.trim());
    } finally {
      await conn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
      conn.release();
    }
    const userId = opts.userId ?? null;
    await writeAudit(this.pool, {
      actorUserId: userId && (await this.userExists(userId)) ? userId : null, action: 'backup.restored', entityType: 'backup',
      entityId: typeof ref === 'number' ? ref : null, details: { file: fileName, createdAt: check.header!.createdAt, ...result },
    });
    this.logger.warn({ source: 'backup', file: fileName, ...result }, 'Database restored from backup');
    return result;
  }

  private async userExists(id: number): Promise<boolean> {
    const [r] = await this.pool.query<RowDataPacket[]>('SELECT 1 FROM users WHERE id = ?', [id]);
    return r.length > 0;
  }
}

