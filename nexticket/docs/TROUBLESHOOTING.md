# Troubleshooting

Find the message or symptom, then apply the fix. Logs are listed first: they usually say what is wrong.

## Where the logs are

| What | Where |
|---|---|
| Test runs | `artifacts\test-results\<date-time>\*.log`, summary in `artifacts\test-results\LATEST.md` |
| Demo (API and workers, web, simulated Microsoft 365) | `artifacts\demo\logs\api.log`, `web.log`, `m365.log` |
| Windows app | `%APPDATA%\NexTicket\logs` (Help → Open log folder) |
| Server (production) | **System → Logs** in the app; on the server `docker compose --env-file nexticket.env logs api` (or `web`, `mysql`, `clamav`) |

Logs never contain passwords, tokens or secrets. If you see one, report it as a bug.

---

## This PC: setup

**`npm run setup:db` says "Setup failed. Is WSL installed with "Ubuntu-24.04"?"**
- Check the installed distros: `wsl -l -v`.
- If none is listed: `wsl --install -d Ubuntu-24.04`, restart Windows, open Ubuntu once to create its user, then run `npm run setup:db` again.
- If your distro has another name: `npm run setup:db -- <name>`.

**"Missing .local/dev.env. Run first: npm run setup:db"**
- This PC has no test database settings yet, or `.local` was deleted. Run `npm run setup:db`.

**"MySQL is not answering on 127.0.0.1:3307"**
- WSL may have shut down: Windows stops idle WSL distros. The tools normally start MySQL themselves.
- If this message still appears:
  ```powershell
  wsl -d Ubuntu-24.04 -u root -- service mysql status
  wsl -d Ubuntu-24.04 -u root -- service mysql start
  ```
- If MySQL doesn't start, run `npm run setup:db` again to repair it.

**"Access denied for user 'nexticket_test'"**
- The test password was changed: `npm run setup:db` creates a new one each time.
- A demo or test run started before that still uses the old one. Stop it (`npm run demo:stop`) and start it again.

**`npm install` fails**
- Check `node -v`: version 20.11 or later is needed (24 is tested).
- Behind a proxy, set it for npm: `npm config set proxy http://proxy:port`.

---

## Tests

**A suite shows FAIL in `artifacts\test-results\LATEST.md`**
1. Open that suite's log, for example `server.log`, in the same dated folder.
2. Search it for `FAIL` or `✗`. The lines below name the test and the difference.

**Many server tests fail with connection errors**
- The test database isn't reachable. See "MySQL is not answering" and "Access denied" above.

**Only the database-free tests are needed**
- `npm run test:unit` runs the server's unit tests without MySQL.

**`npm run typecheck` reports errors after editing**
- Fix the reported file and line. The tests and the production build both need a clean typecheck.

---

## Demo

**"Port 4000 (API) is already in use. Is the demo already running?"**
- A previous demo is still running, perhaps from a closed window. Run `npm run demo:stop`, then `npm run demo`.
- If `demo:stop` reports "used by …, not a NexTicket demo process; left alone", another program uses that port. Close that program.

**"API stopped unexpectedly (exit 1); see artifacts/demo/logs/api.log"**
- Open the log; the last lines give the reason. Usually it is the database (see setup above).
- If the demo database itself is damaged, `npm run demo -- --reset` starts fresh.

**Sign-in fails with "The username or password is incorrect"**
- The demo password changes with every `--reset`. Use the one on the `password for all:` line in the demo window. It is also stored in `.local\demo\state.json`.
- After 5 wrong attempts an account is locked for 15 minutes. To unlock it sooner, run this in a second window:
  ```powershell
  npm run admin -- unlock <username>
  ```
  This asks for the **admin** demo password.

**http://127.0.0.1:5173 doesn't open**
- Use **http://localhost:5173**. The web app's dev server listens on `localhost` only.

**`npm run demo:email` says "The demo is not running"**
- Start it first with `npm run demo`, and leave that window open.

**The email was delivered but no ticket appeared**
- The mailbox syncs every 60 seconds. `demo:email` syncs at once, so the ticket normally appears straight away. Refresh **Tickets**.
- Emails that look automatic are filtered out on purpose: auto-replies, newsletters (`List-Unsubscribe` / bulk headers) and mail loops.
- Check `artifacts\demo\logs\api.log` for "email" lines, or **System → Logs** with source Email sync.

**SLA shows "—" on new tickets for a minute**
- The SLA worker calculates timers once a minute. Wait a minute and refresh.

**System → Health shows "Malware scanning: Warning, Not configured"**
- Expected in the demo: ClamAV runs only in the production deployment.

**`npm run demo:screenshots` says "Electron is not installed"**
- Run `cd apps\desktop; npm install`. The screenshot tool uses the Windows app's Electron.

**Start completely fresh**
```powershell
npm run demo:stop
npm run demo -- --reset
```

---

## Windows app

