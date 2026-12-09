import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { Env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestContext } from './middleware/request-context.js';
import { healthRouter } from './routes/health.js';

export interface AppDeps {
  env: Pick<Env, 'CORS_ORIGINS' | 'TRUST_PROXY_HOPS' | 'NODE_ENV'>;
  pool: Pool;
  logger: Logger;
  version: string;
}

export function createApp({ env, pool, logger, version }: AppDeps): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  app.use(requestContext(logger));
  app.use(
    helmet({
      // API only serves JSON; a strict CSP is the safe default.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  const allowed = env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  app.use(
    cors({
      // Requests without an Origin (Electron main process, curl, server-to-server) are allowed;
      // browser origins must be on the allow-list. Auth is enforced per endpoint regardless.
      origin: (origin, cb) => cb(null, !origin || allowed.includes(origin)),
      credentials: false,
      maxAge: 600,
    }),
  );

  app.use(express.json({ limit: '1mb' }));

  app.use('/api/health', healthRouter(pool, version));

  // Feature routers (auth, users, tickets, ...) are mounted here in later phases. Each one
  // applies authenticate + requirePermission explicitly; nothing is reachable by default.

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
