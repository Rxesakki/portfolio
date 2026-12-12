# Tickets & Catalogue API (Phase 3)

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
