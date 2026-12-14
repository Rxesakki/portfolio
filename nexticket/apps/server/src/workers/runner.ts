import { randomBytes } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import type { Logger } from 'pino';
import { JobLock, PROCESS_OWNER_ID } from '../db/job-lock.js';
import { recordHeartbeat } from '../system/heartbeat.js';

/**
 * Runs a job every `intervalMs`, at most once at a time across all server processes (lease lock
 * in job_locks). A run that throws is logged and retried at the next interval. Every run is
 * recorded in worker_heartbeats for System Health.
 */
export class IntervalWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly lock: JobLock;
  private readonly owner = `${PROCESS_OWNER_ID}:${randomBytes(3).toString('hex')}`;

  constructor(
    private readonly pool: Pool,
    private readonly logger: Logger,
    readonly name: string,
    private readonly intervalMs: number,
    private readonly job: () => Promise<unknown>,
    private readonly leaseSeconds = 120,
  ) {
    this.lock = new JobLock(pool);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
    void this.runOnce();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One run, if no other process holds the job. Returns false when skipped. */
  async runOnce(): Promise<boolean> {
    if (this.running) return false;
    let ran = false;
    this.running = (async () => {
      try {
        if (!(await this.lock.acquire(`worker:${this.name}`, this.leaseSeconds, this.owner))) return;
        ran = true;
        const startedAt = new Date();
        let error: unknown;
        try {
          await this.job();
        } catch (err) {
          error = err;
          throw err;
        } finally {
          await recordHeartbeat(this.pool, this.name, Math.round(this.intervalMs / 1000), { owner: this.owner, startedAt, error });
          await this.lock.release(`worker:${this.name}`, this.owner);
        }
      } catch (err) {
        this.logger.error({ err, worker: this.name }, 'Background job failed');
      }
    })().finally(() => {
      this.running = null;
    });
    await this.running;
    return ran;
  }
}
