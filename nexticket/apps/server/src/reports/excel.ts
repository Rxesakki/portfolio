import ExcelJS from 'exceljs';
import { TICKET_STATUSES, type TicketStatus } from '@nexticket/shared';
import type { ReportData, ReportTicket } from './data.js';

const IST_OFFSET_MS = 330 * 60_000;
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };
const STATUS_LABEL: Record<TicketStatus, string> = {
  OPEN: 'Open', IN_PROGRESS: 'In Progress', WAITING_FOR_RESPONSE: 'Waiting for Response', COMPLETED: 'Completed', REOPENED: 'Reopened',
};

/** Excel has no time zones: store IST wall-clock time so dates read, sort and filter as IST. */
const ist = (d: Date | null) => (d ? new Date(d.getTime() + IST_OFFSET_MS) : null);
const pct = (part: number, whole: number) => (whole ? part / whole : null);
const yesNo = (v: boolean | null) => (v === null ? '' : v ? 'Missed' : 'Met');

/**
 * Text from tickets is written as plain string cells (never formulas), so a title such as
 * "=HYPERLINK(...)" is shown as text and cannot run when the workbook is opened.
 */
function text(v: string | null | undefined): ExcelJS.CellValue {
  return v ?? '';
}

function table(ws: ExcelJS.Worksheet, columns: { header: string; key: string; width: number; numFmt?: string }[], rows: Record<string, ExcelJS.CellValue>[]) {
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width, style: c.numFmt ? { numFmt: c.numFmt } : {} }));
  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = HEADER_FILL;
  header.alignment = { vertical: 'middle' };
  header.height = 20;
  for (const r of rows) ws.addRow(r);
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
}

const TICKET_COLUMNS = [
  { header: 'Ticket', key: 'number', width: 18 },
  { header: 'Created (IST)', key: 'created', width: 18, numFmt: 'dd-mmm-yyyy hh:mm' },
  { header: 'Subject', key: 'title', width: 48 },
  { header: 'Requester', key: 'requester', width: 24 },
  { header: 'Requester email', key: 'email', width: 30 },
  { header: 'Department', key: 'department', width: 18 },
  { header: 'Category', key: 'category', width: 14 },
  { header: 'Priority', key: 'priority', width: 11 },
  { header: 'Status at period end', key: 'status', width: 22 },
  { header: 'Assignee', key: 'assignee', width: 22 },
  { header: 'Source', key: 'source', width: 10 },
  { header: 'First response (IST)', key: 'firstResponse', width: 20, numFmt: 'dd-mmm-yyyy hh:mm' },
  { header: 'Completed (IST)', key: 'completed', width: 18, numFmt: 'dd-mmm-yyyy hh:mm' },
  { header: 'Resolution (hours)', key: 'resolution', width: 16, numFmt: '0.0' },
  { header: 'First response SLA', key: 'frSla', width: 17 },
  { header: 'Resolution SLA', key: 'resSla', width: 15 },
];

function ticketRow(t: ReportTicket, useCompletionInPeriod = false): Record<string, ExcelJS.CellValue> {
  return {
    number: text(t.ticketNumber),
    created: ist(t.createdAt),
    title: text(t.title),
    requester: text(t.requesterName),
    email: text(t.requesterEmail),
    department: text(t.department),
    category: text(t.category),
    priority: text(t.priority),
    status: STATUS_LABEL[t.statusAtEnd],
    assignee: text(t.assignee),
    source: t.source,
    firstResponse: ist(t.firstResponseAt),
    completed: ist(useCompletionInPeriod ? t.completedInPeriodAt : t.statusAtEnd === 'COMPLETED' ? t.completedAt : null),
    resolution: t.resolutionMinutes == null || t.statusAtEnd !== 'COMPLETED' ? null : Math.round((t.resolutionMinutes / 60) * 10) / 10,
    frSla: yesNo(t.firstResponseBreached),
    resSla: yesNo(t.resolutionBreached),
  };
}

const hours = (min: number | null) => (min == null ? null : Math.round((min / 60) * 10) / 10);

