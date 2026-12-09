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

```bash
# Option A: Docker on any machine
npm run db:test:up && npm test && npm run db:test:down

# Option B: any MySQL 8 you control (use an account allowed to CREATE/DROP databases)
TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3306 TEST_DB_USER=root TEST_DB_PASSWORD=... npm test
```
