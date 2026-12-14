import { useState } from 'react';
import { Download } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import type { TicketStatus } from '@nexticket/shared';
import { api, qs, saveBlob } from '../lib/api';
import { formatDay, formatMinutes, formatMonth, formatNumber, monthTicks, formatPct } from '../lib/format';
import { BarList, ChartCard, ColumnChart, StatTile } from '../components/charts';
import { PriorityBadge, StatusBadge } from '../components/badges';
import { PageHeader } from '../components/layout';
import { Button, Card, cx, ErrorState, Input, InlineError, Segmented, Select, Skeleton } from '../components/ui';

interface Analytics {
  range: { preset: string; from: string; to: string; days: number };
  totals: { created: number; resolved: number; reopened: number };
  volume: { daily: { date: string; count: number }[]; weekly: { weekStart: string; count: number }[]; monthly: { month: string; count: number }[] };
  status: { status: TicketStatus; count: number }[];
  priority: { code: string; name: string; count: number }[];
  category: { code: string; name: string; count: number }[];
  departments: { id: number | null; name: string; count: number }[];
  engineers: { id: number; fullName: string; assigned: number; completed: number; openNow: number; reopened: number; averageResolutionMinutes: number | null; averageFirstResponseMinutes: number | null }[];
  requesters?: { email: string; name: string; tickets: number; open: number }[];
  responseTime: { averageMinutes: number | null; tickets: number };
  resolutionTime: { averageMinutes: number | null; tickets: number };
  sla: { available: boolean; measured: number; compliancePct: number | null; firstResponsePct: number | null; resolutionPct: number | null };
  aging: { bucket: string; label: string; count: number }[];
  growth: { current: number; previous: number; previousFrom: string; previousTo: string; changePct: number | null; months: { month: string; count: number }[] };
}

const PRESETS = [
  { value: 'today', label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: 'last7', label: 'Last 7 days' },
  { value: 'last30', label: 'Last 30 days' },
  { value: 'thisMonth', label: 'This month' },
  { value: 'prevMonth', label: 'Previous month' },
  { value: 'custom', label: 'Custom range' },
];

export function AnalyticsPage() {
  const [params, setParams] = useSearchParams();
  const range = params.get('range') ?? 'last30';
  const [from, setFrom] = useState(params.get('from') ?? '');
  const [to, setTo] = useState(params.get('to') ?? '');
  const query = range === 'custom' ? { range, from: params.get('from'), to: params.get('to') } : { range };
  const ready = range !== 'custom' || (query.from && query.to);
  const q = useQuery({
    queryKey: ['analytics', query],
    queryFn: ({ signal }) => api.get<Analytics>(`/analytics${qs(query)}`, signal),
    enabled: !!ready,
    placeholderData: keepPreviousData,
  });
  const [granularity, setGranularity] = useState<'daily' | 'weekly' | 'monthly'>('daily');

  return (
    <div className="pb-10">
      <PageHeader
        title="Analytics"
        actions={
          <div className="flex flex-wrap items-end gap-2">
            <Select aria-label="Date range" value={range} onChange={(e) => setParams(e.target.value === 'last30' ? {} : { range: e.target.value })} className="w-auto">
              {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </Select>
            {range === 'custom' && (
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  setParams({ range: 'custom', from, to });
                }}
              >
                <Input aria-label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-auto" required />
                <span className="text-ink-2">–</span>
                <Input aria-label="To (inclusive)" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className="w-auto" required />
                <Button type="submit">Apply</Button>
              </form>
            )}
            {ready && <ExportButtons query={query} />}
          </div>
        }
      >
        {q.data && (
          <p className="mt-1 text-sm text-ink-2">
            {formatDay(q.data.range.from)}
            {q.data.range.from !== q.data.range.to && ` – ${formatDay(q.data.range.to)}`} · IST
          </p>
        )}
      </PageHeader>

      {!ready ? null : q.isPending ? (
        <div className="grid gap-3 px-6 sm:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-20" />)}</div>
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className={cx('flex flex-col gap-6 px-6', q.isFetching && 'opacity-70')}>
          <Body d={q.data} granularity={granularity} setGranularity={setGranularity} />
        </div>
      )}
    </div>
  );
}

