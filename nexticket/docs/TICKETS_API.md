# Tickets & Catalogue API (Phases 3 and 6)

All endpoints are under `/api`, need `Authorization: Bearer <accessToken>`, and return JSON.
Errors use the common shape `{ "error": { "code", "message", "details?" } }`.
`:ref` is either the numeric id or the ticket number (`TKT-2026-000001`, case-insensitive).

## Who sees what

| Permission | Tickets visible |
|------------|-----------------|
| `tickets.view_all` (Super Admin, IT Engineer) | every ticket |
| `tickets.view_assigned` | tickets assigned to the user |
| `tickets.view_own` (Normal User) | tickets the user is the requester of |

Grants combine. A ticket outside the user's set answers **404**, never 403, so its existence isn't revealed;
search and filters only ever narrow this set.

Requesters (users without `view_all`/`view_assigned`) get a reduced view: no category source, creator,
or email references; no internal notes; history without internal entries (notes, assignment changes and their reasons).

## Endpoints

| Method & path | Access | Purpose |
|---------------|--------|---------|
| GET `/tickets` | any ticket-view permission | Queue: filters, search, sort, pagination (below) |
| GET `/tickets/summary` | any ticket-view permission | `{ byStatus }` counts within what the user can see |
| GET `/tickets/assignees` | `tickets.assign` or `tickets.transfer` | Active engineers and admins with open-ticket count, availability, workload cap, categories |
| POST `/tickets` | `tickets.create` | Create a ticket (below) |
| GET `/tickets/:ref` | any ticket-view permission | Detail, plus `allowedActions` for the current user |
| PATCH `/tickets/:ref` | `tickets.edit` | Edit title, description, priority, category, department. Needs `rowVersion` |
| POST `/tickets/:ref/assign` | `tickets.assign` | `{ assigneeId \| null, reason?, rowVersion? }` assign, reassign or unassign |
| POST `/tickets/:ref/transfer` | `tickets.transfer` | `{ assigneeId, reason, rowVersion? }` hand your own ticket to another engineer |
| POST `/tickets/:ref/status` | `tickets.update_status` / `complete` / `reopen` / `reopen_own` | Lifecycle (below) |
| GET / POST `/tickets/:ref/notes` | `tickets.notes_internal` | Internal engineer notes (append-only) |
| GET `/tickets/:ref/messages` | any ticket-view permission | Conversation. Requesters see inbound and sent messages only |
| POST `/tickets/:ref/messages` | `tickets.add_info` | Requester adds information to their own open ticket |
| GET `/tickets/:ref/history` | `tickets.history_view` or `tickets.history_view_own` | Full history (staff) or non-internal history of your own ticket |
| POST `/tickets/:ref/replies` | `tickets.reply_email` | Draft a reply, reply all or forward (nothing is sent) |
| GET / PATCH / DELETE `/tickets/:ref/replies/:id` | `tickets.reply_email` (author or `tickets.assign`) | View, edit or discard a draft or failed reply |
| POST `/tickets/:ref/replies/:id/send` | `tickets.reply_email` (author or `tickets.assign`) | `{ "confirm": true }`: approve and send |
| GET `/tickets/:ref/messages/:id/original` | any ticket-view permission | The email as received or sent, with sanitised HTML |
| GET `/tickets/:ref/attachments` | `attachments.download` | Files on the ticket (requesters: public files only) |
| POST `/tickets/:ref/attachments?filename=&visibility=` | `attachments.upload` | Upload (raw body, `Content-Type: application/octet-stream`) |
| GET `/tickets/:ref/attachments/:id/download[?inline=1]` | `attachments.download` | Download (checksum verified) |
| DELETE `/tickets/:ref/attachments/:id` | `tickets.edit` | Remove a file (soft delete; the file is kept for audit) |
| GET `/catalog/statuses` | signed in | Statuses with colour and allowed transitions |
| GET `/catalog/priorities` | signed in | Priorities by urgency |
| GET `/catalog/categories` | signed in | Active categories; admins (`settings.manage`) also get keywords, order and inactive ones |
| PATCH `/catalog/categories/:code` | `settings.manage` | Name, description, keywords, sort order, active. The default category can't be deactivated |

## Creating tickets

```json
POST /api/tickets
{ "title": "VPN not connecting", "description": "…", "category": "VPN", "priority": "HIGH",
  "requester": { "userId": 12 } | { "name": "Visitor", "email": "v@example.com" },
  "assigneeId": 7, "departmentId": 3 }
```

