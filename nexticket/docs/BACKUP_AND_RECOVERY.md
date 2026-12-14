# Backup and recovery (Module 20)

NexTicket backs up its own database, plus the attachment and report files, on the central server. No `mysqldump` or other tools are needed.

## What a backup is

One file per backup, `nexticket_YYYY-MM-DD_HHMMSS_<id>.ntbk` (IST time), written to `BACKUP_DIR`. The folder is owner-only and each file has mode 0600.

- **Consistent:** every table is read inside a single `REPEATABLE READ` snapshot transaction, so the backup is a consistent point in time while the system keeps working.
- **Complete:** the table definitions (`CREATE TABLE`, including `AUTO_INCREMENT` positions) and every row, exactly as MySQL stores it.
  - Binary columns (encrypted mailbox secrets) are stored byte for byte.
  - Generated columns are recomputed by MySQL on restore.
  - Optionally, every attachment and report file.
- **Not included as rows:** operational state that a restore keeps as it is.
  - `backup_history`: the record of backup files that still exist.
  - `system_logs`, `job_locks` and `worker_heartbeats`.
- **Encrypted and tamper-evident:**
  - Contents are gzip-compressed, then encrypted with AES-256-GCM.
  - The key is derived (HKDF, per-file salt) from `NEXTICKET_ENCRYPTION_KEY`.
  - A copied file is unreadable without the key, and any change to it fails the authentication tag.
- **Checked:** the file's SHA-256 is recorded, and a trailer lists the row count of every table and the size and checksum of every file.

> **Keep `NEXTICKET_ENCRYPTION_KEY` safe and separate from the backups.** Without the key a backup can't be restored, and the mailbox secrets in the database can't be decrypted either. Store it in the server fleet's secret store, not next to the backup files.

## Integrity validation

Every backup is verified as soon as it is written. **Verify** on the Backups page, or `backup verify`, checks it again at any time:

1. The file's SHA-256 matches the one recorded when it was written.
2. It decrypts and authenticates with this server's key.
3. Every line parses, and an end marker is present (the backup is not cut short).
4. Row counts per table, and the size and checksum of every file, match the end marker.

A failed check marks the backup **Failed verification** and notifies Super Admins. Restore is not offered for it.

## Schedule, retention, notifications

These settings are under **System → Backups** and need `backups.manage`. Changes are audited.

| Setting | Default |
|---|---|
| Back up automatically every day | On |
| Time (IST) | 02:00 |
| Keep backups for | 30 days |
| Always keep at least | 3 newest verified backups, whatever their age |
| Attachments | Included |

- **Daily run:**
  - The `backups` worker runs every minute under a lease lock, so only one server process backs up.
  - It takes one backup per day once the time has passed. A server that was down at 02:00 catches up when it starts.
  - The one-per-day rule is enforced in the database (`run_key = backup:YYYY-MM-DD`, unique).
  - A failed daily backup is retried once, 30 minutes later.
- **One at a time:** only one backup runs at once. **Back up now** answers "A backup is already running" if one is in progress.
- **Retention:**
  - Backup files are deleted after the retention period, but the newest verified ones are always kept.
  - The history row stays, marked removed.
  - Changing the retention period applies to existing backups too.
  - A backup left "Running" by a crashed server is marked failed after 6 hours.
- **Failure notifications:** Super Admins get **Backup failed** for a failed backup, a failed verification, or a backup folder that can't be written.

## Restore

Restoring **replaces** every ticket, user, setting and record with the backup's. It is done on the server by an administrator, never from the browser. The Backups page shows the exact command for each backup.

```bash
# 1. Stop the service (e.g. docker compose stop api, or systemctl stop nexticket)
# 2. In the server folder (apps/server), with the production .env:
npm run backup:prod -- list
npm run backup:prod -- verify 42
npm run backup:prod -- restore 42 --confirm <database name>
# 3. Start the service again
```

The restore command protects you as follows. Nothing is changed unless every check passes.

1. **The service must be stopped.**
   - It refuses while background workers are active.
   - A cleanly stopped server releases its workers at once.
   - After a crash, wait 2 minutes or pass `--force`.
2. **Explicit confirmation:**
   - You must type the database name, either with `--confirm` or at the prompt.
   - The check is repeated inside the restore itself, not only in the command line.
3. **The backup must verify** completely before anything is touched.
4. **Same database version:**
   - The backup must come from the same schema version as the server.
   - To restore an older backup, install the NexTicket version that made it, restore, then upgrade; the migrations run as usual.
5. **Safety backup:**
   - A backup of the current data is taken first, as type "Before restore".
   - If it fails, nothing is restored.
   - `--skip-safety-backup` exists for disaster recovery onto an empty server.
6. **Then the restore runs:**
   - Each table is dropped, recreated from the backup's definition and refilled, with foreign key checks off during the load.
   - Attachment and report files are written back where they are missing or different. Existing files are never deleted.
   - Backup history, logs and worker state are left as they are.
   - The restore is recorded in the audit log.

If a restore fails part-way, the message names the safety backup. Restore that backup to return to the data from before.

### Recovering on a new server

1. Install the same NexTicket version.
2. Set the **same** `NEXTICKET_ENCRYPTION_KEY`.
3. Create the empty database and run the migrations.
4. Copy the backup file into `BACKUP_DIR`.
5. Run: `npm run backup:prod -- restore /var/lib/nexticket/backups/<file>.ntbk --confirm <database name> --skip-safety-backup`

## Off-server copies

Backups protect against mistakes and corruption, but not against losing the server. `deploy/backup-offsite.sh`, with its systemd timer, copies them to another machine every day. The copy is append-only: files removed by retention are kept on the target. The files are encrypted, so the copy can live on ordinary storage; the key must not. See `docs/DEPLOYMENT.md`.

## Tests

`apps/server/test/system-backup.test.ts` covers the following:

- **Backup:** runs in the background, is encrypted (no readable text), verified and complete.
- **Verification:** catches:
  - a changed byte;
  - a copy changed outside NexTicket;
  - a different key;
  - wrong row counts;
  - an archive cut short.
- **Restore:**
  - It refuses a wrong confirmation and another database version.
  - It returns every table to an exact snapshot: timestamps, binary secrets, JSON, generated columns and Unicode text.
  - It brings back a deleted attachment file and takes a valid safety backup.
  - Sign-in still works afterwards.
  - The safety backup takes the data back again.
- **Schedule:** one backup a day, retry after 30 minutes (not before), switched off, and notifications.
- **Retention and access:** retention with "always keep", interrupted runs, settings validation and audit, permissions.

Mutation checks switch off each safeguard in turn and confirm a test fails.
