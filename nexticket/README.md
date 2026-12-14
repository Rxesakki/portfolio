# NexTicket

Enterprise IT service desk that turns Outlook (Microsoft 365) support emails into tickets. It has Super Admin, IT Engineer and Normal User roles, central MySQL storage, analytics, SLA tracking and automated monthly reports.

**Status:** Phases 1–11 of 12 complete. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md).

## Layout

```
packages/shared   enums, permission catalogue, ticket-number format
apps/server       Express API + workers, SQL migrations, migration CLI
apps/web          React web app (Vite, Tailwind, React Router, TanStack Query, Recharts)
deploy/           Docker / Compose / Nginx (test DB compose today)
docs/             ARCHITECTURE.md, DATABASE.md, AUTH_AND_USERS_API.md, TICKETS_API.md, EMAIL_SYNC.md,
                  DASHBOARD_ANALYTICS_UI.md, SLA_AND_NOTIFICATIONS.md, REPORTS.md,
                  SYSTEM_MONITORING.md, BACKUP_AND_RECOVERY.md, SECURITY.md, QA_CHECKLIST.md
```

## Development

Requires Node 20.11+ and MySQL 8 (or Docker).

```bash
npm install
npm run typecheck
npm run test:unit                 # no database needed
npm test                          # full suite: needs TEST_DB_* (see docs/DATABASE.md)

cp apps/server/.env.example apps/server/.env   # fill in DB + secrets
npm run db:migrate
npm run dev:server                # http://localhost:4000/api/health/ready
npm run dev:web                   # http://localhost:5173 (sign in, or create the first Super Admin)
```
