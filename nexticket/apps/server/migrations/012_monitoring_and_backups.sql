-- 012: System monitoring (Module 21) and backup scheduling (Module 20).

-- Last run of every background worker, shared by all server processes; System Health reads it.
CREATE TABLE worker_heartbeats (
  worker_name       VARCHAR(50)     NOT NULL,
  interval_seconds  INT UNSIGNED    NOT NULL,
  owner_id          VARCHAR(100)    NULL,
  last_started_at   DATETIME(3)     NULL,
  last_finished_at  DATETIME(3)     NULL,
  last_success_at   DATETIME(3)     NULL,
  last_duration_ms  INT UNSIGNED    NULL,
  last_error        VARCHAR(1000)   NULL,
  consecutive_failures INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (worker_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Application log entries worth keeping (warnings, errors and notable events), credentials scrubbed.
CREATE TABLE system_logs (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  logged_at   DATETIME(3)     NOT NULL,
  level       ENUM('INFO','WARN','ERROR','FATAL') NOT NULL,
  source      VARCHAR(50)     NULL COMMENT 'worker, module or "api"',
  message     VARCHAR(1000)   NOT NULL,
  context     JSON            NULL,
  request_id  VARCHAR(64)     NULL,
  PRIMARY KEY (id),
  KEY ix_system_logs_time (logged_at),
  KEY ix_system_logs_level_time (level, logged_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE backup_history
  MODIFY backup_type ENUM('SCHEDULED','MANUAL','PRE_RESTORE') NOT NULL,
  ADD COLUMN run_key        VARCHAR(50)  NULL COMMENT 'backup:YYYY-MM-DD for scheduled runs: one per day' AFTER backup_type,
  ADD COLUMN file_name      VARCHAR(120) NULL AFTER storage_path,
  ADD COLUMN schema_version INT UNSIGNED NULL AFTER sha256,
  ADD COLUMN contents       JSON         NULL COMMENT 'Row count per table, file count and bytes' AFTER schema_version,
  ADD UNIQUE KEY uq_backup_history_run_key (run_key);

-- Daily time replaces the cron expression (only daily backups were ever offered).
DELETE FROM application_settings WHERE setting_key = 'backups.schedule_cron';
INSERT INTO application_settings (setting_key, setting_value, description) VALUES
  ('backups.enabled',             CAST('true' AS JSON),  'Take a backup every day automatically'),
  ('backups.daily_time',          JSON_QUOTE('02:00'),   'Daily backup time (IST, HH:MM)'),
  ('backups.include_attachments', CAST('true' AS JSON),  'Include attachment and report files in backups'),
  ('backups.keep_minimum',        CAST('3' AS JSON),     'Always keep at least this many good backups, whatever their age'),
  ('system.log_retention_days',   CAST('30' AS JSON),    'Days to keep stored application logs');
