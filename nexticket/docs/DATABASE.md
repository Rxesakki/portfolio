# NexTicket Database

MySQL 8.0.16+ (8.4 LTS recommended). InnoDB, `utf8mb4_0900_ai_ci`, UTC storage.

## Migrations

| File | Contents |
|------|----------|
| `001_identity_and_access.sql` | departments, roles, permissions, role_permissions, users, user_roles, user_sessions, login_history, password_reset_tokens |
| `002_catalog_sla_engineers.sql` | ticket_categories, ticket_priorities, business_calendars, business_hours, holidays, sla_policies, engineer_profiles, engineer_categories |
| `003_mailboxes_and_sync.sql` | mailboxes, email_filter_rules, email_sync_logs |
| `004_tickets.sql` | ticket_sequences, tickets, ticket_sla, inbound_emails, ticket_messages, ticket_notes, ticket_attachments, ticket_history |
| `005_reports_notifications_audit.sql` | application_settings, report_schedules, report_recipients, report_history, report_delivery_logs, notifications, audit_logs |
| `006_jobs_and_backups.sql` | job_locks, job_runs, backup_history |
| `007_seed_reference_data.sql` | roles, 12 categories with keywords, 4 priorities, IST Mon–Fri 09:00–18:00 calendar, SLA targets, default mail filters, disabled monthly report schedule, settings |
| `008_seed_permissions.sql` | permission catalogue and default role grants (generated from `packages/shared`) |
| `009_filter_rule_uniqueness.sql` | makes global filter rules unique too (virtual `mailbox_scope` column maps NULL to 0 in the unique key) |
| `010_outbound_replies.sql` | ticket_messages: `reply_to_message_id`, sending `mailbox_id`, `outbound_attachment_ids`, `updated_at` for drafts |
| `011_sla_engine_and_workers.sql` | ticket_sla: per-ticket targets, `is_paused`, `computed_at`; `worker_cursors`; setting `sla.pause_while_waiting` |
| `012_monitoring_and_backups.sql` | `worker_heartbeats`, `system_logs`; backup_history: `PRE_RESTORE` type, unique daily `run_key`, `file_name`, `schema_version`, `contents`; backup settings (daily time, attachments, keep minimum) replace the unused cron setting; log retention |
| `013_security_hardening.sql` | user_sessions: `family_started_at` (absolute session lifetime); ticket_messages: `sender_verified`; setting `email.require_verified_sender` |

The seeds contain no users, departments or tickets. The first Super Admin is created through the one-time setup flow (Phase 2).

```bash
npm run db:migrate     # apply pending migrations (dev, uses tsx)
npm run db:status      # list applied / pending / modified
node apps/server/dist/cli/migrate.js up   # production (after npm run build)
```

## Default SLA targets (business minutes on the default calendar)

| Priority | First response | Resolution |
|----------|----------------|------------|
| Critical | 60 | 480 |
| High | 240 | 1440 |
| Medium | 480 | 2880 |
| Low | 1440 | 4320 |

The Super Admin can change all of these values. Targets are measured in business minutes, so a Low ticket raised on Friday evening is not breached over the weekend.

## Integrity rules enforced by the database

- Foreign keys on every reference. Deleting a user sets their references to NULL, and users are soft-deleted in practice.
- Unique: user email and username, ticket number, `(mailbox, provider message id)`, Internet-Message-ID hash, refresh-token hash, report dedupe key, notification dedupe key.
- `CHECK`: a COMPLETED ticket must have `completed_at`; an outbound message cannot be QUEUED/SENT without approval; a report period must be `YYYY-MM`; SLA targets must be positive with resolution ≥ first response; business-hour windows must be valid.

## Running the database tests

The integration suite (`apps/server/test/schema.test.ts`) needs a disposable MySQL 8. For each test file it creates and drops its own `nexticket_test_*` database, so it never touches real data.

MySQL 8's default `caching_sha2_password` login will not send a password over plain TCP, so the tests connect over TLS. They verify the server against its CA, with the hostname check off because MySQL's auto-generated certificates don't name the host. This is the same code path the API uses (`DB_SSL`, `DB_SSL_CA`, `DB_SSL_VERIFY_HOSTNAME`).

The test account only needs rights on its own databases:

```sql
CREATE USER 'nexticket_test'@'127.0.0.1' IDENTIFIED BY '<random>';
GRANT ALL PRIVILEGES ON `nexticket\_test\_%`.* TO 'nexticket_test'@'127.0.0.1';
```

```bash
# Any MySQL 8 you control (copy its /var/lib/mysql/ca.pem locally first)
export TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3307 TEST_DB_USER=nexticket_test TEST_DB_PASSWORD=...
export TEST_DB_SSL=true TEST_DB_SSL_CA=/path/to/ca.pem
npm test

# Docker
npm run db:test:up
docker cp nexticket-mysql-test:/var/lib/mysql/ca.pem ./mysql-test-ca.pem
TEST_DB_SSL=true TEST_DB_SSL_CA=./mysql-test-ca.pem npm test
npm run db:test:down
```

On the development PC the test server is MySQL 8.0.46 inside the `Ubuntu-24.04` WSL distro. It listens on 127.0.0.1:3307 only. WSL stops the distro when no process is running in it, so keep a session open (for example `wsl -d Ubuntu-24.04 -u root -- bash -c "service mysql start; sleep infinity"`) while testing.
