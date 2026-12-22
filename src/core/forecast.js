// Forecasting. For every open issue Ripple works out:
//   finish  - the earliest day it can realistically be done, given its own
//             date and every blocker upstream of it (forward pass);
//   needBy  - the latest day it can be done without making something late,
//             from its own due date, its release, and every dependent
//             downstream of it (backward pass);
//   slack   - working days between the two. Negative slack means late.
// This is the critical path method, run on Jira's own links and dates, with
// every number traceable to a field a person can see and change.

import { addWorkdays, deadlineDay, makeCalendar, maxDay, minDay, toDay, todayUtc, workdaysBetween, DEFAULT_WORKDAYS } from './dates.js';

export const DEFAULT_FORECAST_SETTINGS = {
  workdays: DEFAULT_WORKDAYS,
  defaultEstimateDays: 2,
  tightThresholdDays: 1,
};

export function isDone(node) {
  return node?.status?.category === 'done';
}

function openSprintEnd(node) {
  const sprint = node.sprint;
  if (!sprint || sprint.state === 'closed') return null;
  return toDay(sprint.endDate);
}

function earliestRelease(node) {
  let best = null;
  for (const v of node.fixVersions || []) {
    if (v.released || !v.releaseDate) continue;
    if (!best || v.releaseDate < best.releaseDate) best = v;
  }
  return best;
}

/** Working days of work left on an issue. */
export function remainingDays(node, settings = DEFAULT_FORECAST_SETTINGS) {
  if (isDone(node)) return 0;
  if (Number.isFinite(node.remainingDays) && node.remainingDays >= 0) return Math.max(1, Math.ceil(node.remainingDays));
  const total = Number.isFinite(node.estimateDays) && node.estimateDays > 0 ? node.estimateDays : settings.defaultEstimateDays;
  const left = node.status?.category === 'indeterminate' ? total / 2 : total;
  return Math.max(1, Math.ceil(left));
}

/**
 * Run both passes over the graph.
 * overrides: { [key]: { commitment?: 'YYYY-MM-DD', shiftDays?: number } } for what-if questions.
 */
