import 'dotenv/config';
import { createServer } from 'node:http';
import { buildContext, createApp } from './app.js';
import { ConfigError, loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
import { SyncScheduler } from './email/scheduler.js';
import { HistoryNotifier } from './notifications/from-history.js';
import { IntervalWorker } from './workers/runner.js';
import { createLogger } from './lib/logger.js';

const VERSION = process.env.npm_package_version ?? '1.0.0';

async function main(): Promise<void> {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }

  const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV === 'development');
  const pool = createPool(env);
  const appCtx = buildContext(env, pool, logger, VERSION);
  const { app, emailSync } = createApp(appCtx);
  const server = createServer(app);
  // Background workers run in one process per deployment (or every process: jobs take DB lease locks).
  const scheduler = env.WORKERS_ENABLED ? new SyncScheduler(pool, emailSync, logger) : null;
  const ctx = appCtx;
  const workers = env.WORKERS_ENABLED
    ? [
        new IntervalWorker(pool, logger, 'sla', 60_000, () => ctx.sla.refresh()),
        new IntervalWorker(pool, logger, 'notifications', 10_000, () => new HistoryNotifier(pool, logger).run()),
        // Monthly reports: long lease, since building a large month can take a while.
        new IntervalWorker(pool, logger, 'reports', 60_000, () => ctx.reports.tick(), 900),
      ]
    : [];

  server.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT, version: VERSION }, 'NexTicket API listening');
    scheduler?.start();
    for (const w of workers) w.start();
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    const force = setTimeout(() => {
      logger.error('Forced exit after shutdown timeout');
      process.exit(1);
    }, 15_000);
    force.unref();
    server.close(async () => {
      await scheduler?.stop().catch((err) => logger.error({ err }, 'Error stopping workers'));
      await Promise.all(workers.map((w) => w.stop()));
      await emailSync.drain();
      await pool.end().catch(() => {});
      logger.info('Shutdown complete');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'Unhandled promise rejection'));
}

void main();
