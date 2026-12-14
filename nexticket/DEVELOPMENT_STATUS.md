# NexTicket — Development Status

**Last updated:** 2026-12-14
**Current phase:** All 12 phases complete ✅. The demo, the developer tools and the A–Z guide ([docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)) are ready. Ready for the owner to deploy on the server fleet. Still open: the real Microsoft 365 tenant test (needs an Azure app registration), code signing for the Windows installer, and the installation check on a test PC.

## Phase tracker

| Phase | Scope | Status |
|------:|-------|--------|
| 1 | Project structure, architecture, database | ✅ Complete, verified on MySQL 8.0.46 |
| 2 | Authentication, users, roles, permissions | ✅ Complete, verified on MySQL 8.0.46 |
| 3 | Backend API and database integration (tickets) | ✅ Complete, verified on MySQL 8.0.46 |
| 4 | Outlook integration and email sync | ✅ Complete against simulated Graph; real tenant pending |
| 5 | Automatic ticket generation | ✅ Complete against simulated Graph; real tenant pending |
| 6 | Ticket management and email replies | ✅ Complete against simulated Graph; real tenant pending |
| 7 | Dashboard and analytics (+ web app) | ✅ Complete, verified in the browser |
| 8 | SLA and notifications | ✅ Complete, verified in the browser |
| 9 | Monthly reports and email scheduling | ✅ Complete, verified in the browser; real tenant pending |
| 10 | System monitoring and backup | ✅ Complete, verified in the browser and on the command line |
| 11 | Security testing and QA | ✅ Complete: 3 independent reviews, access matrix, all findings fixed or recorded |
| 12 | Windows EXE packaging and Ubuntu deployment | ✅ Complete: stack verified in Docker (WSL), installer built and smoke-tested; installer not yet signed |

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

## Phase 6: ticket management and email replies

See `docs/TICKETS_API.md` (email replies, view original, attachments). Summary:

- Reply, reply all and forward from a ticket. Each is drafted first and sent only after an explicit `{ confirm: true }` from its author or a supervisor. The approval is recorded before sending, the database refuses unapproved sends, a draft is sent once, and editing withdraws an earlier approval.
- Replies stay in the thread (Graph reply actions on the original; `[TKT-…]` subject token). They fall back to a new email if the original was deleted. NexTicket's own addresses are never recipients, Bcc is kept from requesters, and the first reply sets the first-response time. Failures are recorded and can be retried.
- View original email with server-side sanitised HTML (`sanitize-html`): no scripts, handlers, forms or frames; remote images blocked and counted; inline images mapped to attachments.
- Attachments: requester and staff uploads with type, size and executable-content checks. Internal files are staff-only. Downloads check the SHA-256, are always served as a sandboxed `octet-stream` download (inline only for images on request), and infected files are blocked. Ticket files can be attached to replies (3 MB). Removal is a soft delete.
- `allowedActions` now also reports `replyByEmail` and `uploadAttachment`.
- Migration 010 adds the reply link, sending mailbox and outbound attachment list to `ticket_messages`.

## Phase 7: dashboard, analytics and the web app

See `docs/DASHBOARD_ANALYTICS_UI.md`. Summary:

- `GET /api/dashboard` with three layouts (Super Admin, IT engineer, normal user) covering every Module 10 figure, all from real records.
- `GET /api/analytics` with all 14 Module 11 measures and the 7 date filters, in IST. It counts only tickets the caller can see, and requester statistics are for `analytics.view_all` only.
- The web app (`apps/web`, React 19 + Tailwind 4 + React Router 8 + TanStack Query 5 + Recharts 3):
  - sign in, first-time setup and forced password change;
  - dashboard and analytics;
  - ticket list with search and filters;
  - ticket detail with status actions, assign/transfer, inline edits, conversation, internal notes, history, email replies (review dialog before sending, sandboxed preview, "view original") and file upload/download;
  - light, dark and system themes; layout for phones and desktops.
- Navigation and actions follow the user's permissions and the server's `allowedActions`.
- Production builds carry a strict Content-Security-Policy. Tokens are never in `localStorage`.

## Phase 8: SLA and notifications

See `docs/SLA_AND_NOTIFICATIONS.md`. Summary:

- Business-hours arithmetic: any time zone (DST-safe), multiple windows per day, holidays, a bounded search when a calendar has no working time.
- SLA per ticket as a pure function of its timeline:
  - the first-response clock;
  - the resolution clock, paused while completed and, by default, while waiting on the requester;
  - due times projected while paused;
  - targets fixed per ticket, so policy edits never rewrite history and priority changes re-target.
