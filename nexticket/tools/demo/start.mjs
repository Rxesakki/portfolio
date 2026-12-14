// NexTicket demo on this PC: npm run demo        (keeps the demo data between runs)
//                            npm run demo -- --reset   (starts again from fresh sample data)
//
// Starts: simulated Microsoft 365 (sample emails), the API with all background workers, and the
// web app at http://localhost:5173. Uses its own database (nexticket_test_demo) on the
// development MySQL in WSL, and keeps its files in .local/demo. Press Ctrl+C to stop everything.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ARTIFACTS, LOCAL, ROOT, commandLine, ensureWslMysql, loadLocalEnv, portOpen } from '../lib/local-env.mjs';
import { apiClient, DEMO_USERS, seed } from './seed.mjs';

const env = loadLocalEnv();
const reset = process.argv.includes('--reset');
const STATE_DIR = path.join(LOCAL, 'demo');
const LOGS = path.join(ARTIFACTS, 'demo', 'logs');
const DB_NAME = 'nexticket_test_demo';
const API = 'http://127.0.0.1:4000/api';
const WEB = 'http://localhost:5173';
const log = (m) => console.log(`  ${m}`);
const children = [];
let releaseMysql = null;
let stopping = false;

mkdirSync(STATE_DIR, { recursive: true });
mkdirSync(LOGS, { recursive: true });
const mysql = createRequire(path.join(ROOT, 'apps', 'server', 'package.json'))('mysql2/promise');
const dbOptions = (database) => ({
  host: env.TEST_DB_HOST, port: Number(env.TEST_DB_PORT), user: env.TEST_DB_USER, password: env.TEST_DB_PASSWORD, database,
  ssl: { ca: readFileSync(env.TEST_DB_SSL_CA, 'utf8'), rejectUnauthorized: true, checkServerIdentity: () => undefined },
});

function stopAll(code = 0) {
  stopping = true;
  for (const c of children.reverse()) {
    if (c.exitCode === null) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
  }
  releaseMysql?.();
  process.exit(code);
}
process.on('SIGINT', () => { console.log('\nStopping the demo...'); stopAll(0); });

function start(name, cmd, args, opts) {
  const out = createWriteStream(path.join(LOGS, `${name}.log`), { flags: 'a' });
  const c = spawn(commandLine(cmd, args), { ...opts, shell: true, windowsHide: true });
  c.stdout.pipe(out);
  c.stderr.pipe(out);
  c.on('exit', (code) => { if (!stopping) { console.error(`\n${name} stopped unexpectedly (exit ${code}); see artifacts/demo/logs/${name}.log`); stopAll(1); } });
  children.push(c);
  return c;
}
process.on('exit', () => { stopping = true; });

async function waitFor(check, what, seconds = 90) {
  for (let i = 0; i < seconds; i++) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error(`Timed out waiting for ${what}. Logs: artifacts/demo/logs/`);
  stopAll(1);
}

console.log('\nNexTicket demo\n');
for (const [port, what] of [[4000, 'API'], [5173, 'web app'], [4912, 'simulated Microsoft 365']]) {
  if (await portOpen(port)) {
    console.error(`Port ${port} (${what}) is already in use. Is the demo already running? Stop it first: Ctrl+C in its window, or npm run demo:stop.`);
    process.exit(1);
  }
}

log('Starting MySQL (WSL)...');
releaseMysql = await ensureWslMysql(env);

// Demo secrets and the shared demo password: generated once, kept in .local/demo/state.json.
const stateFile = path.join(STATE_DIR, 'state.json');
if (reset) {
  log('Resetting the demo (fresh database and files)...');
  for (const d of ['storage', 'backups']) rmSync(path.join(STATE_DIR, d), { recursive: true, force: true });
}
const state = existsSync(stateFile) && !reset
  ? JSON.parse(readFileSync(stateFile, 'utf8'))
  : {
      encryptionKey: randomBytes(32).toString('base64'),
      jwtSecret: randomBytes(48).toString('base64url'),
      setupToken: randomBytes(24).toString('hex'),
      password: `Demo-${randomBytes(3).toString('hex')}-Desk2026`,
    };
writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });

