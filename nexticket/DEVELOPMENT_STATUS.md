# NexTicket — Development Status

**Last updated:** 2026-12-12
**Current phase:** Phase 5 complete ✅ (Phases 4–5 verified against a simulated Microsoft Graph; real-tenant test pending an Azure app registration). Next: Phase 6 (ticket management and email replies).

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | ✅ Complete, verified on MySQL 8.0.46 |
| 2 | Authentication, users, roles, permissions | ✅ Complete, verified on MySQL 8.0.46 |
| 3 | Backend API and database integration (tickets) | ✅ Complete, verified on MySQL 8.0.46 |
| 4 | Outlook integration and email sync | ✅ Complete against simulated Graph; real tenant pending |
| 5 | Automatic ticket generation | ✅ Complete against simulated Graph; real tenant pending |
| 6 | Ticket management and email replies | ⬜ Next |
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

## Phase 4: Outlook / Microsoft 365 email sync

See `docs/EMAIL_SYNC.md` (it includes the Azure setup steps). Summary:

- Microsoft Graph client: app-only OAuth2, token cache keyed by tenant, client and secret, one re-sign-in on 401, retries for 429/502/503/504 (Retry-After or backoff) and network errors, timeouts. The bearer token is only ever sent to `GRAPH_API_URL`; paging links are checked before they are saved or followed. HTTPS is required in production.
- Mailboxes: add, edit, delete (a mailbox that has synced can only be disabled), test connection, list folders to choose one, send a test message. Client secrets are AES-256-GCM encrypted with a purpose label, write-only in the API, and never logged or audited.
- Sync: incremental delta queries per folder with a look-back window on the first run; resumable (link saved per page); recovers from expired sync state; read-only on the mailbox. The `inbound_emails` ledger records each email once per mailbox and once per Internet-Message-ID across mailboxes, as PENDING, FILTERED (with reason) or FAILED (retried later). Captures sender, subject, received time, ids, conversation, In-Reply-To, importance, categories, attachment flag and read state.
- Filters: global or per-mailbox include/exclude rules (6 types), built-in detection of auto-replies, bulk and spam mail, and a reply-loop guard. Regex rules are checked for catastrophic patterns and each test is cut off after 50 ms. Dry-run endpoint. Duplicate global rules are now rejected (migration 009).
- Background worker: per-mailbox interval, exponential backoff after failures (RECONNECT), health HEALTHY/WARNING/FAILED, sync logs with counts, manual sync, lease locks in `job_locks` so several server processes never sync the same mailbox at once, and runs interrupted by a crash are marked as such.

## Phase 5: automatic ticket generation

See `docs/EMAIL_SYNC.md` section 4. Summary:

- Every accepted email becomes a ticket in the same sync run, mapped as Module 04 specifies: subject, body (HTML converted to text in one linear pass), sender (linked to a user and their department), received time as created time and ticket year, conversation and Message-ID references, default MEDIUM, keyword category. The email is the first message, with recipients and the raw HTML kept for "view original".
- Replies are threaded by In-Reply-To/References, the ticket number in the subject, or the Outlook conversation. A match is used only if the sender is already part of the ticket; otherwise a new ticket notes what it referred to. Only the reply's new text is kept. A requester reply resumes a waiting ticket and reopens a recently completed one; after the reopen window it opens a new ticket that points back. Staff replies are internal and change no status.
- Attachments: type and size checked before download, saved with server-generated keys outside the database, with SHA-256 and inline content ids. Skipped ones are listed in internal history. Partial downloads are cleaned up.
- Retries: up to 5 attempts, a deleted email fails at once, emails that failed during sync are filtered on retry, and admins can retry a failed email or release a filtered one. At most 100 emails per run.
- Tickets raised before a user had an account (or under their new email) are linked to them when the account is created or the email changes.

## Test results (2026-12-12, MySQL 8.0.46 in WSL over verified TLS)

