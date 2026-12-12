# Outlook / Microsoft 365 Email Sync (Phase 4)

NexTicket reads support mailboxes through **Microsoft Graph** with an app registration
(application permissions, client-credentials sign-in). The server never touches OST/PST files
and never moves, deletes, flags or marks mail as read: sync is read-only. The only thing it
sends is outbound mail (a test message now; replies and reports in later phases).

Each new email is recorded once in the `inbound_emails` ledger as **PENDING** (to become a ticket
in Phase 5), **FILTERED** (with the reason), or **FAILED** (could not be read; retried later).

## 1. Azure setup (once, by a Microsoft 365 administrator)

1. **Entra admin center, App registrations, New registration.** Name it `NexTicket`, single tenant, no redirect URI.
2. Note the **Directory (tenant) ID** and **Application (client) ID**.
3. **Certificates & secrets, New client secret.** Copy the value immediately. Note its expiry date: sync fails when it expires, and NexTicket shows "the client secret is wrong or expired".
4. **API permissions, Add, Microsoft Graph, Application permissions:**
   - `Mail.Read` to sync mailboxes;
   - `Mail.Send` for outbound mail (test message now; replies and monthly reports later).

   Then click **Grant admin consent**.
5. **Restrict the app to the support mailboxes (strongly recommended).** Application permissions
   otherwise cover every mailbox in the tenant. In Exchange Online PowerShell:
   ```powershell
   New-DistributionGroup -Name "NexTicket Mailboxes" -Type Security -Members helpdesk@yourcompany.com
   New-ApplicationAccessPolicy -AppId <client-id> -PolicyScopeGroupId "NexTicket Mailboxes" -AccessRight RestrictAccess -Description "NexTicket"
   Test-ApplicationAccessPolicy -AppId <client-id> -Identity helpdesk@yourcompany.com
   ```
   A mailbox outside the policy fails with "Access denied (ErrorAccessDenied)".

Enter the values in NexTicket under **Mailboxes** (Super Admin). The secret is encrypted with
`NEXTICKET_ENCRYPTION_KEY` (AES-256-GCM) before it is stored and is never returned by the API,
written to logs or put in audit entries. Back up `NEXTICKET_ENCRYPTION_KEY`: without it,
stored secrets can't be decrypted and have to be entered again.

## 2. How sync works

- **First sync:** mail received in the last `syncLookbackDays` (default 7) in the chosen folder (default Inbox).
- **Later syncs:** Graph delta queries return only new or changed mail. The delta link is saved after every page, so an interrupted sync resumes where it stopped.
- **Interval:** each mailbox has `syncIntervalSeconds` (30 s – 24 h, default 120). The background worker checks every 15 s. Admins can also start a sync by hand.
- **Duplicates:** a message is recorded once per mailbox, and an Internet-Message-ID once across all mailboxes (the same email sent to two support addresses becomes one record). Graph reporting a change to old mail (someone read it in Outlook) records nothing.
- **Only unread:** if enabled, mail that is already read when first seen is recorded as FILTERED.
- **Automatic reconnection:**
  - Expired tokens are renewed, and a revoked token gets one fresh sign-in.
  - Throttling (429) and 502/503/504 responses are retried with `Retry-After` or exponential backoff.
  - If Graph drops the sync state (410), the sync restarts from the look-back window without duplicating anything.
- **Failures:** each failed run doubles the wait before the next attempt, capped at an hour and never shorter than the interval. Retries are logged as `RECONNECT`.
- **Health:** a mailbox is HEALTHY after a clean run, WARNING after a partial run or 1–2 failures in a row, and FAILED after 3 failures in a row. Fixing the credentials resets it to UNKNOWN until the next run.
- **Several server processes:** each sync takes a lease lock in `job_locks` (5-minute lease, renewed per page). A crashed run's lease expires, and its log is marked "Interrupted" by the next run.
- **Security:**
  - The access token is sent only to `GRAPH_API_URL`. Paging links from Graph are checked against it before they are saved or followed.
  - Production refuses non-HTTPS Graph URLs.
  - Tokens are cached per tenant, client and secret, so a mailbox configured with a wrong secret can't ride on another mailbox's valid token.

