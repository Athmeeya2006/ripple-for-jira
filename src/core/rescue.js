// Rescue options: when a release is forecast to land late, what are the
// cheapest ways to bring it back? Ripple tries each option on the real
// graph and only offers what its own forecast says would work.
//   pull in  - finish a root-cause blocker sooner (by how much, by when);
//   descope  - move the late work (and what depends on it) to a later release;
//   move     - move the release date to when the work will really land.

import { addWorkdays, makeCalendar, maxDay, toDay, workdaysBetween } from './dates.js';
import { computeForecast, criticalChain, isDone } from './forecast.js';

function lateItems(keys, forecast, releaseDate) {
  return keys.filter((k) => {
    const f = forecast.get(k);
    return f && f.state !== 'done' && f.finish > releaseDate;
  });
}

export function rescuePlan({ version, graph, forecast, versionKeys }, options = {}) {
  const settings = options.settings || {};
  const calendar = makeCalendar(settings);
  const releaseDate = toDay(version.releaseDate);
  if (!releaseDate) return { needed: false, reason: 'noDate', options: [] };
  const inVersion = versionKeys.filter((k) => graph.get(k));
  const late = lateItems(inVersion, forecast, releaseDate);
  if (!late.length) return { needed: false, options: [] };
  const lastFinish = maxDay(late.map((k) => forecast.get(k).finish));
  const optionsOut = [];

  // 1. Pull in the root causes.
  const roots = new Map();
  for (const k of late) {
    const chain = criticalChain(forecast, k);
    const root = chain.length ? chain[chain.length - 1] : k;
    if (!roots.has(root)) roots.set(root, []);
    roots.get(root).push(k);
  }
  for (const [root, blocks] of roots) {
    const node = graph.get(root);
    const fc = forecast.get(root);
    if (!node || !fc || isDone(node)) continue;
    // Find the smallest pull-in that saves this release (not every downstream
    // due date): try finishing k working days sooner, by binary search.
    const today = toDay(options.today);
    const maxGain = today ? workdaysBetween(today, fc.finish, calendar) : 60;
    if (maxGain <= 0) continue;
    const trialFor = (k) => computeForecast(graph, { ...options, overrides: { ...(options.overrides || {}), [root]: { commitment: addWorkdays(fc.finish, -k, calendar) } } });
    let lo = 1;
    let hi = Math.min(maxGain, 120);
    let best = null;
    if (lateItems(inVersion, trialFor(hi), releaseDate).length === 0) {
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (lateItems(inVersion, trialFor(mid), releaseDate).length === 0) hi = mid;
        else lo = mid + 1;
      }
      best = lo;
    }
    const gain = best || Math.min(maxGain, 120);
    const target = addWorkdays(fc.finish, -gain, calendar);
    const trial = trialFor(gain);
    const stillLate = lateItems(inVersion, trial, releaseDate);
    optionsOut.push({
      kind: 'pullIn',
      key: root,
      summary: node.summary,
      projectKey: node.project?.key,
      projectName: node.project?.name,
      owner: node.assignee?.displayName || null,
      unplanned: Boolean(fc.unplanned),
      currentFinish: fc.finish,
      target,
      gainDays: gain,
      fixes: stillLate.length === 0,
      stillLate,
      unblocks: blocks,
      newFinish: maxDay(inVersion.map((k) => trial.get(k)?.state !== 'done' ? trial.get(k)?.finish : null)),
    });
  }

  // 2. Descope: the late work and anything in the release that waits on it.
  const moveSet = new Set(late);
  for (const k of late) for (const d of graph.downstream(k).keys()) if (inVersion.includes(d) && !isDone(graph.get(d))) moveSet.add(d);
  const remaining = inVersion.filter((k) => !moveSet.has(k) && !isDone(graph.get(k)));
  const newFinish = maxDay(remaining.map((k) => forecast.get(k)?.finish));
  if (moveSet.size < inVersion.filter((k) => !isDone(graph.get(k))).length) {
    optionsOut.push({
      kind: 'descope',
      keys: [...moveSet].sort(),
      newFinish: newFinish || null,
      fixes: !newFinish || newFinish <= releaseDate,
      spareDays: newFinish ? workdaysBetween(newFinish, releaseDate, calendar) : null,
    });
  }

  // 3. Move the date.
  optionsOut.push({
    kind: 'moveDate',
    to: lastFinish,
    days: workdaysBetween(releaseDate, lastFinish, calendar),
    fixes: true,
  });

  const rank = { pullIn: 0, descope: 1, moveDate: 2 };
  optionsOut.sort((a, b) => (Number(b.fixes) - Number(a.fixes)) || (rank[a.kind] - rank[b.kind]) || ((a.gainDays || 0) - (b.gainDays || 0)));
  return { needed: true, lateCount: late.length, lastFinish, releaseDate, options: optionsOut };
}

/** One line per option, for Rovo and copied summaries. */
export function describeRescueOption(o) {
  if (o.kind === 'pullIn') {
    const what = o.unplanned ? `Give ${o.key} a date: it needs to be done by ${o.target}` : `Pull ${o.key} in by ${o.gainDays} working day${o.gainDays === 1 ? '' : 's'}, to finish by ${o.target}`;
    return `${what}${o.projectName ? ` (${o.projectName}${o.owner ? `, ${o.owner}` : ''})` : ''}. ${o.fixes ? 'That alone brings the release back on time.' : `The release would still have ${o.stillLate.length} late issue${o.stillLate.length === 1 ? '' : 's'}.`}`;
  }
  if (o.kind === 'descope') {
    return `Move ${o.keys.join(', ')} to a later release. ${o.fixes ? (o.newFinish ? `The rest lands by ${o.newFinish}${o.spareDays ? `, ${o.spareDays} working day${o.spareDays === 1 ? '' : 's'} to spare` : ''}.` : 'Everything left is already done.') : `The rest still lands ${o.newFinish}, after the release date.`}`;
  }
  return `Move the release date to ${o.to}, ${o.days} working day${o.days === 1 ? '' : 's'} later, when the work is forecast to land.`;
}

/**
 * For one late issue: which blocker sets its date, and the latest that
 * blocker can finish for this issue to be on time again.
 */
export function issueRescue(graph, forecast, key, options = {}) {
  const fc = forecast.get(key);
  if (!fc || fc.state !== 'late') return null;
  const calendar = makeCalendar(options.settings || {});
  const chain = criticalChain(forecast, key);
  const root = chain.length ? chain[chain.length - 1] : key;
  const rootFc = forecast.get(root);
  const today = toDay(options.today);
  if (!rootFc || rootFc.state === 'done') return null;
  const maxGain = today ? workdaysBetween(today, rootFc.finish, calendar) : 60;
  const ok = (k) => {
    const t = computeForecast(graph, { ...options, overrides: { ...(options.overrides || {}), [root]: { commitment: addWorkdays(rootFc.finish, -k, calendar) } } });
    return t.get(key)?.state !== 'late';
  };
  if (maxGain <= 0 || !ok(Math.min(maxGain, 120))) {
    return { root, possible: false, chain };
  }
  let lo = 1;
  let hi = Math.min(maxGain, 120);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return { root, possible: true, gainDays: lo, target: addWorkdays(rootFc.finish, -lo, calendar), chain, rootIsSelf: root === key };
}
