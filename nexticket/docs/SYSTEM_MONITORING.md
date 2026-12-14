# System monitoring (Module 21)

**System → Health** (`system_health.view`, Super Admin by default) shows every part of NexTicket as **Healthy**, **Warning** or **Failed**. The status is always given in words with an icon, never by colour alone. The page refreshes every 30 seconds. The API is `GET /api/system/health`.

The public probes `/api/health/live` and `/api/health/ready` stay as they are: they are for Docker, Nginx and the desktop client, and expose nothing.

## Checks

| Check | Healthy | Warning | Failed |
|---|---|---|---|
| Backend API | Running | Event loop delay over 500 ms | — |
| MySQL | Connected | Over 250 ms, migrations not applied, or applied migration files changed | Unreachable (the other database-based checks then show "Unknown") |
| Outlook connection | Every mailbox connected | No mailbox; no credentials; connection problems; not checked yet | A mailbox can't connect |
| Email synchronization | Scheduler running and mailboxes synced recently | Mailbox not synced within 3× its interval (at least 15 min); approved replies unconfirmed for over 10 min; no mailbox set to sync | Scheduler stopped |
| Background workers | Each worker ran within 3× its interval (at least 2 min) | Late, or the last run failed | Not run within 10× its interval (at least 15 min), failing 3 times in a row, or never ran |
| Report scheduler | Scheduled | Monthly email off; delivery failed and is retrying | Missed its run by over an hour; generation failed; delivery failed after all retries |
| Disk storage | Enough space | Under 10% or 2 GB free | Under 5% or 512 MB free |
| Database backups | Last verified backup under 26 h old | Automatic backups off; no backup yet; 26–50 h old | Last backup failed or failed verification; over 50 h old |

Disk storage is measured for the attachments folder (`STORAGE_DIR`) and the backups folder (`BACKUP_DIR`).

The workers watched are: email sync scheduler (15 s), notifications (10 s), SLA (60 s), report scheduler (60 s), backups (60 s) and maintenance (5 min). Each run is recorded in `worker_heartbeats` by every server process. On a clean shutdown a process releases its workers.

**Alerts:** the maintenance worker notifies Super Admins when a check becomes **Failed**. Each failure is notified once; a check alerts again only after it has recovered.

## Application logs

**System → Logs** shows stored application log entries.

- **What is stored:** information, warnings and errors.
- **What is not:** per-request lines, which stay in the server's own log output.
- **Filters:** level, source (worker or module), date range (IST), and a search over messages or a request id.
- **Context:** expanding an entry shows its structured context.
- **Retention:** entries are kept for `system.log_retention_days` (30 days by default) and removed by the maintenance worker.

### Credentials never reach the logs

There are three layers of protection:

1. **The logger** redacts known secret fields wherever they appear: passwords, tokens, client secrets, authorization headers and cookies.
2. **The log store** masks any field whose name looks sensitive (`password`, `secret`, `token`, `authorization`, `cookie`, `api_key`, `credential` and so on). It also scrubs the text of messages and errors:
   - `Bearer …` and `Basic …` values;
   - JWTs;
   - `client_secret=` / `password=` / `token=` style values;
   - passwords in connection URLs.
3. **Request paths are logged without query strings.**

The tests send passwords, bearer tokens and client secrets through the real logger and check that the stored entry contains none of them.

## Tests

`apps/server/test/system-backup.test.ts` covers the following:

- **Threshold rules:** workers, disk, backups and mailboxes.
- **Heartbeats:** success, counted failures, recovery, and shutdown release that affects only the process's own workers.
- **The health API:**
  - all eight checks;
  - workers failed until they run;
  - Outlook "not checked yet";
  - report email off;
  - no secret in the response.
- **Email sync:** stuck replies.
- **Alerts:** once per failure, again only after recovery.
- **Logs:**
  - credential scrubbing;
  - request lines skipped;
  - storage through the logger;
  - filters and access.
- **Log retention.**
