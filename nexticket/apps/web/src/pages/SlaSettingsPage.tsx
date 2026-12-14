import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { formatBusinessMinutes, formatDate } from '../lib/format';
import { PriorityBadge } from '../components/badges';
import { PageHeader } from '../components/layout';
import { Button, Card, ErrorState, Field, InlineError, Input, Spinner } from '../components/ui';

interface Policy { priority: { code: string; name: string }; firstResponseMinutes: number | null; resolutionMinutes: number | null; warningThresholdPct: number; isActive: boolean }
interface SlaConfig {
  policies: Policy[];
  calendar: { id: number; name: string; timezone: string; hours: { dayOfWeek: number; start: string; end: string }[]; holidays: { id: number; date: string; name: string }[] };
  pauseWhileWaiting: boolean;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const key = ['sla-config'] as const;

export function SlaSettingsPage() {
  const q = useQuery({ queryKey: key, queryFn: () => api.get<SlaConfig>('/sla') });
  return (
    <div className="pb-10">
      <PageHeader title="SLA" />
      {q.isPending ? <Spinner /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : (
        <div className="flex flex-col gap-6 px-6">
          <Policies policies={q.data.policies} />
          <div className="grid gap-6 lg:grid-cols-2">
            <Hours config={q.data} />
            <Holidays config={q.data} />
          </div>
          <PauseSetting value={q.data.pauseWhileWaiting} />
        </div>
      )}
    </div>
  );
}

function Policies({ policies }: { policies: Policy[] }) {
  return (
    <Card title="Targets (business minutes)" bodyClassName="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-line text-left text-xs text-ink-2">
            <tr>
              <th className="px-4 py-2 font-medium">Priority</th>
              <th className="px-3 py-2 font-medium">First response</th>
              <th className="px-3 py-2 font-medium">Resolution</th>
              <th className="px-3 py-2 font-medium">Warn at</th>
              <th className="px-3 py-2 font-medium">Active</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {policies.map((p) => <PolicyRow key={p.priority.code} policy={p} />)}
          </tbody>
        </table>
      </div>
      <p className="border-t border-line px-4 py-2.5 text-xs text-ink-2">Changes apply to new tickets and to tickets whose priority changes.</p>
    </Card>
  );
}

function PolicyRow({ policy }: { policy: Policy }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    fr: String(policy.firstResponseMinutes ?? 60), res: String(policy.resolutionMinutes ?? 480), warn: String(policy.warningThresholdPct), active: policy.isActive,
  });
  const dirty = form.fr !== String(policy.firstResponseMinutes ?? 60) || form.res !== String(policy.resolutionMinutes ?? 480) || form.warn !== String(policy.warningThresholdPct) || form.active !== policy.isActive;
  const save = useMutation({
    mutationFn: () => api.put(`/sla/policies/${policy.priority.code}`, {
      firstResponseMinutes: Number(form.fr), resolutionMinutes: Number(form.res), warningThresholdPct: Number(form.warn), isActive: form.active,
    }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });
  const num = (k: 'fr' | 'res' | 'warn', label: string, max: number) => (
    <Input aria-label={`${policy.priority.name} ${label}`} type="number" min={1} max={max} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} className="w-28 tabular" />
  );
  return (
    <tr>
      <td className="px-4 py-2"><PriorityBadge code={policy.priority.code} name={policy.priority.name} /></td>
      <td className="px-3 py-2"><div className="flex items-center gap-2">{num('fr', 'first response minutes', 525600)}<span className="text-xs text-ink-2">{formatBusinessMinutes(Number(form.fr))}</span></div></td>
      <td className="px-3 py-2"><div className="flex items-center gap-2">{num('res', 'resolution minutes', 525600)}<span className="text-xs text-ink-2">{formatBusinessMinutes(Number(form.res))}</span></div></td>
      <td className="px-3 py-2"><div className="flex items-center gap-1">{num('warn', 'warning percent', 99)}<span className="text-xs text-ink-2">%</span></div></td>
      <td className="px-3 py-2"><input type="checkbox" aria-label={`${policy.priority.name} SLA active`} checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /></td>
      <td className="px-4 py-2 text-right">
        <Button size="sm" variant={dirty ? 'primary' : 'secondary'} disabled={!dirty} busy={save.isPending} onClick={() => save.mutate()}>Save</Button>
        {save.error ? <div className="mt-1 text-left"><InlineError error={save.error} /></div> : null}
      </td>
    </tr>
  );
}