export async function buildExcel(d: ReportData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = d.organization;
  wb.created = d.generatedAt;
  wb.title = `${d.title} - ${d.periodLabel}`;
  const s = d.summary;
  const a = d.analytics;

  // 1. Monthly Summary
  const sum = wb.addWorksheet(d.scope.kind === 'monthly' ? 'Monthly Summary' : 'Summary');
  sum.columns = [{ width: 38 }, { width: 18 }, { width: 18 }, { width: 14 }];
  sum.addRow([`${d.title}`]).font = { bold: true, size: 14 };
  sum.addRow([`${d.organization} · ${d.periodLabel} · generated ${ist(d.generatedAt)!.toISOString().slice(0, 16).replace('T', ' ')} IST`]).font = { color: { argb: 'FF666666' } };
  sum.addRow([]);
  const head = sum.addRow(['Measure', d.periodLabel, d.previous?.label ?? '', d.previous ? 'Change' : '']);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = HEADER_FILL;
  const change = (cur: number | null, prev: number | null | undefined) => (cur == null || prev == null || prev === 0 ? null : (cur - prev) / prev);
  const line = (label: string, cur: number | null, prev?: number | null, fmt = '0') => {
    const row = sum.addRow([label, cur, d.previous ? (prev ?? null) : null, d.previous ? change(cur, prev) : null]);
    row.getCell(2).numFmt = fmt;
    row.getCell(3).numFmt = fmt;
    row.getCell(4).numFmt = '+0%;-0%;0%';
  };
  line('Tickets received', s.received, d.previous?.received);
  line('Tickets completed', s.completed, d.previous?.completed);
  line('Open at period end', s.openAtEnd);
  line('In progress at period end', s.inProgressAtEnd);
  line('Waiting for response at period end', s.waitingAtEnd);
  line('Pending at period end (all open work)', s.pendingAtEnd);
  line('Overdue at period end', s.overdueAtEnd);
  line('Average resolution time (hours)', hours(s.avgResolutionMinutes), hours(d.previous?.avgResolution ?? null), '0.0');
  line('Average first response time (hours)', hours(s.avgFirstResponseMinutes), hours(d.previous?.avgResponse ?? null), '0.0');
  const slaRow = sum.addRow(['SLA compliance', s.sla.compliancePct == null ? null : s.sla.compliancePct / 100, d.previous?.slaCompliance == null ? null : d.previous.slaCompliance / 100]);
  slaRow.getCell(2).numFmt = '0.0%';
  slaRow.getCell(3).numFmt = '0.0%';
  sum.addRow([]);
  sum.addRow(['Monthly ticket trend']).font = { bold: true };
  for (const m of a.growth.months) sum.addRow([m.month, m.count]);
  sum.addRow([]);
  sum.addRow(['Weekly volume (week starting Monday)']).font = { bold: true };
  for (const w of a.volume.weekly) sum.addRow([w.weekStart, w.count]);
  sum.addRow([]);
  for (const note of [
    'Received: tickets created in the period. Completed: tickets completed during the period.',
    'Open, in progress, waiting and pending: all open work as it stood at the end of the period (from ticket history).',
    'Overdue: pending at the end of the period and past its SLA resolution target. Times are business hours where SLA applies.',
  ]) sum.addRow([note]).font = { italic: true, color: { argb: 'FF666666' } };

  // 2-6. Ticket lists
  table(wb.addWorksheet('All Tickets'), TICKET_COLUMNS, d.tickets.all.map((t) => ticketRow(t)));
  table(wb.addWorksheet('Open Tickets'), TICKET_COLUMNS, d.tickets.open.map((t) => ticketRow(t)));
  table(wb.addWorksheet('In Progress'), TICKET_COLUMNS, d.tickets.inProgress.map((t) => ticketRow(t)));
  table(wb.addWorksheet('Waiting for Response'), TICKET_COLUMNS, d.tickets.waiting.map((t) => ticketRow(t)));
  table(wb.addWorksheet('Completed'), TICKET_COLUMNS, d.tickets.completed.map((t) => ticketRow(t, true)));

  // 7. Engineer Analysis
  table(
    wb.addWorksheet('Engineer Analysis'),
    [
      { header: 'Engineer', key: 'name', width: 26 },
      { header: 'Assigned in period', key: 'assigned', width: 18 },
      { header: 'Completed in period', key: 'completed', width: 19 },
      { header: 'Open now', key: 'open', width: 11 },
      { header: 'Reopened', key: 'reopened', width: 11 },
      { header: 'Avg first response (h)', key: 'response', width: 21, numFmt: '0.0' },
      { header: 'Avg resolution (h)', key: 'resolution', width: 18, numFmt: '0.0' },
    ],
    a.engineers.map((e) => ({
      name: text(e.fullName), assigned: e.assigned, completed: e.completed, open: e.openNow, reopened: e.reopened,
      response: hours(e.averageFirstResponseMinutes), resolution: hours(e.averageResolutionMinutes),
    })),
  );

  // 8. Requester Analysis (personal data: only for viewers allowed to see it)
  if (d.requesters) {
    table(
      wb.addWorksheet('Requester Analysis'),
      [
        { header: 'Requester', key: 'name', width: 26 },
        { header: 'Email', key: 'email', width: 32 },
        { header: 'Received', key: 'received', width: 11 },
        { header: 'Completed in period', key: 'completed', width: 19 },
        { header: 'Still open at period end', key: 'pending', width: 22 },
      ],
      d.requesters.map((r) => ({ name: text(r.name), email: text(r.email), received: r.received, completed: r.completed, pending: r.pendingAtEnd })),
    );
  }

  // 9. Category Analysis (+ departments, priorities and status for completeness)
  const cat = wb.addWorksheet('Category Analysis');
  table(
    cat,
    [{ header: 'Category', key: 'name', width: 22 }, { header: 'Tickets received', key: 'count', width: 16 }, { header: 'Share', key: 'share', width: 10, numFmt: '0.0%' }],
    a.category.filter((c) => c.count > 0).map((c) => ({ name: c.name, count: c.count, share: pct(c.count, s.received) })),
  );
  cat.addRow([]);
  const deptHead = cat.addRow(['Department', 'Tickets received', 'Share']);
  deptHead.font = { bold: true };
  for (const dept of a.departments) cat.addRow([text(dept.name), dept.count, pct(dept.count, s.received)]).getCell(3).numFmt = '0.0%';
  cat.addRow([]);
  cat.addRow(['Priority', 'Tickets received']).font = { bold: true };
  for (const p of a.priority) cat.addRow([p.name, p.count]);
  cat.addRow([]);
  cat.addRow(['Current status of tickets received', 'Tickets']).font = { bold: true };
  for (const st of TICKET_STATUSES) cat.addRow([STATUS_LABEL[st], a.status.find((x) => x.status === st)?.count ?? 0]);

  // 10. SLA Analysis
  const sla = wb.addWorksheet('SLA Analysis');
  table(
    sla,
    [
      { header: 'Priority', key: 'priority', width: 14 },
      { header: 'Tickets with SLA', key: 'measured', width: 16 },
      { header: 'First response met', key: 'fr', width: 18, numFmt: '0.0%' },
      { header: 'Resolution met', key: 'res', width: 15, numFmt: '0.0%' },
    ],
    d.slaByPriority.map((p) => ({ priority: p.priority, measured: p.measured, fr: pct(p.responseMet, p.measured), res: pct(p.resolutionMet, p.measured) })),
  );
  sla.addRow([]);
  const tot = sla.addRow(['Overall compliance', s.sla.measured, s.sla.firstResponsePct == null ? null : s.sla.firstResponsePct / 100, s.sla.resolutionPct == null ? null : s.sla.resolutionPct / 100]);
  tot.font = { bold: true };
  tot.getCell(3).numFmt = '0.0%';
  tot.getCell(4).numFmt = '0.0%';
  sla.addRow([]);
  sla.addRow(['Tickets that missed an SLA target']).font = { bold: true };
  const missedHead = sla.addRow(['Ticket', 'Subject', 'Priority', 'First response', 'Resolution', 'Status at period end']);
  missedHead.font = { bold: true };
  for (const t of d.tickets.all.filter((x) => x.firstResponseBreached || x.resolutionBreached)) {
    sla.addRow([text(t.ticketNumber), text(t.title), t.priority, yesNo(t.firstResponseBreached), yesNo(t.resolutionBreached), STATUS_LABEL[t.statusAtEnd]]);
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
