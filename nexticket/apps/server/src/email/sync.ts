import { randomBytes } from 'node:crypto';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import { JobLock, PROCESS_OWNER_ID } from '../db/job-lock.js';
import { conflict } from '../lib/errors.js';
import type { SecretBox } from '../security/secret-box.js';
import { evaluateFilters, type FilterRule, type FilterRuleType } from './filters.js';
import { GraphError, type GraphClient, type GraphCredentials, type GraphMessage } from './graph-client.js';
import { credentialsOf, loadMailbox, ownAddresses, type MailboxRow } from './mailboxes.js';
import type { EmailProcessor } from './processor.js';

export type SyncTrigger = 'SCHEDULED' | 'MANUAL' | 'STARTUP' | 'RECONNECT';

export interface SyncCounts {
  emailsFetched: number;
  emailsFiltered: number;
  duplicatesSkipped: number;
  alreadySeen: number;
  removedIgnored: number;
  newPending: number;
  ticketsCreated: number;
  messagesAppended: number;
  errors: number;
  /** Ledger rows that failed while being recorded in this run (not retried until the next run). */
  failedIds: number[];
}

export interface SyncOutcome {
  logId: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  counts: SyncCounts;
  /** More pages were waiting when the run stopped at its page budget. */
  morePending: boolean;
  error: string | null;
}

const LOCK_TTL_SECONDS = 300;
const MAX_PAGES_PER_RUN = 20;
/** Failures in a row before a mailbox is shown as FAILED rather than WARNING. */
const FAILED_AFTER = 3;

const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.length > n ? s.slice(0, n) : s);

export function lockName(mailboxId: number): string {
  return `email-sync:${mailboxId}`;
}

/**
 * Pulls new mail from a mailbox into the inbound_emails ledger (Module 03).
 *
 * Idempotent: a message is recorded at most once per mailbox (provider id), and an
 * Internet-Message-ID at most once overall, so the same email arriving in two mailboxes, or
 * Graph returning it again after a change, never creates a second record. The delta link is
 * saved after each page, so a crash only means the last page is fetched again.
 *
 * Accepted mail is stored as PENDING for ticket creation (Phase 5); filtered mail as FILTERED
 * with the reason. Original mail in Outlook is never modified.
 */
export class EmailSyncService {
  private readonly lock: JobLock;
  private readonly running = new Set<Promise<unknown>>();

  constructor(
    private readonly pool: Pool,
    private readonly graph: GraphClient,
    private readonly secrets: SecretBox,
    private readonly logger: Logger,
    private readonly processor: EmailProcessor | null = null,
  ) {
    this.lock = new JobLock(pool);
  }

