# NexTicket Architecture

## Components

```
 Windows clients (NexTicket.exe, Electron)          Browser (optional, same React UI)
   ├─ React UI (renderer, no Node access)
   └─ main process: secure token storage (OS keychain), auto-update, optional
      local Outlook COM connector for non-Microsoft-365 mailboxes
                     │  HTTPS only (TLS terminated at Nginx)
                     ▼
 ┌────────────────────────── Central Ubuntu server ──────────────────────────┐
 │ Nginx  ── TLS, HSTS, rate limits, request size limits, X-Request-Id       │
 │   │                                                                       │
 │ Node.js API (Express, TypeScript)                                         │
 │   ├─ Auth service: Argon2id, short-lived access JWT + rotating refresh    │
 │   ├─ RBAC: permission check on every protected route (deny by default)    │
 │   ├─ Ticket engine: lifecycle, history, SLA, notifications                │
 │   ├─ Analytics engine: SQL aggregates over real records                   │
 │   └─ Attachment store: filesystem volume, metadata in MySQL               │
 │ Background worker (same codebase, WORKERS_ENABLED=true on one process)    │
 │   ├─ Mail sync (Microsoft Graph, delta queries, per-mailbox lease lock)   │
 │   ├─ SLA monitor (approaching / breached)                                 │
 │   ├─ Monthly report scheduler (1st @ 09:00 Asia/Kolkata, persistent jobs) │
 │   └─ Backup scheduler + retention                                         │
 │ MySQL 8 (private Docker network only — never published to the internet)   │
 └───────────────────────────────────────────────────────────────────────────┘
                     │ Microsoft Graph (OAuth 2.0 client credentials)
                     ▼
               Microsoft 365 mailboxes
```

Desktop clients never connect to MySQL. Everything goes through the authenticated REST API.

## Repository layout

| Path | Contents |
|------|----------|
| `packages/shared` | Enums, status transitions, permission catalogue, ticket-number format, shared by every app |
| `apps/server` | API, workers, migrations (`migrations/*.sql`), migration CLI |
| `apps/web` | React + Vite + Tailwind UI (Phase 7) |
| `apps/desktop` | Electron shell and installer (Phase 12) |
| `deploy/` | Docker, Compose, Nginx, backup scripts |
| `docs/` | Architecture, install, admin, user and backup guides |

## Key design decisions

**Time.** Every `DATETIME` is UTC. Each pooled connection runs `SET time_zone = '+00:00'` and mysql2 uses `timezone: 'Z'`. Conversion to Asia/Kolkata happens only for display, ticket-number years, report periods and SLA business calendars.

**Ticket numbers.** `TKT-YYYY-NNNNNN` comes from the `ticket_sequences` row for the IST year. The number is allocated inside the ticket-creation transaction. The row lock serialises concurrent creators, and a rollback gives the number back, so there are no duplicates and no gaps.

**Email idempotency.** `inbound_emails` records every message the sync engine sees, including ones it filters out. `(mailbox_id, provider_message_id)` is unique, and so is a generated SHA-256 of the Internet-Message-ID. A message therefore creates at most one ticket, even when it lands in several mailboxes or a sync is retried. Replies are matched to tickets by conversation id and In-Reply-To, then appended to the ticket.

**Outbound email safety.** A `CHECK` constraint makes it impossible to store an outbound message as `QUEUED`/`SENT` without `approved_at`. The API also requires an explicit confirmation step. Nothing is sent automatically.

**Internal vs external.** Customer-visible correspondence is in `ticket_messages`. Engineer notes are in `ticket_notes` (`is_internal`). History entries carry `is_internal`. Normal users' queries filter on these flags server-side.

**Authorization.** Permissions are rows (`permissions`, `role_permissions`), seeded from `packages/shared/src/permissions.ts`. A test fails if the seed and the catalogue diverge. Routes declare the permission they need, and ownership checks (own ticket, assigned ticket) are applied in the query, not in the UI.

**Jobs.** `job_locks` holds lease-based locks (owner + expiry) so only one process runs a job even with several API replicas. `job_runs` records each run with an idempotency `run_key`. `report_history.dedupe_key` is unique per schedule and month, so a month is never generated twice by the scheduler.

**Secrets.** Secrets come from environment variables only. Mailbox client secrets and refresh tokens are AES-256-GCM encrypted with `NEXTICKET_ENCRYPTION_KEY` before they are stored. Logs redact known secret fields, and the error handler never returns SQL or stack traces.

**Migrations.** Migrations are forward-only, numbered SQL files with SHA-256 checksums (CRLF-normalised), serialised by `GET_LOCK`. Editing an applied migration is refused. MySQL DDL auto-commits, so take a backup before migrating production.
