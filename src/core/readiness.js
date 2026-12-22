// Release readiness: a go/no-go read of one fix version.
// "18 of 20 done" says how much is finished, not whether the release is
// safe. Each check here answers one question a release manager asks in the
// go/no-go meeting, names the issues behind the answer, and says whether a
// failure should stop the release (a gate) or only be discussed.

import { addWorkdays, makeCalendar, maxDay, toDay, todayUtc, workdaysBetween } from './dates.js';
import { criticalChain, isDone } from './forecast.js';
import { rescuePlan } from './rescue.js';

export const DEFAULT_READINESS_SETTINGS = {
  staleDays: 5,
  freezeDays: 5,
  blockingPriorities: ['Highest', 'Blocker', 'Critical', 'P0', 'P1'],
  warningPriorities: ['High', 'Major', 'P2'],
  codeIssueTypes: ['Story', 'Bug', 'Task'],
  disabledChecks: [],
};

const BUG_TYPES = /bug|defect|incident|problem/i;

function item(node, extra = {}) {
  return {
    key: node.key,
    summary: node.summary,
    projectKey: node.project?.key,
    status: node.status?.name,
    assignee: node.assignee?.displayName || null,
    ...extra,
  };
}

/**
 * @param {object} input
 *  version       { id, name, releaseDate, startDate, released, projectKey }
 *  graph         DependencyGraph holding the version's issues and their blockers
 *  forecast      Map from computeForecast
 *  versionKeys   keys of the issues in the version
 *  openPrKeys    Set of keys that have open pull requests, or null if unknown
 *  devArtifacts  Map key -> { pullRequests, total } from Teamwork Graph, or null
 *  addedAt       Map key -> day the issue was added to the version, or null
 */
