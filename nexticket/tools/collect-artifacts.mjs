// Gathers the generated deliverables into artifacts/ so they are easy to find and hand over:
//   artifacts/windows/       the Windows installer (from apps/desktop/release, after `npm run dist`)
//   artifacts/release/       nexticket-<version>-<commit>.tar.gz: the committed project, to upload to the server
//   artifacts/demo/reports/  the demo's monthly report and an analytics export (PDF + Excel),
//                            downloaded from the running demo (skipped when the demo is not running)
//   npm run artifacts
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, LOCAL, ROOT, portOpen } from './lib/local-env.mjs';

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
let problems = 0;

// 1. Windows installer
console.log('Windows app');
const release = path.join(ROOT, 'apps', 'desktop', 'release');
const windows = path.join(ARTIFACTS, 'windows');
const files = ['NexTicket-Setup.exe', 'NexTicket-Setup.exe.blockmap', 'latest.yml'];
if (files.every((f) => existsSync(path.join(release, f)))) {
  mkdirSync(windows, { recursive: true });
  for (const f of files) {
    copyFileSync(path.join(release, f), path.join(windows, f));
    console.log(`  copied ${f} (${mb(statSync(path.join(release, f)).size)})`);
  }
  const version = /^version:\s*(.+)$/m.exec(readFileSync(path.join(release, 'latest.yml'), 'utf8'))?.[1];
  if (version) console.log(`  version ${version}`);
} else {
  console.log('  not built yet. Build it with:  cd apps/desktop  then  npm install  and  npm run dist');
  problems++;
}

// 2. Demo reports
console.log('\nDemo reports');
const statePath = path.join(LOCAL, 'demo', 'state.json');
if (!existsSync(statePath) || !(await portOpen(4000))) {
  console.log('  the demo is not running; skipped. Start it with npm run demo, then run this again.');
} else {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const base = 'http://127.0.0.1:4000/api';
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: 'admin', password: state.password, clientType: 'WEB' }),
  });
  if (!login.ok) {
    console.log(`  could not sign in to the demo (${login.status}); skipped.`);
    problems++;
  } else {
    const { accessToken } = await login.json();
    const out = path.join(ARTIFACTS, 'demo', 'reports');
    mkdirSync(out, { recursive: true });
    const download = async (url) => {
      const res = await fetch(base + url, { headers: { authorization: `Bearer ${accessToken}` } });
      if (!res.ok) throw new Error(`${url} -> ${res.status}`);
      const name = /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? path.basename(url);
      const bytes = Buffer.from(await res.arrayBuffer());
      writeFileSync(path.join(out, name), bytes);
      console.log(`  saved ${name} (${(bytes.length / 1024).toFixed(0)} KB)`);
    };
    try {
      const history = await (await fetch(`${base}/reports/history?pageSize=1`, { headers: { authorization: `Bearer ${accessToken}` } })).json();
      const latest = history.items?.[0];
      if (latest) {
        await download(`/reports/history/${latest.id}/pdf`);
        await download(`/reports/history/${latest.id}/excel`);
      } else console.log('  no monthly report yet (Reports, Generate report)');
      await download('/analytics/export?format=pdf&range=last30');
      await download('/analytics/export?format=xlsx&range=last30');
    } catch (err) {
      console.log(`  download failed: ${err.message}`);
      problems++;
    }
  }
}

// 3. Server release package: the committed nexticket/ folder, ready to copy to the Ubuntu server
//    (no node_modules, .local or artifacts; only what git tracks).
console.log('\nServer release package');
const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0';
const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
const dirty = spawnSync('git', ['status', '--porcelain', '--', '.'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
const releaseDir = path.join(ARTIFACTS, 'release');
mkdirSync(releaseDir, { recursive: true });
const tarName = `nexticket-${version}-${commit}.tar.gz`;
const tar = spawnSync('git', ['archive', '--format=tar.gz', '--prefix=nexticket/', '-o', path.join(releaseDir, tarName), 'HEAD', '.'], { cwd: ROOT, encoding: 'utf8' });
if (tar.status === 0) {
  console.log(`  saved ${tarName} (${mb(statSync(path.join(releaseDir, tarName)).size)}), commit ${commit}`);
  if (dirty) console.log('  note: there are uncommitted changes; the package contains only the last commit.');
} else {
  console.log(`  git archive failed: ${tar.stderr.trim()}`);
  problems++;
}

console.log(`\nEverything generated is in ${path.relative(ROOT, ARTIFACTS) || 'artifacts'}${path.sep} (see artifacts/README.md).`);
process.exit(problems ? 1 : 0);