export function computeForecast(graph, options = {}) {
  const settings = { ...DEFAULT_FORECAST_SETTINGS, ...(options.settings || {}) };
  const workdays = makeCalendar(settings);
  const today = toDay(options.today) || todayUtc();
  const overrides = options.overrides || {};
  const { keys, inCycle, componentOf } = graph.order();
  const result = new Map();

  // Forward pass: earliest finish.
  for (const key of keys) {
    const node = graph.get(key);
    // A parent (epic) with open children is a container: its work is theirs.
    // (Children in a loop with it can't set its date, so they don't count.)
    const container = !isDone(node) && [...(graph.blockers.get(key) || [])].some((b) => graph.edgeKind(b, key) === 'rollup' && graph.get(b) && !isDone(graph.get(b)) && componentOf.get(b) !== componentOf.get(key));
    const remaining = container ? 0 : remainingDays(node, settings);
    const entry = {
      key,
      remaining,
      inCycle: inCycle.has(key),
      unplanned: false,
      overdue: false,
      lowConfidence: false,
      drivenBy: null,
      pushedDays: 0,
    };
    if (isDone(node)) {
      entry.state = 'done';
      entry.commitment = null;
      entry.commitmentSource = 'done';
      entry.finish = toDay(node.resolutionDate) || toDay(node.updated) || today;
      result.set(key, entry);
      continue;
    }
    const override = overrides[key] || {};
    let commitment = override.commitment || toDay(node.dueDate);
    let commitmentSource = override.commitment ? 'whatIf' : node.dueDate ? 'due' : null;
    if (!commitment) {
      commitment = openSprintEnd(node);
      if (commitment) commitmentSource = 'sprint';
    }
    let ownFinish;
    if (commitment) {
      const promised = commitment;
      commitment = deadlineDay(commitment, workdays);
      if (override.shiftDays) commitment = addWorkdays(commitment, override.shiftDays, workdays);
      // Overdue means the promised day itself has gone by.
      entry.overdue = (override.shiftDays ? commitment : promised) < today;
      ownFinish = maxDay(commitment, addWorkdays(today, 0, workdays));
    } else if (container) {
      // No date of its own: it finishes when its children do (the rollup edges below).
      commitmentSource = 'children';
      ownFinish = addWorkdays(today, override.shiftDays || 0, workdays);
    } else {
      entry.unplanned = true;
      entry.lowConfidence = true;
      commitmentSource = 'estimate';
      ownFinish = addWorkdays(today, remaining + (override.shiftDays || 0), workdays);
    }
    // A planned start date in the future: the work can't finish before start + effort.
    const start = toDay(node.startDate);
    if (start && start > today && node.status?.category === 'new' && !container) {
      const fromStart = addWorkdays(addWorkdays(start, 0, workdays), remaining - 1, workdays);
      if (fromStart > ownFinish) {
        ownFinish = fromStart;
        entry.startConstrained = true;
      }
    }
    entry.commitment = commitment || null;
    entry.commitmentSource = commitmentSource;
    entry.ownFinish = ownFinish;

    let finish = ownFinish;
    for (const blockerKey of graph.blockers.get(key) || []) {
      if (componentOf.get(blockerKey) === componentOf.get(key)) continue; // loop: cannot schedule
      const upstream = result.get(blockerKey);
      if (!upstream || upstream.state === 'done') continue;
      if (upstream.lowConfidence) entry.lowConfidence = true;
      // A parent waits for its child with no extra work; anything else waits, then works.
      const lag = graph.edgeKind(blockerKey, key) === 'rollup' ? 0 : remaining;
      const candidate = addWorkdays(upstream.finish, lag, workdays);
      if (candidate > finish) {
        finish = candidate;
        entry.drivenBy = blockerKey;
      }
    }
    entry.finish = finish;
    entry.pushedDays = Math.max(0, workdaysBetween(ownFinish, finish, workdays));
    result.set(key, entry);
  }

  // Backward pass: latest allowed finish.
  for (const key of [...keys].reverse()) {
    const node = graph.get(key);
    const entry = result.get(key);
    if (entry.state === 'done') continue;
    const release = earliestRelease(node);
    // What other work and releases need from this issue. The issue's own due
    // date is its commitment, not a need, so it is checked separately below.
    let need = null;
    let needSource = null;
    if (release) {
      need = deadlineDay(release.releaseDate, workdays);
      needSource = { kind: 'release', version: release.name, versionId: release.id };
    }
    for (const depKey of graph.dependents.get(key) || []) {
      if (componentOf.get(depKey) === componentOf.get(key)) continue;
      const dep = result.get(depKey);
      if (!dep || dep.state === 'done' || !dep.latestFinish) continue;
      const lag = graph.edgeKind(key, depKey) === 'rollup' ? 0 : dep.remaining;
      const latest = addWorkdays(dep.latestFinish, -lag, workdays);
      if (!need || latest < need) {
        need = latest;
        needSource = { kind: 'downstream', key: depKey };
      }
    }
    const due = deadlineDay(node.dueDate, workdays);
    // The latest day this issue can finish without breaking anything,
    // including its own promise. Dependents plan against this.
    entry.latestFinish = minDay(need, due);
    entry.needBy = need || due;
    entry.needBySource = need ? needSource : due ? { kind: 'due' } : null;
    entry.pushedPastDue = Boolean(due && entry.finish > due);
    if (!entry.needBy) {
      entry.slack = null;
      entry.state = entry.overdue ? 'late' : 'noDeadline';
      continue;
    }
    entry.slack = workdaysBetween(entry.finish, entry.needBy, workdays);
    if (entry.overdue || entry.pushedPastDue || entry.slack < 0) entry.state = 'late';
    else if (need && entry.slack <= settings.tightThresholdDays) entry.state = 'tight';
    else entry.state = 'onTrack';
  }
  return result;
}

/** The chain of blockers that sets an issue's finish date, nearest first. */
export function criticalChain(forecast, key, limit = 10) {
  const chain = [];
  const seen = new Set([key]);
  let current = forecast.get(key)?.drivenBy;
  while (current && !seen.has(current) && chain.length < limit) {
    chain.push(current);
    seen.add(current);
    current = forecast.get(current)?.drivenBy;
  }
  return chain;
}

export const STATE_ORDER = { late: 0, tight: 1, noDeadline: 2, onTrack: 3, done: 4 };

export function worseState(a, b) {
  return STATE_ORDER[a] <= STATE_ORDER[b] ? a : b;
}
