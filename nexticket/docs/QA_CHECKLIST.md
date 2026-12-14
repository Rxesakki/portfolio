# QA checklist (Module 24)

Each item from the spec's testing module, with the automated tests that cover it. All tests run against a real MySQL 8 database (WSL, verified TLS). Microsoft 365 runs against a simulated Graph server (`apps/server/test/helpers/fake-graph.ts`).

**Status:**
- ✅ covered by automated tests
- 🟡 covered against the simulated Graph; a real-tenant check is still pending (Azure app registration)
- 🟠 needs a manual check on a real machine

## Outlook

| Item | Status | Tests |
|---|---|---|
| Mailbox connection | 🟡 | `email.test.ts` › mailbox configuration (secret encrypted, connection test, folder list, bad credentials reported without secrets) |
| Email retrieval | 🟡 | `email.test.ts` › syncing mail into the ledger (paging, delta links, only new mail) |
| Email parsing | 🟡 | `email-tickets.test.ts` › new emails become tickets (subject, body, sender, received time, references; quoted history stripped) |
| Duplicate detection | ✅ | `email.test.ts` › an email delivered to two mailboxes is recorded once; changed old mail not recorded twice. `schema.test.ts` › prevents the same email from being ingested twice |
| Attachment handling | ✅ | `email-tickets.test.ts` › attachments (allowed, inline, unsafe, oversized, retry without orphan files). `ticket-mail.test.ts` › attachments |
| Conversation tracking | ✅ | `email-tickets.test.ts` › replies are threaded (In-Reply-To, ticket number, conversation id, cc'd participants, strangers, forged senders, reopen window) |
| Reconnection (server) | 🟡 | `email.test.ts` › resilience (token renewal when Microsoft revokes it, throttling, back-off and recovery) |

## Tickets

| Item | Status | Tests |
|---|---|---|
| Automatic creation | ✅ | `email-tickets.test.ts` › new emails become tickets |
| Manual creation | ✅ | `tickets.test.ts` › creating tickets (portal, on behalf of others, automatic category, numbering under concurrency) |
| Status transitions | ✅ | `tickets.test.ts` › status lifecycle (start work, waiting needs a reason and follow-up date, requester information resumes work, completed tickets only reopen) |
| Assignment | ✅ | `tickets.test.ts` › assignment and transfer |
| Internal notes | ✅ | `tickets.test.ts` › internal notes and history (engineers add and read; requesters cannot) |
| Email replies | 🟡 | `ticket-mail.test.ts` › replies need a draft and an explicit confirmation; reply all, forward and recipients; failed sends |
| Completion | ✅ | `tickets.test.ts` › status lifecycle › completion needs resolution notes and records time and duration; `schema.test.ts` › requires `completed_at` |
| Reopening | ✅ | `tickets.test.ts` › status lifecycle (the requester reopens within the window; after it only an engineer can); `email-tickets.test.ts` › a requester reply reopens a recently completed ticket |

## Users

| Item | Status | Tests |
|---|---|---|
| Super Admin | ✅ | `auth.test.ts` › first-time setup, protected Super Admin; `auth-hardening.test.ts` › account administration respects the target |
| IT Engineer | ✅ | `auth.test.ts` › engineers view users but administer nothing; `tickets.test.ts` › visibility and assignment |
| Normal User | ✅ | `tickets.test.ts` › normal users see only their own tickets; `access-matrix.test.ts` › a Normal User can reach exactly the reviewed routes |
| Role restrictions | ✅ | `access-matrix.test.ts` › every route as every role (403 for each route a role may not use), and the reviewed rule of every route (`test/__snapshots__/access-rules.txt`) |
| Unauthorized access attempts | ✅ | `auth.test.ts` › deny by default (401 on every protected route), audits denied access; `access-matrix.test.ts` › hostile input never causes a server error |
| Session expiration | ✅ | `auth.test.ts` › sessions (rotation, reuse detection, expiry, logout); `auth-hardening.test.ts` › absolute session lifetime |

## Reporting

| Item | Status | Tests |
|---|---|---|
| Monthly generation | ✅ | `reports.test.ts` › generating a report from real records (month-end figures) |
| PDF | ✅ | `reports.test.ts` › PDF header, file name; rendered and checked page by page in the browser (Phase 9) |
| Excel | ✅ | `reports.test.ts` › the 10 sheets and their rows, formula-safe text, IST dates |
| Sender configuration | ✅ | `reports.test.ts` › validates and saves the schedule |
| Receiver configuration | ✅ | `reports.test.ts` › validates and saves the schedule (To/Cc/Bcc, de-duplication) |
| Email delivery | 🟡 | `reports.test.ts` › the scheduler generates last month once and sends both files |
| Retry mechanism | ✅ | `reports.test.ts` › a failed delivery is retried with back-off; stops after three attempts |
| Duplicate schedule prevention | ✅ | `reports.test.ts` › two servers ticking at once send one report; `schema.test.ts` › prevents duplicate scheduled report runs |

## Database

| Item | Status | Tests |
|---|---|---|
| Connection | ✅ | `schema.test.ts` › health endpoints; `system-backup.test.ts` › MySQL health check |
| Insert / Update | ✅ | throughout; `tickets.test.ts` › editing records every changed field and bumps the version |
| Search | ✅ | `tickets.test.ts` › search and filters (and search text treated as data, `auth.test.ts`) |
| Transactions | ✅ | `schema.test.ts` › ticket numbering under concurrency, number released on rollback; `ticket-mail.test.ts` › two simultaneous sends send once |
| Backup | ✅ | `system-backup.test.ts` › backups (encrypted, verified, complete, schedule, retention, Unicode byte for byte) |
| Restore | ✅ | `system-backup.test.ts` › restore returns every record and file exactly, refuses without confirmation or with another database version; run by hand on the command line (Phase 10) |

## Desktop

| Item | Status | Notes |
|---|---|---|
| EXE build | ✅ | `NexTicket-Setup.exe` built by electron-builder (NSIS wizard, shortcuts, per user) |
| Startup | ✅ | packaged `NexTicket.exe --smoke-test=…`: starts, loads the server, signs in, keeps the sign-in encrypted (DPAPI) and still signed in after a reload; an unreachable server fails the test |
| Installation | ✅ | `apps/desktop/scripts/verify-install.ps1` on the dev PC (Windows 11): silent per-user install, program files, desktop and Start Menu shortcuts pointing at the program, listed in installed apps, the installed app reaching a server |
| Outlook reconnection | ✅ | server side: `email.test.ts` › resilience (token renewal, back-off, recovery). The desktop app does not use Outlook (Microsoft 365 is read by the server through Graph; see `docs/DESKTOP.md`) |
| API reconnection | ✅ | offline screen with automatic retry (desktop); `apps/web/src/lib/api.test.ts` (session kept through dropped connections and busy servers) |

## Deployment (Phase 12)

A 35-point script checked the Docker stack, plus 4 further checks:
- HTTPS and security headers;
- network isolation of MySQL;
- TLS to MySQL on every connection;
- no secrets in container environments;
- forged proxy headers ignored;
- real ClamAV scanning (the EICAR test file refused);
- Indian scripts in report PDFs;
- backups, the command line and the off-site copy;
- clean logs;
- the update channel, maintenance commands, and a documented restore.

See `docs/DEPLOYMENT.md`.

## Security testing (Phase 11)

See `docs/SECURITY.md`. Three independent code reviews were run (authentication and access control; untrusted input, files and data; the web app). Every finding was verified and fixed with a regression test, or recorded as an accepted risk.
