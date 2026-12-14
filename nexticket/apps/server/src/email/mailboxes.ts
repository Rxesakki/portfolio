import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { conflict, notFound } from '../lib/errors.js';
import type { SecretBox } from '../security/secret-box.js';
import type { GraphCredentials } from './graph-client.js';

type Db = Pool | PoolConnection;

export const CLIENT_SECRET_PURPOSE = 'mailbox.client_secret';

export interface MailboxRow extends RowDataPacket {
  id: number;
  display_name: string;
  email_address: string;
  provider: 'GRAPH' | 'OUTLOOK_COM';
  auth_type: 'APP_ONLY' | 'DELEGATED';
  tenant_id: string | null;
  client_id: string | null;
  client_secret_enc: Buffer | null;
  folder_id: string | null;
  folder_name: string;
  only_unread: number;
  sync_enabled: number;
  sync_interval_seconds: number;
  sync_lookback_days: number;
  delta_token: string | null;
  is_report_sender: number;
  health_status: 'HEALTHY' | 'WARNING' | 'FAILED' | 'UNKNOWN';
  consecutive_failures: number;
  last_sync_started_at: Date | null;
  last_sync_finished_at: Date | null;
  last_successful_sync_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function loadMailbox(db: Db, id: number, forUpdate = false): Promise<MailboxRow> {
  const [rows] = await db.query<MailboxRow[]>(`SELECT * FROM mailboxes WHERE id = ?${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
  if (!rows[0]) throw notFound('Mailbox not found');
  return rows[0];
}

/** Decrypted Graph credentials. The secret never leaves the server process. */
export function credentialsOf(m: MailboxRow, secrets: SecretBox): GraphCredentials {
  if (m.provider !== 'GRAPH' || !m.tenant_id || !m.client_id || !m.client_secret_enc) {
    throw conflict('This mailbox has no Microsoft 365 credentials configured');
  }
  let clientSecret: string;
  try {
    clientSecret = secrets.decrypt(Buffer.from(m.client_secret_enc), CLIENT_SECRET_PURPOSE);
  } catch {
    throw conflict('The stored client secret cannot be decrypted (was NEXTICKET_ENCRYPTION_KEY changed?). Enter the secret again.');
  }
  return { tenantId: m.tenant_id, clientId: m.client_id, clientSecret };
}

export interface MailboxHealthView {
  status: MailboxRow['health_status'];
  consecutiveFailures: number;
  lastSyncStartedAt: Date | null;
  lastSyncFinishedAt: Date | null;
  lastSuccessfulSyncAt: Date | null;
  lastError: string | null;
}

export function healthView(m: MailboxRow): MailboxHealthView {
  return {
    status: m.health_status,
    consecutiveFailures: Number(m.consecutive_failures),
    lastSyncStartedAt: m.last_sync_started_at,
    lastSyncFinishedAt: m.last_sync_finished_at,
    lastSuccessfulSyncAt: m.last_successful_sync_at,
    lastError: m.last_error,
  };
}

/** Administrator view. Secrets are reported only as present/absent. */
export function mailboxView(m: MailboxRow) {
  return {
    id: Number(m.id),
    displayName: m.display_name,
    emailAddress: m.email_address,
    provider: m.provider,
    authType: m.auth_type,
    tenantId: m.tenant_id,
    clientId: m.client_id,
    hasClientSecret: !!m.client_secret_enc,
    folder: { id: m.folder_id, name: m.folder_name },
    onlyUnread: !!m.only_unread,
    syncEnabled: !!m.sync_enabled,
    syncIntervalSeconds: Number(m.sync_interval_seconds),
    syncLookbackDays: Number(m.sync_lookback_days),
    isReportSender: !!m.is_report_sender,
    health: healthView(m),
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  };
}

/** All configured mailbox addresses (lower-case), used to drop mail NexTicket sent itself. */
export async function ownAddresses(db: Db): Promise<Set<string>> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT email_address FROM mailboxes');
  return new Set(rows.map((r) => String(r.email_address).toLowerCase()));
}
