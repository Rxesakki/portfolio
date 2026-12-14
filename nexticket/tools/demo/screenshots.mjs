// Screenshots of every main screen of the running demo, signed in as each role.
//   npm run demo:screenshots                 -> artifacts/demo/screenshots/
//   npm run demo:screenshots -- --docs       -> also refreshes docs/images/demo/ (used by docs/DEMO.md)
// Needs the demo running (npm run demo) and the Windows app's dependencies (cd apps/desktop; npm install).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, LOCAL, ROOT, portOpen } from '../lib/local-env.mjs';

if (!(await portOpen(5173))) {
  console.error('The demo is not running. Start it first: npm run demo');
  process.exit(1);
}
const electron = path.join(ROOT, 'apps', 'desktop', 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
if (!existsSync(electron)) {
  console.error('Electron is not installed. Run: cd apps/desktop; npm install');
  process.exit(1);
}
const state = JSON.parse(readFileSync(path.join(LOCAL, 'demo', 'state.json'), 'utf8'));
const out = path.join(ARTIFACTS, 'demo', 'screenshots');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

console.log('Capturing screens...');
const r = spawnSync(`"${electron}" "${path.join(ROOT, 'tools', 'demo', 'capture.cjs')}"`, {
  shell: true,
  stdio: 'inherit',
  env: { ...process.env, DEMO_SHOTS_DIR: out, DEMO_PASSWORD: state.password },
});
if (r.status !== 0) process.exit(1);
console.log(`\nSaved in ${path.relative(ROOT, out)}`);

if (process.argv.includes('--docs')) {
  const docs = path.join(ROOT, 'docs', 'images', 'demo');
  rmSync(docs, { recursive: true, force: true });
  cpSync(out, docs, { recursive: true });
  console.log(`Copied to ${path.relative(ROOT, docs)} (used by docs/DEMO.md)`);
}
