import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadEnv } from '../config/env.js';
import { migrateUp, migrationStatus } from '../db/migrator.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'status';
  const env = loadEnv();

  if (cmd === 'up') {
    const result = await migrateUp(env, MIGRATIONS_DIR, (m) => console.log(m));
    console.log(result.applied.length ? `Applied ${result.applied.length} migration(s).` : 'Database is up to date.');
    return;
  }
  if (cmd === 'status') {
    const s = await migrationStatus(env, MIGRATIONS_DIR);
    for (const a of s.applied) console.log(`  applied  ${String(a.version).padStart(3, '0')}_${a.name}`);
    for (const p of s.pending) console.log(`  pending  ${p.filename}`);
    for (const m of s.checksumMismatches) console.log(`  MODIFIED ${m.filename} (checksum differs from applied)`);
    if (s.checksumMismatches.length) process.exitCode = 2;
    return;
  }
  console.error(`Unknown command "${cmd}". Use: up | status`);
  process.exitCode = 64;
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
