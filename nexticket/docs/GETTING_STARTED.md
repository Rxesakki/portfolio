# Getting started: from this PC to production, A to Z

This guide is the order of work from here, one step at a time. Each step gives:
- the commands;
- the **expected output**;
- what to do if you don't get it.

Commands are for **PowerShell on Windows**, run from the `nexticket` folder, unless a step says "on the server".

**Where things stand**

- **Done:** all 12 phases are built and tested. The Windows installer is built and installed on this PC.
- **Still to do:**
  - merge the work into `main` (A);
  - the Azure app registration for the real Microsoft 365 mailbox (K);
  - the server installation (L–P);
  - code signing for the Windows app (Q);
  - the rollout to staff (R–T).

| Part | Steps |
|---|---|
| 1. On this PC: verify and demo | A–J |
| 2. Production: Microsoft 365 and the server | K–P |
| 3. Windows app and rollout | Q–T |
| 4. Day-to-day running | U–Z |

---

## Part 1 — On this PC: verify and demo

### A. Merge the finished work into `main`

The work is on the branch `claude/nexticket-enterprise-desk-d5a951`. Merge it so `main` has everything:

```powershell
git status                       # must say "nothing to commit, working tree clean"
git checkout main
git merge --no-ff claude/nexticket-enterprise-desk-d5a951
git push origin main             # only if you keep the code on GitHub
```

**Expected:** `Merge made by the 'ort' strategy.` followed by a list of files. Then `git log --oneline -3` shows the merge commit on top.

- If `git checkout main` says the branch is used by another worktree, run the merge in that folder (the main checkout) instead.

### B. Check the tools on this PC

```powershell
node -v
npm -v
wsl -l -v
```

**Expected:**
- `v24.x` (20.11 or later works);
- `11.x`;
- a line `Ubuntu-24.04   Running` (or `Stopped`) with `VERSION 2`.

**If not:**
- **Node.js:** install it from nodejs.org (LTS).
- **WSL:** `wsl --install -d Ubuntu-24.04`, then restart Windows.

### C. Install the dependencies

```powershell
npm install
cd apps\desktop; npm install; cd ..\..
```

**Expected:** each ends with `added N packages … found 0 vulnerabilities` (or `up to date`). The first run takes a few minutes; Electron is about 100 MB.

### D. Set up the test database (once per PC)

```powershell
npm run setup:db
```

**Expected:**
```
Setting up MySQL in WSL distro "Ubuntu-24.04" (asks for nothing; runs as root inside WSL)...
MySQL 8.0.x on 127.0.0.1:3307, time zone +00:00
setup ok

Done. Settings saved to .local/dev.env (git-ignored). Next: npm run test:all
```

What it does:
- installs MySQL inside WSL (if needed);
- creates a test account with a random password and MySQL's own TLS certificate;
- writes them to `.local\dev.env`. Nothing secret is printed or committed.

Running it again repairs the setup and gives the test account a **new** password. Stop the demo (`npm run demo:stop`) before running it again.

### E. Run all the automated tests

```powershell
npm run test:all
```

**Expected** (about 3 minutes), ending with:

```
# Test results 2026-12-14 10:06 (UTC)

**All passed**

| Suite | Result | Tests | Time |
|---|---|---|---|
| Shared package build | PASS | ok | 1s |
| Server (API, workers, database) | PASS | 344 passed | 143s |
| Web app | PASS | 26 passed | 7s |
| Windows app | PASS | 6 passed | 3s |
```

The full logs are in `artifacts\test-results\<date-time>\`. The summary is in `artifacts\test-results\LATEST.md`.

- **If anything fails:** open the matching `.log` file, then see [TROUBLESHOOTING.md](TROUBLESHOOTING.md#tests).

### F. Start the demo

```powershell
npm run demo
```

**Expected** (first start about 1 minute; it builds the server, creates the demo database and the sample data):

```
NexTicket demo
  Starting MySQL (WSL)...
  Building the server from the current source...
  Starting the simulated Microsoft 365 mailbox...
  Updating the database (migrations)...
  Starting the API and background workers...
  Creating the first Super Admin (setup)...
  ...
  First mailbox sync (sample emails become tickets)...
  A first backup...
  Starting the web app...
────────────────────────────────────────────────────────────────
 NexTicket demo is running.   Open  http://localhost:5173

 Sign in (sample accounts, password for all: Demo-xxxxxx-Desk2026)
   admin    Super Admin   (everything, incl. Reports and System)
   asha     IT Engineer   Asha Menon
   ...