- `ticket_sla` is kept current on ticket view and by a one-minute worker. "SLA approaching" and "SLA breached" alerts go out once each.
- SLA configuration API and **Settings → SLA** page: targets per priority, business hours, holidays, the pause setting. Changes are audited, and open tickets are recalculated.
- Notifications derived from `ticket_history` by a worker with a cursor and per-user de-duplication: exactly once, never for the actor, never for inactive users, and only history old enough to be safely committed.
- **Notifications** page and unread badge. SLA on ticket detail and in the ticket list. The dashboard's Overdue tile opens a new `overdue` filter.
- Migration 011.

## Phase 9: monthly reports and email scheduling

See `docs/REPORTS.md`. Summary:

- Report data from MySQL for a calendar month in IST:
  - received, completed in the month, and status at month end replayed from `ticket_history`;
  - the backlog, overdue at month end, SLA, response and resolution times;
  - engineers, requesters, categories, departments and priorities;
  - the previous month and a 12-month trend.
- PDF (PDFKit) and 10-sheet Excel (ExcelJS) files named `Monthly_Ticket_Report_YYYY_MM`. They are stored under `STORAGE_DIR/reports/`. Excel text is formula-safe.
- Report scheduling: day and time in IST, sender mailbox, To/Cc/Bcc, subject and message templates with `[Month]`/`[Year]`, and the attachment format. Every change is audited. A test email can be sent.
- A server-side reports worker (lease-locked) does the following:
  - generates last month's report once per period (`dedupe_key`), even with concurrent servers;
  - catches up after downtime and moves to the next month;
  - retries failed scheduled emails after 15 and 60 minutes (3 attempts);
  - logs every attempt and notifies Super Admins of success and failure.
- History with PDF/Excel/delivery status, downloads, send again / try again, and the delivery attempts.
- **Reports** page (nav item for `reports.view`): schedule settings, Generate (optionally email), history and report detail. **Analytics** page gains PDF and Excel export of the selected range, respecting access (no requester data for engineers).
- No migration: the Phase 1 report tables already had every column needed.
- ExcelJS's outdated `uuid`/`unzipper`/`glob` are pinned to fixed versions via root `overrides`; `npm audit`: 0 vulnerabilities.

## Phase 10: system monitoring and backup

See `docs/SYSTEM_MONITORING.md` and `docs/BACKUP_AND_RECOVERY.md`. Summary:

- **System → Health:** the eight checks the spec lists (API, MySQL, Outlook connection, email sync, background workers, report scheduler, disk, backups), each Healthy / Warning / Failed with the reason and per-part details. Super Admins are notified once when a check fails.
- Every background worker records a heartbeat (`worker_heartbeats`); a clean shutdown releases it.
- **System → Logs:** stored application logs with level, source, date and text filters. Credentials are scrubbed in three layers before anything is stored; retention 30 days.
- **Backups (System → Backups, `backups` worker, `backup` command):**
  - consistent snapshot of every table plus attachment and report files;
  - one encrypted (AES-256-GCM), checksummed file per backup;
  - verified on creation and on demand;
  - daily at a set IST time with one retry, retention with "always keep the newest N", failure notifications.
- **Restore:** server command only. It requires the service stopped, the database name typed, a verified backup of the same database version, and takes a safety backup first. Backup history, logs and worker state are kept.
- Migration 012. Carried-over issue 11 (replies stuck in QUEUED) now shows on System Health.

## Phase 11: security testing and quality assurance

See `docs/SECURITY.md` (controls, findings and fixes, accepted risks) and `docs/QA_CHECKLIST.md` (every Module 24 item mapped to its tests).

- **Three independent code reviews** (authentication and access control; untrusted input, files and data; web app): no critical issues, no broken per-ticket access control. Each finding was verified, fixed test-first and, where it matters, mutation-checked.
- **Fixed:**
  - sign-in lockout race and rate-limit keys (atomic attempt reservation);
  - token refresh limited per session instead of per office IP;
  - Super Admin accounts protected from delegated user admins, and no self role change;
  - forged inbound email senders (Exchange authentication results decide; unverified mail becomes a new, marked ticket);
  - backup Unicode corruption plus content hashes in verification;
  - one answer for every failed sign-in;
  - reset links voided by a password change;
  - 30-day absolute session lifetime;
  - setup token always required;
  - analytics export date validation;
  - SQL redacted from logs;
  - forwards hidden from requesters;
  - restore from a private verified copy;
  - the web app keeps the session through network failures;
  - notification links checked.
