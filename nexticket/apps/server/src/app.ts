import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import { SessionService } from './auth/sessions.js';
import { TokenService } from './auth/tokens.js';
import type { Env } from './config/env.js';
import type { AppContext } from './context.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestContext } from './middleware/request-context.js';
import { registerDepartmentRoutes, registerLogRoutes, registerRoleRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { healthRouter } from './routes/health.js';
import { GraphClient } from './email/graph-client.js';
import { EmailProcessor } from './email/processor.js';
import { EmailSyncService } from './email/sync.js';
import { AttachmentStore } from './storage/attachment-store.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { registerCatalogRoutes } from './routes/catalog.js';
import { registerEmailFilterRoutes, registerEmailSyncRoutes, registerMailboxRoutes } from './routes/email.js';
import { SecretBox } from './security/secret-box.js';
import { SlaService } from './sla/service.js';
import { ReportService } from './reports/service.js';
import { BackupService } from './backup/service.js';
import { ClamdScanner } from './storage/malware-scanner.js';
import { collectHealth } from './system/health.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerAnalyticsExport, registerReportRoutes } from './routes/reports.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerNotificationRoutes, registerSlaRoutes } from './routes/sla-and-notifications.js';
import { registerTicketMailRoutes } from './routes/ticket-mail.js';
import { registerTicketRoutes } from './routes/tickets.js';
import { registerUserRoutes } from './routes/users.js';
import { SecureRouter, type RouteRecord } from './security/access.js';
import { SettingsService } from './services/settings.js';

/** SQL migrations (src/.. and dist/.. are both the server package folder). */
export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export type ContextEnv = AppContext['env'] & Pick<Env, 'JWT_ACCESS_SECRET' | 'ACCESS_TOKEN_TTL_SECONDS' | 'NEXTICKET_ENCRYPTION_KEY'> & Partial<Pick<Env, 'CLAMAV_HOST' | 'CLAMAV_PORT'>>;

export function buildContext(
  env: ContextEnv,
  pool: Pool,
  logger: Logger,
  version: string,
  overrides: { graph?: GraphClient } = {},
): AppContext {
  const settings = new SettingsService(pool);
  const secrets = new SecretBox(env.NEXTICKET_ENCRYPTION_KEY);
  const graph = overrides.graph ?? new GraphClient({ apiUrl: env.GRAPH_API_URL, loginUrl: env.GRAPH_LOGIN_URL });
  const storage = new AttachmentStore(env.STORAGE_DIR);
  const scanner = env.CLAMAV_HOST ? new ClamdScanner(env.CLAMAV_HOST, env.CLAMAV_PORT ?? 3310) : null;
  const backups = new BackupService(pool, settings, storage, path.resolve(env.BACKUP_DIR), env.NEXTICKET_ENCRYPTION_KEY, logger, version);
  const health = () =>
    collectHealth({
      pool, version, migrationsDir: MIGRATIONS_DIR, storageDir: env.STORAGE_DIR, backupDir: env.BACKUP_DIR,
      backupSettings: () => backups.getSettings(),
      scanner,
    });
  return {
    env,
    pool,
    logger,
    version,
    tokens: new TokenService(env.JWT_ACCESS_SECRET, env.ACCESS_TOKEN_TTL_SECONDS),
    settings,
    sla: new SlaService(pool, settings, logger),
    reports: new ReportService(pool, graph, secrets, storage, logger),
    backups,
    health,
    scanner,
    secrets,
    graph,
    storage,
  };
}

export interface BuiltApp {
  app: Express;
  /** Every API route with its declared access rule (used by tests and docs). */
  routes: RouteRecord[];
  sessions: SessionService;
  /** Mailbox sync engine; the scheduler that drives it is started by index.ts when workers are enabled. */
  emailSync: EmailSyncService;
}

export function createApp(ctx: AppContext): BuiltApp {
  const { env, pool, logger, version } = ctx;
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
  // Responses carry personal data and tokens; never let proxies or the client cache them.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use('/api/health', healthRouter(pool, version));

  const sessions = new SessionService(pool, env.REFRESH_TOKEN_TTL_DAYS, env.SESSION_MAX_AGE_DAYS);
  const processor = new EmailProcessor(pool, ctx.graph, ctx.storage, ctx.settings, logger);
  const emailSync = new EmailSyncService(pool, ctx.graph, ctx.secrets, logger, processor);
  const mount = (path: string, register: (r: SecureRouter) => void): SecureRouter => {
    const r = new SecureRouter(ctx, sessions, `/api${path}`);
    register(r);
    app.use(`/api${path}`, r.router);
    return r;
  };

  // Every feature router is a SecureRouter: each route declares its access rule.
  const routers = [
    mount('/setup', (r) => registerSetupRoutes(r, ctx)),
    mount('/auth', (r) => registerAuthRoutes(r, ctx, sessions)),
    mount('/users', (r) => registerUserRoutes(r, ctx, sessions)),
    mount('/roles', (r) => registerRoleRoutes(r, ctx)),
    mount('/departments', (r) => registerDepartmentRoutes(r, ctx)),
    mount('/tickets', (r) => {
      registerTicketRoutes(r, ctx);
      registerTicketMailRoutes(r, ctx);
    }),
    mount('/catalog', (r) => registerCatalogRoutes(r, ctx)),
    mount('/mailboxes', (r) => registerMailboxRoutes(r, ctx, emailSync)),
    mount('/email-sync', (r) => registerEmailSyncRoutes(r, ctx)),
    mount('/email-filters', (r) => registerEmailFilterRoutes(r, ctx)),
    mount('/notifications', (r) => registerNotificationRoutes(r, ctx)),
    mount('/sla', (r) => registerSlaRoutes(r, ctx)),
    mount('/reports', (r) => registerReportRoutes(r, ctx)),
    mount('/system', (r) => registerSystemRoutes(r, ctx)),
  ];
  const dash = new SecureRouter(ctx, sessions, '/api/dashboard');
  const an = new SecureRouter(ctx, sessions, '/api/analytics');
  registerAnalyticsExport(an, ctx); // before GET / so /export isn't shadowed
  registerAnalyticsRoutes(dash, an, ctx);
  app.use('/api/dashboard', dash.router);
  app.use('/api/analytics', an.router);
  routers.push(dash, an);
  const loginHistory = new SecureRouter(ctx, sessions, '/api/login-history');
  const audit = new SecureRouter(ctx, sessions, '/api/audit-logs');
  registerLogRoutes(loginHistory, audit, ctx);
  app.use('/api/login-history', loginHistory.router);
  app.use('/api/audit-logs', audit.router);
  routers.push(loginHistory, audit);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return { app, routes: routers.flatMap((r) => r.routes), sessions, emailSync };
}
