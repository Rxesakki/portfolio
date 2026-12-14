-- 013: Security hardening (Phase 11).

-- Absolute session lifetime: a refresh-token family records when it started,
-- so rotating a token can't keep a session alive past SESSION_MAX_AGE_DAYS.

ALTER TABLE user_sessions ADD COLUMN family_started_at DATETIME(3) NULL AFTER family_id;

UPDATE user_sessions s
JOIN (SELECT family_id, MIN(created_at) AS started FROM user_sessions GROUP BY family_id) f ON f.family_id = s.family_id
SET s.family_started_at = f.started;

ALTER TABLE user_sessions MODIFY family_started_at DATETIME(3) NOT NULL;

-- Inbound email sender verification (Phase 11): whether Exchange vouched for the From address
-- (internal mail, or DMARC/composite authentication passed). NULL for messages not received by email.
ALTER TABLE ticket_messages ADD COLUMN sender_verified TINYINT(1) NULL AFTER from_email;

INSERT INTO application_settings (setting_key, setting_value, description) VALUES
  ('email.require_verified_sender', CAST('true' AS JSON),
   'Only authenticated senders (internal, or DMARC pass) are recognised as staff or ticket participants');
