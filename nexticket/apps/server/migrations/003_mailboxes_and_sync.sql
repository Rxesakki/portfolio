-- 003: Outlook / Microsoft Graph mailbox configuration, filtering rules and sync logs.
-- Secrets (client secret, OAuth refresh token) are stored AES-256-GCM encrypted by the
-- application with NEXTICKET_ENCRYPTION_KEY; plaintext secrets never reach the database.

CREATE TABLE mailboxes (
  id                        INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  display_name              VARCHAR(120)    NOT NULL,
  email_address             VARCHAR(254)    NOT NULL,
  provider                  ENUM('GRAPH','OUTLOOK_COM') NOT NULL DEFAULT 'GRAPH' COMMENT 'OUTLOOK_COM = local desktop connector relaying through the API',
  auth_type                 ENUM('APP_ONLY','DELEGATED') NOT NULL DEFAULT 'APP_ONLY',
  tenant_id                 VARCHAR(64)     NULL,
  client_id                 VARCHAR(64)     NULL,
  client_secret_enc         VARBINARY(2048) NULL,
  refresh_token_enc         VARBINARY(8192) NULL,
  folder_id                 VARCHAR(255)    NULL COMMENT 'Graph folder id; NULL means Inbox',
  folder_name               VARCHAR(120)    NOT NULL DEFAULT 'Inbox',
  only_unread               TINYINT(1)      NOT NULL DEFAULT 0,
  sync_enabled              TINYINT(1)      NOT NULL DEFAULT 0,
  sync_interval_seconds     INT UNSIGNED    NOT NULL DEFAULT 120,
  sync_lookback_days        SMALLINT UNSIGNED NOT NULL DEFAULT 7 COMMENT 'Window for the first sync / after delta token loss',
  delta_token               TEXT            NULL,
  is_report_sender          TINYINT(1)      NOT NULL DEFAULT 0,
  health_status             ENUM('HEALTHY','WARNING','FAILED','UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
  consecutive_failures      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  last_sync_started_at      DATETIME(3)     NULL,
  last_sync_finished_at     DATETIME(3)     NULL,
  last_successful_sync_at   DATETIME(3)     NULL,
  last_error                VARCHAR(1000)   NULL,
  created_by                BIGINT UNSIGNED NULL,
  created_at                DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at                DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_mailboxes_email (email_address),
  CONSTRAINT fk_mailboxes_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_mailboxes_interval CHECK (sync_interval_seconds BETWEEN 30 AND 86400)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE email_filter_rules (
  id            INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  mailbox_id    INT UNSIGNED    NULL COMMENT 'NULL = applies to every mailbox',
  rule_type     ENUM('SENDER_EMAIL','SENDER_DOMAIN','SENDER_CONTAINS','SUBJECT_CONTAINS','SUBJECT_REGEX','HEADER_PRESENT') NOT NULL,
  pattern       VARCHAR(255)    NOT NULL,
  action        ENUM('EXCLUDE','INCLUDE') NOT NULL DEFAULT 'EXCLUDE' COMMENT 'INCLUDE rules override EXCLUDE rules (allow-list)',
  description   VARCHAR(255)    NULL,
  is_active     TINYINT(1)      NOT NULL DEFAULT 1,
  created_by    BIGINT UNSIGNED NULL,
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_filter_rules (mailbox_id, rule_type, pattern, action),
  CONSTRAINT fk_email_filter_rules_mailbox FOREIGN KEY (mailbox_id) REFERENCES mailboxes (id) ON DELETE CASCADE,
  CONSTRAINT fk_email_filter_rules_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE email_sync_logs (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  mailbox_id          INT UNSIGNED    NOT NULL,
  trigger_type        ENUM('SCHEDULED','MANUAL','STARTUP','RECONNECT') NOT NULL,
  triggered_by        BIGINT UNSIGNED NULL,
  status              ENUM('RUNNING','SUCCESS','PARTIAL','FAILED') NOT NULL DEFAULT 'RUNNING',
  started_at          DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at         DATETIME(3)     NULL,
  emails_fetched      INT UNSIGNED    NOT NULL DEFAULT 0,
  tickets_created     INT UNSIGNED    NOT NULL DEFAULT 0,
  messages_appended   INT UNSIGNED    NOT NULL DEFAULT 0,
  emails_filtered     INT UNSIGNED    NOT NULL DEFAULT 0,
  duplicates_skipped  INT UNSIGNED    NOT NULL DEFAULT 0,
  errors_count        INT UNSIGNED    NOT NULL DEFAULT 0,
  error_message       VARCHAR(2000)   NULL,
  PRIMARY KEY (id),
  KEY ix_email_sync_logs_mailbox (mailbox_id, started_at),
  KEY ix_email_sync_logs_status (status),
  CONSTRAINT fk_email_sync_logs_mailbox FOREIGN KEY (mailbox_id) REFERENCES mailboxes (id) ON DELETE CASCADE,
  CONSTRAINT fk_email_sync_logs_user FOREIGN KEY (triggered_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
