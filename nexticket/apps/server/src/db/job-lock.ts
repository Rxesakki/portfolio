import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';

/** Identifies this process as a lock holder: host:pid:random. */
export const PROCESS_OWNER_ID = `${hostname().slice(0, 60)}:${process.pid}:${randomBytes(4).toString('hex')}`;

/**
 * Lease locks in job_locks. A lock is held until released or until its lease expires, so a
 * crashed process can't block a job forever. Works across several API/worker processes.
 */
export class JobLock {
  constructor(private readonly pool: Pool, private readonly ownerId = PROCESS_OWNER_ID) {}

  /** Takes the lock if it is free or its lease has expired. Returns true when we hold it. */
  async acquire(name: string, ttlSeconds: number, owner = this.ownerId): Promise<boolean> {
    // MySQL applies ON DUPLICATE KEY assignments left to right; expires_at is assigned last so
    // every IF() still sees the previous holder's lease.
    await this.pool.query(
      `INSERT INTO job_locks (lock_name, owner_id, acquired_at, expires_at)
       VALUES (?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL ? SECOND) AS req
       ON DUPLICATE KEY UPDATE
         owner_id    = IF(job_locks.expires_at < UTC_TIMESTAMP(3), req.owner_id, job_locks.owner_id),
         acquired_at = IF(job_locks.expires_at < UTC_TIMESTAMP(3), req.acquired_at, job_locks.acquired_at),
         expires_at  = IF(job_locks.expires_at < UTC_TIMESTAMP(3), req.expires_at, job_locks.expires_at)`,
      [name, owner, ttlSeconds],
    );
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT owner_id FROM job_locks WHERE lock_name = ?', [name]);
    return rows[0]?.owner_id === owner;
  }

  /** Extends our lease. Returns false if we no longer hold the lock. */
  async renew(name: string, ttlSeconds: number, owner = this.ownerId): Promise<boolean> {
    const [res] = await this.pool.query(
      'UPDATE job_locks SET expires_at = UTC_TIMESTAMP(3) + INTERVAL ? SECOND WHERE lock_name = ? AND owner_id = ?',
      [ttlSeconds, name, owner],
    );
    return (res as { affectedRows: number }).affectedRows === 1;
  }

  async release(name: string, owner = this.ownerId): Promise<void> {
    await this.pool.query('DELETE FROM job_locks WHERE lock_name = ? AND owner_id = ?', [name, owner]);
  }
}