- **New:**
  - self-service "Forgot password?" (emailed single-use link, same answer for every account);
  - a reset and invitation page in the web app;
  - "Sender not verified" mark in conversations;
  - `APP_PUBLIC_URL`, `LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE` and `SESSION_MAX_AGE_DAYS` settings.
- **Black-box tests:**
  - every route called as every role (exact 403s);
  - hostile input to every route (no 5xx);
  - a reviewed inventory of every route's access rule that fails on unreviewed changes;
  - the exact route list a Normal User can reach.
- Migration 013. `npm audit`: 0 vulnerabilities.

## Phase 12: Windows app and Ubuntu deployment

See `docs/DEPLOYMENT.md` and `docs/DESKTOP.md`.

**Ubuntu deployment (Module 23):**
- **Multi-stage `Dockerfile`:** an API image (Node 24, tini, Noto fonts, unprivileged user, health check, migrations on start, maintenance commands via `run`) and a web image (Nginx).
- **`deploy/docker-compose.yml`:**
  - Nginx is the only published service; MySQL 8.4 and ClamAV sit on an internal network;
  - TLS is required between the API and MySQL, verified against MySQL's own CA;
  - secrets are Docker secrets loaded from `fleet-secret` by `start.sh`, never written to files.
- **Nginx:** HTTPS (TLS 1.2/1.3), HSTS, `frame-ancestors`/`X-Frame-Options`, no version, access log without query strings, forged `X-Forwarded-For` replaced, SPA fallback, asset caching, `/desktop/` update channel.
- **Scripts:**
  - `init-secrets.sh` creates any missing secrets in the fleet store and never overwrites them;
  - `start.sh`;
  - `backup-offsite.sh` with a systemd timer (append-only rsync).
- **Server:**
  - `*_FILE` secrets;
  - **ClamAV attachment scanning**: uploads scanned on arrival (infected refused), a background worker for inbound mail and retries, a System Health check, and admin alerts;
  - **report PDFs in Indian scripts**: runs of Tamil, Devanagari and six more scripts are drawn with their own Noto fonts, so mixed text works.

**Windows app (Module 22, `apps/desktop`):**
- Electron shell around the central server; `NexTicket-Setup.exe` built by electron-builder (NSIS wizard, shortcuts, per user).
- First-run server address (HTTPS only); sign-in kept encrypted with Windows DPAPI and served only to the server's own pages.
- Navigation locked to the server; offline screen with automatic reconnection.
- Logs (14 days, tokens removed); start at Windows sign-in; graceful shutdown.
- Update-ready (`electron-updater` from the server's `/desktop/`); a smoke-test mode.
- The web app uses the desktop bridge when present: the sign-in is kept and the client type is DESKTOP.

## After Phase 12: demo, tools and the A–Z guide (2026-12-14)

**Guides:**
- [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md): every step from this PC to production, A–Z, with the expected output of each.
- [docs/DEMO.md](docs/DEMO.md): a 15-minute demo script with 19 screenshots (`docs/images/demo`).
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).
- `README.md` is now the entry point: commands, project map, document index.

**Tools** (`tools/`, run as npm scripts from the `nexticket` folder):

| Command | What it does |
|---|---|
| `setup:db` | Test MySQL in WSL. Settings go to `.local/dev.env` (git-ignored), not the temporary folder used before |
| `test:all` | Every suite. Results go to `artifacts/test-results` |
| `demo` | A one-command demo. Details below |
| `demo:email`, `demo:screenshots`, `demo:stop` | Send a live email to the demo mailbox, screenshot the main screens, stop a demo left running |
| `artifacts` | Gathers the Windows installer, the demo's PDF/Excel reports, and a server release package (`git archive` of the committed project) |
| `admin` | Super Admin command line for departments, users (invitation links), unlock, reset links and mailboxes, until those screens exist (item 20 below). The password and the client secret are typed hidden and never stored |

What `npm run demo` sets up:
- its own database (`nexticket_test_demo`);
- the real API with all workers;
- a simulated Microsoft 365 mailbox, which reuses the test suite's fake Graph server;
- sample people, 12 tickets spread over past weeks, emails, November's report and a backup.

