import { existsSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import type { ReportData, ReportTicket } from './data.js';
import { findScriptFonts, hasIndicScript, splitRuns } from './script-fonts.js';

/**
 * Monthly report PDF (Module 14), drawn with PDFKit vector primitives.
 *
 * Fonts: PDFKit's built-in Helvetica only covers Western European characters, so names and
 * subjects in other scripts (Tamil, Hindi, ...) need a Unicode TrueType font. The first one
 * found is used: REPORT_FONT_PATH (+ REPORT_FONT_BOLD_PATH), then common Linux and Windows
 * locations. Without one, unsupported characters are replaced with "?" rather than garbled.
 */

const MARGIN = 40;
const INK = '#191919';
const MUTED = '#666666';
const LINE = '#dddddd';
const HEAD = '#1f3a5f';
const SERIES = '#257de0';
const ZEBRA = '#f6f7f9';
const IST = 'Asia/Kolkata';

const FONT_CANDIDATES: [string, string][] = [
  ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'],
  ['/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf'],
  ['C:\\Windows\\Fonts\\segoeui.ttf', 'C:\\Windows\\Fonts\\segoeuib.ttf'],
  ['C:\\Windows\\Fonts\\arial.ttf', 'C:\\Windows\\Fonts\\arialbd.ttf'],
];

export function pickFonts(env: Record<string, string | undefined> = process.env): { regular: string; bold: string; unicode: boolean } {
  const configured = env.REPORT_FONT_PATH;
  if (configured && existsSync(configured)) {
    const bold = env.REPORT_FONT_BOLD_PATH && existsSync(env.REPORT_FONT_BOLD_PATH) ? env.REPORT_FONT_BOLD_PATH : configured;
    return { regular: configured, bold, unicode: true };
  }
  for (const [r, b] of FONT_CANDIDATES) if (existsSync(r)) return { regular: r, bold: existsSync(b) ? b : r, unicode: true };
  return { regular: 'Helvetica', bold: 'Helvetica-Bold', unicode: false };
}

/** Characters Helvetica (WinAnsi) can't draw become "?". */
export function winAnsiSafe(s: string): string {
  return s.replace(/[^\x20-\x7e\u00a0-\u00ff\u20ac\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\n]/g, '?');
}

const fmtNum = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const fmtHours = (min: number | null) => (min == null ? '—' : min < 60 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`);
const fmtPct = (v: number | null) => (v == null ? '—' : `${v.toFixed(1)}%`);
const fmtDate = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric' }).format(d);
const fmtDateTime = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
const monthShort = (m: string) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'short' }).format(new Date(`${m}-01T00:00:00Z`));

interface Col { header: string; width: number; align?: 'left' | 'right' }

export async function buildPdf(d: ReportData, env: Record<string, string | undefined> = process.env): Promise<Buffer> {
  const fonts = pickFonts(env);
  const doc = new PDFDocument({
    size: 'A4', margin: MARGIN, bufferPages: true,
    info: { Title: `${d.title} - ${d.periodLabel}`, Author: d.organization, Creator: 'NexTicket' },
  });
  doc.registerFont('body', fonts.regular);
  doc.registerFont('bold', fonts.bold);
  const t = (s: string | null | undefined) => (fonts.unicode ? (s ?? '') : winAnsiSafe(s ?? ''));

  // Indian scripts: each run of text is drawn with its script's font (see script-fonts.ts).
  // Every doc.text call goes through here; plain Latin text takes the original path.
  const scriptFonts = fonts.unicode ? findScriptFonts(fonts.regular) : new Map<string, { regular: string; bold: string }>();
  for (const [name, f] of scriptFonts) {
    doc.registerFont(`${name}-body`, f.regular);
    doc.registerFont(`${name}-bold`, f.bold);
  }
  if (scriptFonts.size) {
    let weight: 'body' | 'bold' = 'body';
    const font = doc.font.bind(doc);
    const text = doc.text.bind(doc) as (...a: unknown[]) => PDFKit.PDFDocument;
    doc.font = ((name: string, ...rest: unknown[]) => {
      if (name === 'body' || name === 'bold') weight = name;
      return (font as (...a: unknown[]) => PDFKit.PDFDocument)(name, ...rest);
    }) as typeof doc.font;
    doc.text = ((s: unknown, ...args: unknown[]) => {
      if (typeof s !== 'string' || !hasIndicScript(s)) return text(s, ...args);
      const runs = splitRuns(s);
      const options = (args.find((a) => typeof a === 'object' && a !== null) ?? {}) as Record<string, unknown>;
      const [x, y] = args.filter((a) => typeof a === 'number') as number[];
      runs.forEach((r, i) => {
        font(r.script && scriptFonts.has(r.script) ? `${r.script}-${weight}` : weight);
        const opts = { ...options, continued: i < runs.length - 1 ? true : Boolean(options.continued) };
        if (i === 0 && x !== undefined) text(r.text, x, y, opts);
        else text(r.text, opts);
      });
      return font(weight);
    }) as typeof doc.text;
  }
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - 20;
  const ensure = (h: number) => {
    if (doc.y + h > bottom()) doc.addPage();
  };
  const heading = (text: string) => {
    ensure(60);
    doc.moveDown(0.8);
    doc.font('bold').fontSize(12).fillColor(INK).text(t(text), MARGIN, doc.y);
    doc.moveDown(0.4);
  };

  const drawTable = (cols: Col[], rows: (string | number | null)[][], empty = 'None') => {
    const rowH = 16;
    const header = () => {
      ensure(rowH * 2);
      const y = doc.y;
      doc.rect(MARGIN, y, width, rowH).fill(HEAD);
      let x = MARGIN;
      doc.font('bold').fontSize(8).fillColor('#ffffff');
      for (const c of cols) {
        doc.text(t(c.header), x + 4, y + 4, { width: c.width - 8, align: c.align ?? 'left', lineBreak: false, ellipsis: true, height: rowH - 4 });
        x += c.width;
      }
      doc.y = y + rowH;
    };
    header();
    if (!rows.length) {
      doc.font('body').fontSize(8).fillColor(MUTED).text(t(empty), MARGIN + 4, doc.y + 4);
      doc.y += rowH;
      return;
    }
    rows.forEach((r, i) => {
      if (doc.y + rowH > bottom()) {
        doc.addPage();
        header();
      }
      const y = doc.y;
      if (i % 2) doc.rect(MARGIN, y, width, rowH).fill(ZEBRA);
      let x = MARGIN;
      doc.font('body').fontSize(8).fillColor(INK);
      cols.forEach((c, j) => {
        const v = r[j];
        const s = v == null ? '—' : typeof v === 'number' ? fmtNum(v) : v;
        doc.text(t(s), x + 4, y + 4, { width: c.width - 8, align: c.align ?? 'left', lineBreak: false, ellipsis: true, height: rowH - 4 });
        x += c.width;
      });
      doc.y = y + rowH;
    });
  };

  // Header band
  doc.rect(0, 0, doc.page.width, 92).fill(HEAD);
  doc.font('bold').fontSize(18).fillColor('#ffffff').text(t(d.title), MARGIN, 26);
  doc.font('body').fontSize(10).fillColor('#d6e2f0').text(t(`${d.organization} · ${d.periodLabel} · generated ${fmtDateTime(d.generatedAt)} IST`), MARGIN, 52);
  doc.y = 112;

  // Key figures
  const s = d.summary;
  const tiles: [string, string][] = [
    ['Tickets received', fmtNum(s.received)],
    ['Completed', fmtNum(s.completed)],
    ['Pending at period end', fmtNum(s.pendingAtEnd)],
    ['Overdue at period end', fmtNum(s.overdueAtEnd)],
    ['Open', fmtNum(s.openAtEnd)],
    ['In progress', fmtNum(s.inProgressAtEnd)],
    ['Waiting for response', fmtNum(s.waitingAtEnd)],
    ['SLA compliance', s.sla.available ? fmtPct(s.sla.compliancePct) : '—'],
    ['Avg resolution', fmtHours(s.avgResolutionMinutes)],
    ['Avg first response', fmtHours(s.avgFirstResponseMinutes)],
  ];
  const tileW = (width - 3 * 8) / 4;
  const tileH = 46;
  tiles.forEach(([label, value], i) => {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x = MARGIN + col * (tileW + 8);
    const y = 112 + row * (tileH + 8);
    doc.roundedRect(x, y, tileW, tileH, 4).lineWidth(0.6).strokeColor(LINE).stroke();
    doc.font('body').fontSize(8).fillColor(MUTED).text(t(label), x + 8, y + 7, { width: tileW - 16 });
    doc.font('bold').fontSize(16).fillColor(label.startsWith('Overdue') && s.overdueAtEnd ? '#c62828' : INK).text(t(value), x + 8, y + 20, { width: tileW - 16 });
  });
  doc.y = 112 + 3 * (tileH + 8);

  // Previous month comparison
  if (d.previous) {
    heading('Compared with the previous month');
    const p = d.previous;
    const ch = (cur: number | null, prev: number | null) => (cur == null || prev == null || prev === 0 ? '—' : `${cur >= prev ? '+' : ''}${(((cur - prev) / prev) * 100).toFixed(0)}%`);
    drawTable(
      [{ header: 'Measure', width: width * 0.4 }, { header: d.periodLabel, width: width * 0.2, align: 'right' }, { header: p.label, width: width * 0.2, align: 'right' }, { header: 'Change', width: width * 0.2, align: 'right' }],
      [
        ['Tickets received', s.received, p.received, ch(s.received, p.received)],
        ['Tickets completed', s.completed, p.completed, ch(s.completed, p.completed)],
        ['Average resolution', fmtHours(s.avgResolutionMinutes), fmtHours(p.avgResolution), ch(s.avgResolutionMinutes, p.avgResolution)],
        ['Average first response', fmtHours(s.avgFirstResponseMinutes), fmtHours(p.avgResponse), ch(s.avgFirstResponseMinutes, p.avgResponse)],
        ['SLA compliance', fmtPct(s.sla.compliancePct), fmtPct(p.slaCompliance), '—'],
      ],
    );
  }

  // Monthly trend chart (one series, one hue, values printed on the bars)
  heading('Monthly ticket trend');
  const months = d.analytics.growth.months;
  const chartH = 120;
  ensure(chartH + 30);
  const top = doc.y + 6;
  const max = Math.max(1, ...months.map((m) => m.count));
  const slot = width / months.length;
  const barW = Math.min(24, slot * 0.6);
  doc.moveTo(MARGIN, top + chartH).lineTo(MARGIN + width, top + chartH).lineWidth(0.6).strokeColor('#c2c2c2').stroke();
  months.forEach((m, i) => {
    const h = (m.count / max) * (chartH - 16);
    const x = MARGIN + i * slot + (slot - barW) / 2;
    if (h > 0) doc.roundedRect(x, top + chartH - h, barW, h, 2).fill(SERIES);
    doc.font('body').fontSize(7).fillColor(INK).text(fmtNum(m.count), x - 6, top + chartH - h - 10, { width: barW + 12, align: 'center' });
    doc.fillColor(MUTED).text(monthShort(m.month), x - 6, top + chartH + 4, { width: barW + 12, align: 'center' });
  });
  doc.y = top + chartH + 20;

  // Breakdown tables
  const half = width / 2;
  heading('Categories');
  drawTable([{ header: 'Category', width: half }, { header: 'Tickets', width: half, align: 'right' }],
    d.analytics.category.filter((c) => c.count > 0).map((c) => [c.name, c.count]), 'No tickets');
  heading('Departments');
  drawTable([{ header: 'Department', width: half }, { header: 'Tickets', width: half, align: 'right' }],
    d.analytics.departments.map((x) => [x.name, x.count]), 'No tickets');
  heading('Priorities');
  drawTable([{ header: 'Priority', width: half }, { header: 'Tickets', width: half, align: 'right' }], d.analytics.priority.map((p) => [p.name, p.count]));

  heading('Engineer performance');
  drawTable(
    [
      { header: 'Engineer', width: width * 0.28 },
      { header: 'Assigned', width: width * 0.12, align: 'right' },
      { header: 'Completed', width: width * 0.12, align: 'right' },
      { header: 'Open now', width: width * 0.12, align: 'right' },
      { header: 'Avg first response', width: width * 0.18, align: 'right' },
      { header: 'Avg resolution', width: width * 0.18, align: 'right' },
    ],
    d.analytics.engineers.map((e) => [e.fullName, e.assigned, e.completed, e.openNow, fmtHours(e.averageFirstResponseMinutes), fmtHours(e.averageResolutionMinutes)]),
    'No assigned tickets',
  );

  heading('SLA performance');
  drawTable(
    [{ header: 'Priority', width: width * 0.4 }, { header: 'Tickets with SLA', width: width * 0.2, align: 'right' }, { header: 'First response met', width: width * 0.2, align: 'right' }, { header: 'Resolution met', width: width * 0.2, align: 'right' }],
    d.slaByPriority.map((p) => [p.priority, p.measured, fmtPct((p.responseMet / p.measured) * 100), fmtPct((p.resolutionMet / p.measured) * 100)]),
    'No SLA data for this period',
  );

  if (d.requesters) {
    heading('Top requesters');
    drawTable(
      [{ header: 'Requester', width: width * 0.3 }, { header: 'Email', width: width * 0.34 }, { header: 'Received', width: width * 0.12, align: 'right' }, { header: 'Completed', width: width * 0.12, align: 'right' }, { header: 'Still open', width: width * 0.12, align: 'right' }],
      d.requesters.slice(0, 15).map((r) => [r.name, r.email, r.received, r.completed, r.pendingAtEnd]),
      'No requesters',
    );
  }

  heading('Oldest pending tickets at period end');
  const oldest = [...d.tickets.open, ...d.tickets.inProgress, ...d.tickets.waiting].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).slice(0, 20);
  const label = (x: ReportTicket) => ({ OPEN: 'Open', REOPENED: 'Reopened', IN_PROGRESS: 'In progress', WAITING_FOR_RESPONSE: 'Waiting', COMPLETED: 'Completed' })[x.statusAtEnd];
  drawTable(
    [{ header: 'Ticket', width: width * 0.17 }, { header: 'Subject', width: width * 0.38 }, { header: 'Created', width: width * 0.15 }, { header: 'Status', width: width * 0.12 }, { header: 'Assignee', width: width * 0.18 }],
    oldest.map((x) => [x.ticketNumber, x.title, fmtDate(x.createdAt), label(x), x.assignee ?? 'Unassigned']),
    'Nothing pending',
  );

  ensure(50);
  doc.moveDown(1);
  doc.font('body').fontSize(7.5).fillColor(MUTED).text(
    t('Received: tickets created in the period. Completed: tickets completed during the period. Open, in progress, waiting and pending: all open work as it stood at the end of the period. Overdue: pending at the end of the period and past its SLA resolution target. Times shown in IST.'),
    MARGIN, doc.y, { width },
  );

  // Footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    // Writing inside the bottom margin would otherwise make PDFKit start a new (blank) page.
    doc.page.margins.bottom = 0;
    doc.font('body').fontSize(7.5).fillColor(MUTED).text(
      t(`${d.organization} · ${d.title} · ${d.periodLabel}`), MARGIN, doc.page.height - MARGIN + 6, { width: width / 2, lineBreak: false },
    );
    doc.text(`Page ${i + 1} of ${range.count}`, MARGIN + width / 2, doc.page.height - MARGIN + 6, { width: width / 2, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}
