# NexTicket

Enterprise IT service desk that turns Outlook (Microsoft 365) support emails into tickets. It has Super Admin, IT Engineer and Normal User roles, central MySQL storage, analytics, SLA tracking and automated monthly reports.

**Status:** Phase 1 of 12. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md).

## Layout

```
packages/shared   enums, permission catalogue, ticket-number format
apps/server       Express API + workers, SQL migrations, migration CLI
deploy/           Docker / Compose / Nginx (test DB compose today)
docs/             ARCHITECTURE.md, DATABASE.md
```

## Development

Requires Node 20.11+ and MySQL 8 (or Docker).

```bash
npm install
npm run typecheck
npm run test:unit                 # no database needed
npm run db:test:up && npm test    # full suite with a throwaway MySQL in Docker

cp apps/server/.env.example apps/server/.env   # fill in DB + secrets
npm run db:migrate
npm run dev:server                # http://localhost:4000/api/health/ready
```