**"Windows protected your PC" when installing**
- The installer isn't code-signed yet. Click **More info → Run anyway**.
- For a rollout, sign it first: [GETTING_STARTED.md step Q](GETTING_STARTED.md#q-sign-the-windows-installer-recommended-before-rollout).

**"This address doesn't answer like a NexTicket server"** (or a similar message on first start)
- Check the address in a browser: `https://SERVER_NAME/api/health/ready` must answer `ready`.
- The app accepts only `https` addresses, except `localhost`.

**It asks to sign in every time**
- The sign-in is stored encrypted with Windows (DPAPI) for this Windows user. It is forgotten when:
  - you sign out;
  - the server address changes;
  - the session ends (30 days at most);
  - an administrator ends the session.

**Check an installation**
```powershell
apps\desktop\scripts\verify-install.ps1 -Server https://SERVER_NAME
```
Every line should be `PASS`. A `FAIL` line names what is missing.

---

## Production server

**`start.sh`: "Create deploy/nexticket.env from nexticket.env.example first"**
- `cp nexticket.env.example nexticket.env`, then edit it.

**`start.sh`: "Secret nexticket_… is empty (run deploy/init-secrets.sh)", or "… fleet-secret is not available"**
- Run `./init-secrets.sh` once. It creates only missing secrets and never overwrites one.
- `fleet-secret` must be on `PATH`. Without it, export the five `NEXTICKET_*` variables yourself before `start.sh`.

**A container isn't `healthy` in `docker compose ps`**
```bash
docker compose --env-file nexticket.env ps
docker compose --env-file nexticket.env logs --tail 100 api
```
- **`api` restarting:** the log names the cause, usually the database password or a missing secret.
- **`web` (Nginx) restarting:** the certificate files are missing or unreadable. Nginx expects `fullchain.pem` and `privkey.pem` in `TLS_DIR`.
- **`clamav` starting slowly:** normal for the first few minutes, while it downloads signatures. It needs about 1.5 GB RAM.

**Browser shows a certificate warning**
- The certificate doesn't match `SERVER_NAME`, or the chain is incomplete: use `fullchain.pem`, not just the certificate.
- Behind Cloudflare, use a Cloudflare Origin Certificate with SSL mode "Full (strict)".

**MySQL error "Authentication requires secure connection" (caching_sha2_password)**
- MySQL 8.4 requires TLS for this sign-in method. The supplied Docker Compose setup already uses verified TLS.
- If you point NexTicket at another MySQL server, set `DB_SSL=true` and give it that server's CA certificate.

**Mailbox connection test fails**

| Message | Cause | Fix |
|---|---|---|
| `Microsoft sign-in failed (invalid_client…): the client secret is wrong or expired` | Wrong or expired secret | New secret in Azure → `npm run admin -- --server https://SERVER_NAME set-mailbox-secret <id>` |
| `Microsoft sign-in failed (…): the app registration or tenant id is wrong` | Wrong tenant or client ID | Check both on the app registration's Overview page in Azure, then `npm run admin -- --server https://SERVER_NAME set-mailbox-secret <id> --tenant <tenant id> --client <client id>` |
| `Access denied (ErrorAccessDenied): grant the app Mail.Read …` | Missing permission or admin consent, or the mailbox is outside the Application Access Policy | Azure → API permissions → Grant admin consent; check with `Test-ApplicationAccessPolicy` |
| `Mailbox or folder not found` | Wrong address, or the folder was renamed | Check the mailbox address |
| `Microsoft 365 is throttling requests; will retry later` | Too many requests | Nothing: it retries by itself |

**Emails arrive in Outlook but don't become tickets**
- **System → Health → Email synchronization** shows the last sync and any error.
- **System → Logs**, source Email sync, shows each run and why a message was skipped. Common reasons:
  - filtered as automatic or bulk mail;
  - an email filter rule;
  - sender verification, when `email.require_verified_sender` is on and the message lacks Microsoft's authentication headers.

**Replies or monthly reports are not delivered**
- The app needs **Mail.Send** with admin consent.
- **Reports → History → (report) → Attempts** shows each send and its error. **Send again** retries.

**Backups fail or System → Health shows "Database backups" as a problem**
- Check free disk space: **System → Health → Disk storage**.
- `DATA_DIR/backups` must belong to uid 1000. `start.sh` sets this; check it if the folder was moved.

**Restore**
- Restoring is deliberately not one click. The service must be stopped, and the command needs `--confirm nexticket`. See [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md).
- "cannot be decrypted" means the backup was made with a different `nexticket_encryption_key`. Restore the right key first. **Without the original key, the backup cannot be read.**

**A user is locked out or forgot their password**
- Users can use **Forgot password?** on the sign-in page.
- A Super Admin can unlock the account, or give a one-time reset link:
  ```powershell
  npm run admin -- --server https://SERVER_NAME unlock <username>
  npm run admin -- --server https://SERVER_NAME reset-link <username>
  ```

**Lost the Super Admin password**
- Another Super Admin can send a reset link (above).
- If there is no other Super Admin, use **Forgot password?** with the admin's email address. This needs a working mailbox.
