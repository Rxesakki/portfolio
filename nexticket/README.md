# NexTicket

NexTicket is an enterprise IT service desk. It turns support emails sent to an Outlook (Microsoft 365)
mailbox into tickets, which IT engineers then work on. It provides:

- three roles: Super Admin, IT Engineer and Normal User;
- SLA tracking;
- analytics, plus monthly reports emailed automatically;
- system monitoring and encrypted backups;
- a Windows app.

**Status:** all 12 development phases are complete and tested. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md).

![Admin dashboard](docs/images/demo/02-dashboard-admin.png)

## Where to start

| I want to… | Read |
|---|---|
| Know what to do next, from this PC to production (A to Z) | [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) |
| Show the application to someone (15-minute demo script) | [docs/DEMO.md](docs/DEMO.md) |
| Fix something that doesn't work | [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| Install it on an Ubuntu server | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| Build or install the Windows app | [docs/DESKTOP.md](docs/DESKTOP.md) |

## Commands

Run every command from this `nexticket` folder in PowerShell.

| Command | What it does | Output |
|---|---|---|
| `npm install` | Installs dependencies (once, and after updates) | `node_modules/` |
| `npm run setup:db` | Sets up the test MySQL in WSL (once per PC) | `.local/dev.env` |
| `npm run test:all` | Runs every automated test | `artifacts/test-results/LATEST.md` |
| `npm run demo` | Starts a complete demo with sample data at http://localhost:5173 | `artifacts/demo/logs/` |
| `npm run demo -- --reset` | Same, but starts again from fresh sample data | |
| `npm run demo:email` | Sends a new email to the demo helpdesk; shows the ticket it becomes | console |
| `npm run demo:screenshots` | Screenshots of every main screen (demo must be running) | `artifacts/demo/screenshots/` |
| `npm run demo:stop` | Stops a demo left running in the background | console |
| `npm run artifacts` | Gathers the Windows installer and the demo's PDF/Excel reports | `artifacts/windows/`, `artifacts/demo/reports/` |
| `npm run admin -- --server https://… <command>` | Super Admin tasks that have no screen yet: departments, users (invitation links), unlock, reset links, mailboxes | console |
| `npm run typecheck` | TypeScript checks for the shared package, server and web app | console |
| `cd apps/desktop; npm run dist` | Builds the Windows installer | `apps/desktop/release/NexTicket-Setup.exe` |

## Project structure

```
nexticket/
├─ apps/
│  ├─ server/        API and background workers (Node.js, Express, MySQL): source, SQL migrations, tests
│  ├─ web/           Web app (React, Vite, Tailwind)
│  └─ desktop/       Windows app (Electron), with its own package.json; builds NexTicket-Setup.exe
├─ packages/shared/  Code shared by server and web: roles, permissions, ticket-number format
├─ deploy/           Production: Docker Compose, Nginx (HTTPS), start, secrets and off-site backup scripts
├─ docs/             All documentation (index below); docs/images/demo holds the demo screenshots
├─ tools/            Developer tools behind the npm commands above
│  ├─ dev-db/        test MySQL setup in WSL
│  ├─ demo/          demo launcher, sample data, simulated Microsoft 365, email sender, screenshots
│  ├─ lib/           shared helpers
│  ├─ run-tests.mjs  runs all tests and saves the results
│  ├─ admin.mjs      Super Admin command line (npm run admin)
│  └─ collect-artifacts.mjs   gathers the installer, reports and the server release package
├─ artifacts/        Generated outputs: test results, demo logs, screenshots, reports, installer. Not committed
├─ .local/           This PC's private settings: test DB password, demo state. Not committed
├─ Dockerfile        Production image (API and web app)
└─ DEVELOPMENT_STATUS.md   What is built, how it was tested, known limits
```

The rule is:

- **source** lives in `apps/`, `packages/` and `deploy/`;
- **tools** live in `tools/`;
- **everything generated** goes to `artifacts/` (see [artifacts/README.md](artifacts/README.md));
- **anything secret** stays in `.local/` on this PC or in the fleet secret store on servers.

## Documentation index

| Topic | Document |
|---|---|
| Architecture and modules | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Database tables and migrations | [DATABASE.md](docs/DATABASE.md) |
| Sign-in, users, roles, permissions | [AUTH_AND_USERS_API.md](docs/AUTH_AND_USERS_API.md) |
| Tickets, workflow, replies | [TICKETS_API.md](docs/TICKETS_API.md) |
| Outlook / Microsoft 365 sync, Azure setup | [EMAIL_SYNC.md](docs/EMAIL_SYNC.md) |
| Dashboards and analytics | [DASHBOARD_ANALYTICS_UI.md](docs/DASHBOARD_ANALYTICS_UI.md) |
| SLA and notifications | [SLA_AND_NOTIFICATIONS.md](docs/SLA_AND_NOTIFICATIONS.md) |
| Monthly reports | [REPORTS.md](docs/REPORTS.md) |
| System health and logs | [SYSTEM_MONITORING.md](docs/SYSTEM_MONITORING.md) |
| Backup and restore | [BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md) |
| Security controls | [SECURITY.md](docs/SECURITY.md) |
| QA checklist | [QA_CHECKLIST.md](docs/QA_CHECKLIST.md) |
| Ubuntu deployment | [DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| Windows app | [DESKTOP.md](docs/DESKTOP.md) |

## Running the parts by hand (without the demo launcher)

```bash
npm run test:unit                 # unit tests, no database needed
npm test                          # full suite: needs TEST_DB_* (see docs/DATABASE.md)

cp apps/server/.env.example apps/server/.env   # fill in DB + secrets
npm run db:migrate
npm run dev:server                # http://localhost:4000/api/health/ready
npm run dev:web                   # http://localhost:5173 (sign in, or create the first Super Admin)
```

Requires Node.js 20.11 or later (tested with Node 24) and MySQL 8.
