-- 009: Make filter rules unique for global rules too.
-- The original key (mailbox_id, rule_type, pattern, action) let global rules be duplicated,
-- because MySQL unique indexes treat NULL mailbox_id values as distinct. A virtual column maps
-- NULL to 0 so the key covers global and per-mailbox rules alike. (Virtual, not stored, so the
-- ON DELETE CASCADE foreign key on mailbox_id remains allowed.)

ALTER TABLE email_filter_rules
  ADD COLUMN mailbox_scope INT UNSIGNED GENERATED ALWAYS AS (IFNULL(mailbox_id, 0)) VIRTUAL AFTER mailbox_id,
  ADD KEY ix_email_filter_rules_mailbox (mailbox_id),
  DROP INDEX uq_email_filter_rules,
  ADD UNIQUE KEY uq_email_filter_rules (mailbox_scope, rule_type, pattern, action);