function Hours({ config }: { config: SlaConfig }) {
  const qc = useQueryClient();
  const initial = () =>
    DAYS.map((_, d) => {
      const w = config.calendar.hours.find((h) => h.dayOfWeek === d);
      return { on: !!w, start: w?.start ?? '09:00', end: w?.end ?? '18:00' };
    });
  const [days, setDays] = useState(initial);
  useEffect(() => setDays(initial()), [config]); // eslint-disable-line react-hooks/exhaustive-deps
  const split = config.calendar.hours.length > new Set(config.calendar.hours.map((h) => h.dayOfWeek)).size;
  const save = useMutation({
    mutationFn: () => api.put('/sla/calendar/hours', { hours: days.flatMap((d, i) => (d.on ? [{ dayOfWeek: i, start: d.start, end: d.end }] : [])) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });
  return (
    <Card title={`Business hours · ${config.calendar.timezone}`}>
      {split && <p className="mb-3 text-xs text-ink-2">Some days have more than one window; saving here keeps the first window of each day.</p>}
      <ul className="flex flex-col gap-2">
        {days.map((d, i) => (
          <li key={DAYS[i]} className="flex items-center gap-3 text-sm">
            <label className="flex w-32 items-center gap-2">
              <input type="checkbox" checked={d.on} onChange={(e) => setDays(days.map((x, j) => (j === i ? { ...x, on: e.target.checked } : x)))} />
              {DAYS[i]}
            </label>
            <Input aria-label={`${DAYS[i]} start`} type="time" value={d.start} disabled={!d.on} onChange={(e) => setDays(days.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} className="w-32" />
            <span className="text-ink-2">–</span>
            <Input aria-label={`${DAYS[i]} end`} type="time" value={d.end} disabled={!d.on} onChange={(e) => setDays(days.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} className="w-32" />
          </li>
        ))}
      </ul>
      <div className="mt-4 flex items-center justify-end gap-3">
        <InlineError error={save.error} />
        <Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>Save hours</Button>
      </div>
    </Card>
  );
}

function Holidays({ config }: { config: SlaConfig }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ date: '', name: '' });
  const refresh = () => void qc.invalidateQueries({ queryKey: key });
  const add = useMutation({ mutationFn: () => api.post('/sla/calendar/holidays', form), onSuccess: () => { setForm({ date: '', name: '' }); refresh(); } });
  const remove = useMutation({ mutationFn: (id: number) => api.delete(`/sla/calendar/holidays/${id}`), onSuccess: refresh });
  const upcoming = config.calendar.holidays;
  return (
    <Card title="Holidays">
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); add.mutate(); }} className="mb-4 flex flex-wrap items-end gap-2">
        <Field label="Date">{(id) => <Input id={id} type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} required className="w-40" />}</Field>
        <Field label="Name" className="min-w-40 flex-1">{(id) => <Input id={id} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={120} />}</Field>
        <Button type="submit" busy={add.isPending}>Add</Button>
      </form>
      <InlineError error={add.error ?? remove.error} />
      {upcoming.length === 0 ? (
        <p className="py-4 text-center text-sm text-ink-2">No holidays</p>
      ) : (
        <ul className="divide-y divide-line">
          {upcoming.map((h) => (
            <li key={h.id} className="flex items-center gap-3 py-2 text-sm">
              <span className="w-28 tabular text-ink-2">{formatDate(`${h.date}T12:00:00+05:30`)}</span>
              <span className="flex-1">{h.name}</span>
              <Button size="sm" variant="ghost" aria-label={`Remove ${h.name}`} icon={<Trash2 className="size-4" />} busy={remove.isPending && remove.variables === h.id} onClick={() => remove.mutate(h.id)} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function PauseSetting({ value }: { value: boolean }) {
  const qc = useQueryClient();
  const save = useMutation({ mutationFn: (v: boolean) => api.put('/sla/settings', { pauseWhileWaiting: v }), onSuccess: () => void qc.invalidateQueries({ queryKey: key }) });
  return (
    <Card title="Resolution clock">
      <label className="flex items-center gap-3 text-sm">
        <input type="checkbox" checked={value} disabled={save.isPending} onChange={(e) => save.mutate(e.target.checked)} />
        Pause while waiting for the requester
      </label>
      <InlineError error={save.error} />
    </Card>
  );
}
