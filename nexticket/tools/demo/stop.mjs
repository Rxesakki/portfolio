// Stops a demo left running (for example after its window was closed): frees the demo ports
// 4000 (API), 5173 (web app) and 4912 (simulated Microsoft 365). Only Node.js processes are
// stopped, so nothing else that happens to use those ports is touched.
//   npm run demo:stop
import { execFileSync } from 'node:child_process';

const PORTS = { 4000: 'API', 5173: 'web app', 4912: 'simulated Microsoft 365' };
const netstat = execFileSync('netstat', ['-ano'], { encoding: 'utf8' });
let stopped = 0;
for (const [port, what] of Object.entries(PORTS)) {
  const pids = new Set(
    netstat.split(/\r?\n/).filter((l) => l.includes('LISTENING') && new RegExp(`:${port}\\s`).test(l)).map((l) => l.trim().split(/\s+/).pop()),
  );
  if (!pids.size) {
    console.log(`  ${what} (port ${port}): not running`);
    continue;
  }
  for (const pid of pids) {
    const listed = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).trim();
    if (!listed.startsWith('"')) {
      console.log(`  ${what} (port ${port}): already stopped`);
      continue;
    }
    const name = listed.split(',')[0]?.replace(/"/g, '');
    if (!/^node(\.exe)?$/i.test(name ?? '')) {
      console.log(`  ${what} (port ${port}): used by ${name}, not a NexTicket demo process; left alone`);
      continue;
    }
    execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    console.log(`  ${what} (port ${port}): stopped`);
    stopped++;
  }
}
console.log(stopped ? 'Demo stopped.' : 'Nothing to stop.');
