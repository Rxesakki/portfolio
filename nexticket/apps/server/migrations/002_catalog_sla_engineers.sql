-- 002: Ticket catalogue (categories, priorities), SLA policies, business calendars, engineer profiles.

CREATE TABLE ticket_categories (
  id            SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code          VARCHAR(40)       NOT NULL,
  name          VARCHAR(80)       NOT NULL,
  description   VARCHAR(255)      NULL,
  keywords      JSON              NULL COMMENT 'Lower-case keywords used by automatic categorisation',
  sort_order    SMALLINT          NOT NULL DEFAULT 0,
  is_active     TINYINT(1)        NOT NULL DEFAULT 1,
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ticket_categories_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE ticket_priorities (
  id            TINYINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  code          VARCHAR(20)       NOT NULL,
  name          VARCHAR(40)       NOT NULL,
  level         TINYINT UNSIGNED  NOT NULL COMMENT '1 = most urgent',
  color         VARCHAR(20)       NOT NULL,
  is_default    TINYINT(1)        NOT NULL DEFAULT 0,
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ticket_priorities_code (code),
  UNIQUE KEY uq_ticket_priorities_level (level)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE business_calendars (
  id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  name          VARCHAR(80)       NOT NULL,
  timezone      VARCHAR(64)       NOT NULL DEFAULT 'Asia/Kolkata',
  is_default    TINYINT(1)        NOT NULL DEFAULT 0,
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_business_calendars_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Working windows per weekday in the calendar's own timezone. 0 = Sunday ... 6 = Saturday.
-- A weekday with no rows is a non-working day.
CREATE TABLE business_hours (
  id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  calendar_id   INT UNSIGNED      NOT NULL,
  day_of_week   TINYINT UNSIGNED  NOT NULL,
  start_time    TIME              NOT NULL,
  end_time      TIME              NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_business_hours_window (calendar_id, day_of_week, start_time),
  CONSTRAINT fk_business_hours_calendar FOREIGN KEY (calendar_id) REFERENCES business_calendars (id) ON DELETE CASCADE,
  CONSTRAINT ck_business_hours_dow CHECK (day_of_week BETWEEN 0 AND 6),
  CONSTRAINT ck_business_hours_range CHECK (end_time > start_time)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE holidays (
  id            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  calendar_id   INT UNSIGNED      NOT NULL,
  holiday_date  DATE              NOT NULL COMMENT 'Local date in the calendar timezone',
  name          VARCHAR(120)      NOT NULL,
  created_by    BIGINT UNSIGNED   NULL,
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_holidays_calendar_date (calendar_id, holiday_date),
  CONSTRAINT fk_holidays_calendar FOREIGN KEY (calendar_id) REFERENCES business_calendars (id) ON DELETE CASCADE,
  CONSTRAINT fk_holidays_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One active policy per priority; minutes are business minutes measured on calendar_id.
CREATE TABLE sla_policies (
  id                      INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  priority_id             TINYINT UNSIGNED  NOT NULL,
  calendar_id             INT UNSIGNED      NOT NULL,
  first_response_minutes  INT UNSIGNED      NOT NULL,
  resolution_minutes      INT UNSIGNED      NOT NULL,
  warning_threshold_pct   TINYINT UNSIGNED  NOT NULL DEFAULT 80 COMMENT 'Send "SLA approaching" at this % of the target',
  is_active               TINYINT(1)        NOT NULL DEFAULT 1,
  updated_by              BIGINT UNSIGNED   NULL,
  created_at              DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at              DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_sla_policies_priority (priority_id),
  KEY ix_sla_policies_calendar (calendar_id),
  CONSTRAINT fk_sla_policies_priority FOREIGN KEY (priority_id) REFERENCES ticket_priorities (id) ON DELETE RESTRICT,
  CONSTRAINT fk_sla_policies_calendar FOREIGN KEY (calendar_id) REFERENCES business_calendars (id) ON DELETE RESTRICT,
  CONSTRAINT fk_sla_policies_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_sla_policies_targets CHECK (first_response_minutes > 0 AND resolution_minutes >= first_response_minutes),
  CONSTRAINT ck_sla_policies_warning CHECK (warning_threshold_pct BETWEEN 1 AND 99)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE engineer_profiles (
  user_id                 BIGINT UNSIGNED   NOT NULL,
  skills                  JSON              NULL,
  max_open_tickets        SMALLINT UNSIGNED NULL COMMENT 'Optional workload cap used by assignment suggestions',
  is_available            TINYINT(1)        NOT NULL DEFAULT 1,
  created_at              DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at              DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id),
  CONSTRAINT fk_engineer_profiles_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE engineer_categories (
  user_id       BIGINT UNSIGNED   NOT NULL,
  category_id   SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, category_id),
  KEY ix_engineer_categories_category (category_id),
  CONSTRAINT fk_engineer_categories_engineer FOREIGN KEY (user_id) REFERENCES engineer_profiles (user_id) ON DELETE CASCADE,
  CONSTRAINT fk_engineer_categories_category FOREIGN KEY (category_id) REFERENCES ticket_categories (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