| Suite | Result | Covers |
|-------|--------|--------|
| `npm run typecheck` / `npm run build` | ✅ | |
| `test/unit.test.ts` | ✅ 47/47 | Phases 1–4 units plus: HTML to text (structure, scripts/styles/comments removed, entities, broken markup, source whitespace collapsed), linear time on hostile HTML, quoted-reply stripping, referenced Message-IDs, ticket number in subject, file-name sanitising, storage keys confined to the storage root |
| `test/schema.test.ts` | ✅ 20/20 | schema, seeds, constraints, concurrent ticket numbering |
| `test/auth.test.ts` | ✅ 32/32 | as before; the 401 sweep covers the two new email routes |
| `test/tickets.test.ts` | ✅ 41/41 | as Phase 3 |
| `test/email.test.ts` | ✅ 27/27 | as Phase 4, now also asserting that accepted mail becomes tickets in the same run |
| `test/email-tickets.test.ts` | ✅ 20/20 | against the simulated Graph server: field mapping, requester linking with department, received time as created time, raw HTML kept, requester sees the ticket and conversation; outside senders and empty subjects; replies by In-Reply-To, subject number and conversation; reply text without quoted history; waiting → in progress; cc participant allowed; a stranger quoting a ticket number gets a new ticket; staff reply internal; reopen within the window and a new related ticket after it; attachments (stored, inline, path-traversal name cleaned, .exe/oversize/item skipped without download, hashes match the files); failed download leaves no files and retries; deleted email fails at once; retry limit and admin retry; headers failed then filtered on retry; admin release; linking when an account is created or its email changes; integrity (one ticket per email, one original message, the database refuses a duplicate message, every stored file accounted for and no stray files, sequence = tickets) |
| Mutation checks | ✅ | Phases 2–4 as before, plus ten Phase 5 safeguards switched off one at a time, each caught: participant check, extension allow-list, size check before download, orphan file cleanup, reopen window, staff detection, script/style removal, late account linking, release permission, re-filter on retry |
| End-to-end on the built server | ✅ | Built server with the background worker, simulated Graph as a separate process: the worker's first sync created a ticket from an email with an attachment (file on disk), threaded the reply onto it as a requester reply with only the new text, filtered a newsletter; history created → attachments_added → email_received; no errors and no secrets in the log; scratch database and storage removed |

**Total: 187/187 tests passing.**

### Bugs found and fixed by tests

- Phase 1: reserved column name `last_value`; deadlock in ticket numbering; MySQL 8 refusing password login without TLS.
- Phase 5 (found by its own tests):
  - The HTML converter turned the indentation between tags into blank lines. Source whitespace is now collapsed as a browser would, and only tags create line breaks.
  - An email that failed while being recorded was retried again within the same sync and counted twice. It now waits for the next run.
- Phase 4 (found by its own tests):
  - Tokens were cached by tenant + client only, so a mailbox with a wrong secret passed the connection test on another mailbox's token. The cache key now includes a hash of the secret.
  - Global filter rules could be duplicated: the unique key included a NULL `mailbox_id`. Migration 009 fixes it.
  - A rejected paging link was saved before being checked, which would have broken every later sync. It is now checked first.
  - A regex that passed the static check still took 3.7 s on a crafted subject. Regex tests now run under a 50 ms V8 timeout.
  - The lease-lock upsert was ambiguous under MySQL's row-alias syntax.
- Phase 3: adding an internal note bumped the ticket version, which would have made an engineer's open edit fail as stale. Notes and requester messages now only touch `updated_at`.

## Current issues / decisions pending

1. **Deployment target**: the owner will host it on the existing server fleet. Server choice and SSH access are needed before Phase 12.
2. NexTicket currently sits inside the portfolio repository. It should probably move to its own repository before anything is pushed.
3. Docker Desktop on the dev PC crashes at startup, so tests use MySQL in the WSL `Ubuntu-24.04` distro (see `docs/DATABASE.md`).
4. Self-service "forgot password": outbound mail now works (Graph `sendMail`), but the email needs a link to a reset page, which comes with the UI. Admin-issued reset links work now.
5. ~~Unlinked tickets from people who get an account later~~ resolved in Phase 5: tickets are linked when the account is created or its email changes.
6. `resolutionMinutes` is wall-clock time. Business-hours SLA time (calendar, holidays) is Phase 8, which fills `ticket_sla`.
7. Attachments from email are stored (Phase 5). Downloading them, uploading from the app, and outbound replies come in Phase 6. Malware scanning is not wired yet: every file is `scan_status = PENDING`.
8. **Real Microsoft 365 test pending:** needs an Azure app registration (tenant id, client id, client secret, `Mail.Read` + `Mail.Send` with admin consent, ideally an application access policy). Steps are in `docs/EMAIL_SYNC.md`. Everything is tested against a simulated Graph server until then.
9. Outlook desktop (COM) and delegated sign-in mailboxes are deferred to the Windows app (Phase 12); Graph app-only covers Microsoft 365.

## Next phase (6)

Ticket management and email replies (Modules 05, 06, 17):
- Reply, reply all and forward from a ticket through Graph. Each needs explicit confirmation (draft, then approve and send; nothing goes out without approval), keeps the thread references (In-Reply-To, References, the `[TKT-…]` subject token) and records send status and time. The first reply sets the first-response time.
- "View original email" with server-side sanitised HTML.
- Attachment download with permission checks (requesters only see their own tickets' public files; infected files are blocked) and uploads with the same type and size limits.
- "Mark completed" from the reply screen.