export function evaluateRelease(input, options = {}) {
  const settings = { ...DEFAULT_READINESS_SETTINGS, ...(options.readiness || {}) };
  const workdays = makeCalendar(options.settings || {});
  const today = toDay(options.today) || todayUtc();
  const { version, graph, forecast } = input;
  const versionKeySet = new Set(input.versionKeys);
  const issues = input.versionKeys.map((k) => graph.get(k)).filter(Boolean);
  const open = issues.filter((n) => !isDone(n));
  const done = issues.filter(isDone);
  const releaseDate = toDay(version.releaseDate);
  const checks = [];
  const add = (check) => {
    if (settings.disabledChecks.includes(check.id)) return;
    checks.push({ items: [], gate: false, ...check });
  };

  // 1. Will everything be finished in time, given what it waits on?
  if (releaseDate) {
    const late = open
      .map((n) => ({ node: n, fc: forecast.get(n.key) }))
      .filter(({ fc }) => fc && fc.finish > releaseDate)
      .map(({ node, fc }) => item(node, {
        finish: fc.finish,
        daysLate: workdaysBetween(releaseDate, fc.finish, workdays),
        chain: criticalChain(forecast, node.key),
        reason: fc.drivenBy
          ? `Waits on ${fc.drivenBy}, so it can't finish before ${fc.finish}.`
          : `Its own date (${fc.finish}) is after the release.`,
      }))
      .sort((a, b) => b.daysLate - a.daysLate);
    add({
      id: 'forecast',
      title: 'Everything lands before the release date',
      gate: true,
      status: late.length ? 'fail' : 'pass',
      summary: late.length
        ? `${late.length} issue${late.length === 1 ? '' : 's'} will land after ${releaseDate}, up to ${late[0].daysLate} working day${late[0].daysLate === 1 ? '' : 's'} late.`
        : open.length === 1 ? `The 1 open issue is forecast to land by ${releaseDate}.` : open.length ? `All ${open.length} open issues are forecast to land by ${releaseDate}.` : 'Nothing left open.',
      items: late,
    });
  }

  // 2. What does this release wait on that it does not control?
  const external = [];
  for (const n of open) {
    for (const b of graph.blockers.get(n.key) || []) {
      if (versionKeySet.has(b)) continue;
      // An epic's own stories are its breakdown, not something it waits on.
      if (graph.edgeKind(b, n.key) === 'rollup') continue;
      const blocker = graph.get(b);
      if (!blocker || isDone(blocker)) continue;
      const fc = forecast.get(b);
      external.push(item(n, {
        blockerKey: b,
        blockerSummary: blocker.summary,
        blockerProject: blocker.project?.key,
        blockerTeam: blocker.team?.name || null,
        blockerFinish: fc?.finish || null,
        blockerUnplanned: Boolean(fc?.unplanned),
        blockerFlagged: Boolean(blocker.flagged),
        reason: `Waiting on ${b} (${blocker.project?.name || blocker.project?.key})${blocker.flagged ? ', which is flagged as blocked' : ''}${fc?.unplanned ? ', which has no date' : fc?.finish ? `, forecast ${fc.finish}` : ''}.`,
      }));
    }
  }
  const externalProjects = [...new Set(external.map((e) => e.blockerProject))];
  add({
    id: 'external',
    title: 'Dependencies outside this release are on track',
    status: external.some((e) => releaseDate && e.blockerFinish && e.blockerFinish > releaseDate) ? 'fail'
      : external.length ? 'warn' : 'pass',
    summary: external.length
      ? `${external.length} open dependenc${external.length === 1 ? 'y' : 'ies'} outside this release, owned by ${externalProjects.join(', ')}.${external.some((e) => e.blockerFlagged) ? ` ${new Set(external.filter((e) => e.blockerFlagged).map((e) => e.blockerKey)).size} of the blockers ${new Set(external.filter((e) => e.blockerFlagged).map((e) => e.blockerKey)).size === 1 ? 'is' : 'are'} flagged as blocked.` : ''}`
      : 'This release does not wait on anything outside it.',
    items: external,
  });

  // 3. Unplanned blockers make every forecast a guess.
  const unplannedBlockers = new Map();
  for (const n of open) {
    for (const up of graph.upstream(n.key).keys()) {
      const fc = forecast.get(up);
      if (fc?.unplanned && !unplannedBlockers.has(up)) unplannedBlockers.set(up, item(graph.get(up), { blocks: n.key, reason: 'No due date and no sprint, so nobody has committed to a date.' }));
    }
  }
  add({
    id: 'unplanned',
    title: 'Every blocker has a date',
    status: unplannedBlockers.size ? 'warn' : 'pass',
    summary: unplannedBlockers.size
      ? `${unplannedBlockers.size} blocker${unplannedBlockers.size === 1 ? ' has' : 's have'} no due date or sprint. Ripple assumes they start today.`
      : 'Every blocker has a due date or sits in a sprint.',
    items: [...unplannedBlockers.values()],
  });

  // 4. Work marked done whose code is not merged.
  if (input.openPrKeys) {
    const unmerged = done.filter((n) => input.openPrKeys.has(n.key)).map((n) => item(n, { reason: 'Marked done, but a pull request is still open.' }));
    add({
      id: 'unmerged',
      title: 'Done means merged',
      gate: true,
      status: unmerged.length ? 'fail' : 'pass',
      summary: unmerged.length ? `${unmerged.length} done issue${unmerged.length === 1 ? ' has' : 's have'} an open pull request.` : 'No done issue has an open pull request.',
      items: unmerged,
    });
  } else {
    add({ id: 'unmerged', title: 'Done means merged', gate: true, status: 'skipped', summary: 'No development tool is connected to this project, so pull requests could not be checked.' });
  }

  // 5. Done work with no code trail at all (from Teamwork Graph).
  if (input.devArtifacts && input.devArtifacts.size) {
    const types = settings.codeIssueTypes.map((t) => t.toLowerCase());
    const noTrail = done
      .filter((n) => types.includes((n.type?.name || '').toLowerCase()))
      .filter((n) => input.devArtifacts.has(n.key) && input.devArtifacts.get(n.key).total === 0)
      .map((n) => item(n, { reason: 'Done, with no linked pull request, commit or branch.' }));
    add({
      id: 'codeTrail',
      title: 'Shipped work has a code trail',
      status: noTrail.length ? 'warn' : 'pass',
      summary: noTrail.length ? `${noTrail.length} done issue${noTrail.length === 1 ? ' has' : 's have'} no linked code. Check they really ship in this release.` : 'Every done issue links to code.',
      items: noTrail,
    });
  }

  // 6. Serious bugs still open.
  const bugs = open.filter((n) => BUG_TYPES.test(n.type?.name || ''));
  const blockingBugs = bugs.filter((n) => settings.blockingPriorities.includes(n.priority?.name));
  const warningBugs = bugs.filter((n) => settings.warningPriorities.includes(n.priority?.name));
  add({
    id: 'bugs',
    title: 'No serious bugs open',
    gate: true,
    status: blockingBugs.length ? 'fail' : warningBugs.length ? 'warn' : 'pass',
    summary: blockingBugs.length || warningBugs.length
      ? [
        blockingBugs.length ? `${blockingBugs.length} ${blockingBugs.length === 1 ? 'bug' : 'bugs'} at ${[...new Set(blockingBugs.map((b) => b.priority?.name))].join('/')} priority` : null,
        warningBugs.length ? `${warningBugs.length} high-priority ${warningBugs.length === 1 ? 'bug' : 'bugs'}` : null,
      ].filter(Boolean).join(' and ') + ` still open.`
      : 'No high-priority bugs are open.',
    items: [...blockingBugs, ...warningBugs].map((n) => item(n, { priority: n.priority?.name, reason: `${n.priority?.name} priority bug, ${n.status?.name}.` })),
  });

  // 7. Scope added late.
  if (input.addedAt) {
    const freeze = version.startDate ? toDay(version.startDate) : releaseDate ? addWorkdays(releaseDate, -settings.freezeDays, workdays) : null;
    const late = freeze
      ? issues.filter((n) => input.addedAt.get(n.key) && input.addedAt.get(n.key) > freeze)
        .map((n) => item(n, { addedAt: input.addedAt.get(n.key), reason: `Added on ${input.addedAt.get(n.key)}, after ${version.startDate ? 'the release started' : 'the scope freeze'} (${freeze}).` }))
      : [];
    add({
      id: 'scope',
      title: 'Scope is stable',
      status: late.length ? 'warn' : 'pass',
      summary: late.length ? `${late.length} issue${late.length === 1 ? ' was' : 's were'} added after ${freeze}.` : freeze ? `Nothing added after ${freeze}.` : 'No start date to compare against.',
      items: late,
    });
  }

  // 8. Open work with nobody on it.
  const unassigned = open.filter((n) => !n.assignee).map((n) => item(n, { reason: 'Open, with no assignee.' }));
  add({
    id: 'owners',
    title: 'Every open issue has an owner',
    status: unassigned.length ? 'warn' : 'pass',
    summary: unassigned.length ? `${unassigned.length} open issue${unassigned.length === 1 ? ' has' : 's have'} no assignee.` : 'Every open issue has an assignee.',
    items: unassigned,
  });

  // 9. In progress, but nothing has happened for a while.
  const staleCutoff = addWorkdays(today, -settings.staleDays, workdays);
  const stale = open
    .filter((n) => n.status?.category === 'indeterminate' && toDay(n.updated) && toDay(n.updated) < staleCutoff)
    .map((n) => item(n, { updated: toDay(n.updated), reason: `In progress, but not updated since ${toDay(n.updated)}.` }));
  add({
    id: 'stale',
    title: 'Work in progress is moving',
    status: stale.length ? 'warn' : 'pass',
    summary: stale.length ? `${stale.length} issue${stale.length === 1 ? ' has' : 's have'} not moved in ${settings.staleDays} working days.` : 'Everything in progress was updated recently.',
    items: stale,
  });

  // 10. Loops can never be scheduled.
  // A loop only blocks scheduling while at least two of its issues are open: one
  // done issue in it (a double-linked pair, say) breaks the wait.
  const liveLoop = new Set(graph.order().cycles.filter((c) => c.filter((k) => graph.get(k) && !isDone(graph.get(k))).length >= 2).flat());
  const loops = open.filter((n) => liveLoop.has(n.key)).map((n) => item(n, { reason: 'Part of a dependency loop: it waits on something that waits on it.' }));
  if (loops.length) {
    add({ id: 'loops', title: 'No dependency loops', status: 'fail', gate: true, summary: `${loops.length} issue${loops.length === 1 ? ' is' : 's are'} in a dependency loop.`, items: loops });
  }

  // 11. The date itself.
  if (!releaseDate) {
    add({ id: 'date', title: 'The release has a date', status: 'warn', summary: 'No release date is set, so timing cannot be checked.' });
  } else if (!version.released && releaseDate < today) {
    add({ id: 'date', title: 'The release date has not passed', status: 'fail', gate: true, summary: `The release date (${releaseDate}) has passed and the version is not released.` });
  }

  const forecastFinish = maxDay(open.map((n) => forecast.get(n.key)?.finish));
  const failing = checks.filter((c) => c.status === 'fail');
  const warning = checks.filter((c) => c.status === 'warn');
  const verdict = failing.some((c) => c.gate) ? 'notReady' : failing.length || warning.length ? 'atRisk' : 'ready';
  const counted = checks.filter((c) => c.status !== 'skipped');
  const rescue = rescuePlan({ version, graph, forecast, versionKeys: input.versionKeys }, { settings: options.settings, today, overrides: options.overrides });
  return {
    rescue,
    version: { ...version, releaseDate },
    verdict,
    headline: headline(verdict, failing, warning, version),
    checks,
    passed: counted.filter((c) => c.status === 'pass').length,
    counted: counted.length,
    stats: {
      total: issues.length,
      done: done.length,
      open: open.length,
      percentDone: issues.length ? Math.round((done.length / issues.length) * 100) : 0,
      forecastFinish: forecastFinish || null,
      releaseDate,
      slack: forecastFinish && releaseDate ? workdaysBetween(forecastFinish, releaseDate, workdays) : null,
      externalProjects,
    },
  };
}

