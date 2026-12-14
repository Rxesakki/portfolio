import { Router } from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pingDatabase } from '../db/pool.js';

/**
 * Public liveness/readiness probes used by Docker, Nginx and the desktop client's
 * connection monitor. They expose no configuration or credentials. The detailed
 * System Health page (Module 21) is a separate, permission-protected endpoint.
 */
export function healthRouter(pool: Pool, version: string): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get('/ready', async (_req, res) => {
    const db = await pingDatabase(pool);
    let schemaVersion: number | null = null;
    if (db.ok) {
      try {
        const [rows] = await pool.query<RowDataPacket[]>('SELECT MAX(version) AS v FROM schema_migrations');
        schemaVersion = rows[0]?.v == null ? null : Number(rows[0].v);
      } catch {
        schemaVersion = null;
      }
    }
    const ready = db.ok && schemaVersion !== null;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      version,
      database: { ok: db.ok, latencyMs: db.latencyMs },
      schemaVersion,
      serverTime: new Date().toISOString(),
    });
  });

  return router;
}
