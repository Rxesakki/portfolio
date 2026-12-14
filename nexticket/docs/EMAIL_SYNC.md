# Outlook / Microsoft 365 Email Sync and Ticket Generation (Phases 4–5)

NexTicket reads support mailboxes through **Microsoft Graph** with an app registration
(application permissions, client-credentials sign-in). The server never touches OST/PST files
and never moves, deletes, flags or marks mail as read: sync is read-only. The only thing it
sends is outbound mail (a test message now; replies and reports in later phases).

Each new email is recorded once in the `inbound_emails` ledger. In the same sync run, accepted
email becomes a ticket (**TICKET_CREATED**) or is added to an existing one (**APPENDED_TO_TICKET**).
Excluded email is **FILTERED** (with the reason). Email that couldn't be read or saved is
**FAILED** and is retried (section 4).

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

## 4. Turning email into tickets (Phase 5)

**New ticket** (Module 04 field mapping):

| Email | Ticket |
|-------|--------|
| Subject | Title (`(no subject)` if empty) |
| Body | Description (HTML converted to text: scripts, styles and comments removed, entities decoded, lists and paragraphs kept; capped at 60,000 characters with a note) |
| Sender name / address | Requester. Linked to the NexTicket user with that email, including their department. The name falls back to the address's local part |
| Received date | Created date (it also decides the ticket year) |
| Conversation ID | `email_conversation_id` |
| Message-ID | `email_message_id` |
| (none) | Status OPEN, priority from `tickets.default_priority` (MEDIUM), category from the keyword rules, source EMAIL, no creator |

The email itself is stored as the ticket's first message (ORIGINAL), with recipients, importance
and categories. The raw HTML is kept for "view original"; it must be sanitised before any client renders it.

**Replies.** Before opening a ticket, the processor looks for one the email belongs to, in this order:
1. In-Reply-To / References pointing at a message or ticket NexTicket already has;
2. a ticket number in the subject (`RE: [TKT-2026-000123] …`);
3. the same Outlook conversation in the same mailbox.

A match is used **only if the sender is already part of that ticket**: the requester, anyone on an
earlier message (from, to or cc), or support staff. Anyone else gets a new ticket. The history notes
the ticket they referred to (`unverifiedThreadTicketId`), so quoting a ticket number can't put text
into someone else's ticket.

**Sender authentication (Phase 11).** The From address is chosen by whoever sends the mail, so it
only counts when the receiving Exchange vouched for it:
- `X-MS-Exchange-Organization-AuthAs: Internal` for mail from inside the organisation;
- `Authentication-Results` with `dmarc=pass` for the From domain, or `compauth=pass`, for mail
  from outside.

Exchange removes `X-MS-Exchange-Organization-*` headers from incoming mail, so they can't be forged
from outside.

An unauthenticated sender is never treated as staff, as a participant of an existing ticket, or as
a user account. Their mail becomes a new ticket (with the reference noted above). Its message is
marked **Sender not verified** in the conversation, and the history records `senderVerified: false`.

If a tenant's mail flow does not add these headers (unusual for Exchange Online), set
`email.require_verified_sender` to `false`. Check this during the first real-tenant test.

A matched reply is added as a message. Only its new text is stored: Graph's `uniqueBody` is used,
or the quoted history is removed by recognising "On … wrote:", "-----Original Message-----" and
"From:/Sent:" blocks. Then:
- **Requester reply:** a WAITING_FOR_RESPONSE ticket goes back to IN_PROGRESS. A COMPLETED ticket
  is REOPENED if it was completed within `tickets.requester_reopen_days` (7). After that, a new
  ticket is opened that refers to the old one (`relatedTicket`).
- **Staff reply:** sent from Outlook directly, it is added as internal history and changes no status.

**Attachments.**
- The metadata is checked before anything is downloaded. Skipped, with a reason in the internal history:
  - files over `attachments.max_size_mb` (25 MB);
  - extensions not in `attachments.allowed_extensions`;
  - attached emails or calendar items, and cloud links;
  - anything beyond 50 attachments.
- Accepted files are saved under `STORAGE_DIR/attachments/YYYY/MM/<uuid>`:
  - the storage key is generated by the server, never taken from the file name;
  - files are owner-only and written atomically;
  - the original name is cleaned of paths and unsafe characters.
- The SHA-256, size, type, inline flag and content id are stored in `ticket_attachments`, with scan status PENDING.
- If anything fails, files already saved for that email are deleted, so no stray files are left behind.

**Failures and retries.**
- An email that can't be read or saved is FAILED and retried on each sync, up to 5 attempts.
- An email deleted from the mailbox before it was processed is FAILED at once, with no retries.
- An email whose headers couldn't be read at sync time is filtered when it is retried, so bulk mail doesn't slip through.
- Administrators can **retry** a FAILED email (fresh attempts) or **release** a FILTERED one (it becomes a ticket on the next sync).
- Each sync turns up to 100 emails into tickets; the rest wait for the next run.

**Exactly once.**
- The email is processed while holding the mailbox's sync lock.
- Its ledger row is re-checked under a row lock in the same transaction that writes the ticket.
- The database refuses a second message for the same email (`ticket_messages.inbound_email_id` is unique).

**Late accounts.** When a user is created, or their email changes, tickets from that address that
aren't linked to anyone are linked to them, so they appear in that user's portal.

## 5. API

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
| POST `/api/email-sync/inbound/:id/retry` | `email_sync.manage` | Fresh attempts for a FAILED email (audited) |
| POST `/api/email-sync/inbound/:id/release` | `email_sync.manage` | Override the filter for a FILTERED email; it becomes a ticket on the next sync (audited) |
| GET/POST `/api/email-filters`, PATCH/DELETE `/:id` | `email_filters.manage` | Filter rules (audited) |
| POST `/api/email-filters/test` | `email_filters.manage` | Dry-run the rules on `{ from, subject, headers, mailboxId? }` |

Graph errors come back as `502 MAILBOX_ERROR` with a safe message (OAuth error code and AADSTS
number only; no tokens, secrets or Microsoft trace ids).

## 6. Not yet

- Downloading attachments, sending replies from NexTicket, and the "view original" screen with sanitised HTML: Phase 6.
- Malware scanning of attachments: status is PENDING until a scanner is added (Phase 10/11).
- Delegated (user sign-in) mailboxes and the Outlook desktop (COM) connector: the schema supports both (`auth_type`, `provider = OUTLOOK_COM`). They come with the Windows app in Phase 12, for mailboxes Graph can't reach.
- Testing against a real Microsoft 365 tenant needs the app registration above. Until then, the suite runs against a simulated Graph server (`test/helpers/fake-graph.ts`).
