# NexTicket — Development Status

**Last updated:** 2026-12-09
**Current phase:** Phase 1 (structure, architecture, database). Code is complete; database verification is pending.

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | 🟡 Code done, unit-tested; **MySQL integration tests not yet run** |
| 2 | Authentication, users, roles, permissions | ⬜ Not started |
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
- Server skeleton: validated env config (exits with code 78 and names the bad keys without printing their values), mysql2 pool pinned to UTC, `withTransaction`, transaction-safe ticket-number allocation, pino logger with secret redaction, Helmet, CORS allow-list, request ids, a safe error handler, `/api/health/live` and `/api/health/ready`, and graceful shutdown.

## Test results

| Suite | Result | Notes |
|-------|--------|-------|
| `npm run typecheck` | ✅ pass | shared + server |
| `npm run build` | ✅ pass | |
| `test/unit.test.ts` | ✅ 12/12 pass | ticket numbers, IST year boundary, status transitions, role-permission rules, env validation |
| Built-server smoke test (no DB) | ✅ pass | `/live` 200, `/ready` 503 `not_ready`, unknown route 404, malformed JSON 400 without internals, missing config exits 78 |
| `test/schema.test.ts` (MySQL) | ⏳ **NOT RUN** | No MySQL was available on the dev machine (see Current issues). It covers: all tables created, InnoDB/utf8mb4, idempotent re-run, tamper detection, ENUM sync, permission seed equals catalogue, role grants, SLA seeds, no seeded people, report schedule defaults, UTC sessions, FKs, unique constraints, CHECK constraints, 40 concurrent ticket numbers unique and consecutive, rollback releases the number, readiness endpoint |

Phase 1 is **not** complete until `schema.test.ts` passes against a real MySQL 8.

## Current issues

1. **No MySQL for integration tests on the dev PC.** Docker Desktop crashes at startup (it cannot remove a stale `%LOCALAPPDATA%\Docker\run\dockerInference` socket file), and the `MySQL80` Windows service points at binaries that are no longer installed. To run the tests, either fix Docker and run `npm run db:test:up && npm test`, or point `TEST_DB_*` at any MySQL 8 you control (see `docs/DATABASE.md`).
2. **Deployment target not finalised.** The owner will host it on the existing server fleet. Server choice and access are still to be confirmed before Phase 12.
3. NexTicket currently sits inside the portfolio repository. It should probably move to its own repository before anything is pushed (see Next steps).

## Next steps

1. Run `schema.test.ts` against MySQL 8 and fix anything it finds, then mark Phase 1 ✅.
2. Phase 2: first-time Super Admin setup (one-shot, then disabled), Argon2id hashing, access tokens plus rotating refresh tokens with reuse detection, lockout, password reset, the `authenticate` and `requirePermission` middleware, user and role management endpoints, audit logging, and tests for each role including unauthorized access attempts.
