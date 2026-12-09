# NexTicket — Development Status

**Last updated:** 2026-12-09
**Current phase:** Phase 2 complete ✅. Next: Phase 3 (backend API and database integration for tickets).

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | ✅ Complete, verified on MySQL 8.0.46 |
| 2 | Authentication, users, roles, permissions | ✅ Complete, verified on MySQL 8.0.46 |
| 3 | Backend API and database integration | ⬜ Next |
| 4 | Outlook integration and email sync | ⬜ Not started |
| 5 | Automatic ticket generation | ⬜ Not started |
| 6 | Ticket management and email replies | ⬜ Not started |
| 7 | Dashboard and analytics | ⬜ Not started |
| 8 | SLA and notifications | ⬜ Not started |
| 9 | Monthly reports and email scheduling | ⬜ Not started |
| 10 | System monitoring and backup | ⬜ Not started |
| 11 | Security testing and QA | ⬜ Not started |
| 12 | Windows EXE packaging and Ubuntu deployment | ⬜ Not started |

## Phase 1: database and skeleton

- npm-workspace monorepo: `packages/shared`, `apps/server`. The portfolio site at the repo root is untouched, apart from excluding `nexticket/` from its `tsconfig.json` and ESLint config.
- 8 SQL migrations: all 26 required tables plus supporting tables (see `docs/DATABASE.md`).
- Migration runner with checksums, a named lock and tamper detection; ships as `dist/cli/migrate.js`.
- Server skeleton: validated env, UTC-pinned pool, verified TLS to MySQL, transaction-safe and deadlock-free ticket numbering, redacting logger, health probes, safe errors, graceful shutdown.

## Phase 2: authentication, users and RBAC

See `docs/AUTH_AND_USERS_API.md` for the full endpoint list and security model. Summary:

- First-time setup (Module 09): creates one protected Super Admin, requires `NEXTICKET_SETUP_TOKEN` (mandatory in production), is race-safe, and is disabled (404) afterwards.
- Login: Argon2id, username or email, the same response and timing for unknown users and wrong passwords, lockout after 5 failures for 15 minutes (configurable), rate limit per IP + account, full login history.
- Tokens: 15-minute access JWT plus a rotating 14-day refresh token stored hashed. Replaying an old token revokes the whole session. Logout, logout-all, and a list of active sessions.
- Permissions are checked on every request from the database (deny by default via `SecureRouter`), so deactivation, role changes and role-permission edits apply immediately.
- Password change (signs out other devices), forced change for admin-set passwords, admin reset link or temporary password, invitations.
- User management (Module 08): create, edit, activate, deactivate, soft delete, unlock, change role, engineer profile (skills, categories, workload cap, availability), login history and activity per user, departments, and role-permission configuration (Super Admin role fixed).
- Protections: the initial Super Admin can't be deleted, deactivated or demoted. Admins can't lock themselves out. At least one active Super Admin must remain.
- Audit log of every administrative change, login security event and denied access attempt, with secret fields redacted.

## Test results (2026-12-09, MySQL 8.0.46 in WSL over verified TLS)

| Suite | Result | Covers |
|-------|--------|--------|
| `npm run typecheck` / `npm run build` | ✅ | |
| `test/unit.test.ts` | ✅ 15/15 | ticket numbers, IST year, transitions, role defaults, env validation (incl. production setup token), password policy, Argon2id |
| `test/schema.test.ts` | ✅ 20/20 | schema, seeds, constraints, concurrent ticket numbering |
| `test/auth.test.ts` | ✅ 32/32 | setup (token, weak password, race, disabled after); login (case-insensitive, no enumeration, history, rate limit); token attacks (malformed, tampered, foreign key, `alg:none`, expired); each role's allowed and forbidden endpoints; forced password change; denied-access auditing; live permission and role changes; deactivation cuts existing sessions; protected admin and self-lockout rules; refresh rotation and replay detection; logout, logout-all, expiry; password change signs out other devices; hashed token storage; lockout and unlock; invitations, reset links and temporary passwords; soft delete; exact public route list; 401 on every protected route without a token; no hashes in responses |
| Mutation check | ✅ | Disabling the permission check made 5 auth tests fail, so the suite really guards authorization |
| End-to-end on the built server | ✅ | migrate, then `/setup`, `/auth/login`, `/auth/me` (42 perms), security headers, 401 without token, `/setup` 404 afterwards, no errors logged |

**Total: 67/67 tests passing.**

### Bugs found and fixed by tests

- Phase 1: reserved column name `last_value`; deadlock in ticket numbering; MySQL 8 refusing password login without TLS.

## Current issues / decisions pending

1. **Deployment target**: the owner will host it on the existing server fleet. Server choice and SSH access are needed before Phase 12.
2. NexTicket currently sits inside the portfolio repository. It should probably move to its own repository before anything is pushed.
3. Docker Desktop on the dev PC crashes at startup, so tests use MySQL in the WSL `Ubuntu-24.04` distro (see `docs/DATABASE.md`).
4. Self-service "forgot password" email waits for outbound mail (Phase 4). Admin-issued reset links work now.

## Next phase (3)

Ticket API on top of the schema: create (manual/portal) with transactional numbering, ticket_history on every change, list/search/filter with per-role visibility (all / assigned / own), detail view hiding internal notes and history from normal users, assignment and transfer rules, the status lifecycle with timestamps (work started, waiting reason and follow-up, completion with resolution notes and duration, reopen), priority and category changes, internal notes, and the category/priority catalogue endpoints. Attachments, email replies and SLA come in their own phases.
