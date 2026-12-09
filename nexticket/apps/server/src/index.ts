import 'dotenv/config';
import { createServer } from 'node:http';
import { buildContext, createApp } from './app.js';
import { ConfigError, loadEnv } from './config/env.js';
import { createPool } from './db/pool.js';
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
  const { app } = createApp(buildContext(env, pool, logger, VERSION));
  const server = createServer(app);

  server.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT, version: VERSION }, 'NexTicket API listening');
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
