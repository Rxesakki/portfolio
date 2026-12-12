# NexTicket — Development Status

**Last updated:** 2026-12-12
**Current phase:** Phase 3 complete ✅. Next: Phase 4 (Outlook integration and email synchronization).

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | ✅ Complete, verified on MySQL 8.0.46 |
| 2 | Authentication, users, roles, permissions | ✅ Complete, verified on MySQL 8.0.46 |
| 3 | Backend API and database integration (tickets) | ✅ Complete, verified on MySQL 8.0.46 |
| 4 | Outlook integration and email sync | ⬜ Next |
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

## Phase 3: ticket API

See `docs/TICKETS_API.md`. Summary:

- Create tickets: requesters raise their own (portal); staff raise them for users or outside contacts (linked by email). Numbers are allocated in the creation transaction. Keyword categorisation (whole words, first match by order) and the default priority come from settings.
- Visibility: all / assigned / own, combined. Tickets outside it are 404; search never widens it. Requesters get a reduced view: no internal notes, no internal history, no email or creator fields.
- Queue: filters (status, priority, category, source, assignee, requester, department, IST date range, overdue follow-ups), search (ticket number, LIKE with escaped wildcards, FULLTEXT with operators stripped), sorting, pagination, status counts.
- Edit with optimistic concurrency (`rowVersion`, 409 `STALE_TICKET`) and one history row per changed field.
- Assign / reassign / unassign (`tickets.assign`), transfer your own ticket with a reason (`tickets.transfer`), assignee list with workload.
- Lifecycle: start (auto-assigns, stamps work start and first response), waiting (reason, future follow-up), complete (resolution notes, completion time, duration), reopen (reason; requester within 7 days, engineers any time; earlier completion kept in history), back to open. Invalid transitions are 409.
- Internal notes (append-only, staff only). Requesters add information to their own ticket; a reply to a waiting ticket puts it back in progress.
- History: every change writes `ticket_history` in the same transaction. Assignment changes and notes are marked internal.
- Catalogue: statuses (colours, transitions), priorities, categories. Admins edit category names and keywords and can deactivate categories, but not the default one.

## Test results (2026-12-12, MySQL 8.0.46 in WSL over verified TLS)

| Suite | Result | Covers |
|-------|--------|--------|
| `npm run typecheck` / `npm run build` | ✅ | |
| `test/unit.test.ts` | ✅ 28/28 | Phase 1–2 units plus: keyword categorisation (whole words, regex-safe), visibility predicates, status-change rules (transitions, other engineer's ticket, supervisor override, requester reopen window), allowed actions, FULLTEXT term sanitising, LIKE escaping, IST dates (rejects 2026-02-31) |
| `test/schema.test.ts` | ✅ 20/20 | schema, seeds, constraints, concurrent ticket numbering |
| `test/auth.test.ts` | ✅ 32/32 | as Phase 2; its "every protected route answers 401 without a token" check now also covers the 18 ticket and catalogue routes |
| `test/tickets.test.ts` | ✅ 41/41 | catalogue and admin-only category edits; creation by each role (portal vs manual, linking outside contacts, forbidden fields, rejected requests use no number); 8 concurrent creations get unique sequential numbers; visibility (404 for others' tickets by id and number, engineers without `view_all` see only assigned, permission change applies immediately); filters, search, sort, pagination, IST date range, malformed filters; edits with per-field history, stale versions, no-ops; assign/transfer rules and history; full lifecycle with timestamps, waiting → requester reply → in progress, completion, invalid transitions, reopen inside/outside the window, supervisor override, two concurrent completions (one wins); notes hidden from requesters; requester history without internal entries; DB integrity (one `created` entry per ticket, lifecycle fields consistent with status, sequence = ticket count, status history replays to the current status) |
| Mutation checks | ✅ | Phase 2's permission check, plus six Phase 3 rules switched off one at a time: list visibility (4 tests fail), single-ticket visibility (5), other engineer's ticket (6), internal history filter (1), requester setting priority (5), transfer ownership (1) |
| End-to-end on the built server | ✅ | production mode on a scratch database: migrate, setup, login, create (auto category EMAIL), lookup by number, start, note, complete, search, history, catalogue, 401 without token, `no-store` header, no errors or secrets in the log; scratch database dropped |

**Total: 121/121 tests passing.**

### Bugs found and fixed by tests

- Phase 1: reserved column name `last_value`; deadlock in ticket numbering; MySQL 8 refusing password login without TLS.
- Phase 3: adding an internal note bumped the ticket version, which would have made an engineer's open edit fail as stale. Notes and requester messages now only touch `updated_at`.

## Current issues / decisions pending

1. **Deployment target**: the owner will host it on the existing server fleet. Server choice and SSH access are needed before Phase 12.
2. NexTicket currently sits inside the portfolio repository. It should probably move to its own repository before anything is pushed.
3. Docker Desktop on the dev PC crashes at startup, so tests use MySQL in the WSL `Ubuntu-24.04` distro (see `docs/DATABASE.md`).
4. Self-service "forgot password" email waits for outbound mail (Phase 4). Admin-issued reset links work now.
5. Tickets are linked to a requester account when the email matches at creation. Tickets raised before that person got an account stay unlinked; Phase 5 should link them when the account is created.
6. `resolutionMinutes` is wall-clock time. Business-hours SLA time (calendar, holidays) is Phase 8, which fills `ticket_sla`.
7. Attachments (Phase 6 with email) and outbound replies (Phase 6) are not in the API yet; the tables exist.

## Next phase (4)

Outlook integration and email synchronization: mailbox configuration with encrypted secrets, Microsoft Graph OAuth2 (client credentials), incremental sync per mailbox with the `inbound_emails` ledger (idempotent per message, duplicate Internet-Message-IDs ignored), filter rules, sync logs, and outbound mail for password resets. Graph needs an Azure app registration from the owner before it can be tested against a real mailbox; until then it's tested against a recorded/fake Graph server.
