// Sets up (or repairs) the development/test MySQL in WSL and writes this PC's settings to
// .local/dev.env. Run from the nexticket folder:   node tools/dev-db/setup.mjs
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL, ROOT, loadLocalEnv, toWslPath } from '../lib/local-env.mjs';

const arg = process.argv[2];
if (arg && arg.startsWith('-')) {
  console.log(`Usage: npm run setup:db [-- <WSL distro name>]   (default Ubuntu-24.04)

Installs MySQL in WSL if needed, (re)creates the test account with a NEW random password and
writes .local/dev.env. Run it once per PC, or again to repair. Stop the demo first: running
programs keep the old password.`);
  process.exit(0);
}
const distro = arg || loadLocalEnv({ required: false }).WSL_DISTRO || 'Ubuntu-24.04';
const work = path.join(LOCAL, 'setup-tmp');
mkdirSync(work, { recursive: true });

console.log(`Setting up MySQL in WSL distro "${distro}" (asks for nothing; runs as root inside WSL)...`);
const script = toWslPath(path.join(ROOT, 'tools', 'dev-db', 'setup-wsl-mysql.sh'));
const r = spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '--', 'bash', '-c', `sed 's/\\r$//' '${script}' | bash -s -- '${toWslPath(work)}'`], {
  encoding: 'utf8',
  env: { ...process.env, MSYS_NO_PATHCONV: '1' },
});
process.stdout.write(r.stdout || '');
if (r.status !== 0 || !/setup ok/.test(r.stdout || '')) {
  process.stderr.write(r.stderr || '');
  console.error(`\nSetup failed. Is WSL installed with "${distro}"? Try: wsl --install -d ${distro}`);
  process.exit(1);
}

const password = readFileSync(path.join(work, 'test-db-password'), 'utf8').trim();
copyFileSync(path.join(work, 'mysql-ca.pem'), path.join(LOCAL, 'mysql-ca.pem'));
rmSync(work, { recursive: true, force: true });
writeFileSync(
  path.join(LOCAL, 'dev.env'),
  [
    '# This PC only (git-ignored). Development/test MySQL in WSL. Recreate with: node tools/dev-db/setup.mjs',
    'TEST_DB_HOST=127.0.0.1',
    'TEST_DB_PORT=3307',
    'TEST_DB_USER=nexticket_test',
    `TEST_DB_PASSWORD=${password}`,
    'TEST_DB_SSL=true',
    `TEST_DB_SSL_CA=${path.join(LOCAL, 'mysql-ca.pem').replace(/\\/g, '/')}`,
    `WSL_DISTRO=${distro}`,
    '',
  ].join('\n'),
  { mode: 0o600 },
);
console.log('\nDone. Settings saved to .local/dev.env (git-ignored). Next: npm run test:all');
