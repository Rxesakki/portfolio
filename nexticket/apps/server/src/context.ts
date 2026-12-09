import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { TokenService } from './auth/tokens.js';
import type { Env } from './config/env.js';
import type { SettingsService } from './services/settings.js';

/** Everything a router or service needs, created once at startup and passed down explicitly. */
export interface AppContext {
  env: Pick<
    Env,
    | 'NODE_ENV'
    | 'CORS_ORIGINS'
    | 'TRUST_PROXY_HOPS'
    | 'REFRESH_TOKEN_TTL_DAYS'
    | 'NEXTICKET_SETUP_TOKEN'
    | 'LOGIN_RATE_LIMIT_PER_MINUTE'
  >;
  pool: Pool;
  logger: Logger;
  tokens: TokenService;
  settings: SettingsService;
  version: string;
}
