# SLA and Notifications (Phase 8)

## SLA (Module 12)

Each priority has a policy: a **first-response** target and a **resolution** target in *business
minutes*, a warning threshold (default 80%), and an on/off switch. Business minutes come from the
business calendar: working hours per weekday in its time zone, plus holidays.

| Priority | First response | Resolution (defaults) |
|----------|---------------|------------------------|
| Critical | 60 min (1 business hour) | 480 min (8 business hours) |
| High | 240 min | 1,440 min |
| Medium | 480 min | 2,880 min |
| Low | 1,440 min | 4,320 min |

Default calendar: Monday–Friday 09:00–18:00, Asia/Kolkata. A business hour isn't a clock hour:
1,440 business minutes is 24 working hours, about 2⅔ working days.

### How a ticket's SLA is worked out

It is a pure function of the ticket's own timeline (`src/sla/compute.ts`):

- **First response:** runs from creation to the first response, meaning the first time support
  starts, parks or completes the ticket, or sends a reply. It never pauses. Breached if the response
  came (or still hasn't come) after the due time.
- **Resolution:** runs from creation but stops:
  - while the ticket is COMPLETED, until it is reopened (reopening resumes where it stopped);
  - while it is WAITING_FOR_RESPONSE, if **"Pause while waiting for the requester"** is on (the default).

  While paused, the due time is projected from now.
- A ticket created outside working hours starts counting at the next working moment.
- Finishing exactly on the target counts as on time.
- **Targets are fixed per ticket:**
  - They are set when the ticket is first computed and reset only when its priority changes.
  - Editing a policy therefore affects new tickets and priority changes, never past results.
  - Calendar, holiday and pause-setting changes do apply to open tickets, which are recalculated straight away.

`ticket_sla` stores the due times, breach flags, business minutes used, the paused state and the targets.

**When it's recalculated:**
- whenever staff open the ticket;
- by the SLA worker every minute (open tickets, plus any ticket changed since its last calculation);
- after a configuration change.

"Last calculated" uses the database clock, so a time difference between the app server and the database can't confuse it.

### Alerts

The SLA worker sends each alert once per ticket, and again only if the priority changes:

- **SLA approaching:** when a clock passes the warning threshold. Goes to the assignee, or the whole support team if unassigned.
- **SLA breached:** goes to the assignee (or the team) and all Super Admins.

### Where it shows

- **Ticket detail** (staff): "First response" and "Resolution" rows showing Due in …, Met, Overdue …, Missed or Paused, as icon plus words.
- **Ticket list:** an SLA column (staff).
- **Dashboard:** "Overdue" counts open tickets past their resolution target or follow-up date, and links to `/tickets?overdue=true`.
- **Analytics:** SLA compliance (Phase 7) now has data.

### API (`sla.manage`)

| Method & path | Purpose |
|---------------|---------|
| GET `/api/sla` | Policies, calendar (hours, holidays) and the pause setting |
| PUT `/api/sla/policies/:priority` | `{ firstResponseMinutes, resolutionMinutes, warningThresholdPct, isActive }`. Resolution must be at least the first-response target |
| PUT `/api/sla/calendar/hours` | `{ hours: [{ dayOfWeek 0-6, start "HH:MM", end "HH:MM" }] }`. Replaces all windows; no overlaps; at least one window |
| POST `/api/sla/calendar/holidays` | `{ date, name }` (409 if the date is already a holiday) |
| DELETE `/api/sla/calendar/holidays/:id` | Remove a holiday |
| PUT `/api/sla/settings` | `{ pauseWhileWaiting }` |

Every change is audited. The web app's **Settings → SLA** page covers all of it.

## Notifications (Module 13)

| Type | Sent to |
|------|---------|
| TICKET_CREATED | Support team, if still unassigned when processed |
| TICKET_ASSIGNED | The new assignee |
| TICKET_REASSIGNED | The previous assignee (reassign or transfer) |
| TICKET_STATUS_CHANGED | The requester, when work starts or the ticket waits for them (with the waiting reason) |
| REQUESTER_RESPONSE | The assignee (or the team), when the requester adds information or replies by email |
| SLA_APPROACHING / SLA_BREACHED | See above |
| TICKET_COMPLETED | The requester |
| TICKET_REOPENED | The assignee (or the team) |
| REPORT_GENERATED / REPORT_FAILED | Reserved for monthly reports (Phase 9) |

**How they're produced:**
- Ticket notifications come from `ticket_history`. Every change, from the app, the email engine or a reply, is written there in the same transaction, so nothing is missed.
- The notification worker runs every 10 seconds and remembers its position in `worker_cursors`. On its first run it starts from the newest entry, so old events are never replayed.
- It reads only history at least 10 seconds old. Row IDs are allocated before commit, so two simultaneous changes can become visible out of order; waiting lets both settle.
- **Never twice:** each notification has a de-duplication key per user, and the database enforces it. Replaying events (after a crash or a cursor reset) creates nothing new.
- **Who is skipped:** the person who made a change is never notified about it, and inactive or deleted users are skipped.

### API (`notifications.view`; everyone sees only their own)

| Method & path | Purpose |
|---------------|---------|
| GET `/api/notifications?unread=true&page=` | List, newest first |
| GET `/api/notifications/unread-count` | `{ unread }` (the menu badge polls this every 30 s) |
| POST `/api/notifications/:id/read` | Mark one read (404 for someone else's) |
| POST `/api/notifications/read-all` | Mark all read |

The web app's **Notifications** page lists them. Clicking one marks it read and opens the ticket.

## Background workers

With `WORKERS_ENABLED=true` the server runs:
- mailbox sync (Phase 4), every 15 s;
- the SLA worker, every 60 s;
- the notification worker, every 10 s.

Each job takes a lease lock in `job_locks`, so running several server processes is safe.