```

The password is generated for each demo database and shown only in this window. It is also saved in `.local\demo\state.json`.

The demo is complete apart from Microsoft 365:
- **simulated:** the "helpdesk@example.invalid" mailbox. It runs locally on port 4912, so no real email is sent or received;
- **real:** everything else (API, MySQL, background workers, SLA timers, reports, backups).

Leave this window open while you demo. **Ctrl+C** stops everything.

- `npm run demo` again keeps the existing demo data.
- `npm run demo -- --reset` starts over with fresh sample data.

### G. Walk through the demo

Follow **[DEMO.md](DEMO.md)**: a 15-minute script with the exact clicks and what each screen shows.

### H. Save screenshots and reports

With the demo running, in a **second** PowerShell window:

```powershell
npm run demo:screenshots
npm run artifacts
```

**Expected:**
- **`demo:screenshots`:** `saved 01-sign-in.png` … `saved 19-forgot-password.png`, then `Saved in artifacts\demo\screenshots`.
- **`artifacts`:** prints three sections:
  - `Windows app` with `copied NexTicket-Setup.exe (116.1 MB)`;
  - `Demo reports` with four `saved … .pdf/.xlsx` lines;
  - `Server release package` with `saved nexticket-1.0.0-<commit>.tar.gz`.

`npm run demo:screenshots -- --docs` also refreshes the pictures in `docs\images\demo`.

### I. Stop the demo

Press **Ctrl+C** in the demo window.

**Expected:** `Stopping the demo...`, then the prompt returns.

If the window was closed instead, or ports stay busy, run:

```powershell
npm run demo:stop
```

**Expected:** `API (port 4000): stopped`, `simulated Microsoft 365 (port 4912): stopped`, `web app (port 5173): stopped`, `Demo stopped.`

### J. Build the Windows app (when it changes)

```powershell
cd apps\desktop
npm test
npm run dist
cd ..\..
npm run artifacts
```

**Expected:**
- `npm test`: `6 passed`.
- `npm run dist`: ends with `building target=nsis file=release\NexTicket-Setup.exe`.
- `npm run artifacts`: copies the installer into `artifacts\windows\`.

For a new release, raise `"version"` in `apps\desktop\package.json` first. Installed apps only update to a higher version.

---

## Part 2 — Production: Microsoft 365 and the server

### K. Register NexTicket in Azure (Microsoft 365 administrator)

Follow [EMAIL_SYNC.md §1](EMAIL_SYNC.md#1-azure-setup-once-by-a-microsoft-365-administrator). In short:

1. **Entra admin center → App registrations → New registration:** name `NexTicket`, single tenant, no redirect URI.
2. Note the **Directory (tenant) ID** and **Application (client) ID**.
3. **Certificates & secrets → New client secret:**
   - copy the value immediately into your password manager or fleet secret store, **not** into a file;
   - note the expiry date.
4. **API permissions → Microsoft Graph → Application permissions:** `Mail.Read` and `Mail.Send`, then **Grant admin consent**.
5. Restrict the app to the helpdesk mailbox with an **Application Access Policy** (commands in EMAIL_SYNC.md).

**Expected:**
- the registration shows both permissions with a green "Granted for <organisation>";
- `Test-ApplicationAccessPolicy … -Identity helpdesk@yourcompany.com` reports `AccessCheckResult : Granted`.

### L. Prepare the Ubuntu server

On the server (Ubuntu 22.04 or 24.04, 2 CPUs, 4 GB RAM, 20 GB+ disk):

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 docker-buildx
docker --version && docker compose version
command -v fleet-secret
```

**Expected:**
- Docker 24 or later;
- Compose v2;
- the path to `fleet-secret`.

You also need:
- a DNS name (for example `desk.yourcompany.com`) pointing to the server, or a Cloudflare proxy;
- outbound HTTPS to `login.microsoftonline.com` and `graph.microsoft.com`.

### M. Upload NexTicket to the server

On this PC, `npm run artifacts` (step H) created `artifacts\release\nexticket-1.0.0-<commit>.tar.gz`: the committed project without `node_modules`, `.local` or `artifacts`. Copy it to the server and unpack it:

```powershell
scp artifacts\release\nexticket-1.0.0-<commit>.tar.gz you@server:/tmp/
```
```bash
sudo mkdir -p /opt && cd /opt && sudo tar xzf /tmp/nexticket-1.0.0-*.tar.gz
ls /opt/nexticket/deploy
```

