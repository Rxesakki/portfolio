-- 005: Settings, reporting, notifications and audit logging.

CREATE TABLE application_settings (
  setting_key   VARCHAR(100)    NOT NULL,
  setting_value JSON            NOT NULL,
  is_secret     TINYINT(1)      NOT NULL DEFAULT 0 COMMENT 'Secret values are stored encrypted and never returned by the API',
  description   VARCHAR(255)    NULL,
  updated_by    BIGINT UNSIGNED NULL,
  updated_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (setting_key),
  CONSTRAINT fk_application_settings_user FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE report_schedules (
  id                    INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  name                  VARCHAR(120)    NOT NULL,
  report_type           ENUM('MONTHLY_TICKET') NOT NULL DEFAULT 'MONTHLY_TICKET',
  is_enabled            TINYINT(1)      NOT NULL DEFAULT 0,
  day_of_month          TINYINT UNSIGNED NOT NULL DEFAULT 1,
  time_of_day           TIME            NOT NULL DEFAULT '09:00:00',
  timezone              VARCHAR(64)     NOT NULL DEFAULT 'Asia/Kolkata',
  sender_mailbox_id     INT UNSIGNED    NULL,
  sender_display_name   VARCHAR(120)    NULL,
  sender_email          VARCHAR(254)    NULL,
  subject_template      VARCHAR(255)    NOT NULL,
  body_template         TEXT            NOT NULL,
  attachment_format     ENUM('PDF','EXCEL','BOTH') NOT NULL DEFAULT 'BOTH',
  last_run_at           DATETIME(3)     NULL,
  next_run_at           DATETIME(3)     NULL,
  created_by            BIGINT UNSIGNED NULL,
  updated_by            BIGINT UNSIGNED NULL,
  created_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_schedules_name (name),
  KEY ix_report_schedules_due (is_enabled, next_run_at),
  CONSTRAINT fk_report_schedules_mailbox FOREIGN KEY (sender_mailbox_id) REFERENCES mailboxes (id) ON DELETE SET NULL,
  CONSTRAINT fk_report_schedules_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_report_schedules_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_report_schedules_day CHECK (day_of_month BETWEEN 1 AND 28)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE report_recipients (
  id              INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  schedule_id     INT UNSIGNED    NOT NULL,
  recipient_type  ENUM('TO','CC','BCC') NOT NULL,
  is_primary      TINYINT(1)      NOT NULL DEFAULT 0,
  email           VARCHAR(254)    NOT NULL,
  display_name    VARCHAR(150)    NULL,
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_recipients (schedule_id, recipient_type, email),
  CONSTRAINT fk_report_recipients_schedule FOREIGN KEY (schedule_id) REFERENCES report_schedules (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE report_history (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  schedule_id           INT UNSIGNED    NULL,
  report_period         CHAR(7)         NOT NULL COMMENT 'YYYY-MM of the reported month',
  period_start          DATETIME(3)     NOT NULL COMMENT 'UTC instant of local month start',
  period_end            DATETIME(3)     NOT NULL COMMENT 'UTC instant of local next-month start (exclusive)',
  dedupe_key            VARCHAR(64)     NULL COMMENT 'Set for scheduled runs (schedule:period) so the same month is never generated twice',
  trigger_type          ENUM('SCHEDULED','MANUAL','RETRY') NOT NULL,
  triggered_by          BIGINT UNSIGNED NULL,
  generation_status     ENUM('PENDING','RUNNING','SUCCESS','FAILED') NOT NULL DEFAULT 'PENDING',
  pdf_status            ENUM('PENDING','GENERATED','FAILED','SKIPPED') NOT NULL DEFAULT 'PENDING',
  pdf_storage_key       VARCHAR(255)    NULL,
  excel_status          ENUM('PENDING','GENERATED','FAILED','SKIPPED') NOT NULL DEFAULT 'PENDING',
  excel_storage_key     VARCHAR(255)    NULL,
  delivery_status       ENUM('NOT_REQUESTED','PENDING','SENT','FAILED') NOT NULL DEFAULT 'PENDING',
  delivery_attempts     SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  last_delivery_at      DATETIME(3)     NULL,
  sender_email          VARCHAR(254)    NULL,
  recipients_snapshot   JSON            NULL COMMENT '{to:[],cc:[],bcc:[]} as used for this run',
  summary               JSON            NULL COMMENT 'Headline figures for quick preview',
  error_message         VARCHAR(2000)   NULL,
  generated_at          DATETIME(3)     NULL,
  created_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_history_dedupe (dedupe_key),
  KEY ix_report_history_period (report_period),
  KEY ix_report_history_delivery (delivery_status),
  CONSTRAINT fk_report_history_schedule FOREIGN KEY (schedule_id) REFERENCES report_schedules (id) ON DELETE SET NULL,
  CONSTRAINT fk_report_history_user FOREIGN KEY (triggered_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_report_history_period CHECK (report_period REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE report_delivery_logs (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_history_id     BIGINT UNSIGNED NOT NULL,
  attempt_no            SMALLINT UNSIGNED NOT NULL,
  status                ENUM('SENT','FAILED') NOT NULL,
  sender_email          VARCHAR(254)    NULL,
  recipients            JSON            NULL,
  provider_message_id   VARCHAR(255)    NULL,
  error_message         VARCHAR(2000)   NULL,
  triggered_by          BIGINT UNSIGNED NULL,
  created_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_report_delivery_attempt (report_history_id, attempt_no),
  CONSTRAINT fk_report_delivery_logs_report FOREIGN KEY (report_history_id) REFERENCES report_history (id) ON DELETE CASCADE,
  CONSTRAINT fk_report_delivery_logs_user FOREIGN KEY (triggered_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE notifications (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id       BIGINT UNSIGNED NOT NULL,
  type          VARCHAR(50)     NOT NULL COMMENT 'TICKET_CREATED, TICKET_ASSIGNED, SLA_BREACHED, REPORT_FAILED, ...',
  title         VARCHAR(255)    NOT NULL,
  body          VARCHAR(1000)   NULL,
  ticket_id     BIGINT UNSIGNED NULL,
  link          VARCHAR(255)    NULL,
  dedupe_key    VARCHAR(128)    NULL COMMENT 'Prevents duplicate notifications for the same event',
  is_read       TINYINT(1)      NOT NULL DEFAULT 0,
  read_at       DATETIME(3)     NULL,
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_notifications_dedupe (user_id, dedupe_key),
  KEY ix_notifications_user_unread (user_id, is_read, created_at),
  CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_ticket FOREIGN KEY (ticket_id) REFERENCES tickets (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE audit_logs (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_user_id   BIGINT UNSIGNED NULL,
  action          VARCHAR(80)     NOT NULL,
  entity_type     VARCHAR(50)     NULL,
  entity_id       VARCHAR(64)     NULL,
  outcome         ENUM('SUCCESS','DENIED','FAILURE') NOT NULL DEFAULT 'SUCCESS',
  ip_address      VARCHAR(45)     NULL,
  user_agent      VARCHAR(255)    NULL,
  request_id      VARCHAR(64)     NULL,
  details         JSON            NULL COMMENT 'Never contains secrets; the writer redacts known secret fields',
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY ix_audit_logs_created (created_at),
  KEY ix_audit_logs_actor (actor_user_id, created_at),
  KEY ix_audit_logs_entity (entity_type, entity_id),
  KEY ix_audit_logs_action (action),
  CONSTRAINT fk_audit_logs_actor FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
