import { useEffect, useState, type FormEvent } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Copy, DatabaseBackup, Loader2, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatBytes, formatDateTime, formatNumber, timeAgo } from '../lib/format';
import { PageHeader } from '../components/layout';
import { Button, Card, cx, Dialog, ErrorState, Field, InlineError, Input, Select, Spinner } from '../components/ui';

// --- Shared -------------------------------------------------------------------------------

export type HealthStatus = 'HEALTHY' | 'WARNING' | 'FAILED';
const STATUS: Record<HealthStatus, { label: string; icon: typeof CheckCircle2; tone: string }> = {
  HEALTHY: { label: 'Healthy', icon: CheckCircle2, tone: 'text-[var(--success-text)]' },
  WARNING: { label: 'Warning', icon: AlertTriangle, tone: 'text-warning' },
  FAILED: { label: 'Failed', icon: XCircle, tone: 'text-danger' },
};

/** Status in words with an icon: never colour alone. */
export function HealthBadge({ status, className }: { status: HealthStatus; className?: string }) {
  const s = STATUS[status];
  return (
    <span className={cx('inline-flex items-center gap-1.5 text-sm font-medium', className)}>
      <s.icon className={cx('size-4 shrink-0', s.tone)} aria-hidden />
      {s.label}
    </span>
  );
}

