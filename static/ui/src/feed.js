// Slip-log arithmetic, kept out of the JSX so tests can run it in Node.

/** The most notice any warned issue in a list got, in working days (0 if none). */
export const maxNotice = (list) => Math.max(0, ...(list || []).map((n) => n.noticeDays || 0));

/** The headline: how much warning Ripple gave, across the slips shown. */
export function warningLead(items) {
  const warned = (items || []).filter((a) => (a.kind || 'slip') !== 'recovery' && (a.notified || []).length);
  const days = warned.flatMap((a) => a.notified.map((n) => n.noticeDays)).filter((d) => Number.isFinite(d) && d > 0);
  if (!days.length) return null;
  const teams = new Set(warned.flatMap((a) => a.notified.map((n) => n.projectKey).filter(Boolean)));
  return { slips: warned.length, teams: Math.max(1, teams.size), avgDays: Math.round(days.reduce((x, y) => x + y, 0) / days.length) };
}
