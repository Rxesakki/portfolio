-- 011: SLA engine state and background-worker cursors (Phase 8).

-- Targets are fixed per ticket when it is created or its priority changes, so editing a policy
-- later never rewrites past results. computed_at drives recomputation.
ALTER TABLE ticket_sla
  ADD COLUMN first_response_target_minutes INT UNSIGNED NULL AFTER policy_id,
  ADD COLUMN resolution_target_minutes     INT UNSIGNED NULL AFTER first_response_target_minutes,
  ADD COLUMN is_paused                     TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'Resolution clock stopped (waiting on requester, or completed)' AFTER resolution_business_minutes,
  ADD COLUMN computed_at                   DATETIME(3)  NULL AFTER breach_notified_at,
  ADD KEY ix_ticket_sla_computed (computed_at);

-- Where each background worker has got to (e.g. the last ticket_history row turned into notifications).
CREATE TABLE worker_cursors (
  name        VARCHAR(64)     NOT NULL,
  position    BIGINT UNSIGNED NOT NULL,
  updated_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO application_settings (setting_key, setting_value, description) VALUES
  ('sla.pause_while_waiting', CAST('true' AS JSON), 'Stop the resolution clock while a ticket waits for the requester');