## 3. Filtering (which emails become tickets)

Evaluated in this order:

1. Mail from any NexTicket mailbox address is always excluded, which prevents reply loops.
2. A matching **INCLUDE** rule accepts the mail. Use this for monitoring alerts you do want as tickets.
3. A matching **EXCLUDE** rule excludes it. The 12 seeded rules cover no-reply senders, bounces, mailing lists (`List-Unsubscribe`, `List-Id`), out-of-office replies and delivery reports.
4. Built-in detection: `Auto-Submitted` (anything but `no`), `Precedence: bulk/junk/list`, and Exchange spam confidence `X-MS-Exchange-Organization-SCL` ≥ 5.
5. Otherwise accepted.

Rule types: `SENDER_EMAIL` (exact), `SENDER_DOMAIN` (domain and its subdomains), `SENDER_CONTAINS`,
`SUBJECT_CONTAINS`, `SUBJECT_REGEX`, `HEADER_PRESENT`. Rules can be global or apply to one mailbox,
and duplicates are rejected, case-insensitively. Regex rules can't use backreferences or lookaround,
can't repeat a group that contains a quantifier or alternation, and allow at most 4 repeating parts.
Each regex test is also cut off after 50 ms, so a crafted subject can't stall the sync.
`POST /api/email-filters/test` shows what the current rules would do with a sample email.

## 4. API

| Method & path | Permission | Purpose |
|---------------|-----------|---------|
| GET/POST `/api/mailboxes` | `mailboxes.manage` | List / add mailboxes (secret write-only; `hasClientSecret` shows it is set) |
| GET/PATCH/DELETE `/api/mailboxes/:id` | `mailboxes.manage` | View / edit / delete. Changing address, tenant, client or folder restarts the delta; a mailbox that has synced mail can only be disabled, not deleted |
| POST `/api/mailboxes/:id/test` | `mailboxes.manage` | Sign in and read the folder: `{ ok, folder }` or `{ ok: false, error: { kind, message } }` |
| GET `/api/mailboxes/:id/folders?parentId=` | `mailboxes.manage` | Folders for choosing one (top level or children) |
| POST `/api/mailboxes/:id/test-send` | `mailboxes.manage` | `{ to }` sends a test message from the mailbox (audited) |
| POST `/api/mailboxes/:id/sync` | `email_sync.manage` | Manual sync: `202 { syncLogId }`; `409` if one is already running |
| GET `/api/email-sync/status` | `email_sync.view` | Health, interval and pending-email count per mailbox (no credentials) |
| GET `/api/email-sync/logs` · `/logs/:id` | `email_sync.view` | Sync history: trigger, status, counts, error |
| GET `/api/email-sync/inbound` | `email_sync.view` | The email ledger: filter by mailbox, status, text |
| GET/POST `/api/email-filters`, PATCH/DELETE `/:id` | `email_filters.manage` | Filter rules (audited) |
| POST `/api/email-filters/test` | `email_filters.manage` | Dry-run the rules on `{ from, subject, headers, mailboxId? }` |

Graph errors come back as `502 MAILBOX_ERROR` with a safe message (OAuth error code and AADSTS
number only; no tokens, secrets or Microsoft trace ids).

## 5. Not yet

- Turning PENDING emails into tickets, threading replies, and storing attachments: Phase 5 and Phase 6.
- Delegated (user sign-in) mailboxes and the Outlook desktop (COM) connector: the schema supports both (`auth_type`, `provider = OUTLOOK_COM`). They come with the Windows app in Phase 12, for mailboxes Graph can't reach.
- Testing against a real Microsoft 365 tenant needs the app registration above. Until then, the suite runs against a simulated Graph server (`test/helpers/fake-graph.ts`).