function headline(verdict, failing, warning, version) {
  if (verdict === 'ready') return `${version.name} is ready to ship.`;
  if (verdict === 'notReady') return `${version.name} is not ready: ${failing.filter((c) => c.gate).map((c) => c.summary.replace(/\.$/, '')).join('; ')}.`;
  const first = [...failing, ...warning][0];
  return `${version.name} can ship, with ${failing.length + warning.length} risk${failing.length + warning.length === 1 ? '' : 's'} to discuss${first ? `. First: ${first.summary.replace(/\.$/, '')}` : ''}.`;
}

/** Combine the same-named release across projects into one train. */
export function evaluateTrain(name, reports) {
  const order = { notReady: 0, atRisk: 1, ready: 2 };
  const verdict = reports.reduce((w, r) => (order[r.verdict] < order[w] ? r.verdict : w), 'ready');
  const dates = reports.map((r) => r.version.releaseDate).filter(Boolean).sort();
  const misaligned = dates.length > 1 && dates[0] !== dates[dates.length - 1];
  return {
    name,
    verdict,
    projects: reports.map((r) => r.version.projectKey),
    earliest: dates[0] || null,
    latest: dates[dates.length - 1] || null,
    misaligned,
    stats: {
      total: reports.reduce((s, r) => s + r.stats.total, 0),
      done: reports.reduce((s, r) => s + r.stats.done, 0),
      forecastFinish: maxDay(reports.map((r) => r.stats.forecastFinish)),
    },
    reports,
  };
}