const root = await mysql.createConnection(dbOptions());
if (reset) await root.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
const [[exists]] = await root.query('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [DB_NAME]);
const fresh = Number(exists.n) === 0;
if (fresh) await root.query(`CREATE DATABASE \`${DB_NAME}\``);
await root.end();

// Always build, so the demo runs exactly the current source (takes a few seconds).
log('Building the server from the current source...');
for (const args of [['run', 'build:shared'], ['run', 'build', '-w', '@nexticket/server']]) {
  const b = spawnSync(commandLine('npm', args), { cwd: ROOT, shell: true, encoding: 'utf8' });
  if (b.status !== 0) {
    console.error(b.stdout, b.stderr);
    stopAll(1);
  }
}

log('Starting the simulated Microsoft 365 mailbox...');
rmSync(path.join(STATE_DIR, 'm365.json'), { force: true });
start('m365', 'npx', ['tsx', path.join(ROOT, 'tools', 'demo', 'm365.mts')], {
  cwd: path.join(ROOT, 'apps', 'server'),
  env: { ...process.env, DEMO_STATE_DIR: STATE_DIR, DEMO_M365_SEED: fresh ? '1' : '0' },
});
await waitFor(async () => existsSync(path.join(STATE_DIR, 'm365.json')), 'the simulated mailbox');
const m365 = JSON.parse(readFileSync(path.join(STATE_DIR, 'm365.json'), 'utf8'));

const apiEnv = {
  ...process.env,
  NODE_ENV: 'test', LOG_LEVEL: 'info', HOST: '127.0.0.1', PORT: '4000', WORKERS_ENABLED: 'true', TRUST_PROXY_HOPS: '1',
  LOGIN_RATE_LIMIT_PER_MINUTE: '60',
  DB_HOST: env.TEST_DB_HOST, DB_PORT: env.TEST_DB_PORT, DB_USER: env.TEST_DB_USER, DB_PASSWORD: env.TEST_DB_PASSWORD, DB_NAME,
  DB_SSL: 'true', DB_SSL_CA: env.TEST_DB_SSL_CA, DB_SSL_VERIFY_HOSTNAME: 'false',
  NEXTICKET_ENCRYPTION_KEY: state.encryptionKey, JWT_ACCESS_SECRET: state.jwtSecret, NEXTICKET_SETUP_TOKEN: state.setupToken,
  STORAGE_DIR: path.join(STATE_DIR, 'storage'), BACKUP_DIR: path.join(STATE_DIR, 'backups'),
  GRAPH_API_URL: `${m365.url}/v1.0`, GRAPH_LOGIN_URL: m365.url, APP_PUBLIC_URL: WEB,
};
for (const k of Object.keys(apiEnv)) if (k.startsWith('TEST_DB_')) delete apiEnv[k];

log('Updating the database (migrations)...');
const mig = spawnSync('node', [path.join('dist', 'cli', 'migrate.js'), 'up'], { cwd: path.join(ROOT, 'apps', 'server'), env: apiEnv, encoding: 'utf8' });
if (mig.status !== 0) { console.error(mig.stdout, mig.stderr); stopAll(1); }

log('Starting the API and background workers...');
start('api', 'node', [path.join('dist', 'index.js')], { cwd: path.join(ROOT, 'apps', 'server'), env: apiEnv });
await waitFor(async () => (await fetch(`${API}/health/ready`)).ok, 'the API');

const api = apiClient(API);
if (fresh) {
  const db = await mysql.createConnection(dbOptions(DB_NAME));
  await seed({ api, state, m365, sql: (q, p) => db.query(q, p), log });
  await db.end();
} else {
  // The simulated mailbox has a new secret each start: point the mailbox at it.
  const admin = await api.login('admin', state.password);
  const boxes = await api.call('GET', '/mailboxes', admin);
  for (const b of boxes.items ?? boxes) await api.call('PATCH', `/mailboxes/${b.id}`, admin, { clientSecret: m365.secret });
}

log('Starting the web app...');
start('web', 'npm', ['run', 'dev', '-w', '@nexticket/web'], { cwd: ROOT, env: process.env });
await waitFor(async () => (await fetch(`${WEB}/api/health/live`)).ok, 'the web app');

const line = '─'.repeat(64);
console.log(`
${line}
 NexTicket demo is running.   Open  ${WEB}

 Sign in (sample accounts, password for all: ${state.password})
   admin    Super Admin   (everything, incl. Reports and System)
${DEMO_USERS.map((u) => `   ${u.username.padEnd(8)} ${u.role === 'IT_ENGINEER' ? 'IT Engineer ' : 'Normal user '}  ${u.fullName}${u.department ? `, ${u.department}` : ''}`).join('\n')}

 Send a new email to the helpdesk:   npm run demo:email
 Emails NexTicket sent:              ${m365.control}/sent
 Logs:                               artifacts/demo/logs/
 Stop:                               Ctrl+C in this window
${line}
`);
