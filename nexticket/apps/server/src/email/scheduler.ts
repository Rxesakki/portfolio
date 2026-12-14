import type { Pool, RowDataPacket } from 'mysql2/promise';
import { PROCESS_OWNER_ID } from '../db/job-lock.js';
import { recordHeartbeat } from '../system/heartbeat.js';
import type { Logger } from 'pino';
import { HttpError } from '../lib/errors.js';
import type { EmailSyncService, SyncTrigger } from './sync.js';

/** Longest wait between attempts while a mailbox keeps failing. */
const MAX_BACKOFF_SECONDS = 3600;

/**
 * Runs mailbox syncs in the background (Module 03: automatic sync, configurable interval,
 * automatic reconnection). Every tick it starts the mailboxes that are due:
 *  - enabled Graph mailboxes whose interval has passed since the last start;
 *  - after failures the wait doubles each time (capped at an hour, never below the interval),
 *    and the retry is logged as RECONNECT;
 *  - a run that stopped at its page budget is continued on the next tick.
 * Safe with several server processes: each sync takes the mailbox's lease lock.
 */
export class SyncScheduler {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private started = new Set<number>();
  private continueSoon = new Set<number>();

  constructor(
    private readonly pool: Pool,
    private readonly sync: EmailSyncService,
    private readonly logger: Logger,
    private readonly tickMs = 15_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref();
    void this.tick();
    this.logger.info({ tickMs: this.tickMs }, 'Email sync scheduler started');
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.sync.drain();
  }

  /** One scheduling pass. Returns the mailbox ids it started. */
  async tick(): Promise<number[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const launched: number[] = [];
    const startedAt = new Date();
    let error: unknown;
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT id, consecutive_failures FROM mailboxes
         WHERE sync_enabled = 1 AND provider = 'GRAPH' AND client_secret_enc IS NOT NULL
           AND (last_sync_started_at IS NULL
                OR id IN (?)
                OR last_sync_started_at <= UTC_TIMESTAMP(3) - INTERVAL
                   GREATEST(sync_interval_seconds, LEAST(sync_interval_seconds * POW(2, LEAST(consecutive_failures, 12)), ?)) SECOND)
         ORDER BY last_sync_started_at IS NOT NULL, last_sync_started_at`,
        [this.continueSoon.size ? [...this.continueSoon] : [0], MAX_BACKOFF_SECONDS],
      );
      for (const r of rows) {
        const id = Number(r.id);
        const trigger: SyncTrigger = Number(r.consecutive_failures) > 0 ? 'RECONNECT' : this.started.has(id) ? 'SCHEDULED' : 'STARTUP';
        try {
          const { done } = await this.sync.start(id, trigger, null);
          this.started.add(id);
          this.continueSoon.delete(id);
          launched.push(id);
          done
            .then((o) => {
              if (o.morePending) this.continueSoon.add(id);
            })
            .catch((err) => this.logger.error({ err, mailboxId: id }, 'Scheduled sync crashed'));
        } catch (err) {
          // 409: already running (manual sync or another server process). Try again next tick.
          if (!(err instanceof HttpError && err.status === 409)) this.logger.error({ err, mailboxId: id }, 'Could not start scheduled sync');
        }
      }
    } catch (err) {
      error = err;
      this.logger.error({ err }, 'Email sync scheduler tick failed');
    } finally {
      await recordHeartbeat(this.pool, 'email-sync', Math.round(this.tickMs / 1000), { owner: PROCESS_OWNER_ID, startedAt, error });
      this.ticking = false;
    }
    return launched;
  }
}
