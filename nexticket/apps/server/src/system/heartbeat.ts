import type { Pool } from 'mysql2/promise';

/** Records that a background worker ran (Module 21). Never throws: monitoring must not break the job. */
export async function recordHeartbeat(
  pool: Pool,
  name: string,
  intervalSeconds: number,
  run: { owner: string; startedAt: Date; error?: unknown },
): Promise<void> {
  const durationMs = Date.now() - run.startedAt.getTime();
  const error = run.error == null ? null : (run.error instanceof Error ? run.error.message : String(run.error)).slice(0, 1000);
  try {
    await pool.query(
      `INSERT INTO worker_heartbeats (worker_name, interval_seconds, owner_id, last_started_at, last_finished_at, last_success_at, last_duration_ms, last_error, consecutive_failures)
       VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), IF(? IS NULL, UTC_TIMESTAMP(3), NULL), ?, ?, IF(? IS NULL, 0, 1))
       ON DUPLICATE KEY UPDATE
         interval_seconds = VALUES(interval_seconds), owner_id = VALUES(owner_id), last_started_at = VALUES(last_started_at),
         last_finished_at = VALUES(last_finished_at),
         last_success_at = IF(VALUES(last_error) IS NULL, VALUES(last_finished_at), last_success_at),
         last_duration_ms = VALUES(last_duration_ms), last_error = VALUES(last_error),
         consecutive_failures = IF(VALUES(last_error) IS NULL, 0, consecutive_failures + 1)`,
      [name, intervalSeconds, run.owner, run.startedAt, error, durationMs, error, error],
    );
  } catch {
    // The database may be the thing that is down; System Health reports that separately.
  }
}

/**
 * On a clean shutdown, marks this process's workers as no longer running, so a restore can
 * start straight away (the restore command refuses while workers are active).
 */
export async function releaseHeartbeats(pool: Pool, processOwnerId: string): Promise<void> {
  try {
    await pool.query("UPDATE worker_heartbeats SET owner_id = NULL WHERE owner_id = ? OR owner_id LIKE CONCAT(?, ':%')", [processOwnerId, processOwnerId]);
  } catch {
    // Shutting down anyway.
  }
}