**Expected:** `docker-compose.yml  init-secrets.sh  nexticket.env.example  nginx  start.sh  systemd …`

### N. Configure, create secrets, add the certificate, start

```bash
cd /opt/nexticket/deploy
cp nexticket.env.example nexticket.env
nano nexticket.env                   # SERVER_NAME, TLS_DIR, DATA_DIR, OFFSITE_TARGET
./init-secrets.sh
# put fullchain.pem and privkey.pem for SERVER_NAME into TLS_DIR (DEPLOYMENT.md, "HTTPS")
sudo ./start.sh
```

**Expected:**
- **`init-secrets.sh`:** five lines `created nexticket_db_password` … `created nexticket_setup_token` (or `kept …` when a secret already exists), then the reminder to keep a copy of the encryption key.
- **`start.sh`:** builds the image the first time (a few minutes). Then `docker compose ps` lists `mysql`, `clamav`, `api` and `web` as `running (healthy)`.

**Keep a copy of `nexticket_encryption_key` outside the server, apart from the backups.** Without it, backups and the stored mailbox secret can't be read.

### O. Create the first Super Admin

```bash
fleet-secret get nexticket_setup_token
```

Open `https://SERVER_NAME/setup` and enter:
- your name, email and username;
- a strong password;
- the setup token.

**Expected:** you are signed in on an empty dashboard. `/setup` now answers that setup is already done.

### P. Configure NexTicket and check real email

**Departments, users and mailboxes have no screens in the web app yet.** This is a known limit, item 20 in [DEVELOPMENT_STATUS.md](../DEVELOPMENT_STATUS.md). Until those screens are built, use `npm run admin` from this PC.
- It calls the server's API as the Super Admin and asks for your password every time.
- Secrets are typed without being shown and are never saved.
- Run it from the `nexticket` folder. Replace `desk.yourcompany.com` with your `SERVER_NAME`.

**1. Departments**
```powershell
npm run admin -- --server https://desk.yourcompany.com add-department "Finance"
```
**Expected:** `Password for admin on https://desk.yourcompany.com:` (typing is hidden), then `Department "Finance" added (id 1).`

Repeat for each department. `departments` lists them.

**2. Users** (IT engineers and staff)
```powershell
npm run admin -- --server https://desk.yourcompany.com add-user --name "Asha Menon" --email asha@yourcompany.com --username asha --role IT_ENGINEER
npm run admin -- --server https://desk.yourcompany.com add-user --name "Meera Iyer" --email meera@yourcompany.com --username meera --role NORMAL_USER --department "Finance"
```
**Expected:**
```
User asha added (IT_ENGINEER).

Invitation link (send it to asha@yourcompany.com only; it works once):
  https://desk.yourcompany.com/reset-password#token=…
Valid until 21/12/2026, 4:01:29 pm IST. They choose their own password with it.
```
- Send each link to that person only. The link opens "Choose a new password"; after it they see "Password set".
- `users` lists everyone with their status: `INVITED` until the link is used, then `ACTIVE`.
- Staff who only email the helpdesk don't need an account. Their tickets are matched to them if an account is created later.

**3. The helpdesk mailbox** (values from step K)
```powershell
npm run admin -- --server https://desk.yourcompany.com add-mailbox --address helpdesk@yourcompany.com --tenant <tenant id> --client <client id>
```
**Expected:** after the admin password, `Client secret (from Azure, not shown):`. Paste the secret, then:
```
Mailbox helpdesk@yourcompany.com added (id 1); sync every 60 seconds; used to send replies and monthly reports.
Connection test: OK (folder "Inbox" reachable)
```
If the test fails, the message says why: for example a wrong or expired secret, or access denied by the Application Access Policy. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md#production-server).

**4. In the web app** (signed in as Super Admin):
- **Settings** (SLA): check the response and resolution targets per priority.
- **Reports → Monthly email:**
  - choose the sender mailbox and add the recipients, then **Save**;
  - **Send test email**. **Expected:** a confirmation, and the email arrives.
- **System → Backups:** check the schedule (daily 02:00 IST) and click **Back up now** once. **Expected:** a new row with status Verified.

**End-to-end check with real mail:**
1. From an ordinary mailbox, email the helpdesk address.
2. **Expected:** within a minute a new ticket appears under **Tickets**, and the sender is matched to their user.
3. Open it, write a reply, then **Review before sending** → **Send email**.
4. **Expected:** the reply arrives with `[TKT-…]` in the subject. Replying to that email adds to the same ticket.

