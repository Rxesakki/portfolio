# NexTicket — Development Status

**Last updated:** 2026-12-09
**Current phase:** Phase 1 complete ✅. Next: Phase 2 (authentication, users, roles, permissions).

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | ✅ Complete, verified against MySQL 8.0.46 |
| 2 | Authentication, users, roles, permissions | ⬜ Next |
| 3 | Backend API and database integration | ⬜ Not started |
| 4 | Outlook integration and email sync | ⬜ Not started |
| 5 | Automatic ticket generation | ⬜ Not started |
| 6 | Ticket management and email replies | ⬜ Not started |
| 7 | Dashboard and analytics | ⬜ Not started |
| 8 | SLA and notifications | ⬜ Not started |
| 9 | Monthly reports and email scheduling | ⬜ Not started |
| 10 | System monitoring and backup | ⬜ Not started |
| 11 | Security testing and QA | ⬜ Not started |
| 12 | Windows EXE packaging and Ubuntu deployment | ⬜ Not started |

## Phase 1: what exists

- npm-workspace monorepo: `packages/shared`, `apps/server`. The portfolio site at the repo root is untouched, apart from excluding `nexticket/` from its `tsconfig.json` and ESLint config so its build ignores this folder.
- `packages/shared`: roles, user and ticket statuses (with allowed transitions), priorities, 12 categories, the permission catalogue with default role grants, and the `TKT-YYYY-NNNNNN` formatter and parser.
- MySQL schema in 8 migrations: all 26 required tables plus supporting tables (`sla_policies`, `business_calendars`, `business_hours`, `holidays`, `engineer_categories`, `email_filter_rules`, `inbound_emails`, `ticket_sequences`, `report_delivery_logs`, `job_locks`, `job_runs`, `backup_history`). See `docs/DATABASE.md`.
- Migration runner with checksums, a named lock, and detection of edited or out-of-order migrations. It ships as `dist/cli/migrate.js`.
- Server skeleton: validated env config (exits with code 78 and names the bad keys without printing their values), mysql2 pool pinned to UTC, verified TLS to MySQL with a CA file, `withTransaction`, deadlock-free ticket-number allocation, pino logger with secret redaction, Helmet, CORS allow-list, request ids, a safe error handler, `/api/health/live` and `/api/health/ready`, and graceful shutdown.

## Test results (2026-12-09)

| Suite | Result | Notes |
|-------|--------|-------|
| `npm run typecheck` / `npm run build` | ✅ pass | |
| `test/unit.test.ts` | ✅ 12/12 | ticket numbers, IST year boundary, status transitions, role-permission rules, env validation |
| `test/schema.test.ts` on MySQL 8.0.46 over TLS | ✅ 20/20, 3 runs in a row | all 26 tables, InnoDB/utf8mb4, idempotent re-run, tamper detection, ENUM sync, permission seed equals catalogue, role grants, SLA seeds, no seeded people, report defaults, UTC sessions, FKs, unique and CHECK constraints, 40 concurrent ticket numbers unique and consecutive, rollback releases the number, readiness endpoint |
| Migration CLI on a scratch database | ✅ | `db:migrate` applied 8, `db:status` all applied, built `dist/cli/migrate.js` reports up to date |
| Built-server smoke test (no DB) | ✅ | `/live` 200, `/ready` 503, unknown route 404, malformed JSON 400 without internals, missing config exits 78 |

### Bugs found and fixed by the database tests

1. `ticket_sequences.last_value` is a reserved word in MySQL 8 (window function), so migration 004 failed to parse. Renamed to `last_number`.
2. Ticket-number allocation deadlocked under concurrent creation: `INSERT IGNORE` took a shared lock, then `UPDATE` waited to upgrade it. Replaced with a single `INSERT … ON DUPLICATE KEY UPDATE`, which takes the exclusive lock directly.
3. MySQL 8's default `caching_sha2_password` refuses password login over non-TLS TCP. Added `DB_SSL_CA` and `DB_SSL_VERIFY_HOSTNAME`, so the API connects over TLS verified against the server CA. Production needs these settings too (see `.env.example`).

## Current issues

1. **Deployment target not finalised.** The owner will host it on the existing server fleet. Server choice and SSH access are still to be confirmed before Phase 12.
2. NexTicket currently sits inside the portfolio repository. It should probably move to its own repository before anything is pushed.
3. Docker Desktop on the dev PC crashes at startup, so the Docker test path (`npm run db:test:up`) hasn't been exercised here. The WSL MySQL is used instead.

## Next phase (2)

First-time Super Admin setup (one-shot, then disabled), Argon2id hashing, access tokens plus rotating refresh tokens with reuse detection, lockout, password reset, the `authenticate` and `requirePermission` middleware (deny by default), user/role/engineer management endpoints, login history, audit logging, and tests for each role including unauthorized access attempts and session expiry.