  /** Waits for every run started by this process (graceful shutdown, tests). */
  async drain(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  get activeRuns(): number {
    return this.running.size;
  }

  /**
   * Takes the mailbox lock and opens a sync log, then runs the sync in the background.
   * Throws 409 if a sync of this mailbox is already running anywhere.
   */
  async start(mailboxId: number, trigger: SyncTrigger, userId: number | null): Promise<{ logId: number; done: Promise<SyncOutcome> }> {
    const owner = `${PROCESS_OWNER_ID}:${randomBytes(4).toString('hex')}`;
    const mailbox = await loadMailbox(this.pool, mailboxId);
    if (mailbox.provider !== 'GRAPH') throw conflict('Only Microsoft 365 (Graph) mailboxes sync from the server');
    if (!(await this.lock.acquire(lockName(mailboxId), LOCK_TTL_SECONDS, owner))) {
      throw conflict('A sync of this mailbox is already running');
    }
    let logId: number;
    try {
      // We hold the lock, so any RUNNING log for this mailbox is from a run that died.
      await this.pool.query(
        `UPDATE email_sync_logs SET status = 'FAILED', finished_at = UTC_TIMESTAMP(3),
                error_message = 'Interrupted: the server stopped during this sync'
         WHERE mailbox_id = ? AND status = 'RUNNING'`,
        [mailboxId],
      );
      const [ins] = await this.pool.query<ResultSetHeader>(
        'INSERT INTO email_sync_logs (mailbox_id, trigger_type, triggered_by, status, started_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))',
        [mailboxId, trigger, userId, 'RUNNING'],
      );
      logId = ins.insertId;
      await this.pool.query('UPDATE mailboxes SET last_sync_started_at = UTC_TIMESTAMP(3) WHERE id = ?', [mailboxId]);
    } catch (err) {
      await this.lock.release(lockName(mailboxId), owner);
      throw err;
    }

    const done = this.run(mailboxId, logId, owner).finally(() => {
      this.running.delete(done);
      return this.lock.release(lockName(mailboxId), owner).catch((err) => this.logger.error({ err, mailboxId }, 'Failed to release sync lock'));
    });
    this.running.add(done);
    return { logId, done };
  }

  private async run(mailboxId: number, logId: number, owner: string): Promise<SyncOutcome> {
    const counts: SyncCounts = {
      emailsFetched: 0, emailsFiltered: 0, duplicatesSkipped: 0, alreadySeen: 0, removedIgnored: 0, newPending: 0,
      ticketsCreated: 0, messagesAppended: 0, errors: 0, failedIds: [],
    };
    let morePending = false;
    let error: string | null = null;
    let failed = false;

    try {
      const mailbox = await loadMailbox(this.pool, mailboxId);
      const creds = credentialsOf(mailbox, this.secrets);
      const rules = await this.loadRules(mailboxId);
      const own = await ownAddresses(this.pool);

      let url = mailbox.delta_token;
      if (!url) {
        const since = new Date(Date.now() - Number(mailbox.sync_lookback_days) * 86_400_000);
        url = this.graph.initialDeltaUrl(mailbox.email_address, mailbox.folder_id, since);
      }

      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES_PER_RUN) {
          morePending = true;
          break;
        }
        let result;
        try {
          result = await this.graph.deltaPage(creds, url);
        } catch (err) {
          if (err instanceof GraphError && err.kind === 'gone' && page === 0 && mailbox.delta_token) {
            // Graph dropped our sync state: start again from the look-back window. Mail we
            // already recorded is recognised by the ledger, so nothing is duplicated.
            this.logger.warn({ mailboxId }, 'Delta token expired; restarting sync from the look-back window');
            await this.pool.query('UPDATE mailboxes SET delta_token = NULL WHERE id = ?', [mailboxId]);
            const since = new Date(Date.now() - Number(mailbox.sync_lookback_days) * 86_400_000);
            url = this.graph.initialDeltaUrl(mailbox.email_address, mailbox.folder_id, since);
            mailbox.delta_token = null;
            page = -1;
            continue;
          }
          throw err;
        }

        counts.removedIgnored += result.removed;
        for (const msg of result.messages) {
          counts.emailsFetched++;
          await this.ingest(mailbox, creds, msg, rules, own, counts);
        }

        const next = result.nextLink ?? result.deltaLink;
        if (!next) throw new GraphError('invalid', 'Microsoft 365 returned neither a next page nor a delta link');
        this.graph.assertGraphLink(next); // never persist a link we would refuse to follow
        // Saving the link after the page is recorded makes the run resumable.
        await this.pool.query('UPDATE mailboxes SET delta_token = ? WHERE id = ?', [next, mailboxId]);
        await this.lock.renew(lockName(mailboxId), LOCK_TTL_SECONDS, owner);
        if (!result.nextLink) break;
        url = result.nextLink;
      }

      // Turn accepted mail (this run's and any left from earlier runs) into tickets.
      if (this.processor) {
        const p = await this.processor.processMailbox(mailbox, creds, rules, own, counts.failedIds, () =>
          this.lock.renew(lockName(mailboxId), LOCK_TTL_SECONDS, owner).then(() => undefined),
        );
        counts.ticketsCreated += p.ticketsCreated;
        counts.messagesAppended += p.messagesAppended;
        counts.emailsFiltered += p.filtered;
        counts.errors += p.failed;
        morePending ||= p.morePending;
      }
    } catch (err) {
      failed = true;
      error = err instanceof GraphError || (err as { status?: number }).status === 409
        ? (err as Error).message
        : 'Unexpected error during sync (see server log)';
      if (!(err instanceof GraphError)) this.logger.error({ err, mailboxId }, 'Email sync failed');
      else this.logger.warn({ mailboxId, kind: err.kind, status: err.status, code: err.code }, 'Email sync failed');
    }