**System → Health** should then show everything **Healthy**. "Malware scanning" turns Healthy a few minutes after the first start, once ClamAV has downloaded its signatures.

---

## Part 3 — Windows app and rollout

### Q. Sign the Windows installer (recommended before rollout)

Unsigned installers trigger Windows SmartScreen ("Windows protected your PC").

1. Get a code-signing certificate (or use Azure Trusted Signing).
2. In the PowerShell window you build from, set `CSC_LINK` to the `.pfx` file path and `CSC_KEY_PASSWORD` to its password. Set them only for that session, never in a file or script.
3. Build with `npm run dist` in `apps\desktop`.

**Expected:** the build log shows `signing file=release\NexTicket-Setup.exe`. Right-click the installer → Properties → **Digital Signatures** shows your organisation.

### R. Publish the Windows app on the server

Copy the three update files to the server's `DATA_DIR/desktop`:

```powershell
scp artifacts\windows\* you@server:/srv/nexticket/desktop/
```

**Expected:** `https://SERVER_NAME/desktop/latest.yml` opens in a browser and shows the version. Installed apps check it at start and offer the update.

### S. Install on staff PCs and verify

Distribute `NexTicket-Setup.exe` (file share, Intune or similar). On one PC, check the installation:

```powershell
apps\desktop\scripts\verify-install.ps1 -Server https://SERVER_NAME
```

**Expected:** every line `PASS`:
- program files;
- shortcuts;
- installed-apps entry;
- the app reaches the server.

At first start the app asks for the server address. Enter `https://SERVER_NAME`.

### T. Go-live checklist

- [ ] All tests pass on the release commit (step E).
- [ ] System → Health is all Healthy on the server.
- [ ] Real email → ticket → reply round trip done (step P).
- [ ] Monthly report test email received.
- [ ] A manual backup made (System → Backups → Back up now), and the off-site copy checked (step W).
- [ ] A copy of `nexticket_encryption_key` stored safely off the server.
- [ ] The Azure client-secret expiry date is in a calendar.
- [ ] Engineers and users created; each signed in once and changed their password.
- [ ] Staff told the helpdesk address and the web address.

---

## Part 4 — Day-to-day running

### U. Updating NexTicket

1. On this PC, after changes: run `npm run test:all`, commit, then `npm run artifacts`. This creates a new release package.
2. On the server, unpack it over `/opt/nexticket`. **Keep `deploy/nexticket.env`.**
3. Take a backup, then restart with a rebuild:
   ```bash
   docker compose --env-file nexticket.env exec api node dist/cli/backup.js create
   sudo ./start.sh --build
   ```

**Expected:** containers come back `healthy`, and database migrations apply automatically.

### V. Watching health

**System → Health** (Super Admin) shows the API, MySQL, Outlook connection, sync, workers, report scheduler, disk, backups and malware scanning. Problems raise notifications. **System → Logs** shows login history, sync logs, report and backup runs.

### W. Off-site backup copies

Set this up once; details are in [DEPLOYMENT.md](DEPLOYMENT.md#off-site-backup-copies):

```bash
sudo cp systemd/nexticket-backup-offsite.* /etc/systemd/system/
sudo systemctl enable --now nexticket-backup-offsite.timer
systemctl list-timers | grep nexticket
```

**Expected:** the timer is listed for 03:15 IST daily.

### X. Restore drill (twice a year)

Restore the latest backup onto a **test** server and confirm the tickets are there. See [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md).

A restore asks for the confirmation word on purpose. Never run it on the live server without a fresh backup.

### Y. Renewing the Azure client secret

Before the secret expires:

1. Create a new client secret in Azure.
2. Run:
   ```powershell
   npm run admin -- --server https://desk.yourcompany.com set-mailbox-secret 1
   ```
   `1` is the mailbox ID shown by `mailboxes`.
3. Paste the new secret when asked.

**Expected:** `Client secret replaced.` and `Connection test: OK (folder "Inbox" reachable)`.

4. Delete the old secret in Azure.

**If it lapses:** sync stops, and System → Health shows "the client secret is wrong or expired".

### Z. Where to look when something is wrong

**[TROUBLESHOOTING.md](TROUBLESHOOTING.md)**: symptoms, causes and fixes, for this PC (tests, demo) and for the server.