- Only `title` is required. Text is trimmed and control characters are stripped; newlines are kept.
- Normal users raise tickets for themselves (`source = PORTAL`). They can't set `priority`, `departmentId`,
  `requester` or `assigneeId` (403).
- Staff (`tickets.edit`) may raise tickets for a user or an outside contact (`source = MANUAL`).
  An outside contact whose email matches a NexTicket user is linked to that user, so it shows in their portal.
- `assigneeId` needs `tickets.assign`; assignees must be active IT engineers or Super Admins.
- Priority defaults to the `tickets.default_priority` setting (MEDIUM).
- Without a category, keywords pick one: categories are tried in sort order and the first whole-word or phrase
  match wins (`vpn` matches "VPN down", not "vpnclient"). No match uses `tickets.default_category` (OTHER).
- The number is allocated inside the creation transaction: unique, sequential per IST year, and a failed
  request uses no number.

## Lifecycle

`POST /tickets/:ref/status` with one of:

| Body | Effect |
|------|--------|
| `{ "status": "IN_PROGRESS" }` | Start working. Sets `workStartedAt` once; clears waiting fields |
| `{ "status": "WAITING_FOR_RESPONSE", "waitingReason": "…", "followUpAt": "2026-12-15T10:00:00+05:30" }` | Reason required; follow-up optional, in the future, within a year |
| `{ "status": "COMPLETED", "resolutionNotes": "…" }` | Sets `completedAt` and `resolutionMinutes` (wall-clock from creation) |
| `{ "status": "REOPENED", "reason": "…" }` | Clears the completion fields, increments `reopenedCount`; history keeps the earlier completion |
| `{ "status": "OPEN", "reason": "…"? }` | Return an in-progress ticket to the queue |

Allowed transitions: OPEN → IN_PROGRESS / WAITING / COMPLETED; IN_PROGRESS → WAITING / COMPLETED / OPEN;
WAITING → IN_PROGRESS / COMPLETED; COMPLETED → REOPENED; REOPENED → IN_PROGRESS / WAITING / COMPLETED.
Anything else is `409 INVALID_TRANSITION`.

Rules:
- Staff changes need `tickets.update_status` (`tickets.complete` for COMPLETED).
- A ticket assigned to someone else can only be changed by a holder of `tickets.assign` (supervisor override; the assignee stays).
- An unassigned ticket is assigned to the engineer who starts, parks or completes it.
- `firstResponseAt` is stamped the first time support starts, parks or completes the ticket.
  Email replies (Phase 6) will also count.
- Requesters can reopen their own ticket within `tickets.requester_reopen_days` (7) of completion (`tickets.reopen_own`).
  After that they get 409 and should raise a new ticket. Engineers (`tickets.reopen`) can reopen any time.
- When the requester adds information to a WAITING_FOR_RESPONSE ticket it moves back to IN_PROGRESS automatically.
- Completed tickets accept no new information, assignment or transfer until reopened.

## Concurrency

Every change locks the ticket row (`SELECT … FOR UPDATE OF t`) and increments `rowVersion`.
`PATCH` requires the `rowVersion` the client last saw; the other actions accept it optionally.
A mismatch is `409 STALE_TICKET` with `details.currentVersion`. Notes and requester messages don't
change ticket fields, so they don't bump `rowVersion` (only `updatedAt`).
Two simultaneous completions: one succeeds, the other gets 409 (tested).

## History

Every change writes `ticket_history` rows in the same transaction as the change:
`created`, `updated` (one row per field with old and new value), `assigned`, `reassigned`, `unassigned`,
`transferred`, `status_changed`, `note_added`, `requester_responded`.
Assignment changes and notes are internal. Ids are stored in `oldValue`/`newValue`;
display names and reasons go in `metadata`.

## Queue filters

`GET /tickets?status=OPEN,REOPENED&priority=CRITICAL,HIGH&category=VPN&source=EMAIL&assignee=me|none|<id>`
`&requesterId=&departmentId=&scope=assigned|own&q=&createdFrom=2026-12-01&createdTo=2026-12-31`
`&followUpDue=true&sort=created|updated|priority|status|number&order=asc|desc&page=1&pageSize=25`

- Dates are IST calendar days; `createdTo` is inclusive.
- `q`: an exact ticket number, or text matched against title, number, requester name and email (LIKE,
  wildcards escaped) and title + description (FULLTEXT, words of 3+ characters, operators stripped).
