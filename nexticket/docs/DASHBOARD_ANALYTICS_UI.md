# Dashboard, Analytics and Web App (Phase 7)

## API

| Method & path | Access | Returns |
|---------------|--------|---------|
| GET `/api/dashboard` | any signed-in user | A dashboard shaped by permissions (`kind`) |
| GET `/api/analytics?range=&from=&to=` | `analytics.view_all` or `analytics.view_engineering` | All Module 11 measures for a date range |

Every figure is a query over real records, limited to the tickets the caller can see, and
bucketed in India Standard Time (UTC+05:30; no daylight saving, so a fixed offset is exact).

### Dashboard (Module 10)

| `kind` | Who | Contents |
|--------|-----|----------|
| `admin` | `analytics.view_all` (Super Admin) | users (total, engineers, admins, normal users, active, inactive); tickets (total, open, in progress, waiting, completed, reopened); overdue; unassigned; engineer workload; ticket growth over the last 12 months |
| `engineer` | can see all or assigned tickets | my queue (assigned, open, in progress, waiting, completed in 30 days, average resolution in 30 days, oldest open ticket); tickets available to pick up; desk totals; overdue |
| `requester` | everyone else | my tickets (total, open, in progress, waiting, completed) and the five most recent |

"Open" counts OPEN and REOPENED together. **Overdue** means open tickets past their SLA resolution
target (`ticket_sla`, filled by the SLA engine in Phase 8) or waiting tickets past their follow-up time.

### Analytics (Module 11)

`range` is one of `today`, `yesterday`, `last7`, `last30` (default), `thisMonth`, `prevMonth` or
`custom`. A custom range takes `from` and `to` as IST dates, both inclusive, and covers at most 366 days.

| # | Measure | Field |
|---|---------|-------|
| 1–3 | Daily, weekly (from Monday) and monthly volume, with empty periods filled with zero | `volume.daily / weekly / monthly` |
| 4–6 | Status, priority and category of tickets created in the range | `status`, `priority`, `category` |
| 7 | Engineer performance: assigned and completed in the range, open now, reopened, average first response and resolution | `engineers` |
| 8 | Top 20 requesters, with tickets still open (**`analytics.view_all` only**: personal data) | `requesters` |
| 9 | Department breakdown | `departments` |
| 10–11 | Average first-response and resolution time (wall clock) | `responseTime`, `resolutionTime` |
| 12 | SLA compliance (overall, first response, resolution) from `ticket_sla`; `available: false` until SLA data exists (Phase 8) | `sla` |
| 13 | Age of tickets open now, in buckets (< 1 day … > 30 days) | `aging` |
| 14 | This range against the equally long range before it, plus 12 months ending at the range end | `growth` |

PDF and Excel exports come with the report generator (Phase 9).

## Web app (`apps/web`)

React 19 + TypeScript, Tailwind CSS 4, React Router 8, TanStack Query 5 and Recharts 3, built with Vite 8.

```bash
npm run dev:server     # API on http://localhost:4000
npm run dev:web        # app on http://localhost:5173 (proxies /api to the API)
npm run build          # shared + server + web (apps/web/dist)
npm test -w @nexticket/web
```

Set `NEXTICKET_API` to proxy to a different API address in development.

**Screens:**
- Sign in, first-time Super Admin setup, and the forced password change.
- Dashboard (three layouts).
- Ticket list: search, status chips, priority, category, assignee, sort and paging. Filters live in the URL, so dashboard tiles link straight into a filtered list.
- Ticket detail:
  - status actions and assign/transfer, shown according to the server's `allowedActions`;
  - inline priority and category editing;
  - conversation, internal notes and history;
  - email replies;
  - files.
- Analytics: date-range presets, custom range, and every Module 11 section.
- Light, dark or system theme.

The sidebar shows only the sections the user's permissions allow. Users & Teams, Email, Reports,
Notifications and Settings screens arrive with their phases. Every screen is also protected on the server.

### Security choices

- **Tokens:**
  - The access token is kept in memory only.
  - The refresh token is in `sessionStorage`: gone when the window closes, never in `localStorage`. The desktop app will use the OS keychain (Phase 12).
  - An expired access token triggers one shared refresh; if that fails, the user is signed out.
- **Content-Security-Policy** in production builds:
  - scripts only from this origin, plus the hash of the one inline theme snippet;
  - images only from this origin or `data:`/`blob:`;
  - API calls only to this origin;
  - no plugins.

  Inline styles are allowed because the chart library sets them.
- **Email content** (the original email and the reply preview):
  - It is HTML sanitised on the server and shown in a sandboxed `<iframe sandbox="">`: no scripts, no access to the app.
  - Inline images are turned into `data:` URLs.
  - The frame declares a light colour scheme, so the dark theme can't make the text unreadable.
- **Sending email** always goes through a review dialog that shows recipients, subject, files and the exact message. "Send email" is the explicit confirmation the server requires.
- **Downloads** are fetched with the user's token and saved through the browser's download flow; nothing is opened inline.

### Charts

The charts follow a validated data-visualisation method:
- Single-series magnitude uses one blue (`#257de0` light, `#338ced` dark), checked for contrast against both surfaces with the palette validator.
- Bars are thin with rounded data ends, gridlines recede, and axes thin their labels automatically.
- Every chart has a hover tooltip and a **Table** view.
- Status and priority bars are labelled with the same badges as the rest of the app (text plus colour, never colour alone).
