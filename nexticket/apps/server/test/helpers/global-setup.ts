import { readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Removes the per-process storage and backup folders the tests created (test workers can end
 * without an exit event, so the helper's own cleanup doesn't always run). Only folders created
 * during this run are touched.
 */
export default function setup() {
  const started = Date.now() - 1000;
  return () => {
    const tmp = os.tmpdir();
    for (const name of readdirSync(tmp)) {
      if (!/^nexticket-test-(storage|backups)-\d+$/.test(name)) continue;
      const full = path.join(tmp, name);
      try {
        if (statSync(full).birthtimeMs >= started) rmSync(full, { recursive: true, force: true });
      } catch {
        // already gone
      }
    }
  };
}
