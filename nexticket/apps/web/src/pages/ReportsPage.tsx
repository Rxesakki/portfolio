import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Download, Mail, Play, Send, XCircle } from 'lucide-react';
import { api, qs, saveBlob } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatMinutes, formatNumber, formatPct } from '../lib/format';
import { StatTile } from '../components/charts';
import { PageHeader } from '../components/layout';
import { Button, Card, cx, Dialog, ErrorState, Field, InlineError, Input, Segmented, Select, Spinner, Textarea } from '../components/ui';

type Format = 'PDF' | 'EXCEL' | 'BOTH';
interface Recipients { to: string[]; cc: string[]; bcc: string[] }
export interface Schedule {
  isEnabled: boolean;
  dayOfMonth: number;
  timeOfDay: string;
  timezone: string;
  senderMailboxId: number | null;
  senderDisplayName: string | null;
  subjectTemplate: string;
  bodyTemplate: string;
  attachmentFormat: Format;
  recipients: Recipients;
  nextRunAt: string | null;
  lastRunAt: string | null;
  mailboxes: { id: number; displayName: string; emailAddress: string; ready: boolean }[];
}
interface Summary {
  received: number; completed: number; pendingAtEnd: number; overdueAtEnd: number; openAtEnd: number; inProgressAtEnd: number; waitingAtEnd: number;
  avgResolutionMinutes: number | null; avgFirstResponseMinutes: number | null;
  sla: { available: boolean; compliancePct: number | null };
  previous: { label: string; received: number; completed: number } | null;
  topCategories?: { name: string; count: number }[];
}
type Delivery = 'NOT_REQUESTED' | 'PENDING' | 'SENT' | 'FAILED';
type FileStatus = 'PENDING' | 'GENERATED' | 'FAILED' | 'SKIPPED';
export interface Report {
  id: number;
  period: string;
  periodLabel: string;
  trigger: 'SCHEDULED' | 'MANUAL' | 'RETRY';
  triggeredBy: { id: number; fullName: string } | null;
  generationStatus: 'RUNNING' | 'SUCCESS' | 'FAILED';
  pdfStatus: FileStatus;
  excelStatus: FileStatus;
  deliveryStatus: Delivery;
  deliveryAttempts: number;
  lastDeliveryAt: string | null;
  sender: string | null;
  recipients: Recipients | null;
  summary: Summary | null;
  error: string | null;
  createdAt: string;
  deliveryLogs?: { attempt: number; status: 'SENT' | 'FAILED'; sender: string | null; recipients: Recipients | null; error: string | null; by: string; at: string }[];
}

const scheduleKey = ['report-schedule'] as const;
const historyKey = ['report-history'] as const;

/** Months that can be reported on: the current month (so far) and the eleven before it, in IST. */
export function reportMonths(now = new Date()): { value: string; label: string }[] {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(now).split('-').map(Number) as [number, number];
  const fmt = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'long', year: 'numeric' });
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const value = d.toISOString().slice(0, 7);
    return { value, label: i === 0 ? `${fmt.format(d)} (so far)` : fmt.format(d) };
  });
}