    const status: SyncOutcome['status'] = failed ? 'FAILED' : counts.errors > 0 ? 'PARTIAL' : 'SUCCESS';
    if (!error && counts.errors > 0) error = `${counts.errors} email(s) could not be processed; they are recorded as FAILED and will be retried`;
    await this.finish(mailboxId, logId, status, counts, clip(error, 1000));
    return { logId, status, counts, morePending, error };
  }

  private async loadRules(mailboxId: number): Promise<FilterRule[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, rule_type, pattern, action, description FROM email_filter_rules
       WHERE is_active = 1 AND (mailbox_id IS NULL OR mailbox_id = ?) ORDER BY id`,
      [mailboxId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      ruleType: r.rule_type as FilterRuleType,
      pattern: r.pattern,
      action: r.action,
      description: r.description ?? null,
    }));
  }

  private async ingest(
    mailbox: MailboxRow,
    creds: GraphCredentials,
    msg: GraphMessage,
    rules: FilterRule[],
    own: Set<string>,
    counts: SyncCounts,
  ): Promise<void> {
    const [seen] = await this.pool.query<RowDataPacket[]>(
      'SELECT id FROM inbound_emails WHERE mailbox_id = ? AND provider_message_id = ?',
      [mailbox.id, msg.id],
    );
    if (seen[0]) {
      counts.alreadySeen++; // e.g. Graph reports a read-flag change on mail we already have
      return;
    }
    const internetId = clip(msg.internetMessageId, 512);
    if (internetId) {
      const [dup] = await this.pool.query<RowDataPacket[]>(
        'SELECT id FROM inbound_emails WHERE internet_message_hash = SHA2(?, 256)',
        [internetId],
      );
      if (dup[0]) {
        counts.duplicatesSkipped++; // same email already received through another mailbox
        return;
      }
    }

    let status: 'PENDING' | 'FILTERED' | 'FAILED';
    let reason: string | null = null;
    let inReplyTo: string | null = null;
    let lastError: string | null = null;
    try {
      // Graph leaves headers out of delta results; they're needed for loop, bulk and spam checks.
      const headers = await this.graph.getMessageHeaders(creds, mailbox.email_address, msg.id);
      inReplyTo = clip(headers.get('in-reply-to')?.trim() || null, 512);
      if (mailbox.only_unread && msg.isRead) {
        status = 'FILTERED';
        reason = 'Already read (this mailbox syncs unread mail only)';
      } else {
        const verdict = evaluateFilters({ senderEmail: msg.from?.address ?? null, subject: msg.subject, headers }, rules, own);
        status = verdict.accept ? 'PENDING' : 'FILTERED';
        reason = verdict.reason;
      }
    } catch (err) {
      if (err instanceof GraphError && (err.kind === 'auth' || err.kind === 'forbidden')) throw err;
      status = 'FAILED';
      lastError = err instanceof GraphError ? err.message : 'Could not read message headers';
    }

    let insertId = 0;
    try {
      const [ins] = await this.pool.query<ResultSetHeader>('INSERT INTO inbound_emails SET ?', [
        {
          mailbox_id: mailbox.id,
          provider_message_id: msg.id,
          internet_message_id: internetId,
          conversation_id: clip(msg.conversationId, 255),
          in_reply_to: inReplyTo,
          sender_name: clip(msg.from?.name, 255),
          sender_email: clip(msg.from?.address, 254),
          subject: clip(msg.subject, 998),
          received_at: msg.receivedAt,
          importance: msg.importance,
          categories: JSON.stringify(msg.categories),
          has_attachments: msg.hasAttachments ? 1 : 0,
          is_read: msg.isRead ? 1 : 0,
          processing_status: status,
          filter_reason: clip(reason, 255),
          attempts: status === 'FAILED' ? 1 : 0,
          last_error: clip(lastError, 1000),
          processed_at: status === 'FILTERED' ? new Date() : null,
        },
      ]);
      insertId = ins.insertId;
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
        // Another mailbox's sync recorded the same email a moment ago.
        counts.duplicatesSkipped++;
        return;
      }
      throw err; // database trouble: stop the run without advancing the delta link
    }
    if (status === 'FILTERED') counts.emailsFiltered++;
    else if (status === 'FAILED') {
      counts.errors++;
      counts.failedIds.push(insertId);
    }
    else counts.newPending++;
  }

  private async finish(mailboxId: number, logId: number, status: SyncOutcome['status'], c: SyncCounts, error: string | null) {
    await this.pool.query(
      `UPDATE email_sync_logs SET status = ?, finished_at = UTC_TIMESTAMP(3), emails_fetched = ?, emails_filtered = ?,
              duplicates_skipped = ?, tickets_created = ?, messages_appended = ?, errors_count = ?, error_message = ? WHERE id = ?`,
      [status, c.emailsFetched, c.emailsFiltered, c.duplicatesSkipped, c.ticketsCreated, c.messagesAppended, c.errors + (status === 'FAILED' ? 1 : 0), error, logId],
    );
    if (status === 'FAILED') {
      await this.pool.query(
        `UPDATE mailboxes SET consecutive_failures = consecutive_failures + 1,
                health_status = IF(consecutive_failures >= ?, 'FAILED', 'WARNING'),
                last_error = ?, last_sync_finished_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [FAILED_AFTER, error, mailboxId],
      );
    } else {
      await this.pool.query(
        `UPDATE mailboxes SET consecutive_failures = 0, health_status = ?, last_error = ?,
                last_sync_finished_at = UTC_TIMESTAMP(3), last_successful_sync_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [status === 'PARTIAL' ? 'WARNING' : 'HEALTHY', status === 'PARTIAL' ? error : null, mailboxId],
      );
    }
  }
}