function SystemTabs() {
  const { can } = useAuth();
  const tabs = [
    ...(can('system_health.view') ? [{ to: '/system', label: 'Health' }, { to: '/system/logs', label: 'Logs' }] : []),
    ...(can('backups.manage') ? [{ to: '/system/backups', label: 'Backups' }] : []),
  ];
  return (
    <nav aria-label="System" className="mx-6 mb-5 flex gap-1 border-b border-line">
      {tabs.map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          end
          className={({ isActive }) => cx('-mb-px border-b-2 px-3 py-2 text-sm transition-colors', isActive ? 'border-accent font-medium text-ink' : 'border-transparent text-ink-2 hover:text-ink')}
        >
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}

// --- Health -------------------------------------------------------------------------------

interface HealthItem { label: string; status: HealthStatus; detail: string; at?: string | null }
interface HealthCheck { key: string; label: string; status: HealthStatus; summary: string; items?: HealthItem[]; details?: Record<string, unknown> }
interface HealthReport { status: HealthStatus; checkedAt: string; checks: HealthCheck[] }

const DETAIL_LABELS: Record<string, string> = {
  version: 'Version', node: 'Node.js', startedAt: 'Started', memoryMb: 'Memory (MB)', heapMb: 'Heap (MB)', eventLoopDelayMs: 'Event loop delay (ms)',
  latencyMs: 'Response time (ms)', schemaVersion: 'Database version', nextRunAt: 'Next report',
};

function detailValue(k: string, v: unknown): string {
  if (v == null) return '—';
  if (k === 'startedAt' || k === 'nextRunAt') return formatDateTime(String(v));
  return String(v);
}

export function SystemHealthPage() {
  const q = useQuery({ queryKey: ['system-health'], queryFn: () => api.get<HealthReport>('/system/health'), refetchInterval: 30_000 });
  const overall = q.data?.status;
  return (
    <div className="pb-10">
      <PageHeader
        title="System"
        actions={<Button icon={<RefreshCw className={cx('size-4', q.isFetching && 'animate-spin')} />} onClick={() => void q.refetch()} disabled={q.isFetching}>Refresh</Button>}
      />
      <SystemTabs />
      {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : (
        <div className="flex flex-col gap-4 px-6">
          <div
            role="status"
            className={cx(
              'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-3',
              overall === 'FAILED' ? 'border-danger/40 bg-danger/5' : overall === 'WARNING' ? 'border-warning/40 bg-warning/5' : 'border-line bg-surface',
            )}
          >
            <span className="flex items-center gap-2 text-base font-semibold">
              <HealthBadge status={overall!} className="text-base" />
              <span className="font-normal text-ink-2">
                {overall === 'HEALTHY' ? 'Everything is working' : `${q.data.checks.filter((c) => c.status !== 'HEALTHY').length} of ${q.data.checks.length} need attention`}
              </span>
            </span>
            <span className="text-xs text-ink-2">Checked {timeAgo(q.data.checkedAt)}</span>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {q.data.checks.map((c) => <CheckCard key={c.key} check={c} />)}
          </div>
        </div>
      )}
    </div>
  );
}

function CheckCard({ check }: { check: HealthCheck }) {
  const [open, setOpen] = useState(check.status !== 'HEALTHY');
  // Only details that have a value (e.g. no "Next report: —" while the schedule is off).
  const details = check.details ? Object.entries(check.details).filter(([, v]) => v != null) : [];
  const hasMore = !!check.items?.length || details.length > 0;
  return (
    <section aria-labelledby={`check-${check.key}`} className="rounded-lg border border-line bg-surface">
      <header className="flex items-start justify-between gap-3 px-4 pt-3">
        <h2 id={`check-${check.key}`} className="text-sm font-semibold">{check.label}</h2>
        <HealthBadge status={check.status} />
      </header>
      <p className={cx('px-4 pb-3 pt-1 text-sm', check.status === 'HEALTHY' ? 'text-ink-2' : 'text-ink')}>{check.summary}</p>
      {hasMore && (
        <>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex w-full items-center gap-1 border-t border-line px-4 py-2 text-left text-xs text-ink-2 hover:bg-surface-2"
          >
            {open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
            Details
          </button>
          {open && (
            <div className="border-t border-line px-4 py-2">
              {check.items && (
                <ul className="divide-y divide-line">
                  {check.items.map((i) => (
                    <li key={i.label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 text-sm">
                      <span className="min-w-0 break-all font-medium">{i.label}</span>
                      <span className="flex min-w-0 items-baseline gap-2 text-ink-2">
                        <span className="break-words">{i.detail}</span>
                        <HealthBadge status={i.status} className="text-xs" />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {details.length > 0 && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 py-1 text-sm">
                  {details.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-ink-2">{DETAIL_LABELS[k] ?? k}</dt>
                      <dd className="tabular">{detailValue(k, v)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

// --- Logs ---------------------------------------------------------------------------------

type Level = 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
interface LogEntry { id: number; at: string; level: Level; source: string | null; message: string; context: Record<string, unknown> | null; requestId: string | null }
interface LogPage { items: LogEntry[]; total: number; page: number; pageSize: number; totalPages: number; sources: string[] }

const LEVEL_LABEL: Record<Level, string> = { INFO: 'Info', WARN: 'Warning', ERROR: 'Error', FATAL: 'Fatal' };
const LEVEL_TONE: Record<Level, string> = { INFO: 'text-ink-2', WARN: 'text-warning', ERROR: 'text-danger', FATAL: 'text-danger' };

export function SystemLogsPage() {
  const [params, setParams] = useSearchParams();
  const filters = {
    level: params.get('level') ?? 'INFO',
    source: params.get('source') ?? '',
    q: params.get('q') ?? '',
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    page: Number(params.get('page') ?? 1),
  };
  const [search, setSearch] = useState(filters.q);
  const set = (patch: Partial<typeof filters>) => {
    const next = { ...filters, page: 1, ...patch };
    const p: Record<string, string> = {};
    for (const [k, v] of Object.entries(next)) if (v && !(k === 'level' && v === 'INFO') && !(k === 'page' && v === 1)) p[k] = String(v);
    setParams(p);
  };
  const q = useQuery({
    queryKey: ['system-logs', filters],
    queryFn: () => api.get<LogPage>(`/system/logs${qs({ ...filters, pageSize: 50 })}`),
    placeholderData: keepPreviousData,
  });
  return (
    <div className="pb-10">
      <PageHeader title="System" />
      <SystemTabs />
      <div className="flex flex-col gap-4 px-6">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e: FormEvent) => { e.preventDefault(); set({ q: search }); }}
        >
          <Select aria-label="Level" value={filters.level} onChange={(e) => set({ level: e.target.value })} className="w-auto">
            <option value="INFO">All levels</option>
            <option value="WARN">Warnings and errors</option>
            <option value="ERROR">Errors only</option>
          </Select>
          <Select aria-label="Source" value={filters.source} onChange={(e) => set({ source: e.target.value })} className="w-auto">
            <option value="">All sources</option>
            {q.data?.sources.map((s) => <option key={s} value={s}>{s}</option>)}
          </Select>
          <Input aria-label="From" type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} className="w-auto" />
          <span className="pb-2 text-ink-2">–</span>
          <Input aria-label="To (inclusive)" type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => set({ to: e.target.value })} className="w-auto" />
          <Input aria-label="Search messages or request id" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} className="min-w-48 flex-1" />
          <Button type="submit">Search</Button>
        </form>
        <Card bodyClassName="p-0">
          {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : q.data.items.length === 0 ? (
            <p className="py-10 text-center text-sm text-ink-2">No log entries</p>
          ) : (
            <div className={cx('overflow-x-auto', q.isFetching && 'opacity-70')}>
              <table className="w-full text-sm">
                <thead className="border-b border-line text-left text-xs text-ink-2">
                  <tr>
                    <th className="w-8 px-2 py-2" />
                    <th className="px-2 py-2 font-medium">Time (IST)</th>
                    <th className="px-3 py-2 font-medium">Level</th>
                    <th className="px-3 py-2 font-medium">Source</th>
                    <th className="px-3 py-2 font-medium">Message</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {q.data.items.map((l) => <LogRow key={l.id} entry={l} />)}
                </tbody>
              </table>
            </div>
          )}
          {q.data && q.data.totalPages > 1 && (
            <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-2">
              <span className="tabular">{formatNumber(q.data.total)} entries</span>
              <Button size="sm" disabled={filters.page <= 1} onClick={() => set({ page: filters.page - 1 })}>Previous</Button>
              <span className="tabular">Page {filters.page} of {q.data.totalPages}</span>
              <Button size="sm" disabled={filters.page >= q.data.totalPages} onClick={() => set({ page: filters.page + 1 })}>Next</Button>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function LogRow({ entry }: { entry: LogEntry }) {
  const [open, setOpen] = useState(false);
  const more = !!entry.context || !!entry.requestId;
  return (
    <>
      <tr className={cx(more && 'cursor-pointer hover:bg-surface-2')} onClick={() => more && setOpen(!open)}>
        <td className="px-2 py-2 align-top">
          {more && (
            <button type="button" aria-expanded={open} aria-label={open ? 'Hide details' : 'Show details'} onClick={(e) => { e.stopPropagation(); setOpen(!open); }} className="rounded p-0.5 text-ink-2 hover:text-ink">
              {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            </button>
          )}
        </td>
        <td className="whitespace-nowrap px-2 py-2 align-top tabular text-ink-2">{formatDateTime(entry.at)}</td>
        <td className={cx('px-3 py-2 align-top font-medium', LEVEL_TONE[entry.level])}>{LEVEL_LABEL[entry.level]}</td>
        <td className="px-3 py-2 align-top text-ink-2">{entry.source ?? '—'}</td>
        <td className="px-3 py-2 align-top break-words">{entry.message}</td>
      </tr>
      {open && (
        <tr>
          <td />
          <td colSpan={4} className="px-2 pb-3">
            {entry.requestId && <p className="mb-1 text-xs text-ink-2">Request <span className="font-mono">{entry.requestId}</span></p>}
            {entry.context && <pre className="max-h-72 overflow-auto rounded-md bg-surface-2 p-3 text-xs leading-relaxed">{JSON.stringify(entry.context, null, 2)}</pre>}
          </td>
        </tr>
      )}
    </>
  );
}

// --- Backups ------------------------------------------------------------------------------

interface BackupSettings { enabled: boolean; dailyTime: string; retentionDays: number; includeAttachments: boolean; keepMinimum: number }
interface Backup {
  id: number;
  type: 'SCHEDULED' | 'MANUAL' | 'PRE_RESTORE';
  status: 'RUNNING' | 'SUCCESS' | 'FAILED';
  includesAttachments: boolean;
  fileName: string | null;
  sizeBytes: number | null;
  verification: 'NOT_VERIFIED' | 'VALID' | 'INVALID';
  verifiedAt: string | null;
  contents: { tables: Record<string, number>; files: number; fileBytes: number } | null;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
  error: string | null;
  triggeredBy: { id: number; fullName: string } | null;
}
interface BackupPage { settings: BackupSettings; location: string; database: string; items: Backup[]; total: number; page: number; pageSize: number; totalPages: number }

const TYPE_LABEL = { SCHEDULED: 'Daily', MANUAL: 'Manual', PRE_RESTORE: 'Before restore' } as const;
const backupsKey = ['system-backups'] as const;

/** The server command that restores a backup (restore is done on the server, never from the browser). */
export function restoreCommand(id: number, database: string): string {
  return `npm run backup:prod -- restore ${id} --confirm ${database}`;
}

export function SystemBackupsPage() {
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: [...backupsKey, page],
    queryFn: () => api.get<BackupPage>(`/system/backups${qs({ page, pageSize: 20 })}`),
    refetchInterval: (query) => (query.state.data?.items.some((b) => b.status === 'RUNNING' || (b.status === 'SUCCESS' && b.verification === 'NOT_VERIFIED')) ? 2000 : false),
  });
  const start = useMutation({
    mutationFn: () => api.post<{ id: number }>('/system/backups', {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: backupsKey }),
  });
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const running = q.data?.items.some((b) => b.status === 'RUNNING');
  return (
    <div className="pb-10">
      <PageHeader
        title="System"
        actions={
          <Button variant="primary" icon={<DatabaseBackup className="size-4" />} busy={start.isPending} disabled={running} onClick={() => start.mutate()}>
            {running ? 'Backing up…' : 'Back up now'}
          </Button>
        }
      />
      <SystemTabs />
      {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : (
        <div className="flex flex-col gap-6 px-6">
          <InlineError error={start.error} />
          <BackupSettingsCard settings={q.data.settings} location={q.data.location} />
          <Card title="History" bodyClassName="p-0">
            {q.data.items.length === 0 ? <p className="py-10 text-center text-sm text-ink-2">No backups yet</p> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-line text-left text-xs text-ink-2">
                    <tr>
                      <th className="px-4 py-2 font-medium">Started (IST)</th>
                      <th className="px-3 py-2 font-medium">Type</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 font-medium text-right">Size</th>
                      <th className="px-3 py-2 font-medium">Contents</th>
                      <th className="px-3 py-2 font-medium">Kept until</th>
                      <th className="px-4 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {q.data.items.map((b) => <BackupRow key={b.id} backup={b} onRestore={() => setRestoring(b)} />)}
                  </tbody>
                </table>
              </div>
            )}
            {q.data.totalPages > 1 && (
              <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-2">
                <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
                <span className="tabular">Page {page} of {q.data.totalPages}</span>
                <Button size="sm" disabled={page >= q.data.totalPages} onClick={() => setPage(page + 1)}>Next</Button>
              </div>
            )}
          </Card>
        </div>
      )}
      {restoring && q.data && <RestoreDialog backup={restoring} database={q.data.database} onClose={() => setRestoring(null)} />}
    </div>
  );
}

function BackupStatus({ b }: { b: Backup }) {
  if (b.status === 'RUNNING') return <span className="inline-flex items-center gap-1.5 text-ink-2"><Loader2 className="size-4 animate-spin" aria-hidden />Running</span>;
  if (b.status === 'FAILED') return <span title={b.error ?? undefined}><HealthBadge status="FAILED" /><span className="mt-0.5 block max-w-64 truncate text-xs text-danger">{b.error}</span></span>;
  if (b.deletedAt) return <span className="text-ink-2">Removed (retention)</span>;
  if (b.verification === 'VALID') return <span className="inline-flex items-center gap-1.5 text-sm font-medium"><ShieldCheck className="size-4 text-[var(--success-text)]" aria-hidden />Verified</span>;
  if (b.verification === 'INVALID') return <span className="inline-flex items-center gap-1.5 text-sm font-medium"><XCircle className="size-4 text-danger" aria-hidden />Failed verification</span>;
  return <span className="inline-flex items-center gap-1.5 text-ink-2"><Loader2 className="size-4 animate-spin" aria-hidden />Verifying</span>;
}

function BackupRow({ backup: b, onRestore }: { backup: Backup; onRestore: () => void }) {
  const qc = useQueryClient();
  const verify = useMutation({
    mutationFn: () => api.post<{ valid: boolean; problems: string[] }>(`/system/backups/${b.id}/verify`),
    onSettled: () => void qc.invalidateQueries({ queryKey: backupsKey }),
  });
  const rows = b.contents ? Object.values(b.contents.tables).reduce((a, n) => a + n, 0) : null;
  const tickets = b.contents?.tables.tickets;
  const usable = b.status === 'SUCCESS' && !b.deletedAt;
  return (
    <tr>
      <td className="whitespace-nowrap px-4 py-2.5 tabular">
        {formatDateTime(b.startedAt)}
        {b.triggeredBy && <span className="block text-xs text-ink-2">{b.triggeredBy.fullName}</span>}
      </td>
      <td className="px-3 py-2.5 text-ink-2">{TYPE_LABEL[b.type]}</td>
      <td className="px-3 py-2.5"><BackupStatus b={b} /></td>
      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular">{b.sizeBytes == null ? '—' : formatBytes(b.sizeBytes)}</td>
      <td className="px-3 py-2.5 text-ink-2">
        {b.contents ? (
          <>
            {tickets != null && <span className="tabular">{formatNumber(tickets)} tickets · </span>}
            <span className="tabular">{formatNumber(rows!)} records</span>
            <span className="block text-xs">{b.includesAttachments && b.contents.files ? `${formatNumber(b.contents.files)} files (${formatBytes(b.contents.fileBytes)})` : 'No files'}</span>
          </>
        ) : '—'}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 tabular text-ink-2">{b.expiresAt && !b.deletedAt ? formatDateTime(b.expiresAt).split(',')[0] : '—'}</td>
      <td className="whitespace-nowrap px-4 py-2.5 text-right">
        {usable && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" busy={verify.isPending} onClick={() => verify.mutate()}>Verify</Button>
            <Button size="sm" onClick={onRestore} disabled={b.verification !== 'VALID'}>Restore…</Button>
          </div>
        )}
        {verify.data && !verify.data.valid && <p role="alert" className="mt-1 max-w-72 whitespace-normal text-left text-xs text-danger">{verify.data.problems.join('; ')}</p>}
        {verify.error ? <div className="mt-1 text-left"><InlineError error={verify.error} /></div> : null}
      </td>
    </tr>
  );
}

function BackupSettingsCard({ settings, location }: { settings: BackupSettings; location: string }) {
  const qc = useQueryClient();
  const initial = () => ({ ...settings, retentionDays: String(settings.retentionDays), keepMinimum: String(settings.keepMinimum) });
  const [f, setF] = useState(initial);
  useEffect(() => setF(initial()), [settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(f) !== JSON.stringify(initial());
  const save = useMutation({
    mutationFn: () => api.put('/system/backups/settings', { ...f, retentionDays: Number(f.retentionDays), keepMinimum: Number(f.keepMinimum) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: backupsKey }),
  });
  return (
    <Card title="Schedule and retention">
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }} className="flex flex-col gap-4">
        <label className="flex items-center gap-3 text-sm font-medium">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />
          Back up automatically every day
        </label>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Time (IST)">{(id) => <Input id={id} type="time" value={f.dailyTime} onChange={(e) => setF({ ...f, dailyTime: e.target.value })} required />}</Field>
          <Field label="Keep backups for (days)">{(id) => <Input id={id} type="number" min={1} max={3650} value={f.retentionDays} onChange={(e) => setF({ ...f, retentionDays: e.target.value })} required className="tabular" />}</Field>
          <Field label="Always keep at least" hint="Newest verified backups, whatever their age">
            {(id, d) => <Input id={id} aria-describedby={d} type="number" min={1} max={100} value={f.keepMinimum} onChange={(e) => setF({ ...f, keepMinimum: e.target.value })} required className="tabular" />}
          </Field>
          <Field label="Attachments">
            {(id) => (
              <Select id={id} value={f.includeAttachments ? 'yes' : 'no'} onChange={(e) => setF({ ...f, includeAttachments: e.target.value === 'yes' })}>
                <option value="yes">Included</option>
                <option value="no">Database only</option>
              </Select>
            )}
          </Field>
        </div>
        <InlineError error={save.error} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-ink-2">
            Saved on the server in <span className="break-all font-mono">{location}</span>, encrypted with the server's encryption key. Copy them to another machine regularly, and keep the key safe separately.
          </p>
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!dirty}>Save</Button>
        </div>
      </form>
    </Card>
  );
}

function RestoreDialog({ backup, database, onClose }: { backup: Backup; database: string; onClose: () => void }) {
  const command = restoreCommand(backup.id, database);
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onClose={onClose} title={`Restore backup from ${formatDateTime(backup.startedAt)}`} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="flex flex-col gap-4 text-sm">
        <p role="alert" className="flex gap-2 rounded-md border border-danger/30 bg-danger/5 p-3">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
          <span>Restoring replaces every ticket, user, setting and record with this backup's. Anything recorded after {formatDateTime(backup.startedAt)} is lost (a safety backup of the current data is taken first).</span>
        </p>
        <p>A restore is run on the server by an administrator, not from the browser:</p>
        <ol className="flex list-decimal flex-col gap-2 pl-5">
          <li>Stop the NexTicket service.</li>
          <li>
            In the server folder, run:
            <div className="mt-1.5 flex items-center gap-2 rounded-md bg-surface-2 px-3 py-2">
              <code className="min-w-0 flex-1 break-all font-mono text-xs">{command}</code>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Copy command"
                icon={<Copy className="size-3.5" />}
                onClick={() => void navigator.clipboard?.writeText(command).then(() => setCopied(true))}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </li>
          <li>Start the service again.</li>
        </ol>
      </div>
    </Dialog>
  );
}
