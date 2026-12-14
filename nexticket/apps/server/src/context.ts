import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { TokenService } from './auth/tokens.js';
import type { Env } from './config/env.js';
import type { GraphClient } from './email/graph-client.js';
import type { SecretBox } from './security/secret-box.js';
import type { BackupService } from './backup/service.js';
import type { ClamdScanner } from './storage/malware-scanner.js';
import type { ReportService } from './reports/service.js';
import type { HealthReport } from './system/health.js';
import type { SlaService } from './sla/service.js';
import type { AttachmentStore } from './storage/attachment-store.js';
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
    | 'LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE'
    | 'SESSION_MAX_AGE_DAYS'
    | 'GRAPH_API_URL'
    | 'GRAPH_LOGIN_URL'
    | 'APP_PUBLIC_URL'
    | 'STORAGE_DIR'
    | 'BACKUP_DIR'
  >;
  pool: Pool;
  logger: Logger;
  tokens: TokenService;
  settings: SettingsService;
  /** Encrypts mailbox secrets at rest (AES-256-GCM, NEXTICKET_ENCRYPTION_KEY). */
  secrets: SecretBox;
  /** Microsoft Graph client (token cache shared across requests and the sync worker). */
  graph: GraphClient;
  /** Attachment files on disk (metadata lives in ticket_attachments). */
  storage: AttachmentStore;
  /** SLA engine (Module 12). */
  sla: SlaService;
  /** Monthly reports (Modules 14-16). */
  reports: ReportService;
  /** ClamAV scanner for attachments, or null when not configured. */
  scanner: ClamdScanner | null;
  /** Backups, verification, retention and restore (Module 20). */
  backups: BackupService;
  /** System Health report (Module 21). */
  health: () => Promise<HealthReport>;
  version: string;
}
