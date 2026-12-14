/**
 * Business-hours arithmetic (Module 12: "use configurable business calendars rather than
 * assuming every hour is a working hour"). A calendar has a time zone, working windows per
 * weekday in that zone, and holiday dates. All functions are pure and work in any IANA zone,
 * including ones with daylight saving.
 */

export interface BusinessCalendar {
  timeZone: string;
  /** Day of week (0 = Sunday) -> working windows in minutes after local midnight, sorted. */
  windows: Map<number, [number, number][]>;
  /** Local dates (YYYY-MM-DD) with no working time. */
  holidays: Set<string>;
}

const MINUTE = 60_000;
/** Safety bound: a calendar with no working time at all would otherwise loop forever. */
const MAX_DAYS = 3 * 366;

const partsCache = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    partsCache.set(timeZone, f);
  }
  return f;
}

/** Local wall-clock parts of an instant in a zone. */
function localParts(at: Date, timeZone: string) {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) + Number(p.second) / 60 };
}

/** Offset of the zone from UTC at an instant, in milliseconds. */
function offsetAt(at: Date, timeZone: string): number {
  const { date, minutes } = localParts(at, timeZone);
  const asUtc = Date.parse(`${date}T00:00:00Z`) + Math.round(minutes * 60) * 1000;
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant at local date + minutes after midnight in the zone. */
export function zonedInstant(date: string, minutes: number, timeZone: string): Date {
  const naive = Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE;
  let t = naive - offsetAt(new Date(naive), timeZone);
  t = naive - offsetAt(new Date(t), timeZone); // second pass settles DST edges
  return new Date(t);
}

const addDay = (date: string, n = 1) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Working intervals of one local date, as UTC instants. */
function dayIntervals(cal: BusinessCalendar, date: string): [Date, Date][] {
  if (cal.holidays.has(date)) return [];
  return (cal.windows.get(weekday(date)) ?? []).map(([s, e]) => [zonedInstant(date, s, cal.timeZone), zonedInstant(date, e, cal.timeZone)]);
}

export function hasWorkingTime(cal: BusinessCalendar): boolean {
  return [...cal.windows.values()].some((w) => w.some(([s, e]) => e > s));
}

/** Business minutes in [from, to). Zero if to <= from. */
export function businessMinutesBetween(cal: BusinessCalendar, from: Date, to: Date): number {
  if (to <= from) return 0;
  let total = 0;
  let date = localParts(from, cal.timeZone).date;
  const lastDate = localParts(to, cal.timeZone).date;
  for (let i = 0; date <= lastDate && i < MAX_DAYS + 2; i++, date = addDay(date)) {
    for (const [s, e] of dayIntervals(cal, date)) {
      const a = Math.max(s.getTime(), from.getTime());
      const b = Math.min(e.getTime(), to.getTime());
      if (b > a) total += (b - a) / MINUTE;
    }
  }
  return total;
}

/**
 * The instant at which `minutes` business minutes have elapsed from `start`. A start outside
 * working hours begins counting at the next window. Returns null when the calendar has no
 * working time within the safety bound.
 */
export function addBusinessMinutes(cal: BusinessCalendar, start: Date, minutes: number): Date | null {
  // Zero (or negative) minutes means "the first working moment at or after start".
  let remaining = Math.max(0, minutes);
  let date = localParts(start, cal.timeZone).date;
  for (let i = 0; i < MAX_DAYS; i++, date = addDay(date)) {
    for (const [s, e] of dayIntervals(cal, date)) {
      const a = Math.max(s.getTime(), start.getTime());
      if (e.getTime() <= a) continue;
      const available = (e.getTime() - a) / MINUTE;
      if (available >= remaining) return new Date(a + Math.round(remaining * MINUTE));
      remaining -= available;
    }
  }
  return null;
}

/** Builds a calendar from database rows (TIME columns as 'HH:MM:SS', dates as YYYY-MM-DD). */
export function calendarFromRows(
  timeZone: string,
  hours: { day_of_week: number; start_time: string; end_time: string }[],
  holidays: string[],
): BusinessCalendar {
  const toMin = (t: string) => {
    const [h, m, s] = t.split(':').map(Number) as [number, number, number];
    return h * 60 + m + (s ?? 0) / 60;
  };
  const windows = new Map<number, [number, number][]>();
  for (const h of hours) {
    const list = windows.get(Number(h.day_of_week)) ?? [];
    list.push([toMin(h.start_time), toMin(h.end_time)]);
    windows.set(Number(h.day_of_week), list);
  }
  for (const list of windows.values()) list.sort((a, b) => a[0] - b[0]);
  return { timeZone, windows, holidays: new Set(holidays) };
}
