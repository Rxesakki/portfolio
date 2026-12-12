import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatNumber } from '../lib/format';
import { Card, cx, Segmented } from './ui';

/**
 * Chart kit. One validated hue (--series-1) for single-series magnitude; values, labels and
 * axes use text inks; gridlines recede; every chart has a hover layer and a table view.
 */

export function StatTile({ label, value, sub, to, tone }: { label: string; value: ReactNode; sub?: ReactNode; to?: string; tone?: 'critical' }) {
  const body = (
    <>
      <p className="text-xs font-medium text-ink-2">{label}</p>
      <p className={cx('mt-1 text-2xl font-semibold', tone === 'critical' ? 'text-danger' : 'text-ink')}>{value}</p>
      {sub && <p className="mt-0.5 text-xs text-ink-2">{sub}</p>}
    </>
  );
  const cls = 'block rounded-lg border border-line bg-surface px-4 py-3';
  return to ? (
    <Link to={to} className={cx(cls, 'transition-colors hover:border-accent/50 hover:bg-surface-2')}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

export interface TableSpec {
  columns: string[];
  rows: (string | number)[][];
}

/** A chart with a Chart / Table switch (the table is the accessible, exact view). */
export function ChartCard({ title, table, actions, children, className }: { title: string; table: TableSpec; actions?: ReactNode; children: ReactNode; className?: string }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <Card
      title={title}
      className={className}
      actions={
        <>
          {actions}
          <Segmented label={`${title} view`} value={view} onChange={setView} options={[{ value: 'chart', label: 'Chart' }, { value: 'table', label: 'Table' }]} />
        </>
      }
    >
      {view === 'chart' ? (
        children
      ) : (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-surface text-left text-xs text-ink-2">
              <tr>{table.columns.map((c, i) => <th key={c} className={cx('py-1.5 font-medium', i > 0 && 'text-right')}>{c}</th>)}</tr>
            </thead>
            <tbody className="tabular">
              {table.rows.map((r, i) => (
                <tr key={i} className="border-t border-line">
                  {r.map((v, j) => <td key={j} className={cx('py-1.5', j > 0 && 'text-right')}>{typeof v === 'number' ? formatNumber(v) : v}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

interface Datum {
  key: string;
  /** Full label (tooltip, table, screen readers). */
  label: string;
  /** Short axis label; defaults to label. */
  tick?: string;
  value: number;
}

/** "ticket" -> 1 ticket / 2 tickets; pass [singular, plural] for irregular units. */
function unit(label: string | [string, string], n: number): string {
  const [one, many] = typeof label === 'string' ? [label.replace(/s$/, ''), label] : label;
  return n === 1 ? one : many;
}

function ChartTooltip({ active, payload, valueLabel }: { active?: boolean; payload?: { payload: Datum }[]; valueLabel: string }) {
  const d = active ? payload?.[0]?.payload : undefined;
  if (!d) return null;
  return (
    <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs shadow-lg">
      <p className="text-ink-2">{d.label}</p>
      <p className="mt-0.5 font-semibold text-ink tabular">
        {formatNumber(d.value)} {unit(valueLabel, d.value)}
      </p>
    </div>
  );
}

/** Vertical columns for a time series or an ordered scale (one series, one hue). */
export function ColumnChart({ data, valueLabel, height = 220, label }: { data: Datum[]; valueLabel: string; height?: number; label: string }) {
  const dense = data.length > 20;
  const rows = data.map((d) => ({ ...d, tick: d.tick ?? d.label }));
  return (
    <div role="img" aria-label={`${label}: ${data.map((d) => `${d.label} ${d.value}`).join(', ')}`} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 8, right: 4, bottom: 0, left: -16 }} barCategoryGap={dense ? 2 : '24%'}>
          <CartesianGrid vertical={false} stroke="var(--grid)" strokeWidth={1} />
          <XAxis
            dataKey="tick"
            tickLine={false}
            axisLine={{ stroke: 'var(--axis)' }}
            tick={{ fill: 'var(--text-2)', fontSize: 11 }}
            // Drop labels that would collide; first and last always stay.
            interval="preserveStartEnd"
            minTickGap={10}
          />
          <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={{ fill: 'var(--text-2)', fontSize: 11 }} width={44} />
          <Tooltip cursor={{ fill: 'var(--surface-2)', stroke: 'none' }} content={<ChartTooltip valueLabel={valueLabel} />} isAnimationActive={false} />
          <Bar dataKey="value" fill="var(--series-1)" radius={[4, 4, 0, 0]} maxBarSize={36} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Ranked horizontal bars with the value printed beside each (no colour-only reading needed). */
export function BarList({ items, empty = 'No tickets in this period' }: { items: { key: string; label: ReactNode; value: number; to?: string }[]; empty?: string }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  if (items.every((i) => i.value === 0)) return <p className="py-6 text-center text-sm text-ink-2">{empty}</p>;
  return (
    <ul className="flex flex-col gap-2.5">
      {items.map((i) => {
        const row = (
          <>
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">{i.label}</span>
              <span className="font-medium text-ink tabular">{formatNumber(i.value)}</span>
            </div>
            <div className="mt-1 h-1.5 rounded-full bg-surface-2">
              <div className="h-full rounded-full bg-[var(--series-1)]" style={{ width: `${(i.value / max) * 100}%` }} />
            </div>
          </>
        );
        return (
          <li key={i.key}>
            {i.to ? <Link to={i.to} className="block rounded-md hover:bg-surface-2/60">{row}</Link> : row}
          </li>
        );
      })}
    </ul>
  );
}
