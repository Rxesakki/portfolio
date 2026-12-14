-- 010: Outbound replies (Module 06). A reply is drafted, then explicitly approved and sent.
-- These columns record what the reply answers, which mailbox sends it, which ticket
-- attachments go with it, and when the draft was last edited.

ALTER TABLE ticket_messages
  ADD COLUMN reply_to_message_id BIGINT UNSIGNED NULL COMMENT 'Ticket message this reply/forward answers' AFTER in_reply_to,
  ADD COLUMN mailbox_id INT UNSIGNED NULL COMMENT 'Mailbox an outbound message is sent from' AFTER reply_to_message_id,
  ADD COLUMN outbound_attachment_ids JSON NULL COMMENT 'ticket_attachments ids sent with an outbound message' AFTER bcc_recipients,
  ADD COLUMN updated_at DATETIME(3) NULL ON UPDATE CURRENT_TIMESTAMP(3) AFTER created_at,
  ADD KEY ix_ticket_messages_reply_to (reply_to_message_id),
  ADD KEY ix_ticket_messages_mailbox (mailbox_id),
  ADD CONSTRAINT fk_ticket_messages_reply_to FOREIGN KEY (reply_to_message_id) REFERENCES ticket_messages (id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_ticket_messages_mailbox FOREIGN KEY (mailbox_id) REFERENCES mailboxes (id) ON DELETE SET NULL;
