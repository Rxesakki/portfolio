import { AlertTriangle, CheckCircle2, Clock, PauseCircle } from 'lucide-react';
import type { SlaView } from '../lib/types';
import { formatDateTime, formatMinutes } from '../lib/format';
import { cx } from './ui';

type State = { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted'; icon: typeof Clock; title?: string };

/** "in 40m" / "3h ago" between now and a due time. */
function relative(due: string, now: number): string {
  const min = Math.round((new Date(due).getTime() - now) / 60_000);
  return min >= 0 ? `in ${formatMinutes(min)}` : `${formatMinutes(-min)} ago`;
}

export function firstResponseState(s: SlaView, now = Date.now()): State {
  const f = s.firstResponse;
  if (f.met) return { label: 'Met', tone: 'ok', icon: CheckCircle2 };
  if (f.breached) return { label: f.businessMinutes != null ? 'Missed' : `Overdue ${f.dueAt ? relative(f.dueAt, now) : ''}`.trim(), tone: 'bad', icon: AlertTriangle };
  if (!f.dueAt) return { label: '—', tone: 'muted', icon: Clock };
  const soon = new Date(f.dueAt).getTime() - now < 60 * 60_000;
  return { label: `Due ${relative(f.dueAt, now)}`, tone: soon ? 'warn' : 'muted', icon: Clock, title: formatDateTime(f.dueAt) };
}

export function resolutionState(s: SlaView, completed: boolean, now = Date.now()): State {
  const r = s.resolution;
  if (r.breached) return { label: completed ? 'Missed' : `Overdue ${r.dueAt ? relative(r.dueAt, now) : ''}`.trim(), tone: 'bad', icon: AlertTriangle };
  if (completed) return { label: 'Met', tone: 'ok', icon: CheckCircle2 };
  if (r.paused) return { label: 'Paused', tone: 'muted', icon: PauseCircle, title: 'Waiting on the requester' };
  if (!r.dueAt) return { label: '—', tone: 'muted', icon: Clock };
  const soon = new Date(r.dueAt).getTime() - now < 60 * 60_000;
  return { label: `Due ${relative(r.dueAt, now)}`, tone: soon ? 'warn' : 'muted', icon: Clock, title: formatDateTime(r.dueAt) };
}

const TONE = {
  ok: 'text-[var(--success-text)]',
  warn: 'text-[#a8430e] dark:text-[#f6a06c]',
  bad: 'text-danger',
  muted: 'text-ink-2',
};

/** Icon + words; colour only reinforces. */
export function SlaState({ state, className }: { state: State; className?: string }) {
  return (
    <span className={cx('inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium', TONE[state.tone], className)} title={state.title}>
      <state.icon className="size-3.5" aria-hidden />
      {state.label}
    </span>
  );
}
