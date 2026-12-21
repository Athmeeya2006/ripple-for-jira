// Calendar helpers. Ripple works in whole days, written as ISO strings
// ('2027-01-14'), and counts working days so that a slip over a weekend
// is not reported as two extra days of delay.

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_WORKDAYS = [1, 2, 3, 4, 5]; // Monday..Friday (0 = Sunday)
const NO_HOLIDAYS = new Set();

/**
 * A working calendar: which weekdays are worked, and which dates are not
 * (public holidays, company shutdowns). Every function below that takes a
 * `workdays` argument accepts either a plain weekday array or a calendar.
 */
export function makeCalendar(settings = {}) {
  const days = Array.isArray(settings.workdays) && settings.workdays.length ? settings.workdays : DEFAULT_WORKDAYS;
  const holidays = new Set((settings.holidays || []).map((h) => toDay(typeof h === 'string' ? h : h?.date)).filter(Boolean));
  return { days, holidays };
}

function cal(workdays) {
  if (!workdays) return { days: DEFAULT_WORKDAYS, holidays: NO_HOLIDAYS };
  if (Array.isArray(workdays)) return { days: workdays.length ? workdays : DEFAULT_WORKDAYS, holidays: NO_HOLIDAYS };
  return { days: workdays.days?.length ? workdays.days : DEFAULT_WORKDAYS, holidays: workdays.holidays || NO_HOLIDAYS };
}

function worked(epoch, c) {
  return c.days.includes(new Date(epoch * DAY_MS).getUTCDay()) && (!c.holidays.size || !c.holidays.has(fromEpochDay(epoch)));
}

/** Turn a Date, a timestamp or an ISO date/datetime string into 'YYYY-MM-DD' (UTC). */
function validDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return null;
  const back = new Date(Date.UTC(y, m - 1, d));
  return back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? day : null;
}

/**
 * The calendar day of a value. A Jira timestamp like
 * '2027-03-01T01:00:00.000+0530' keeps the day it was written in
 * (1 March for that team), not the UTC day. Impossible dates give null.
 */
export function toDay(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T ])/);
    if (m) return validDay(m[1]);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function toEpochDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function fromEpochDay(n) {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

export function weekday(day) {
  return new Date(toEpochDay(day) * DAY_MS).getUTCDay();
}

export function isWorkday(day, workdays = DEFAULT_WORKDAYS) {
  return worked(toEpochDay(day), cal(workdays));
}

/** Calendar-day difference b - a. */
export function daysBetween(a, b) {
  return toEpochDay(b) - toEpochDay(a);
}

export function addDays(day, n) {
  return fromEpochDay(toEpochDay(day) + n);
}

/**
 * Move n working days forward (n > 0) or back (n < 0).
 * addWorkdays(friday, 1) is the next Monday. n = 0 rolls a non-working day
 * forward to the next working day, so a due date on a Saturday counts as Monday.
 */
export function addWorkdays(day, n, workdays = DEFAULT_WORKDAYS) {
  const c = cal(workdays);
  let current = toEpochDay(day);
  const step = n < 0 ? -1 : 1;
  let remaining = Math.abs(Math.round(n));
  let guard = 0;
  if (remaining === 0) {
    while (!worked(current, c) && guard < 3660) { current += 1; guard += 1; }
    return fromEpochDay(current);
  }
  while (remaining > 0 && guard < 36600) {
    current += step;
    guard += 1;
    if (worked(current, c)) remaining -= 1;
  }
  return fromEpochDay(current);
}

/**
 * The last working day on or before `day`. Deadlines use this: a release
 * on Saturday, or a due date on a holiday, means the work must be done by
 * the working day before. Null for anything that isn't a real day.
 */
export function deadlineDay(day, workdays = DEFAULT_WORKDAYS) {
  const d = toDay(day);
  if (!d) return null;
  const c = cal(workdays);
  let current = toEpochDay(d);
  let guard = 0;
  while (!worked(current, c) && guard < 3660) { current -= 1; guard += 1; }
  return fromEpochDay(current);
}

/**
 * Signed number of working days from a to b.
 * Positive when b is later than a. Working days after a, up to and including b.
 */
export function workdaysBetween(a, b, workdays = DEFAULT_WORKDAYS) {
  const c = cal(workdays);
  const start = toEpochDay(a);
  const end = toEpochDay(b);
  if (start === end) return 0;
  const sign = end > start ? 1 : -1;
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  // Count working weekdays in (lo, hi] by whole weeks, then remove holidays inside.
  const total = hi - lo;
  const fullWeeks = Math.floor(total / 7);
  let count = fullWeeks * c.days.length;
  for (let d = lo + fullWeeks * 7 + 1; d <= hi; d += 1) {
    if (c.days.includes(new Date(d * DAY_MS).getUTCDay())) count += 1;
  }
  for (const h of c.holidays) {
    const e = toEpochDay(h);
    if (e > lo && e <= hi && c.days.includes(new Date(e * DAY_MS).getUTCDay())) count -= 1;
  }
  return sign * count;
}

export function maxDay(...days) {
  const valid = days.flat().filter(Boolean);
  if (!valid.length) return null;
  return valid.reduce((a, b) => (a >= b ? a : b));
}

export function minDay(...days) {
  const valid = days.flat().filter(Boolean);
  if (!valid.length) return null;
  return valid.reduce((a, b) => (a <= b ? a : b));
}

export function todayUtc(now = new Date()) {
  return toDay(now);
}
