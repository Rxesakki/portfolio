# Monthly reports and email scheduling (Modules 14–16)

Reports are built on the central server from MySQL. They are generated and emailed whether or not any desktop app is open.

## What a report contains

**Files:** `Monthly_Ticket_Report_YYYY_MM.pdf` and `Monthly_Ticket_Report_YYYY_MM.xlsx`. The schedule picks PDF, Excel or both.

| Measure | Definition |
|---|---|
| Received | Tickets created in the month (IST calendar) |
| Completed | Tickets whose status changed to Completed during the month, wherever they were created |
| Open / In progress / Waiting at month end | Status as it stood at the end of the month, replayed from `ticket_history`, not today's status |
| Pending at month end | All open work at month end, including backlog from earlier months |
| Overdue at month end | Pending at month end and past the SLA resolution due time |
| SLA, response and resolution times | The same engine as the Analytics page, for the month |

A ticket created on 25 November and completed on 3 December is therefore "Open" in the November report.

**PDF:**
- Key figures and a comparison with the previous month.
- A 12-month trend chart.
- Categories, departments and priorities.
- Engineer performance and SLA by priority.
- Top requesters, and the oldest tickets still pending at month end.
- A definitions note and page numbers.

**Excel:** 10 sheets.
- Monthly Summary
- All Tickets
- Open Tickets
- In Progress
- Waiting for Response
- Completed
- Engineer Analysis
- Requester Analysis
- Category Analysis
- SLA Analysis

Each ticket sheet has a frozen header row and filters. Dates are IST and sortable. Ticket text is written as plain text cells, so a subject such as `=HYPERLINK(...)` can never run as a formula.

## Scheduling

These are the settings in **Reports → Monthly email**. They need `reports.manage`.

- **Day and time:** a day of month (1–28) and a time in IST. The default is the 1st at 09:00.
- **Report month:** each run reports on the previous month.
- **Sender:** a connected Microsoft 365 mailbox.
- **Receivers:** To, Cc and Bcc, up to 50 in total. Duplicates are removed.
- **Subject and message:** templates in which `[Month]` and `[Year]` are replaced.
- **Validation:** the schedule can only be switched on with a sender and at least one To address. Every change is audited.
- **Test email:** sends a short message from the sender to the receivers. It needs `reports.send`.

The **reports worker** runs every minute on the server under a lease lock, so only one server process works at a time.

1. **When the schedule is due:** it generates last month's report once and emails it, then moves `next_run_at` to the next month. Generating once is enforced by `report_history.dedupe_key = schedule:{id}:{YYYY-MM}` (a unique index). This holds even if two servers tick at the same moment.
2. **After downtime:** a server that was down at the scheduled time catches up when it starts, for the latest missed month only.
3. **Failed scheduled emails:** these are retried automatically, 15 minutes and then 60 minutes after the failure. A report gets 3 attempts in all.
4. **Every attempt:** each one is written to `report_delivery_logs` with the attempt number, sender, recipients, error and who triggered it.
5. **Notifications:** Super Admins get **Report ready** or **Report failed**. Failures cover generation, delivery, and a delivery that couldn't start, for example when the sender was removed.

A send that has been "in progress" for over 10 minutes is treated as interrupted (for example by a server restart). It can then be sent again.

## Manual use

| Action | API | Permission |
|---|---|---|
| Generate a month (optionally send it) | `POST /api/reports/generate {period?: 'YYYY-MM', send?: boolean}` | `reports.send` |
| History (paged) | `GET /api/reports/history` | `reports.view` |
| One report with its delivery attempts | `GET /api/reports/history/:id` | `reports.view` |
| Download | `GET /api/reports/history/:id/pdf` or `/excel` | `reports.view` |
| Send again or try again | `POST /api/reports/history/:id/send` | `reports.send` |
| Read or save the schedule | `GET` / `PUT /api/reports/schedule` | `reports.manage` |
| Test email | `POST /api/reports/schedule/test-email` | `reports.send` |
| Analytics export | `GET /api/analytics/export?format=pdf\|xlsx&range=…` | analytics permissions |

Notes on these actions:
- **Generate:** future months are refused. Generating a month that is already being generated returns 409.
- **Manual generation:** it can be repeated, for example after correcting data. Each run is a new history entry.
- **Analytics export:** it uses the Analytics page's date range and the caller's access. Engineers get no requester sheet or section, because personal data needs `analytics.view_all`.

**Size limit:** Graph accepts about 3 MB of inline attachments in one message. If a report's files exceed 3 MB together, nothing is sent. The attempt is logged with the reason: "Send PDF only, or share the Excel file another way." Upload sessions for larger files are a later improvement.

## Storage

Report files are written outside the database under `STORAGE_DIR/reports/YYYY/MM/<uuid>`. The keys are server-generated, and the files are owner-readable only. `report_history` holds the keys, the statuses (generation, PDF, Excel, delivery) and a JSON summary used for the preview.

## PDF fonts

PDFKit's built-in Helvetica covers only Western European characters. The report uses the first Unicode font it finds:
1. `REPORT_FONT_PATH` (and `REPORT_FONT_BOLD_PATH`).
2. DejaVu Sans or Noto Sans on Linux.
3. Segoe UI or Arial on Windows.

Without any of these, unsupported characters are printed as "?" rather than garbled. The Ubuntu deployment (Phase 12) installs `fonts-noto-core` or `fonts-dejavu-core`.

## Dependencies

ExcelJS 4.4.0 (latest) pulls in old `uuid`, `unzipper` and `glob` versions with known advisories (8 audit findings, 2 high). NexTicket only writes workbooks, so the affected code paths (reading zip files, glob patterns) are never used. Even so, the root `package.json` overrides them to fixed versions: `uuid ^11.1.1`, `unzipper ^0.12.5`, `glob ^15.0.3`. `npm audit` reports 0 vulnerabilities, and the tests confirm that workbooks are written and read back correctly.