**Generated outputs:**
- generated files go to `artifacts/` (git-ignored, explained in `artifacts/README.md`);
- this PC's secrets go to `.local/` (git-ignored);
- only the demo screenshots used by the docs are committed.

**Verified:**
- **Demo, end to end:**
  - the demo started from scratch;
  - a live email became TKT-2026-000012 (Network, Divya);
  - a reply was reviewed and sent, and appeared in the simulated mailbox's sent items;
  - reports and analytics were exported;
  - all 19 screenshots were checked.
- **`npm run admin` against the demo:**
  - listed departments, users and mailboxes;
  - added a department and an invited user; the invitation link was completed in the browser (the password rule refused one containing the username, then "Password set"), and the user became ACTIVE;
  - unlocked an account locked by 6 wrong passwords;
  - issued a reset link;
  - replaced the mailbox secret: a wrong secret gave "the client secret is wrong or expired", and the right one gave "Connection test: OK";
  - unknown departments and users are refused with a clear message.

**Bug found while preparing the demo (fixed):**
- The monthly report counted a ticket as "Overdue at month end" when it was due *later* in a month still in progress.
- Overdue is now measured at the end of the period, or at the current time for the current month.
- A new test, `reports.test.ts` › "a month still in progress", covers it.

## Test results (2026-12-14, MySQL 8.0.46 in WSL over verified TLS)

