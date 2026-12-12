import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { TokenService } from './auth/tokens.js';
import type { Env } from './config/env.js';
import type { GraphClient } from './email/graph-client.js';
import type { SecretBox } from './security/secret-box.js';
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
    | 'GRAPH_API_URL'
    | 'GRAPH_LOGIN_URL'
  >;
  pool: Pool;
  logger: Logger;
  tokens: TokenService;
  settings: SettingsService;
  /** Encrypts mailbox secrets at rest (AES-256-GCM, NEXTICKET_ENCRYPTION_KEY). */
  secrets: SecretBox;
  /** Microsoft Graph client (token cache shared across requests and the sync worker). */
  graph: GraphClient;
  version: string;
}
