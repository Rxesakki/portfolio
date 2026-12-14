# NexTicket demo script (about 15 minutes)

A walkthrough of NexTicket from end to end:
- an email arrives and becomes a ticket;
- an engineer works on the ticket and replies;
- the SLA is tracked;
- the manager sees analytics and the monthly report;
- the administrator checks system health and backups.

Every step lists what to click and the **expected** result. The pictures were taken from this demo with `npm run demo:screenshots -- --docs`.

## Before the audience arrives (5 minutes)

1. Open PowerShell in the `nexticket` folder.
2. Start the demo:
   ```powershell
   npm run demo -- --reset
   ```
   **Expected:** after about a minute, `NexTicket demo is running.   Open  http://localhost:5173` and the list of sample accounts.
3. Note the password shown on the `Sign in (sample accounts, password for all: …)` line. It is the same for every sample account and changes with every `--reset`.
4. Wait **one minute**, so the background SLA worker has calculated the sample tickets' timers.
5. Open a **second** PowerShell window in the same folder. You will send an email from it during the demo.
6. Open http://localhost:5173 in the browser and make the window large.

The sample organisation:

| Sign-in | Role | Who |
|---|---|---|
| `admin` | Super Admin | Demo Admin: everything, including Reports and System |
| `asha` | IT Engineer | Asha Menon |
| `vikram` | IT Engineer | Vikram Rao |
| `meera` | Normal user | Meera Iyer, Finance |
| `karan` | Normal user | Karan Shah, Operations |
| `divya` | Normal user | Divya Pillai, Sales |

The sample data:
- **12 tickets** spread over the past weeks, in every status;
- **4 emails** already in the helpdesk mailbox: three became tickets, and a newsletter was filtered out;
- **November's monthly report**, generated and emailed;
- **one backup**.

Microsoft 365 is **simulated** on this PC: the helpdesk mailbox `helpdesk@example.invalid` runs locally, and no real email leaves the PC. Everything else is the real application.

---

## 1. Sign in (Super Admin)

Sign in as **`admin`** with the demo password.

![Sign-in](images/demo/01-sign-in.png)

**Expected:** the sign-in page; after signing in, the admin dashboard.

**Say:** "Everyone signs in here: IT staff, managers and employees. What you see depends on your role."

## 2. Admin dashboard

![Admin dashboard](images/demo/02-dashboard-admin.png)

**Expected:**
- **ticket counts:** total, Open with "unassigned", In progress, Waiting for response, Completed, Overdue;
- **user counts:** total users 6, engineers 2;
- **Monthly ticket growth** chart;
- **Engineer workload** chart.

**Point out:**
- **Chart / Table** switches each chart to a table, for accessibility and exact numbers;
- the theme buttons at the bottom left (light, dark, system).

## 3. All tickets, with SLA

Click **Tickets**.

![Tickets](images/demo/03-tickets.png)

**Expected:** the ticket list. For each ticket:
- **status** colour;
- **priority**;
- **category**: set automatically for email tickets (Network, VPN, Email, User Access…);
- **assignee**;
- **SLA**: "Due in …", "Met", or "Paused" for the ticket waiting for a reply.

**Point out:**
- search by number, subject or requester;
- the filters, and the status chips;
- ticket numbers `TKT-2026-000001` …

## 4. Live: an email becomes a ticket

In the **second** PowerShell window:

```powershell
npm run demo:email -- --from "Divya Pillai <divya@example.invalid>" --subject "Wi-Fi keeps dropping in meeting room B" --body "Hi, the Wi-Fi in meeting room B drops every few minutes during calls. Divya (Sales)"
```

**Expected** (in a few seconds; the number may differ):
```
Email delivered to helpdesk@example.invalid
  From:    Divya Pillai <divya@example.invalid>
  Subject: Wi-Fi keeps dropping in meeting room B
It is now ticket TKT-2026-000012 (Network, OPEN).
Open: http://localhost:5173/tickets/TKT-2026-000012
```

