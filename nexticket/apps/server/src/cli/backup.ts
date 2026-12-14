import 'dotenv/config';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import { BackupService } from '../backup/service.js';
import { ConfigError, loadEnv } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { SettingsService } from '../services/settings.js';
import { AttachmentStore } from '../storage/attachment-store.js';

/**
 * Backup command line (Module 20), run on the server:
 *
 *   backup list
 *   backup create [--no-attachments]
 *   backup verify <id | file>
 *   backup restore <id | file> --confirm <database name> [--skip-safety-backup] [--force]
 *
 * Restore replaces all data. Stop the NexTicket service first; the command refuses while
 * background workers are active (unless --force), requires the database name as
 * confirmation, verifies the backup, and takes a safety backup before changing anything.
 */

const USAGE = `Usage:
  backup list
  backup create [--no-attachments]
  backup verify <id | file>
  backup restore <id | file> --confirm <database name> [--skip-safety-backup] [--force]`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const ref = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : v);

async function main(): Promise<void> {
  const [cmd, target] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(USAGE);
    return;
  }
  const env = loadEnv();
  const pool = createPool(env, { connectionLimit: 3 });
  // Problems are reported in the command's own output.
  const logger = pino({ level: 'silent' });
  const service = new BackupService(pool, new SettingsService(pool), new AttachmentStore(env.STORAGE_DIR), path.resolve(env.BACKUP_DIR), env.NEXTICKET_ENCRYPTION_KEY, logger, process.env.npm_package_version ?? '1.0.0');
  try {
    if (cmd === 'list') {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT id, backup_type, status, verification_status, started_at, size_bytes, file_name, deleted_at FROM backup_history ORDER BY id DESC LIMIT 50',
      );
      for (const r of rows) {
        const n = Number(r.size_bytes ?? 0);
        const size = r.size_bytes == null ? '' : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
        console.log(`#${r.id}\t${new Date(r.started_at).toISOString()}\t${r.backup_type}\t${r.status}/${r.verification_status}${r.deleted_at ? '/REMOVED' : ''}\t${size}\t${r.file_name ?? ''}`);
      }
      return;
    }
    if (cmd === 'create') {
      const id = await service.create({ type: 'MANUAL', userId: null, includeAttachments: process.argv.includes('--no-attachments') ? false : undefined });
      const [r] = await pool.query<RowDataPacket[]>('SELECT status, verification_status, file_name, error_message FROM backup_history WHERE id = ?', [id]);
      console.log(r[0]?.status === 'SUCCESS' ? `Backup #${id} written: ${r[0].file_name} (${r[0].verification_status})` : `Backup #${id} failed: ${r[0]?.error_message}`);
      if (r[0]?.status !== 'SUCCESS') process.exitCode = 1;
      return;
    }
    if (cmd === 'verify') {
      if (!target) throw new Error(USAGE);
      const result = await service.verify(ref(target)!);
      console.log(result.valid ? 'Backup is valid.' : `Backup is NOT valid:\n  ${result.problems.join('\n  ')}`);
      if (result.contents) console.log(`Tables: ${Object.keys(result.contents.tables).length}, rows: ${Object.values(result.contents.tables).reduce((a, b) => a + b, 0)}, files: ${result.contents.files}`);
      if (!result.valid) process.exitCode = 2;
      return;
    }
    if (cmd === 'restore') {
      if (!target) throw new Error(USAGE);
      const [db] = await pool.query<RowDataPacket[]>('SELECT DATABASE() AS db');
      const database = String(db[0]!.db);
      const [active] = await pool.query<RowDataPacket[]>(
        'SELECT worker_name FROM worker_heartbeats WHERE owner_id IS NOT NULL AND last_finished_at > UTC_TIMESTAMP(3) - INTERVAL 2 MINUTE',
      );
      if (active.length && !process.argv.includes('--force')) {
        throw new Error(`NexTicket is still running (${active.map((a) => a.worker_name).join(', ')} active in the last 2 minutes). Stop the service, then run the restore again.`);
      }
      let confirm = arg('--confirm');
      if (!confirm && process.stdin.isTTY) {
        console.log(`This REPLACES all tickets, users, settings and history in database "${database}" with the backup's contents.`);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        confirm = (await rl.question(`Type the database name (${database}) to continue: `)).trim();
        rl.close();
      }
      if (confirm !== database) throw new Error(`Not confirmed. Pass --confirm ${database} to restore into this database.`);
      const result = await service.restore(ref(target)!, {
        confirmDatabase: confirm,
        safetyBackup: !process.argv.includes('--skip-safety-backup'),
        log: (m) => console.log(m),
      });
      console.log(`Restored ${result.tables} tables (${result.rows} rows), ${result.filesWritten} files written, ${result.filesUnchanged} already present.`);
      if (result.safetyBackupId) console.log(`The data from before the restore is in backup #${result.safetyBackupId}.`);
      console.log('Start the NexTicket service again.');
      return;
    }
    throw new Error(`Unknown command "${cmd}".\n${USAGE}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
