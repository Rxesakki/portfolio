/** Display formatting. Every date is shown in India Standard Time, as the spec requires. */

const TZ = 'Asia/Kolkata';

const dateTime = new Intl.DateTimeFormat('en-IN', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dateOnly = new Intl.DateTimeFormat('en-IN', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' });
const shortDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short' });
const monthYear = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'short', year: '2-digit' });

export const formatDateTime = (v: string | Date | null | undefined) => (v ? dateTime.format(new Date(v)) : '—');
export const formatDate = (v: string | Date | null | undefined) => (v ? dateOnly.format(new Date(v)) : '—');

/** For YYYY-MM-DD calendar dates (already IST days from the server). */
export const formatDay = (d: string) => shortDay.format(new Date(`${d}T00:00:00Z`));
/** For YYYY-MM month keys. */
export const formatMonth = (m: string) => monthYear.format(new Date(`${m}-01T00:00:00Z`));

/** 95 -> "1h 35m", 3000 -> "2d 2h". */
export function formatMinutes(min: number | null | undefined): string {
  if (min == null) return '—';
  if (min < 60) return `${Math.round(min)}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ${Math.round(min % 60)}m`.replace(/ 0m$/, '');
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`.replace(/ 0h$/, '');
}

export function timeAgo(v: string | Date | null | undefined, now = Date.now()): string {
  if (!v) return '—';
  const s = Math.round((now - new Date(v).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86_400) return `${Math.floor(s / 86_400)}d ago`;
  return formatDate(v);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export const formatNumber = (n: number) => new Intl.NumberFormat('en-IN').format(n);

export function formatPct(v: number | null | undefined): string {
  return v == null ? '—' : `${v.toFixed(v % 1 === 0 ? 0 : 1)}%`;
}

const monthOnly = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'short' });
/** Axis labels for a run of months: "Jan", with the year on the first month and on each January. */
export function monthTicks(months: string[]): string[] {
  return months.map((m, i) => {
    const d = new Date(`${m}-01T00:00:00Z`);
    return i === 0 || d.getUTCMonth() === 0 ? `${monthOnly.format(d)} ’${String(d.getUTCFullYear()).slice(2)}` : monthOnly.format(d);
  });
}

/** Business-time durations: hours never roll into "days" (a business day isn't 24 hours). 1440 -> "24h". */
export function formatBusinessMinutes(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min)) return '—';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}
