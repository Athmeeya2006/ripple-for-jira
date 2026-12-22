// Slip impact: "if this issue moves, who else moves with it?"
// Ripple re-runs the forecast with the change applied and compares every
// downstream issue before and after. The same code answers a what-if
// question in the UI, a Rovo question, and a real slip seen in a Jira event.

import { computeForecast, criticalChain, STATE_ORDER } from './forecast.js';
import { workdaysBetween, makeCalendar } from './dates.js';

function workdaysOf(options) {
  return makeCalendar(options.settings || {});
}

/**
 * Compare two forecasts for the issues downstream of `sourceKey`.
 * Returns affected issues sorted by how badly they got worse.
 */
export function diffDownstream(graph, before, after, sourceKey, options = {}) {
  const workdays = workdaysOf(options);
  const down = graph.downstream(sourceKey);
  const keys = [sourceKey, ...down.keys()];
  const affected = [];
  for (const key of keys) {
    const b = before.get(key);
    const a = after.get(key);
    if (!a || !b || a.state === 'done') continue;
    const delayDays = workdaysBetween(b.finish, a.finish, workdays);
    const worse = STATE_ORDER[a.state] < STATE_ORDER[b.state];
    if (delayDays <= 0 && !worse) continue;
    const node = graph.get(key);
    affected.push({
      key,
      isSource: key === sourceKey,
      distance: key === sourceKey ? 0 : down.get(key),
      summary: node.summary,
      projectKey: node.project?.key,
      projectName: node.project?.name,
      team: node.team?.name || null,
      assignee: node.assignee || null,
      beforeFinish: b.finish,
      afterFinish: a.finish,
      delayDays,
      beforeState: b.state,
      afterState: a.state,
      becameLate: a.state === 'late' && b.state !== 'late',
      needBy: a.needBy,
      needBySource: a.needBySource,
      slack: a.slack,
      // Its own promise: late can mean "past its due date" even when the
      // work that waits on it could still absorb the delay.
      dueDate: node.dueDate || null,
      pastDue: Boolean(a.pushedPastDue),
      chain: criticalChain(after, key),
    });
  }
  affected.sort((x, y) =>
    (STATE_ORDER[x.afterState] - STATE_ORDER[y.afterState]) ||
    (y.delayDays - x.delayDays) ||
    (x.distance - y.distance) ||
    x.key.localeCompare(y.key));
  return affected;
}

/** The opposite of diffDownstream: issues that got earlier or safer. */
export function diffImprovements(graph, before, after, sourceKey, options = {}) {
  const workdays = workdaysOf(options);
  const down = graph.downstream(sourceKey);
  const out = [];
  for (const key of down.keys()) {
    const b = before.get(key);
    const a = after.get(key);
    if (!a || !b || a.state === 'done') continue;
    const gainDays = workdaysBetween(a.finish, b.finish, workdays);
    const better = STATE_ORDER[a.state] > STATE_ORDER[b.state];
    if (gainDays <= 0 && !better) continue;
    const node = graph.get(key);
    out.push({
      key, distance: down.get(key), summary: node.summary, projectKey: node.project?.key, projectName: node.project?.name,
      assignee: node.assignee || null, beforeFinish: b.finish, afterFinish: a.finish, gainDays,
      beforeState: b.state, afterState: a.state, backOnTrack: b.state === 'late' && a.state !== 'late', needBy: a.needBy, slack: a.slack,
    });
  }
  return out.sort((x, y) => y.gainDays - x.gainDays || x.key.localeCompare(y.key));
}

/** Releases whose last issue now lands after the release date. */
export function releasesAtRisk(graph, before, after, keys) {
  const versions = new Map();
  for (const key of keys) {
    const node = graph.get(key);
    for (const v of node.fixVersions || []) {
      if (v.released || !v.releaseDate) continue;
      const id = v.id || `${node.project?.key}:${v.name}`;
      if (!versions.has(id)) versions.set(id, { id, name: v.name, releaseDate: v.releaseDate, projectKey: node.project?.key, keys: [] });
      versions.get(id).keys.push(key);
    }
  }
  const out = [];
  for (const v of versions.values()) {
    const latest = (fc) => v.keys.map((k) => fc.get(k)?.finish).filter(Boolean).sort().pop();
    const beforeLatest = latest(before);
    const afterLatest = latest(after);
    const nowLate = afterLatest && afterLatest > v.releaseDate;
    const wasLate = beforeLatest && beforeLatest > v.releaseDate;
    if (nowLate) out.push({ ...v, beforeLatest, afterLatest, newlyLate: !wasLate });
  }
  return out.sort((a, b) => a.releaseDate.localeCompare(b.releaseDate));
}

/**
 * What happens downstream if `key` slips by `shiftDays` working days
 * (or moves to `newDate`). Pure: give it a graph, get an answer.
 */
export function simulateSlip(graph, key, change, options = {}) {
  if (!graph.get(key)) throw new Error(`Issue ${key} is not in the dependency graph.`);
  const before = options.baseline || computeForecast(graph, options);
  const override = change.newDate ? { commitment: change.newDate } : { shiftDays: change.shiftDays || 0 };
  const after = computeForecast(graph, { ...options, overrides: { ...(options.overrides || {}), [key]: override } });
  const affected = diffDownstream(graph, before, after, key, options);
  const downstreamKeys = affected.map((a) => a.key);
  const releases = releasesAtRisk(graph, before, after, downstreamKeys);
  return { key, change, before, after, affected, releases, summary: summarizeImpact(graph, key, change, affected, releases) };
}

export function groupBy(items, fn) {
  const map = new Map();
  for (const item of items) {
    const k = fn(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

/** One plain-English paragraph a person or an agent can repeat as is. */
export function summarizeImpact(graph, key, change, affected, releases) {
  const others = affected.filter((a) => !a.isSource);
  const days = Math.round(Number(change.shiftDays) || 0);
  const how = change.newDate ? `moves to ${change.newDate}`
    : days < 0 ? `moves ${-days} working day${days === -1 ? '' : 's'} earlier`
      : `slips ${days} working day${days === 1 ? '' : 's'}`;
  if (!others.length) {
    return `If ${key} ${how}, nothing downstream moves. Everything waiting on it still has room.`;
  }
  const late = others.filter((a) => a.afterState === 'late');
  const projects = [...new Set(others.map((a) => a.projectName || a.projectKey))];
  let text = `If ${key} ${how}, ${others.length} downstream issue${others.length === 1 ? '' : 's'} move${others.length === 1 ? 's' : ''}`;
  text += ` across ${projects.length} project${projects.length === 1 ? '' : 's'} (${projects.join(', ')}).`;
  if (late.length) text += ` ${late.length} would be late: ${late.slice(0, 5).map((a) => a.key).join(', ')}${late.length > 5 ? ' and more' : ''}.`;
  if (releases.length) text += ` Release${releases.length === 1 ? '' : 's'} at risk: ${releases.map((r) => `${r.name} (${r.projectKey}, due ${r.releaseDate})`).join(', ')}.`;
  return text;
}