Back in the browser, the new ticket is at the top of **Tickets**:
- category **Network**, recognised from the words "Wi-Fi";
- requester **Divya Pillai**, matched to her account by her email address;
- the bell shows a new notification.

`npm run demo:email` with no options sends a random sample email.

**Say:** "In production this is your real helpdesk mailbox in Microsoft 365. NexTicket checks it every minute. Auto-replies, newsletters and mail loops are filtered out."

## 5. Work a ticket: reply, with review before sending

Open **"Outlook keeps asking for my password"** (Meera, from an email).

![Ticket from email](images/demo/04-ticket-from-email.png)

**Expected:**
- the original email, with **View original**;
- the details panel: requester, department Finance, priority, category Email, and both SLA timers ("Due in …").

Then:
1. Click **Start work**. **Expected:** status **In Progress**, and the first-response timer is met.
2. Under **Reply by email**, type a reply, for example "Hi Meera, the saved password in Windows Credential Manager was out of date. I have cleared it; please restart Outlook and sign in once."
3. Click **Review before sending**.

![Reply review](images/demo/05-reply-review.png)

**Expected:** the **Send this email?** dialog shows:
- To: `meera@example.invalid`;
- Subject: `RE: [TKT-2026-000009] Outlook keeps asking for my password`;
- your message above the quoted original.

You can choose **Send email**, **Keep as draft** or **Discard**.

4. Click **Send email**. **Expected:** the reply appears in the conversation as sent.
5. Open http://127.0.0.1:4912/sent in a new tab. **Expected:** the simulated mailbox's sent items, as JSON, with your reply to Meera. The ticket number in the subject routes her answer back to this ticket.

**Say:** "Nothing is ever sent automatically. Every reply is reviewed first."

## 6. Waiting for the customer: the SLA pauses

Open **"Need access to the Operations shared drive"** (Karan).

![Waiting ticket](images/demo/06-ticket-waiting-sla.png)

**Expected:**
- status **Waiting**;
- First response **Met**, Resolution **Paused**;
- **Waiting for:** "Waiting for the manager to approve the access request", plus a **Follow up** date.

**Point out:**
- **Resume work** restarts the clock;
- the **Internal notes** tab is for IT staff only: employees never see it;
- **History** records every change.

## 7. Raise a ticket by hand

On **Tickets**, click **New ticket**.

![New ticket](images/demo/07-new-ticket.png)

**Expected:** the form with Subject, Description, Category (**Automatic** by default), Priority, and Requester (**Me** or **Someone else**). IT staff can raise tickets for a caller who phoned in.

Click **Cancel**, or create one to show it appearing in the list.

## 8. Analytics, with export

Click **Analytics**.

![Analytics](images/demo/08-analytics.png)

**Expected:**
- **for the last 30 days:** tickets created, resolved, reopened, average first response, average resolution, SLA compliance;
- **ticket volume:** daily, weekly or monthly;
- **breakdowns:** status, priority, category, engineers, departments.

**Point out:**
- the date range menu: today, yesterday, last 7 or 30 days, this or the previous month, or a custom range;
- **PDF** and **Excel** download exactly what is on screen.

## 9. Monthly report

Click **Reports**.

![Reports](images/demo/09-reports.png)

**Expected:**
- **Monthly email:** the automatic schedule (1st of each month, 09:00 IST), the sender mailbox, the recipients, PDF and Excel attachments, and **Next: 01 Jan 2027, 09:00**;
- **History** below.

Open the **November 2026** report in History.

![Report detail](images/demo/10-report-detail.png)

**Expected:**
- **month-end figures:** received 3, completed 3, pending 0, overdue 0, SLA compliance 100%, averages, top category;
- **Email:** status **Sent**, from `helpdesk@example.invalid` to `it.manager@example.invalid`;
- **Attempts:** each send attempt;
- **PDF** / **Excel** download buttons, and **Send again**.