export function parseAddresses(text: string): string[] {
  return text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

export function ReportsPage() {
  const { can } = useAuth();
  const { id } = useParams();
  const navigate = useNavigate();
  const [generating, setGenerating] = useState(false);
  return (
    <div className="pb-10">
      <PageHeader
        title="Reports"
        actions={can('reports.send') && <Button variant="primary" icon={<Play className="size-4" />} onClick={() => setGenerating(true)}>Generate report</Button>}
      />
      <div className="flex flex-col gap-6 px-6">
        {can('reports.manage') && <ScheduleCard />}
        <History onOpen={(rid) => navigate(`/reports/${rid}`)} />
      </div>
      {generating && <GenerateDialog onClose={() => setGenerating(false)} onDone={(rid) => { setGenerating(false); navigate(`/reports/${rid}`); }} />}
      {id && <ReportDialog id={Number(id)} onClose={() => navigate('/reports')} />}
    </div>
  );
}

// --- Schedule --------------------------------------------------------------------------

function ScheduleCard() {
  const q = useQuery({ queryKey: scheduleKey, queryFn: () => api.get<Schedule>('/reports/schedule') });
  if (q.isPending) return <Card title="Monthly email"><Spinner /></Card>;
  if (q.isError) return <Card title="Monthly email"><ErrorState error={q.error} onRetry={() => void q.refetch()} /></Card>;
  return <ScheduleForm schedule={q.data} />;
}

function ScheduleForm({ schedule }: { schedule: Schedule }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const initial = () => ({
    isEnabled: schedule.isEnabled,
    dayOfMonth: String(schedule.dayOfMonth),
    timeOfDay: schedule.timeOfDay,
    senderMailboxId: schedule.senderMailboxId ? String(schedule.senderMailboxId) : '',
    senderDisplayName: schedule.senderDisplayName ?? '',
    subjectTemplate: schedule.subjectTemplate,
    bodyTemplate: schedule.bodyTemplate,
    attachmentFormat: schedule.attachmentFormat,
    to: schedule.recipients.to.join(', '),
    cc: schedule.recipients.cc.join(', '),
    bcc: schedule.recipients.bcc.join(', '),
  });
  const [f, setF] = useState(initial);
  useEffect(() => setF(initial()), [schedule]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const dirty = JSON.stringify(f) !== JSON.stringify(initial());

  const save = useMutation({
    mutationFn: () => api.put('/reports/schedule', {
      isEnabled: f.isEnabled,
      dayOfMonth: Number(f.dayOfMonth),
      timeOfDay: f.timeOfDay,
      senderMailboxId: f.senderMailboxId ? Number(f.senderMailboxId) : null,
      senderDisplayName: f.senderDisplayName.trim() || null,
      subjectTemplate: f.subjectTemplate,
      bodyTemplate: f.bodyTemplate,
      attachmentFormat: f.attachmentFormat,
      recipients: { to: parseAddresses(f.to), cc: parseAddresses(f.cc), bcc: parseAddresses(f.bcc) },
    }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: scheduleKey }),
  });
  const test = useMutation({ mutationFn: () => api.post<Recipients & { sender: string }>('/reports/schedule/test-email') });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    test.reset();
    save.mutate();
  };

  return (
    <Card
      title="Monthly email"
      actions={
        <span className="text-xs text-ink-2">
          {schedule.isEnabled && schedule.nextRunAt ? <>Next: <span className="tabular">{formatDateTime(schedule.nextRunAt)}</span></> : 'Off'}
        </span>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        <label className="flex items-center gap-3 text-sm font-medium">
          <input type="checkbox" checked={f.isEnabled} onChange={(e) => set('isEnabled', e.target.checked)} />
          Email last month's report automatically
        </label>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Day of month">
            {(id) => (
              <Select id={id} value={f.dayOfMonth} onChange={(e) => set('dayOfMonth', e.target.value)}>
                {Array.from({ length: 28 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
              </Select>
            )}
          </Field>
          <Field label={`Time (${schedule.timezone === 'Asia/Kolkata' ? 'IST' : schedule.timezone})`}>
            {(id) => <Input id={id} type="time" value={f.timeOfDay} onChange={(e) => set('timeOfDay', e.target.value)} required />}
          </Field>
          <Field label="Send from">
            {(id) => (
              <Select id={id} value={f.senderMailboxId} onChange={(e) => set('senderMailboxId', e.target.value)}>
                <option value="">Choose a mailbox</option>
                {schedule.mailboxes.map((m) => (
                  <option key={m.id} value={m.id} disabled={!m.ready}>{m.emailAddress}{m.ready ? '' : ' (not connected)'}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Attach">
            {() => (
              <Segmented<Format>
                label="Attach"
                value={f.attachmentFormat}
                onChange={(v) => set('attachmentFormat', v)}
                options={[{ value: 'BOTH', label: 'PDF + Excel' }, { value: 'PDF', label: 'PDF' }, { value: 'EXCEL', label: 'Excel' }]}
              />
            )}
          </Field>
        </div>

        <div className="grid gap-4 lg:grid-cols-3">
          <Field label="To" hint="Separate addresses with commas">
            {(id, d) => <Textarea id={id} aria-describedby={d} rows={2} value={f.to} onChange={(e) => set('to', e.target.value)} />}
          </Field>
          <Field label="Cc">{(id) => <Textarea id={id} rows={2} value={f.cc} onChange={(e) => set('cc', e.target.value)} />}</Field>
          <Field label="Bcc">{(id) => <Textarea id={id} rows={2} value={f.bcc} onChange={(e) => set('bcc', e.target.value)} />}</Field>
        </div>

        <div className="grid gap-4">
          <Field label="Subject" hint="[Month] and [Year] are replaced with the report month">
            {(id, d) => <Input id={id} aria-describedby={d} value={f.subjectTemplate} maxLength={255} onChange={(e) => set('subjectTemplate', e.target.value)} required />}
          </Field>
          <Field label="Message">{(id) => <Textarea id={id} rows={6} value={f.bodyTemplate} onChange={(e) => set('bodyTemplate', e.target.value)} required />}</Field>
        </div>

        <InlineError error={save.error ?? test.error} />
        {test.data && (
          <p role="status" className="flex items-center gap-2 text-sm text-ink">
            <CheckCircle2 className="size-4 text-[var(--success-text)]" aria-hidden />
            Test email sent from {test.data.sender} to {[...test.data.to, ...test.data.cc, ...test.data.bcc].join(', ')}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {can('reports.send') && (
            <Button icon={<Mail className="size-4" />} busy={test.isPending} disabled={dirty} title={dirty ? 'Save your changes first' : undefined} onClick={() => test.mutate()}>
              Send test email
            </Button>
          )}
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!dirty}>Save</Button>
        </div>
      </form>
    </Card>
  );
}

// --- Generate -----------------------------------------------------------------------------

function GenerateDialog({ onClose, onDone }: { onClose: () => void; onDone: (id: number) => void }) {
  const qc = useQueryClient();
  const months = reportMonths();
  const [period, setPeriod] = useState(months[1]!.value);
  const [send, setSend] = useState(false);
  const run = useMutation({
    mutationFn: () => api.post<Report>('/reports/generate', { period, send }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: historyKey });
      onDone(r.id);
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Generate report"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={run.isPending} onClick={() => run.mutate()}>{send ? 'Generate and send' : 'Generate'}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Month">
          {(id) => (
            <Select id={id} value={period} onChange={(e) => setPeriod(e.target.value)}>
              {months.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
          )}
        </Field>
        <label className="flex items-center gap-3 text-sm">
          <input type="checkbox" checked={send} onChange={(e) => setSend(e.target.checked)} />
          Email it to the report receivers
        </label>
        <InlineError error={run.error} />
      </div>
    </Dialog>
  );
}

// --- History ------------------------------------------------------------------------------

const DELIVERY: Record<Delivery, { label: string; icon: typeof Clock; tone: string }> = {
  NOT_REQUESTED: { label: 'Not sent', icon: Clock, tone: 'text-ink-2' },
  PENDING: { label: 'Sending', icon: Clock, tone: 'text-ink-2' },
  SENT: { label: 'Sent', icon: CheckCircle2, tone: 'text-[var(--success-text)]' },
  FAILED: { label: 'Failed', icon: XCircle, tone: 'text-danger' },
};

export function DeliveryStatus({ status }: { status: Delivery }) {
  const d = DELIVERY[status];
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <d.icon className={cx('size-4', d.tone)} aria-hidden />
      {d.label}
    </span>
  );
}

const TRIGGER = { SCHEDULED: 'Scheduled', MANUAL: 'Manual', RETRY: 'Retry' } as const;

function useDownload() {
  return useMutation({
    mutationFn: async ({ id, kind }: { id: number; kind: 'pdf' | 'excel' }) => {
      const blob = await api.download(`/reports/history/${id}/${kind}`);
      saveBlob(blob, blob instanceof File ? blob.name : `report.${kind === 'pdf' ? 'pdf' : 'xlsx'}`);
    },
  });
}

function FileButtons({ report, download }: { report: Report; download: ReturnType<typeof useDownload> }) {
  const file = (kind: 'pdf' | 'excel', status: FileStatus, label: string) =>
    status === 'GENERATED' ? (
      <Button
        size="sm"
        icon={<Download className="size-3.5" />}
        busy={download.isPending && download.variables?.id === report.id && download.variables.kind === kind}
        onClick={(e) => { e.stopPropagation(); download.mutate({ id: report.id, kind }); }}
        aria-label={`Download ${report.periodLabel} ${label}`}
      >
        {label}
      </Button>
    ) : status === 'FAILED' ? <span className="text-xs text-danger">{label} failed</span> : null;
  return (
    <div className="flex gap-1.5">
      {file('pdf', report.pdfStatus, 'PDF')}
      {file('excel', report.excelStatus, 'Excel')}
    </div>
  );
}

function History({ onOpen }: { onOpen: (id: number) => void }) {
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: [...historyKey, page],
    queryFn: () => api.get<{ items: Report[]; total: number; page: number; pageSize: number }>(`/reports/history${qs({ page, pageSize: 20 })}`),
    refetchInterval: (query) => (query.state.data?.items.some((r) => r.generationStatus === 'RUNNING' || r.deliveryStatus === 'PENDING') ? 3000 : false),
  });
  const download = useDownload();
  return (
    <Card title="History" bodyClassName="p-0">
      {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : q.data.items.length === 0 ? (
        <p className="py-10 text-center text-sm text-ink-2">No reports yet</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-line text-left text-xs text-ink-2">
                <tr>
                  <th className="px-4 py-2 font-medium">Month</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                  <th className="px-3 py-2 font-medium">Files</th>
                  <th className="px-3 py-2 font-medium">Email</th>
                  <th className="px-4 py-2 font-medium text-right">Tickets received</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {q.data.items.map((r) => (
                  <tr key={r.id} onClick={() => onOpen(r.id)} className="cursor-pointer hover:bg-surface-2">
                    <td className="px-4 py-2.5">
                      <button type="button" className="font-medium text-ink hover:underline" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>{r.periodLabel}</button>
                    </td>
                    <td className="px-3 py-2.5 text-ink-2">
                      <span className="tabular">{formatDateTime(r.createdAt)}</span>
                      <span className="ml-2 text-xs">{r.triggeredBy ? r.triggeredBy.fullName : TRIGGER[r.trigger]}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      {r.generationStatus === 'RUNNING' ? <span className="text-ink-2">Generating…</span>
                        : r.generationStatus === 'FAILED' ? <span className="inline-flex items-center gap-1.5 text-danger"><XCircle className="size-4" aria-hidden />Failed</span>
                        : <FileButtons report={r} download={download} />}
                    </td>
                    <td className="px-3 py-2.5"><DeliveryStatus status={r.deliveryStatus} /></td>
                    <td className="px-4 py-2.5 text-right tabular">{r.summary ? formatNumber(r.summary.received) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <InlineError error={download.error} />
          {q.data.total > q.data.pageSize && (
            <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-2">
              <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
              <span className="tabular">Page {page} of {Math.ceil(q.data.total / q.data.pageSize)}</span>
              <Button size="sm" disabled={page * q.data.pageSize >= q.data.total} onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// --- One report ---------------------------------------------------------------------------

function ReportDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const q = useQuery({
    queryKey: [...historyKey, 'one', id],
    queryFn: () => api.get<Report>(`/reports/history/${id}`),
    refetchInterval: (query) => (query.state.data?.deliveryStatus === 'PENDING' ? 3000 : false),
  });
  const download = useDownload();
  const send = useMutation({
    mutationFn: () => api.post<Report>(`/reports/history/${id}/send`),
    onSuccess: (r) => {
      qc.setQueryData([...historyKey, 'one', id], r);
      void qc.invalidateQueries({ queryKey: historyKey });
    },
    onError: () => void qc.invalidateQueries({ queryKey: historyKey }),
  });
  const r = q.data;
  const s = r?.summary;
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={r ? `${r.periodLabel} report` : 'Report'}
      footer={
        r && (
          <>
            {r.generationStatus === 'SUCCESS' && <FileButtons report={r} download={download} />}
            <span className="flex-1" />
            {can('reports.send') && r.generationStatus === 'SUCCESS' && (
              <Button variant="primary" icon={<Send className="size-4" />} busy={send.isPending || r.deliveryStatus === 'PENDING'} onClick={() => send.mutate()}>
                {r.deliveryStatus === 'NOT_REQUESTED' ? 'Send' : r.deliveryStatus === 'FAILED' ? 'Try again' : 'Send again'}
              </Button>
            )}
          </>
        )
      }
    >
      {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} /> : r && (
        <div className="flex flex-col gap-5">
          <InlineError error={send.error ?? download.error} />
          {r.generationStatus === 'FAILED' && <p role="alert" className="text-sm text-danger">{r.error ?? 'The report could not be generated.'} Generate it again.</p>}
          {s && (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <StatTile label="Received" value={formatNumber(s.received)} sub={s.previous ? `${formatNumber(s.previous.received)} in ${s.previous.label}` : undefined} />
                <StatTile label="Completed" value={formatNumber(s.completed)} sub={s.previous ? `${formatNumber(s.previous.completed)} in ${s.previous.label}` : undefined} />
                <StatTile label="Pending at month end" value={formatNumber(s.pendingAtEnd)} sub={`${s.openAtEnd} open · ${s.inProgressAtEnd} in progress · ${s.waitingAtEnd} waiting`} />
                <StatTile label="Overdue at month end" value={formatNumber(s.overdueAtEnd)} tone={s.overdueAtEnd ? 'critical' : undefined} />
                <StatTile label="SLA compliance" value={s.sla.available ? formatPct(s.sla.compliancePct) : '—'} />
                <StatTile label="Avg first response" value={formatMinutes(s.avgFirstResponseMinutes)} />
                <StatTile label="Avg resolution" value={formatMinutes(s.avgResolutionMinutes)} />
                {s.topCategories?.[0] && <StatTile label="Top category" value={s.topCategories[0].name} sub={`${formatNumber(s.topCategories[0].count)} tickets`} />}
              </div>
            </>
          )}
          <section>
            <h3 className="mb-2 text-sm font-semibold">Email</h3>
            <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5 text-sm">
              <dt className="text-ink-2">Status</dt><dd><DeliveryStatus status={r.deliveryStatus} /></dd>
              {r.sender && <><dt className="text-ink-2">From</dt><dd>{r.sender}</dd></>}
              {r.recipients && (['to', 'cc', 'bcc'] as const).map((k) => r.recipients![k].length > 0 && (
                <div key={k} className="contents"><dt className="text-ink-2">{k === 'to' ? 'To' : k === 'cc' ? 'Cc' : 'Bcc'}</dt><dd className="break-all">{r.recipients![k].join(', ')}</dd></div>
              ))}
              {r.deliveryStatus === 'FAILED' && r.error && <><dt className="text-ink-2">Problem</dt><dd className="text-danger">{r.error}</dd></>}
            </dl>
          </section>
          {r.deliveryLogs && r.deliveryLogs.length > 0 && (
            <section>
              <h3 className="mb-2 text-sm font-semibold">Attempts</h3>
              <ol className="divide-y divide-line rounded-md border border-line text-sm">
                {r.deliveryLogs.map((l) => (
                  <li key={l.attempt} className="flex flex-wrap items-start gap-x-4 gap-y-1 px-3 py-2">
                    <span className="w-6 tabular text-ink-2">{l.attempt}</span>
                    <span className="w-36 tabular text-ink-2">{formatDateTime(l.at)}</span>
                    <span className="w-20"><DeliveryStatus status={l.status} /></span>
                    <span className="text-ink-2">{l.by}</span>
                    {l.error && <span className="basis-full pl-10 text-danger">{l.error}</span>}
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      )}
    </Dialog>
  );
}