- `followUpDue=true`: waiting tickets whose follow-up time has passed.
- Invalid values are `400` with field details. `pageSize` max 200.

## Email replies (Phase 6, Module 06)

Nothing is ever sent automatically. A reply goes through two explicit steps:

1. **Draft:** `POST /tickets/:ref/replies`
   ```json
   { "type": "REPLY" | "REPLY_ALL" | "FORWARD", "body": "plain text", "replyToMessageId": 12,
     "to": [], "cc": [], "bcc": [], "attachmentIds": [3] }
   ```
   - **Recipients:**
     - REPLY goes to the sender of the message being answered (by default the latest message from outside, or the requester if there is none).
     - REPLY_ALL adds everyone on that message.
     - FORWARD needs `to`.
     - NexTicket's own mailbox addresses are always removed (no loops), duplicates are dropped, and at most 50 recipients are allowed.
   - **Subject:** `RE:`/`FW:` plus the ticket token, e.g. `RE: [TKT-2026-000001] VPN error`. The token makes the requester's answer thread back onto the ticket.
   - **Body:** the typed text is HTML-escaped (it can't inject markup). For replies, the answered message is quoted below it.
   - **Mailbox:** the reply comes from the mailbox the email arrived in, else the ticket's mailbox, else the first configured one.
   - **Attachments:** ticket files only, not ones that failed the malware scan, 3 MB in total.
2. **Send:** `POST /tickets/:ref/replies/:id/send` with `{ "confirm": true }`.
   - Who approved it and when are recorded on the message before anything leaves. The database refuses an outbound message marked QUEUED or SENT without an approval.
   - Only the author or a holder of `tickets.assign` can edit or send a draft.
   - Editing a failed reply withdraws its approval, so it must be confirmed again.
   - A draft is sent once: a second or simultaneous send gets 409.

**How it goes out:**
- A reply to an email uses Graph's reply, reply-all or forward on the original. The thread (In-Reply-To, References, conversation) is kept and the original is not changed.
- If the original was deleted in Outlook, the reply goes out as a new email in the thread (`sentAsNewEmail` in history).
- Tickets that didn't start as email get a new email with the token subject.

**After sending:**
- The message is SENT with `sentAt`.
- The ticket's first-response time is set if it wasn't already.
- History gets `reply_sent`, which requesters can see; its recipients exclude Bcc.
- A failure marks the reply FAILED with the reason, adds internal history `reply_failed`, and returns `502 SEND_FAILED` with the reply.

Requesters see received and sent messages only: never drafts, failed replies or Bcc.

## View original email

`GET /tickets/:ref/messages/:id/original` returns the headers, the text, and **sanitised** HTML (the `sanitize-html` library):
- Scripts, styles, event handlers, forms, frames, SVG/MathML, `javascript:` links and CSS that loads resources are removed.
- Remote images are blocked and counted (`blockedRemoteImages`); they are often tracking pixels.
- Links open in a new window with `noopener noreferrer`.
- Inline `cid:` images are kept and listed in `inlineImages` with their attachment ids, for the client to download with the user's token.

Clients should still render this in a sandboxed frame; the response carries a `sandbox` CSP.

## Attachments (Module 17)

- **Upload:** `POST /tickets/:ref/attachments?filename=report.pdf[&visibility=INTERNAL]`, with the file as the raw body (`Content-Type: application/octet-stream`). An optional `X-File-Type` header records the declared type.
  - The size limit is `attachments.max_size_mb` (default 25, hard cap 50). The extension must be in `attachments.allowed_extensions`.
  - Executables are refused by content even when renamed (Windows PE, ELF, Mach-O).
  - The file name is cleaned and storage keys are generated by the server.
- **Who can upload:**
  - Requesters: their own open tickets, public files only.
  - Staff: any visible ticket, public or INTERNAL.
- **Download:**
  - The SHA-256 is checked against the stored value; a mismatch returns `500 ATTACHMENT_CORRUPT`.
  - Files marked INFECTED are blocked (`403 ATTACHMENT_BLOCKED`) and can't be attached to replies.
  - Files are always served as `application/octet-stream` downloads, with a sandbox CSP and `nosniff`. Only PNG, JPEG, GIF and WebP may be shown inline (`?inline=1`).
  - Requesters can't see INTERNAL files; other users get 404.
- **Scanning:** every file is `scanStatus: PENDING` until a malware scanner is connected (Phases 10–11).
- **Removal:** soft delete by staff with `tickets.edit`. The file stays on disk for audit and for emails it was already sent with.
