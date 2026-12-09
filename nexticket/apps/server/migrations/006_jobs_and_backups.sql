-- 006: Persistent background-job tracking, execution locks and backup history.

-- Lease-based lock so only one server process runs a given job at a time, even with
-- several API replicas. A lock whose expires_at has passed may be taken over.
CREATE TABLE job_locks (
  lock_name     VARCHAR(100)    NOT NULL,
  owner_id      VARCHAR(100)    NOT NULL COMMENT 'hostname:pid:random of the holder',
  acquired_at   DATETIME(3)     NOT NULL,
  expires_at    DATETIME(3)     NOT NULL,
  PRIMARY KEY (lock_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE job_runs (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_name      VARCHAR(100)    NOT NULL,
  run_key       VARCHAR(150)    NULL COMMENT 'Idempotency key, e.g. monthly-report:1:2026-11',
  status        ENUM('RUNNING','SUCCESS','FAILED','SKIPPED') NOT NULL DEFAULT 'RUNNING',
  attempt       SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  owner_id      VARCHAR(100)    NULL,
  started_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at   DATETIME(3)     NULL,
  next_retry_at DATETIME(3)     NULL,
  error_message VARCHAR(2000)   NULL,
  details       JSON            NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_job_runs_key_attempt (run_key, attempt),
  KEY ix_job_runs_name (job_name, started_at),
  KEY ix_job_runs_retry (status, next_retry_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE backup_history (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  backup_type           ENUM('SCHEDULED','MANUAL') NOT NULL,
  includes_attachments  TINYINT(1)      NOT NULL DEFAULT 0,
  status                ENUM('RUNNING','SUCCESS','FAILED') NOT NULL DEFAULT 'RUNNING',
  storage_path          VARCHAR(500)    NULL,
  size_bytes            BIGINT UNSIGNED NULL,
  sha256                CHAR(64)        NULL,
  verification_status   ENUM('NOT_VERIFIED','VALID','INVALID') NOT NULL DEFAULT 'NOT_VERIFIED',
  verified_at           DATETIME(3)     NULL,
  triggered_by          BIGINT UNSIGNED NULL,
  started_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at           DATETIME(3)     NULL,
  expires_at            DATETIME(3)     NULL COMMENT 'Retention policy deletion date',
  deleted_at            DATETIME(3)     NULL,
  error_message         VARCHAR(2000)   NULL,
  PRIMARY KEY (id),
  KEY ix_backup_history_started (started_at),
  KEY ix_backup_history_status (status),
  CONSTRAINT fk_backup_history_user FOREIGN KEY (triggered_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
