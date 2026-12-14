// Shared helpers for the tools: this PC's settings (.local/dev.env) and the WSL MySQL.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LOCAL = path.join(ROOT, '.local');
export const ARTIFACTS = path.join(ROOT, 'artifacts');

/** Reads .local/dev.env into an object (and into process.env unless already set). */
export function loadLocalEnv({ required = true } = {}) {
  const file = path.join(LOCAL, 'dev.env');
  if (!existsSync(file)) {
    if (!required) return {};
    console.error('Missing .local/dev.env. Run first:  npm run setup:db   (see docs/GETTING_STARTED.md, step D)');
    process.exit(1);
  }
  const env = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  for (const [k, v] of Object.entries(env)) process.env[k] ??= v;
  return env;
}

/** Windows path -> /mnt/c/... path inside WSL. */
export function toWslPath(p) {
  const abs = path.resolve(p);
  return `/mnt/${abs[0].toLowerCase()}${abs.slice(2).replace(/\\/g, '/')}`;
}

/** True when something listens on the port, over IPv4 or IPv6 loopback (Vite uses ::1). */
export async function portOpen(port, timeoutMs = 1500) {
  return (await portOpenOn(port, '127.0.0.1', timeoutMs)) || portOpenOn(port, '::1', timeoutMs);
}

function portOpenOn(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const s = connect({ port, host });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/**
 * Makes sure the WSL MySQL is up, and keeps the distro alive while this process runs (WSL stops a
 * distro when nothing runs in it). Returns a function that releases the keep-alive.
 */
export async function ensureWslMysql(env = process.env) {
  const distro = env.WSL_DISTRO || 'Ubuntu-24.04';
  const port = Number(env.TEST_DB_PORT || 3307);
  const keepAlive = spawn('wsl.exe', ['-d', distro, '-u', 'root', '--', 'bash', '-c', 'service mysql start >/dev/null 2>&1; exec sleep infinity'], { stdio: 'ignore', windowsHide: true });
  for (let i = 0; i < 60 && !(await portOpen(port)); i++) await new Promise((r) => setTimeout(r, 1000));
  if (!(await portOpen(port))) {
    keepAlive.kill();
    console.error(`MySQL is not answering on 127.0.0.1:${port}. Check: wsl -d ${distro} -u root -- service mysql status`);
    process.exit(1);
  }
  return () => keepAlive.kill();
}

/** One shell command line from a command and its arguments (arguments with spaces are quoted). */
export const commandLine = (cmd, args) => [cmd, ...args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(' ');

/** Runs a command, streaming output to the console; resolves with exit code and text. */
export function run(cmd, args, { cwd = ROOT, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(commandLine(cmd, args), { cwd, env, shell: true });
    let out = '';
    const take = (d) => { out += d; process.stdout.write(d); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

export function runSync(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32', ...opts });
}