**Generate report** creates any month on demand.

## 10. Notifications

Click **Notifications**.

![Notifications](images/demo/11-notifications.png)

**Expected:** "New ticket TKT-…" for each email ticket, and "Report ready: November 2026". Use **Unread** and **Mark all read**.

SLA warnings appear here too, at 80% of a target, and when a target is breached.

## 11. SLA settings

Click **Settings**.

![SLA settings](images/demo/12-settings-sla.png)

**Expected:**
- **targets per priority**, in business minutes:
  - Critical: 1h response, 8h resolution;
  - High: 4h / 24h;
  - Medium: 8h / 48h;
  - Low: 24h / 72h;
  - a warning at 80%;
- **Business hours:** Asia/Kolkata, Monday–Friday 09:00–18:00;
- **Holidays.**

**Say:** "The clock only runs during business hours, and stops on holidays and while we wait for the customer."

## 12. System health, logs and backups

Click **System**.

![System health](images/demo/13-system-health.png)

**Expected:** an overall status, then one card per part, each **Healthy**:
- Backend API;
- MySQL;
- Outlook connection and Email synchronization;
- Background workers;
- Report scheduler;
- Disk storage;
- Database backups.

**Malware scanning** shows a **Warning** here, because the demo has no ClamAV. In production ClamAV runs alongside NexTicket and this card is Healthy.

Click **Logs**.

![System logs](images/demo/14-system-logs.png)

**Expected:** the system log: sign-ins, email sync, reports, backups and errors.
- Filter it by level, source and dates, or search the messages and request IDs.
- Each entry expands for details.

Click **Backups**.

![Backups](images/demo/15-system-backups.png)

**Expected:**
- the daily schedule (02:00 IST), 30-day retention, attachments included;
- **History** with **Verified** backups.

Then:
- **Back up now** adds a new verified backup within seconds;
- **Restore…** explains the safe, confirmed restore procedure. It is never one click.

## 13. The engineer's view

Sign out (bottom left), then sign in as **`asha`**.

![Engineer dashboard](images/demo/16-dashboard-engineer.png)

**Expected:**
- **My tickets:** assigned to me, open, in progress, waiting, completed in 30 days, average resolution;
- **Service desk:** tickets available to pick up, and overdue.

The menu has no Reports, Settings or System: engineers see only what they need.

## 14. The employee's view

Sign out, then sign in as **`meera`**.

![Requester dashboard](images/demo/17-dashboard-requester.png)

**Expected:** only Meera's own tickets. The menu shows just Dashboard, Tickets and Notifications.

Open her **Outlook** ticket.

![Requester ticket](images/demo/18-requester-ticket.png)

**Expected:**
- the conversation, including the reply from step 5;
- **Add information** to answer;
- **no** internal notes, priority or SLA controls.

## 15. Forgotten password

Sign out and click **Forgot password?** on the sign-in page.

![Forgot password](images/demo/19-forgot-password.png)

**Expected:**
- a form for the username or email;
- the same answer whether or not the account exists, so the form doesn't reveal who has an account;
- a reset link sent by email.

## 16. The Windows app (optional)

Start **NexTicket** from the Start menu (installed from `NexTicket-Setup.exe`).

**Expected:**
- the same application in its own window;
- it remembers the sign-in, encrypted with Windows;
- it can start with Windows.

The app accepts only `https` addresses, except `localhost` for testing. To point it at the demo, choose **File → Server settings…** and enter `http://localhost:5173`. Afterwards, set it back to your real server address.

---

## After the demo

- **Ctrl+C** in the demo window stops everything. If the window was closed, run `npm run demo:stop`.
- Next time, `npm run demo` continues with the same data, or `npm run demo -- --reset` starts fresh.
- `npm run artifacts` saves the demo's report and analytics files (PDF and Excel) to `artifacts\demo\reports\`.

If something doesn't work, see [TROUBLESHOOTING.md](TROUBLESHOOTING.md#demo).