function Body({ d, granularity, setGranularity }: { d: Analytics; granularity: 'daily' | 'weekly' | 'monthly'; setGranularity: (g: 'daily' | 'weekly' | 'monthly') => void }) {
  const volume =
    granularity === 'daily'
      ? d.volume.daily.map((x) => ({ key: x.date, label: formatDay(x.date), value: x.count }))
      : granularity === 'weekly'
        ? d.volume.weekly.map((x) => ({ key: x.weekStart, label: `Wk ${formatDay(x.weekStart)}`, value: x.count }))
        : d.volume.monthly.map((x) => ({ key: x.month, label: formatMonth(x.month), value: x.count }));
  const change = d.growth.changePct;

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <StatTile label="Tickets created" value={formatNumber(d.totals.created)} sub={change == null ? `${formatNumber(d.growth.previous)} in previous period` : `${change > 0 ? '+' : ''}${formatPct(change)} vs previous period`} />
        <StatTile label="Resolved" value={formatNumber(d.totals.resolved)} />
        <StatTile label="Reopened" value={formatNumber(d.totals.reopened)} />
        <StatTile label="Avg first response" value={formatMinutes(d.responseTime.averageMinutes)} sub={`${formatNumber(d.responseTime.tickets)} tickets`} />
        <StatTile label="Avg resolution" value={formatMinutes(d.resolutionTime.averageMinutes)} sub={`${formatNumber(d.resolutionTime.tickets)} tickets`} />
        <StatTile
          label="SLA compliance"
          value={d.sla.available ? formatPct(d.sla.compliancePct) : '—'}
          sub={d.sla.available ? `Response ${formatPct(d.sla.firstResponsePct)} · Resolution ${formatPct(d.sla.resolutionPct)}` : 'No SLA data for this period'}
        />
      </div>

      <ChartCard
        title="Ticket volume"
        actions={<Segmented label="Granularity" value={granularity} onChange={setGranularity} options={[{ value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }]} />}
        table={{ columns: ['Period', 'Tickets'], rows: volume.map((v) => [v.label, v.value]) }}
      >
        <ColumnChart data={volume} valueLabel="tickets" label="Tickets created" height={240} />
      </ChartCard>

      <div className="grid gap-6 lg:grid-cols-3">
        <ChartCard title="Status" table={{ columns: ['Status', 'Tickets'], rows: d.status.map((s) => [s.status, s.count]) }}>
          <BarList items={d.status.map((s) => ({ key: s.status, label: <StatusBadge status={s.status} />, value: s.count }))} />
        </ChartCard>
        <ChartCard title="Priority" table={{ columns: ['Priority', 'Tickets'], rows: d.priority.map((p) => [p.name, p.count]) }}>
          <BarList items={d.priority.map((p) => ({ key: p.code, label: <PriorityBadge code={p.code} name={p.name} />, value: p.count }))} />
        </ChartCard>
        <ChartCard title="Category" table={{ columns: ['Category', 'Tickets'], rows: d.category.map((c) => [c.name, c.count]) }}>
          <BarList items={d.category.filter((c) => c.count > 0).map((c) => ({ key: c.code, label: c.name, value: c.count }))} />
        </ChartCard>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <ChartCard title="Pending ticket age" table={{ columns: ['Age', 'Open tickets'], rows: d.aging.map((a) => [a.label, a.count]) }}>
          <ColumnChart data={d.aging.map((a) => ({ key: a.bucket, label: a.label, value: a.count }))} valueLabel="open tickets" label="Open tickets by age" />
        </ChartCard>
        <ChartCard title="Monthly growth" table={{ columns: ['Month', 'Tickets'], rows: d.growth.months.map((m) => [formatMonth(m.month), m.count]) }}>
          <ColumnChart data={d.growth.months.map((m, i) => ({ key: m.month, label: formatMonth(m.month), tick: monthTicks(d.growth.months.map((x) => x.month))[i], value: m.count }))} valueLabel="tickets" label="Tickets per month" />
        </ChartCard>
      </div>

      <Card title="Engineer performance" bodyClassName="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-line text-left text-xs text-ink-2">
              <tr>
                <th className="px-4 py-2 font-medium">Engineer</th>
                {['Assigned', 'Completed', 'Open now', 'Reopened', 'Avg first response', 'Avg resolution'].map((h) => <th key={h} className="px-3 py-2 text-right font-medium">{h}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-line tabular">
              {d.engineers.length === 0 ? (
                <tr><td colSpan={7} className="px-4 py-6 text-center text-ink-2">No assigned tickets in this period</td></tr>
              ) : (
                d.engineers.map((e) => (
                  <tr key={e.id}>
                    <td className="px-4 py-2">{e.fullName}</td>
                    <td className="px-3 py-2 text-right">{formatNumber(e.assigned)}</td>
                    <td className="px-3 py-2 text-right">{formatNumber(e.completed)}</td>
                    <td className="px-3 py-2 text-right">{formatNumber(e.openNow)}</td>
                    <td className="px-3 py-2 text-right">{formatNumber(e.reopened)}</td>
                    <td className="px-3 py-2 text-right">{formatMinutes(e.averageFirstResponseMinutes)}</td>
                    <td className="px-3 py-2 text-right">{formatMinutes(e.averageResolutionMinutes)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <ChartCard title="Departments" table={{ columns: ['Department', 'Tickets'], rows: d.departments.map((x) => [x.name, x.count]) }}>
          <BarList items={d.departments.map((x) => ({ key: String(x.id), label: x.name, value: x.count }))} />
        </ChartCard>
        {d.requesters && (
          <Card title="Top requesters" bodyClassName="p-0">
            {d.requesters.length === 0 ? (
              <p className="py-6 text-center text-sm text-ink-2">No tickets in this period</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="border-b border-line text-left text-xs text-ink-2">
                  <tr><th className="px-4 py-2 font-medium">Requester</th><th className="px-3 py-2 text-right font-medium">Tickets</th><th className="px-4 py-2 text-right font-medium">Still open</th></tr>
                </thead>
                <tbody className="divide-y divide-line tabular">
                  {d.requesters.map((r) => (
                    <tr key={r.email}>
                      <td className="px-4 py-2"><span className="block">{r.name}</span><span className="text-xs text-ink-2">{r.email}</span></td>
                      <td className="px-3 py-2 text-right">{formatNumber(r.tickets)}</td>
                      <td className="px-4 py-2 text-right">{formatNumber(r.open)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        )}
      </div>
    </>
  );
}

/** Downloads what is on screen (same range and access) as a PDF or Excel file. */
function ExportButtons({ query }: { query: Record<string, string | null | undefined> }) {
  const exp = useMutation({
    mutationFn: async (format: 'pdf' | 'xlsx') => {
      const blob = await api.download(`/analytics/export${qs({ ...query, format })}`);
      saveBlob(blob, blob instanceof File ? blob.name : `NexTicket_Analytics.${format}`);
    },
  });
  return (
    <div className="flex items-center gap-1.5">
      <Button icon={<Download className="size-4" />} busy={exp.isPending && exp.variables === 'pdf'} onClick={() => exp.mutate('pdf')}>PDF</Button>
      <Button icon={<Download className="size-4" />} busy={exp.isPending && exp.variables === 'xlsx'} onClick={() => exp.mutate('xlsx')}>Excel</Button>
      {exp.error ? <InlineError error={exp.error} /> : null}
    </div>
  );
}
