// Runs every automated test (server, web app, Windows app) and saves the results.
//   npm run test:all
// Results: artifacts/test-results/<date-time>/ (one log per suite + summary.md) and a copy of the
// latest summary at artifacts/test-results/LATEST.md.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, ROOT, ensureWslMysql, loadLocalEnv, run } from './lib/local-env.mjs';

loadLocalEnv();
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
const dir = path.join(ARTIFACTS, 'test-results', stamp);
mkdirSync(dir, { recursive: true });

const release = await ensureWslMysql();
const suites = [
  { name: 'Shared package build', cwd: ROOT, cmd: 'npm', args: ['run', 'build:shared'] },
  { name: 'Server (API, workers, database)', cwd: path.join(ROOT, 'apps', 'server'), cmd: 'npx', args: ['vitest', 'run'] },
  { name: 'Web app', cwd: path.join(ROOT, 'apps', 'web'), cmd: 'npx', args: ['vitest', 'run'] },
  { name: 'Windows app', cwd: path.join(ROOT, 'apps', 'desktop'), cmd: 'npx', args: ['vitest', 'run'] },
];
const rows = [];
try {
  for (const s of suites) {
    console.log(`\n=== ${s.name} ===`);
    const started = Date.now();
    const { code, out } = await run(s.cmd, s.args, { cwd: s.cwd });
    const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
    writeFileSync(path.join(dir, `${s.name.split(' ')[0].toLowerCase()}.log`), clean);
    const tests = /Tests\s+(.+?)\s*\(/.exec(clean.split('\n').reverse().find((l) => /^\s*Tests\s/.test(l)) ?? '')?.[1] ?? (code === 0 ? 'ok' : '');
    rows.push({ name: s.name, ok: code === 0, tests: tests.trim(), seconds: Math.round((Date.now() - started) / 1000) });
  }
} finally {
  release();
}

const allOk = rows.every((r) => r.ok);
const summary = [
  `# Test results ${stamp.replace(/-(\d\d)-(\d\d)$/, ' $1:$2')} (UTC)`,
  '',
  `**${allOk ? 'All passed' : 'FAILURES'}**`,
  '',
  '| Suite | Result | Tests | Time |',
  '|---|---|---|---|',
  ...rows.map((r) => `| ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.tests} | ${r.seconds}s |`),
  '',
  `Logs: \`artifacts/test-results/${stamp}/\``,
  '',
].join('\n');
writeFileSync(path.join(dir, 'summary.md'), summary);
copyFileSync(path.join(dir, 'summary.md'), path.join(ARTIFACTS, 'test-results', 'LATEST.md'));
console.log(`\n${summary}`);
process.exit(allOk ? 0 : 1);
