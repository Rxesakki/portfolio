# Deploying NexTicket on Ubuntu (Module 23)

One Ubuntu server runs the whole central system with Docker Compose:

```
Internet ── 443 ──> nginx (web app, HTTPS, security headers)
                      └─ /api ──> api (Node.js API + background workers, report scheduler,
                                       analytics, attachment storage, backups)
                                    ├─> mysql 8.4     (internal network only, TLS required)
                                    └─> clamav        (attachment malware scanning)
```

- **Only Nginx publishes ports** (80 → HTTPS redirect, 443).
- **MySQL and ClamAV** live on an internal Docker network with no published ports. MySQL has no route out at all; ClamAV additionally joins the outbound network only to download virus signatures.
- **The API** joins the outbound network only to reach Microsoft 365.
- **Secrets** come from the fleet secret store at start-up and are handed to the containers as Docker secrets (files under `/run/secrets`). They are never written to `.env` files and never appear in `docker inspect`.

## Requirements

- Ubuntu 22.04 or 24.04, 2 CPUs, 4 GB RAM (ClamAV alone uses about 1.5 GB), 20 GB disk plus room for attachments and backups.
- Docker Engine with the Compose plugin (`docker.io docker-compose-v2 docker-buildx`, or Docker's own packages).
- A DNS name for the service (e.g. `desk.example.com`) and a TLS certificate for it.
- `fleet-secret` on `PATH` (the fleet's secret store). Without it, export the five `NEXTICKET_*` secret variables yourself before `start.sh`.
- Outbound HTTPS to `login.microsoftonline.com` and `graph.microsoft.com` (Microsoft 365), and to ClamAV's update servers.

## First installation

```bash
# 1. Put the nexticket/ folder on the server, e.g. /opt/nexticket
cd /opt/nexticket/deploy

# 2. Settings (no secrets in this file)
cp nexticket.env.example nexticket.env
nano nexticket.env            # SERVER_NAME, TLS_DIR, DATA_DIR, OFFSITE_TARGET

# 3. Secrets, once: creates any missing ones in the fleet secret store, never overwrites
./init-secrets.sh

# 4. TLS certificate: fullchain.pem + privkey.pem in TLS_DIR (see "HTTPS" below)

# 5. Build and start (runs the database migrations automatically)
sudo ./start.sh

# 6. Create the first Super Admin at https://SERVER_NAME/setup with the setup token:
fleet-secret get nexticket_setup_token
```

**Keep `nexticket_encryption_key` safe and unchanged.** It encrypts mailbox secrets and backups. Without it, neither can be read, so store a copy outside this server, apart from the backups.

**Updating:** replace the `nexticket/` folder with the new version, then run `sudo ./start.sh --build`. Migrations run on start; a backup beforehand is wise:
```bash
docker compose --env-file nexticket.env exec api node dist/cli/backup.js create
```

## HTTPS

Nginx expects `fullchain.pem` and `privkey.pem` in `TLS_DIR` (mounted read-only). Settings:
- TLS 1.2 and 1.3 only;
- HSTS (one year);
- no Nginx version in responses;
- access log without query strings.

Ways to get a certificate:
- **Let's Encrypt (HTTP-01):** Nginx serves `/.well-known/acme-challenge/` from `DATA_DIR/acme`.
  ```bash
  certbot certonly --webroot -w /srv/nexticket/acme -d desk.example.com
  # then copy or link /etc/letsencrypt/live/desk.example.com/{fullchain,privkey}.pem into TLS_DIR
  # and add a renewal hook: docker compose --env-file nexticket.env exec web nginx -s reload
  ```
- **Behind Cloudflare** (the fleet uses Cloudflare): use a Cloudflare Origin Certificate as the two files, and set SSL mode to "Full (strict)".
  - Real client IPs then arrive in `CF-Connecting-IP`.
  - Add `set_real_ip_from` for Cloudflare's ranges and `real_ip_header CF-Connecting-IP;` to the Nginx template, so login history and rate limits see real addresses.

## What is where

| Data | Location | Backed up by |
|---|---|---|
| Database | Docker volume `nexticket_mysql-data` | NexTicket backups (daily 02:00 IST) |
| Attachments and report files | `DATA_DIR/storage` (uid 1000, mode 700) | NexTicket backups (when "Attachments: Included") |
| Backups | `DATA_DIR/backups` | Off-site copy (below) |
| Windows app updates | `DATA_DIR/desktop` | — |
| Virus signatures | Docker volume `nexticket_clamav-db` | not needed (downloaded again) |

## Off-site backup copies

NexTicket's own backups are encrypted, verified, and kept for 30 days (see `docs/BACKUP_AND_RECOVERY.md`). To survive losing the server, copy them to another fleet machine every day:

```bash
# nexticket.env: OFFSITE_TARGET=backup@node3:/srv/backups/nexticket/  OFFSITE_SSH_KEY=/root/.ssh/nexticket_backup
sudo cp systemd/nexticket-backup-offsite.* /etc/systemd/system/
sudo systemctl enable --now nexticket-backup-offsite.timer      # daily at 03:15 IST
```

The copy is **append-only**: files removed here by retention are kept on the target, so a compromised server can't erase the off-site history. Prune the target separately, for example by keeping 90 days.

## Restore

See `docs/BACKUP_AND_RECOVERY.md`. In this deployment:
```bash
docker compose --env-file nexticket.env stop api web
docker compose --env-file nexticket.env run --rm api node dist/cli/backup.js list
docker compose --env-file nexticket.env run --rm api node dist/cli/backup.js restore <id> --confirm nexticket
docker compose --env-file nexticket.env up -d
```

## Windows app updates

Build a new `NexTicket-Setup.exe` with a higher version in `apps/desktop/package.json`. Then copy `NexTicket-Setup.exe`, `NexTicket-Setup.exe.blockmap` and `latest.yml` from `apps/desktop/release/` into `DATA_DIR/desktop`. Installed apps check `https://SERVER_NAME/desktop/latest.yml` when they start and offer the update.

## Checks after deployment

Verified on a local copy of this stack (WSL Ubuntu 24.04, Docker 29) by a 35-point script:
- HTTPS redirect, certificate and the security headers;
- MySQL unreachable from outside, unable to reach the internet, and every API connection to it encrypted;
- no secret values in container environments; the API runs as an unprivileged user and can't read MySQL's keys;
- a forged `X-Forwarded-For` header is ignored;
- first Super Admin created with the setup token from Docker secrets;
- real ClamAV: a clean file scanned CLEAN, the EICAR test file refused;
- System Health healthy;
- a monthly report PDF with Tamil and Hindi names rendered correctly;
- a backup made and listed from the command line, and an off-site copy made;
- no query strings or secrets in the logs.

On a new server, check at least:
- **System → Health** shows all checks Healthy. "Malware scanning" turns Healthy a few minutes after the first start, once the signatures have downloaded.
- `https://SERVER_NAME/api/health/ready` answers `ready`.
