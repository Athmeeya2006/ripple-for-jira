// Dates as Jira shows them ("Jan 14, 2027"), in the person's locale.
let LOCALE = 'en-US';
export function setLocale(locale) {
  if (locale) LOCALE = String(locale).replace('_', '-');
}

const cache = new Map();
function fmt(options) {
  const k = JSON.stringify(options);
  if (!cache.has(k)) {
    try {
      cache.set(k, new Intl.DateTimeFormat(LOCALE, { timeZone: 'UTC', ...options }));
    } catch {
      cache.set(k, new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }));
    }
  }
  return cache.get(k);
}

const asDate = (day) => new Date(`${day}T00:00:00Z`);

/** "Jan 14" this year, "Jan 14, 2028" otherwise. */
export function shortDate(day, today) {
  if (!day) return '—';
  const sameYear = today && day.slice(0, 4) === today.slice(0, 4);
  return fmt(sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }).format(asDate(day));
}

export function longDate(day) {
  if (!day) return '—';
  return fmt({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(asDate(day));
}

export function workdays(n) {
  const v = Math.abs(n);
  return `${v} working day${v === 1 ? '' : 's'}`;
}

export function signedDays(n) {
  if (n === null || n === undefined) return '';
  if (n === 0) return 'no buffer';
  return n > 0 ? `${workdays(n)} buffer` : `${workdays(n)} late`;
}

export function timeAgo(iso, now = Date.now()) {
  const t = new Date(iso).getTime();
  const s = Math.round((now - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} day${d === 1 ? '' : 's'} ago`;
  return fmt({ month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(iso));
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

export function listWords(items) {
  const xs = items.filter(Boolean);
  if (xs.length <= 1) return xs.join('');
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

/** Swap ISO dates inside a sentence from the engine for readable ones. */
export function humanize(text, today) {
  if (!text) return text;
  return String(text).replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (d) => shortDate(d, today));
}

/** Parse holidays typed one per line or comma separated, as YYYY-MM-DD. */
export function parseHolidays(text) {
  const out = [];
  const bad = [];
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    const t = raw.trim();
    if (!t) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) && new Date(`${t}T00:00:00Z`).toISOString().slice(0, 10) === t) out.push(t);
    else bad.push(t);
  }
  return { days: [...new Set(out)].sort(), bad };
}