| Suite | Result | Covers |
|-------|--------|--------|
| `npm run typecheck` / `npm run build` | ✅ | shared, server and web |
| `apps/server` unit, schema, auth, tickets, email, email-tickets, ticket-mail, analytics | ✅ 234/234 | as Phase 7 (auth's 401 sweep now also covers the 10 SLA and notification routes) |
| `apps/server` `test/sla-math.test.ts` | ✅ 11/11 | IST conversion; adding business minutes within a day, overnight, over weekends and holidays, from a Saturday night, zero minutes; counting between instants; lunch-break windows; a DST zone (London, March); no working time gives no due date; SLA: open within target, late first response, on-target completion is not a breach, pause while waiting (and with pausing off), projected due while paused, reopen resumes and can breach, running periods from history |
| `apps/server` `test/sla-notifications.test.ts` | ✅ 18/18 | targets from the policy and IST business-hours due times; staff see SLA and requesters don't; policy edits only affect new tickets; priority change re-targets; pause and the pause setting; holiday and hours changes move due times; configuration validation, admin-only access and audit; no SLA without an active policy; approaching then breached alerts, once each, to the right people; overdue filter and dashboard; completed tickets' results kept and skipped afterwards; each notification type to the right recipients and never to the actor (including an engineer raising or picking up a ticket); a requester's own reply doesn't notify them; exactly-once on rerun and cursor replay; writing the same notification twice is a no-op; waiting for history to settle; deactivated users skipped; own-only notification API with read and read-all |
| `apps/server` `test/reports.test.ts` | ✅ 17/17 | overdue at month end for a month still in progress (tickets due later this month are not overdue); next run time in IST (including month and day edges), previous month by the IST calendar, placeholders and file names, PDF text without a Unicode font; a November report from fixed 2025 records: received/completed/open/in progress/waiting/pending at month end (a ticket completed in December is still open in November, October backlog included, October ticket completed in November counted); PDF header and file names; the 10 Excel sheets and their rows; a `=HYPERLINK(...)` subject stays text; IST times in Excel; files stored outside the database; previous-month preview; future and invalid months refused; concurrent generation refused; report permissions; schedule validation and saving (receivers de-duplicated, next run on the 1st at 09:00 IST); test email; two servers ticking at once generate and send one report with both files, the right subject, message and Cc, then move to next month and never repeat; a failed send is logged, notified and retried after the wait, not before; retries stop at 3 and an admin can resend; files over 3 MB are not sent and the reason is logged; history shows sender, receivers and statuses; PDF-only schedules; analytics export as Excel and PDF with requester data only for admins |
| `apps/server` `test/system-backup.test.ts` | ✅ 26/26 | threshold rules (workers, disk, backups, mailboxes); credential scrubbing (bearer, JWT, `client_secret=`, URL passwords, sensitive field names) and storage through the real logger; logs API filters and access; heartbeats (success, failures, recovery, shutdown release of the process's own workers only); the eight health checks, workers failed until they run, stuck replies, no secret in the response, access; failure alerts once and again only after recovery; log retention; backup in the background, encrypted (no readable text), verified, complete; one at a time; verification catches a changed byte, an outside copy, another key, wrong row counts and a cut-short archive; restore refuses a wrong confirmation and another database version; restore returns every table to an exact snapshot (timestamps, binary secrets, JSON, generated columns, Unicode), brings back a deleted file, keeps history, takes a valid safety backup; the safety backup goes back again; daily schedule once a day, retry after 30 min and not before, off, notifications; retention keeps the newest verified; interrupted runs; settings validation, audit, access |
| `apps/server` `test/access-matrix.test.ts` | ✅ 12/12 | every route as every role (403 before any input is read); no 5xx for hostile input on any route, for any role or without a token; malformed JSON; reviewed rule inventory; the Normal User route list |
| `apps/server` `test/auth-hardening.test.ts` | ✅ 13/13 | concurrent guesses limited to the allowed tries whatever the spelling; lock expiry; one answer for unknown, wrong, locked and inactive; rate limits ignore case and spaces; refresh limited per session (four people behind one IP); reset links voided by a password change; absolute session lifetime; Super Admin accounts safe from delegated user admins; no self role change; delegation still works for ordinary accounts; forgot password (emailed single-use link, sessions signed out, same answer for every account, newer link replaces older) |
| Phase 11 additions elsewhere | ✅ | sender authentication (unit), forged staff and requester senders, DMARC-passed outside mail, the switch-off setting; forwards hidden from requesters; analytics export dates; SQL redaction in logs; Unicode byte-for-byte backups and content hashes |
| `apps/server` `test/malware.test.ts` | ✅ 5/5 | ClamAV protocol (ping, clean, found with the marker split across chunks, scanner error, unreachable); clean upload CLEAN, infected upload refused with nothing left behind; scanner down → PENDING, then the worker finds it INFECTED, the download is blocked and the admin alerted; errors retried after an hour; health check not configured / healthy / failed |
| Phase 12 additions elsewhere | ✅ | secrets from `*_FILE` (trimmed, both-set refused, unreadable file refused, no values in errors); script runs for report PDFs (8 scripts, joiners, mixed text) |
| `apps/desktop` | ✅ 6/6 | server address rules (https only, localhost http, no credentials or paths), settings parsing, navigation lock (server in app, other links to the browser, `file:`/`javascript:`/custom protocols refused, look-alike hosts), sign-in served only to the server's pages, daily logs without tokens and with old files removed |
| `apps/web` | ✅ 26/26 | as Phase 11 plus the desktop bridge (sign-in kept by the app, DESKTOP client type, nothing in page storage) |
| Deployment stack (Phase 12) | ✅ 35 + 4 | in WSL Docker on a clean stack: see `docs/DEPLOYMENT.md` › Checks after deployment; plus the update manifest served, maintenance commands without a second server, a documented restore bringing deleted tickets back, and the stack healthy afterwards |
| Windows app (Phase 12) | ✅ | the packaged `NexTicket.exe` smoke test: loads the server, desktop bridge present, signs in, the sign-in stored encrypted, still signed in after a reload, server records DESKTOP sessions; an unreachable server fails (exit 1). Installed on the dev PC (Windows 11) with `apps/desktop/scripts/verify-install.ps1`: installer exit 0, program in the user's folder, desktop and Start Menu shortcuts pointing at it, listed in installed apps, and the installed copy reached a server |
| `apps/web` (Phase 11) | ✅ 25/25 | as Phase 10 plus forgot password, the reset page (token from the fragment, removed from the address bar, mismatch check, invalid link), and the session surviving network failures and busy servers |
| Mutation checks | ✅ | earlier phases as before; Phase 11: sender verification (two caught, one equivalent: staff status is already gated by the participant check), the route inventory (weakening one rule fails two tests). Fifteen Phase 10 safeguards switched off one at a time, each caught (restore confirmation, database version check, generated columns left out, history kept on restore, row-count check, checksum check, keep-newest retention, retry wait, safety backup, retention in the daily run, bearer scrubbing, sensitive field masking, request lines skipped, worker lateness, heartbeat recording). Two first slipped through and got new tests; one more is equivalent (the failure-alert condition is already implied). Eight Phase 9 safeguards switched off one at a time, each caught (once-per-month key, retry wait, retry limit, 3 MB limit, status at month end, requester data for admins only, formula-safe Excel text, future months). The retry wait first slipped through; its test now uses the database clock. Also twelve Phase 8 safeguards switched off one at a time, each caught (holidays, pause, on-target rule, actor exclusion, inactive users, settle window, breach alert once, fixed targets, SLA hidden from requesters, own notifications only, no re-sending, database-clock stamps). Four of these first slipped through; new tests now cover them |
| In the browser (Phase 11) | ✅ | Scratch database seeded through the API. "Forgot password?" from the sign-in page, the confirmation, and the reset email received by the simulated mailbox, with no link or token in the server log. A reset link opened the reset page, which removed the token from the address bar; the new password then signed in. A forged email using an engineer's address became its own ticket, not linked to the account, and marked "Sender not verified" in the conversation. Scratch database removed |
| In the browser and command line (Phase 10) | ✅ | API with workers on, the simulated Microsoft 365 server and a scratch database seeded through the API: Health showed all eight checks with live data (the daily backup had already run by itself; the report email off as a Warning); Logs listed and expanded entries; Back up now made a verified backup; restore dialog shows the command. Command line: `verify` refused a backup made with another key; `create`, `list`; `restore` refused while the service ran and with a wrong confirmation, then restored 38 tables after a safety backup, undoing a deleted ticket and a changed title; afterwards Health correctly reported the test mailbox's secret as undecryptable under the new key (the documented key requirement) and history showed the "Before restore" backup; no script errors; scratch database removed |
| In the browser (Phase 9) | ✅ | API with workers on and the simulated Microsoft 365 server, scratch database seeded through the API: saved the schedule (sender, two To, one Cc) and saw the next run; sent a test email; generated November 2026 with email: the simulated mailbox received the right subject, receivers and both files; report detail shows month-end figures, previous month, sender, receivers and the attempt; history lists files and email status; the PDF was rendered and checked page by page (tiles, comparison, trend chart, tables continuing across pages with headers, footers); Analytics Excel export downloaded; a regenerated report matched Analytics for the same month exactly; no script errors; scratch database removed |
| In the browser (Phase 8) | ✅ | API with workers on, a scratch database seeded through the API: SLA column and states in the ticket list; a ticket showing first response Met and resolution Overdue; notification badge and page filled by the background worker ("New ticket", requester reply, then SLA breaches after the SLA worker's pass); clicking a notification opens the ticket and marks it read; Settings → SLA: saved a target, added a holiday, targets shown in business hours; no script or server errors; scratch database removed afterwards |

**Total: 376/376 tests passing (344 server, 26 web, 6 desktop; re-run with `npm run test:all` after the demo work), plus the 39 deployment checks and the Windows app smoke test.**

### Bugs found and fixed by tests

- After Phase 12 (found while preparing the demo): "Overdue at month end" counted tickets due later in a month still in progress. Fixed and tested.
- Phase 1: reserved column name `last_value`; deadlock in ticket numbering; MySQL 8 refusing password login without TLS.
- Phase 12 (found by running the real stack):
  - **MySQL 8.4 refused the API's password sign-in without TLS** (`caching_sha2_password`). Fixed with TLS required to MySQL and verified against MySQL's CA. The server's refusal to fetch an RSA key over plain TCP was correct.
  - **The Docker build missed `tsconfig.base.json`.**
  - **Nginx's default access log**, with query strings, was still written alongside the new format.
  - **Report PDFs showed Tamil names as empty boxes.** Noto Sans has no Indian scripts, and the script fonts have no Latin letters. Fixed by drawing each script run in its own font; checked page by page.
  - **`docker compose run api <command>` would have started a second API** instead of the command.
  - **`init-secrets.sh` relied on a guessed `fleet-secret list` format** and could have overwritten an existing encryption key. It now checks with `fleet-secret get`.
  - **The portfolio repository's `build/` ignore rule hid the Windows app icon.**
- Phase 11 (found by the reviews and confirmed by tests that failed first):
  - **Sign-in lockout race:** concurrent guesses were all checked before any failure was recorded.
  - **Rate limits:** sign-in was keyed on the raw identifier, so case and spaces made new buckets; refresh was keyed per office IP.
  - **Delegated user admins** could reset a Super Admin's password; the test showed the takeover live.
  - **Forged inbound senders** were trusted as staff or participants.
  - **Backup reader** corrupted multi-byte text split across chunks, and verification couldn't notice. This was my own Phase 10 bug: its Unicode test text was too short to cross a chunk boundary.
  - Reset links survived a password change, and sessions had no absolute lifetime.
  - Analytics export dates weren't validated.
  - A network blip during token refresh signed users out.
  - Requesters could see forwards.
  - The web app had no page for reset or invitation links.
  - Found while testing: tests hard-coded the database version (updated to read it). Python edit scripts twice turned `\n` escapes into real line breaks; caught by the compiler each time.
- Phase 10:
  - **Backups silently left out every `created_at`/`updated_at` column.** Generated columns were excluded with `EXTRA LIKE '%GENERATED%'`, but MySQL marks `DEFAULT CURRENT_TIMESTAMP` columns `DEFAULT_GENERATED`. Restored rows would have had the restore time as their creation time. Caught by the exact-snapshot restore test; now uses `GENERATION_EXPRESSION`.
  - The restore command would have refused for up to 2 minutes after a clean stop (recent heartbeats). Found while running it by hand; a clean shutdown now releases the process's workers.
  - A failing backup folder threw instead of recording a failed backup. Caught by the schedule test.
  - Tests left a temporary folder behind per run since Phase 5 (58 found); a global teardown now removes them.
  - An interrupted mutation run left one mutation in `src/backup/service.ts`. Found by comparing with the saved original before continuing, and restored; the check was re-run with the original restored automatically on exit.
- Phase 9:
  - **Repository fix:** the `.gitignore` rule `storage/` (meant for uploaded files) also matched the source folder `apps/server/src/storage/`. So `attachment-store.ts` and `attachment-policy.ts` were never committed in Phases 5–8, and a fresh clone would not have built. The rules for runtime data (`/storage/`, `/apps/server/storage/`, and the same for `backups`) are now anchored, and both files are committed. A check that every relative import in the repository resolves to a tracked file now passes.
  - The test for "wait before retrying" passed even with no wait: the fake clock in the test was far behind the database clock that stamps attempts. Caught by a mutation check; the test now uses real time.
  - Caught in review before the first run: the PDF footer, drawn inside the bottom margin, would have made PDFKit add a blank page after every page. The footer is now written with the margin lifted; the rendered PDF has no blank pages.
  - Also from review: a send interrupted by a server restart would have stayed "Sending" forever and blocked retries. A send that has been in progress for over 10 minutes is now treated as interrupted.
  - A test expectation for the next run time on 28 February was wrong (23:45 IST is still ahead at 18:00 UTC); the code was right.
- Phase 8:
  - The SLA worker stamped "last calculated" with the app server's clock but compared it with database time. Under clock skew (Windows vs WSL MySQL here) completed tickets were recalculated forever. It now uses the database clock.
  - `notify()` reported duplicates as new: the MySQL driver counts matched rows. It now skips existing recipients and reports only new ones.
  - The SLA settings page showed 1,440 business minutes as "1d"; it now shows business hours ("24h").
  - Two design fixes before release:
    - a convoluted "breaches are permanent" SQL that MySQL's left-to-right update order made wrong (removed: the computation is a pure function of the timeline);
    - the notification cursor could skip events committed out of order (it now reads only settled history).
  - A mutation-test script bug overwrote `src/sla/service.ts`: two files share that name and the backups were keyed by name. Caught at once, rebuilt from the written source, verified, and the script now keys backups by full path.
- Phase 7 (found in the browser):
  - In dark mode the email preview in the send dialog was blank: the dark colour scheme reached into the frame (white text on white). Email frames now declare their own light scheme.
  - Month labels on the growth chart collided; axes now use short labels and drop colliding ones.
  - Filter dropdowns stretched to full width.
  - Chart tooltips said "1 tickets".
  - Not-found pages offered a pointless "Try again".
- Phase 7 (found by tests): the analytics fixture first placed an "open now" ticket inside the measured month; fixed tickets moved to 2025 so the test stays correct in any year.
- Phase 6: a mutation check showed the "downloads are always octet-stream" rule wasn't really tested, because uploaded files default to that type anyway. A test on an inline image now covers it.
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
4. ~~Self-service "forgot password"~~ resolved in Phase 11: emailed single-use link and a reset/invitation page. Needs `APP_PUBLIC_URL` and a connected mailbox to send from.
5. ~~Unlinked tickets from people who get an account later~~ resolved in Phase 5: tickets are linked when the account is created or its email changes.
6. `resolutionMinutes` is wall-clock time. Business-hours SLA time (calendar, holidays) is Phase 8, which fills `ticket_sla`.
7. ~~Malware scanning~~ done in Phase 12 (ClamAV). Was: every file is `scan_status = PENDING` (downloads allowed, INFECTED blocked). Not done in Phases 10–11: a scanner (ClamAV) belongs in the Phase 12 server image, and the hook will be wired then.
8. **Real Microsoft 365 test pending:** needs an Azure app registration (tenant id, client id, client secret, `Mail.Read` + `Mail.Send` with admin consent, ideally an application access policy). Steps are in `docs/EMAIL_SYNC.md`. Everything is tested against a simulated Graph server until then.
9. **Outlook COM in the desktop app: not built, by decision.** All mailboxes are Microsoft 365 and the server reads them through Graph, which needs no Outlook and works with every PC off. A COM component would only be needed for on-premises Exchange or PST-only mailboxes.
10. Outbound attachments are limited to 3 MB per email (Graph's inline limit); larger files need Graph upload sessions (not yet). This applies to replies and to report emails; an oversized report is not sent and the reason is logged.
11. A reply stuck in QUEUED (server crashed between approval and Graph's answer) is not resent automatically, to avoid a double send. System Health now flags it after 10 minutes; a screen to resolve it (mark sent / send again) is still to come.
12. ~~Report PDF fonts~~ done in Phase 12: the image has Noto fonts, and Indian scripts are drawn with their own fonts (mixed text works). Other scripts (for example Arabic or CJK) would need their Noto fonts added the same way.
13. **Keep `NEXTICKET_ENCRYPTION_KEY` safe and unchanged.** Backups and stored mailbox secrets can only be read with it. It belongs in the fleet's secret store, apart from the backups.
14. Restore is a server command by design (destructive; the service must be stopped). The web page shows the exact command.
15. ~~Off-server backups~~ done in Phase 12: `deploy/backup-offsite.sh` and its systemd timer. The owner sets `OFFSITE_TARGET` (for example a backup folder on another fleet node).
16. **Accepted risks** (details in `docs/SECURITY.md`; the clickjacking and trusted-proxy items were done in Phase 12):
    - the web client's refresh token is in `sessionStorage` (the Windows app uses DPAPI);
    - a duplicated browser tab signs both tabs out;
    - `style-src 'unsafe-inline'` for charts;
    - engineers see all tickets by default (policy).
17. The ticket Details panel shows a forged sender's display name; the "Sender not verified" mark is in the conversation only.
18. **The Windows installer isn't code-signed.** SmartScreen will warn until it is: a code-signing certificate (or Azure Trusted Signing) is needed. Installation was verified on the dev PC (Windows 11) with `apps/desktop/scripts/verify-install.ps1`; NexTicket 1.0.0 is installed there now (uninstall from Settings → Apps if not wanted).
19. **Docker Engine was installed in the dev PC's WSL Ubuntu** (`docker.io`, `docker-compose-v2`, `docker-buildx`) to verify the stack. It's not needed for development; remove it with `sudo apt remove docker.io docker-compose-v2 docker-buildx`.
20. **Admin screens for users, departments and mailboxes are not built in the web app.** These are managed through the API (Phases 2 and 4).
    - Until the screens exist, use `npm run admin` (tools/admin.mjs, see GETTING_STARTED step P).
    - Invitation and reset links it issues are completed in the web app.

## Handover: what the owner does next

The full order of work, with commands and expected output, is in **[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)**. In short:

1. **Choose the server** in the fleet; then follow `docs/DEPLOYMENT.md`:
   - `init-secrets.sh`;
   - fill in `nexticket.env`;
   - TLS certificate;
   - `start.sh`;
   - first Super Admin with the setup token.
2. **Azure app registration** for Microsoft 365 (see `docs/EMAIL_SYNC.md`). Then add the mailbox and run the real-tenant checks, including `email.require_verified_sender` with real headers.
3. **Off-site backups:** set `OFFSITE_TARGET` and enable the timer.
4. **Windows app:**
   - code-sign `NexTicket-Setup.exe`;
   - check it on a staff PC (it installs per user, without administrator rights);
   - publish it in `DATA_DIR/desktop` for updates.
5. **Follow-ups:**
   - Users, departments and mailbox screens in the web app (recommended before a large rollout; `npm run admin` covers them until then);
   - an HttpOnly-cookie session for the web client;
   - showing the unverified-sender mark in the ticket Details panel.
