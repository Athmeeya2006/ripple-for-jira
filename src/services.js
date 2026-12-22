// Services: each function answers one question end to end (load from Jira,
// run the engine, shape the answer). Resolvers, Rovo actions, triggers and
// tests all call these, with their own Jira client and store.

import { DependencyGraph, classifyLinkType } from './core/graph.js';
import { computeForecast, criticalChain, isDone } from './core/forecast.js';
import { diffDownstream, diffImprovements, simulateSlip } from './core/impact.js';
import { evaluateRelease, evaluateTrain } from './core/readiness.js';
import { describeRescueOption, issueRescue } from './core/rescue.js';
import { buildRadar, briefIssue } from './core/radar.js';
import { alertKey, missedDate, buildHeadsUpComment, buildNewBlockerComment, buildRecoveryComment, buildSlipComment } from './core/notify.js';
import { addWorkdays, makeCalendar, toDay, todayUtc, workdaysBetween } from './core/dates.js';
import { JiraError, assertIssueKey, assertProjectKey, mapLimit } from './jira/client.js';
import { loadIssueGraph, loadNeighbourhood, loadProjectGraph, loadReleaseTrains, loadUpcomingVersions, loadVersionContext, loadFieldMap } from './jira/loaders.js';
import { fetchDevArtifacts } from './twg/devArtifacts.js';
import { describeGoal, fetchGoals, goalsAtRisk } from './twg/goals.js';
import { listDecisions, logActivity, markAlerted, recordDecision, wasAlerted } from './storage/store.js';

const forecastOptions = (settings, today) => ({ settings, today });

// Time a screen or Rovo answer may spend widening its search before it answers
// with what it has (Forge allows about 25 seconds), and the same for events
// (about 55 seconds).
export const SCREEN_BUDGET_MS = 15000;
export const EVENT_BUDGET_MS = 40000;
// Rovo gives up on an action sooner than a screen does, so answers there
// stop widening earlier and leave time for the Teamwork Graph.
export const ACTION_BUDGET_MS = 10000;
// After the Jira reads, Teamwork Graph lookups get what is left of this,
// and are skipped when less than TWG_MIN_MS remains.
export const SCREEN_HARD_STOP_MS = 20000;
export const TWG_MIN_MS = 3000;
const screenDeadline = () => Date.now() + SCREEN_BUDGET_MS;
const eventDeadline = () => Date.now() + EVENT_BUDGET_MS;

/** What withTimeout gives when the time ran out (so callers can tell "slow" from "none"). */
export const TIMED_OUT = Symbol('timed out');

/** Resolve to `fallback` if `promise` takes longer than `ms`. */
export function withTimeout(promise, ms, fallback = null) {
  if (!(ms > 0)) return Promise.resolve(fallback);
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/**
 * Goals (Teamwork Graph) linked to some issues or to the epics they sit in.
 * Null when the graph can't be reached, so callers simply leave goals out.
 */
async function goalsFor({ requestGraph, cloudId, graph, forecast, keys, releaseDate = null }) {
  if (!requestGraph || !cloudId) return null;
  const pick = new Map();
  for (const k of keys) {
    const n = graph.get(k);
    if (!n) continue;
    pick.set(n.key, n);
    const parent = n.parentKey && graph.get(n.parentKey);
    if (parent) pick.set(parent.key, parent);
  }
  try {
    const found = await fetchGoals(requestGraph, cloudId, [...pick.values()]);
    return goalsAtRisk(found, graph, forecast, { releaseDate });
  } catch {
    return null;
  }
}

async function siteUrlOf(client) {
  try {
    return (await client.serverInfo())?.baseUrl || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- issue view

export async function getIssueView({ client, settings, today = todayUtc(), issueKey }) {
  const { graph, truncated } = await loadIssueGraph(client, issueKey, { settings, deadline: screenDeadline() });
  const key = assertIssueKey(issueKey);
  // Keep the payload focused on what touches this issue.
  const keep = new Set([key, ...graph.upstream(key).keys(), ...graph.downstream(key).keys()]);
  const nodes = [...graph.nodes.values()].filter((n) => keep.has(n.key));
  return { focus: key, today, truncated, nodes, settings: pickForecastSettings(settings), siteUrl: await siteUrlOf(client) };
}

export function pickForecastSettings(settings) {
  return {
    workdays: settings.workdays,
    holidays: settings.holidays || [],
    hierarchy: settings.hierarchy !== false,
    defaultEstimateDays: settings.defaultEstimateDays,
    tightThresholdDays: settings.tightThresholdDays,
    linkTypeOverrides: settings.linkTypeOverrides,
  };
}

/** Text answers for Rovo and MCP: "what is this waiting on?" */
export async function describeDependencies({ client, settings, today = todayUtc(), issueKey, clock = Date.now }) {
  const { graph, truncated } = await loadIssueGraph(client, issueKey, { settings, deadline: clock() + ACTION_BUDGET_MS, clock });
  const key = assertIssueKey(issueKey);
  const node = graph.get(key);
  if (!node) return { found: false, summary: `I can't see ${key}. It may not exist, or you may not have permission to view it.` };
  const fc = computeForecast(graph, forecastOptions(settings, today));
  const describe = (k) => {
    const n = graph.get(k);
    const f = fc.get(k);
    return { key: k, summary: n.summary, project: n.project?.name, status: n.status?.name, assignee: n.assignee?.displayName || null, state: f.state, finish: f.finish, needBy: f.needBy || null, slack: f.slack ?? null, unplanned: f.unplanned };
  };
  const me = describe(key);
  const blockers = [...graph.blockers.get(key)].map(describe);
  const dependents = [...graph.dependents.get(key)].map(describe);
  const chain = criticalChain(fc, key);
  const downstreamCount = graph.downstream(key).size;
  const recovery = issueRescue(graph, fc, key, forecastOptions(settings, today));
  let summary = `${key} "${node.summary}" is ${stateWords(me.state)}`;
  summary += me.finish ? `, forecast to finish ${me.finish}` : '';
  summary += me.needBy ? ` and needed by ${me.needBy}.` : '.';
  if (chain.length) summary += ` Its date is set by ${chain.join(' ← ')}.`;
  else if (blockers.length) summary += ` It waits on ${blockers.map((b) => b.key).join(', ')}, none of which is pushing it.`;
  else summary += ' Nothing blocks it.';
  if (downstreamCount) summary += ` ${downstreamCount} issue${downstreamCount === 1 ? '' : 's'} downstream depend${downstreamCount === 1 ? 's' : ''} on it.`;
  if (recovery?.possible) {
    summary += recovery.rootIsSelf
      ? ` To be on time it needs to finish by ${recovery.target}, ${recovery.gainDays} working day${recovery.gainDays === 1 ? '' : 's'} sooner.`
      : ` To be on time, ${recovery.root} needs to finish by ${recovery.target}, ${recovery.gainDays} working day${recovery.gainDays === 1 ? '' : 's'} sooner than forecast.`;
  } else if (recovery && !recovery.possible) {
    summary += ` Even if ${recovery.root} finished today, it would still be late; its own date or effort needs to change.`;
  }
  return { found: true, issue: me, blockers, dependents, criticalChain: chain, downstreamCount, recovery, truncated, summary };
}

export function stateWords(state) {
  return { late: 'late', tight: 'on track with almost no buffer', onTrack: 'on track', noDeadline: 'not tied to any deadline', done: 'done' }[state] || state;
}

/** "What happens if X slips N days?" */
export async function whatIf({ client, settings, today = todayUtc(), issueKey, shiftDays, newDate, requestGraph, cloudId, clock = Date.now }) {
  const start = clock();
  const key = assertIssueKey(issueKey);
  const date = newDate ? toDay(newDate) : null;
  if (newDate && !date) return { found: false, summary: `"${newDate}" is not a date. Use YYYY-MM-DD, or give a number of working days.` };
  // A Rovo action: answer inside Rovo's shorter time limit.
  const { graph } = await loadIssueGraph(client, key, { settings, deadline: start + ACTION_BUDGET_MS, clock });
  if (!graph.get(key)) return { found: false, summary: `I can't see ${key}. It may not exist, or you may not have permission to view it.` };
  const change = date ? { newDate: date } : { shiftDays: Math.max(0, Math.min(60, Math.round(Number(shiftDays) || 5))) };
  const result = simulateSlip(graph, key, change, forecastOptions(settings, today));
  // Goals hit: linked to an issue that this slip makes late (or to its epic).
  const newlyLate = result.affected.filter((a) => a.afterState === 'late').map((a) => a.key);
  const goalTime = start + ACTION_BUDGET_MS + 4000 - clock();
  const found = newlyLate.length && goalTime >= TWG_MIN_MS ? await withTimeout(goalsFor({ requestGraph, cloudId, graph, forecast: result.after, keys: newlyLate }), goalTime, null) : null;
  const goals = found ? found.filter((g) => g.atRisk) : null;
  return {
    found: true,
    issueKey: key,
    change,
    summary: goals?.length ? `${result.summary} Company goals at risk: ${goals.map((g) => g.name).join(', ')}.` : result.summary,
    goalsAtRisk: goals ? goals.map((g) => ({ name: g.name, url: g.url, lateIssues: g.lateKeys })) : undefined,
    affected: result.affected.filter((a) => !a.isSource).map((a) => ({
      key: a.key, summary: a.summary, project: a.projectName, assignee: a.assignee?.displayName || null,
      before: a.beforeFinish, after: a.afterFinish, delayDays: a.delayDays, nowLate: a.afterState === 'late', needBy: a.needBy,
    })),
    releasesAtRisk: result.releases.map((r) => ({ name: r.name, project: r.projectKey, releaseDate: r.releaseDate, forecast: r.afterLatest })),
  };
}

/**
 * Rovo "warn the teams": before a slip happens, tell the other teams whose
 * work it would make late. Runs as the person asking (their name on the
 * comments, their permissions), at most once a day per pair of issues, and at most
 * `alerts.maxCommentsPerSlip` comments.
 */
export async function warnAffectedTeams({ client, store, settings, today = todayUtc(), issueKey, shiftDays, newDate, note, sender, dryRun = false, clock = Date.now, trigger = 'rovo' }) {
  if (!settings.alerts.enabled) return { found: true, warned: [], skipped: [], failed: [], summary: 'A Jira admin has turned off comments from Ripple (Ripple settings > Slip alerts), so it can\'t post early warnings.' };
  // Rovo and the panel both stop a call at about 25 seconds: stop posting by 18.
  const stopAt = clock() + 18000;
  const key = assertIssueKey(issueKey);
  const { graph } = await loadIssueGraph(client, key, { settings, deadline: clock() + ACTION_BUDGET_MS, clock });
  const source = graph.get(key);
  if (!source) return { found: false, summary: `I can't see ${key}. It may not exist, or you may not have permission to view it.` };
  const date = newDate ? toDay(newDate) : null;
  if (newDate && !date) return { found: false, summary: `"${newDate}" is not a date. Use YYYY-MM-DD.` };
  const change = date ? { newDate: date } : { shiftDays: Math.max(1, Math.min(60, Math.round(Number(shiftDays) || 5))) };
  const how = change.newDate ? `finish on ${change.newDate}` : `slip ${change.shiftDays} working day${change.shiftDays === 1 ? '' : 's'}`;
  const result = simulateSlip(graph, key, change, forecastOptions(settings, today));
  const targets = result.affected.filter((a) => !a.isSource && a.afterState === 'late' && isOtherTeam(source, graph.get(a.key), settings));
  const quiet = result.affected.filter((a) => !a.isSource && !targets.includes(a)).map((a) => a.key);
  if (!targets.length) {
    return { found: true, issueKey: key, warned: [], summary: `If ${key} were to ${how}, no other team's work would go late, so there is nobody to warn.${quiet.length ? ` (${quiet.join(', ')} would move but still have room, or are in the same team.)` : ''}` };
  }
  const siteUrl = await siteUrlOf(client);
  const warned = [];
  const skipped = [];
  const failed = [];
  for (const a of targets) {
    if (warned.length >= settings.alerts.maxCommentsPerSlip) { skipped.push({ key: a.key, reason: 'limit' }); continue; }
    if (!dryRun && clock() > stopAt) { skipped.push({ key: a.key, reason: 'out of time, ask again to warn the rest' }); continue; }
    // One early warning per pair of issues per day, whatever slip is asked
    // about: trying 3, 4 and 5 days must not post three comments.
    const dedupe = `headsup:${a.key}:${key}:${toDay(today)}`;
    if (await wasAlerted(store, dedupe)) { skipped.push({ key: a.key, reason: 'already warned today' }); continue; }
    const noticeDays = noticeBefore(today, missedDate(a), settings);
    const target = graph.get(a.key);
    if (!dryRun) {
      try {
        await client.addComment(a.key, buildHeadsUpComment({ source: { key }, affected: { ...a, noticeDays }, how, sender, note, siteUrl, mentionAssignee: settings.alerts.mentionAssignee }));
      } catch (e) {
        failed.push({ key: a.key, status: e?.status || 0, reason: e?.status === 403 || e?.status === 401 ? 'You may not comment on this issue.' : 'Jira refused the comment.' });
        continue;
      }
      await store.set(dedupe, { at: new Date().toISOString(), sourceKey: key, by: sender?.accountId || null }, { ttl: { value: 2, unit: 'DAYS' } });
    }
    warned.push({ key: a.key, summary: a.summary, projectKey: target.project?.key, afterFinish: a.afterFinish, needBy: a.needBy, missedDate: missedDate(a), delayDays: a.delayDays, state: a.afterState, noticeDays });
  }
  if (!dryRun && (warned.length || failed.length)) {
    await logActivity(store, {
      kind: 'headsUp', trigger, sourceKey: key, sourceSummary: source.summary, sourceProject: source.project?.key,
      change: change.newDate ? { kind: 'due', from: source.dueDate || null, to: change.newDate } : { kind: 'shift', days: change.shiftDays },
      by: sender ? { accountId: sender.accountId || null, displayName: sender.displayName || null } : null,
      notified: warned, recovered: [], failed, releases: releasesHit(graph, targets),
    });
  }
  const teams = [...new Set(warned.map((w) => w.projectKey))];
  const lines = [];
  if (warned.length) lines.push(`${dryRun ? 'Would warn' : 'Warned'} ${warned.length} issue${warned.length === 1 ? '' : 's'} in ${teams.join(', ')} that would go late if ${key} were to ${how}: ${warned.map((w) => `${w.key} (would miss ${w.missedDate || 'no date'}${w.noticeDays ? `, ${w.noticeDays} working days of notice` : ''})`).join('; ')}.`);
  if (skipped.length) lines.push(`Skipped ${skipped.map((s) => `${s.key} (${s.reason})`).join(', ')}.`);
  if (failed.length) lines.push(`Couldn't comment on ${failed.map((f) => f.key).join(', ')}: ${failed[0].reason}`);
  return { found: true, issueKey: key, dryRun, warned, skipped, failed, releasesAtRisk: result.releases.map((r) => ({ name: r.name, project: r.projectKey, releaseDate: r.releaseDate, forecast: r.afterLatest })), summary: lines.join(' ') };
}

/**
 * Goals linked to some issues (or to the epics they sit in). The what-if
 * screens call this with the issues a slip would make late, to say which
 * company goals that slip puts at risk.
 */
export async function goalsForIssues({ client, requestGraph, cloudId, keys }) {
  if (!requestGraph || !cloudId) return { available: false, goals: [] };
  const wanted = [...new Set((keys || []).map(assertIssueKey))].slice(0, 30);
  if (!wanted.length) return { available: true, goals: [] };
  const raw = await client.bulkFetch(wanted, ['parent']);
  const nodes = raw.map((r) => ({ key: r.key, id: r.id, parentKey: r.fields?.parent?.key || null }));
  const parentKeys = [...new Set(nodes.map((n) => n.parentKey).filter((k) => k && !nodes.some((n) => n.key === k)))];
  const parents = parentKeys.length ? (await client.bulkFetch(parentKeys, ['summary'])).map((r) => ({ key: r.key, id: r.id })) : [];
  const found = await fetchGoals(requestGraph, cloudId, [...nodes, ...parents]);
  if (!found) return { available: false, goals: [] };
  const goals = [...found.goals.values()].map((g) => {
    const direct = [...found.byIssue.entries()].filter(([, ids]) => ids.includes(g.id)).map(([k]) => k);
    const covered = nodes.filter((n) => direct.includes(n.key) || direct.includes(n.parentKey)).map((n) => n.key).sort();
    return { ...g, issues: covered };
  }).filter((g) => g.issues.length);
  return { available: true, goals: goals.sort((a, b) => b.issues.length - a.issues.length || a.name.localeCompare(b.name)) };
}

/**
 * The dashboard gadget: a project's cross-team risk at a glance. The radar
 * counts, the top issues at risk with what holds them up, and the verdict
 * on the next release.
 */
export async function getGadgetSummary({ client, settings, today = todayUtc(), projectKey, top = 5 }) {
  const key = assertProjectKey(projectKey);
  const [radar, releases] = await Promise.all([
    getProjectRadar({ client, settings, today, projectKey: key }),
    getReleases({ client, settings, today, projectKey: key, evaluate: 1 }).catch(() => ({ versions: [] })),
  ]);
  return {
    projectKey: key,
    projectName: radar.projects.find((p) => p.key === key)?.name || key,
    today,
    counts: radar.counts,
    atRisk: radar.atRisk.slice(0, top).map((r) => ({ key: r.key, summary: r.summary, state: r.state, finish: r.finish, needBy: r.needBy, slack: r.slack, rootCause: r.rootCause || null, causeOwner: r.causeOwner || r.rootOwner || null, externalCause: r.externalCause || null })),
    moreAtRisk: Math.max(0, radar.atRisk.length - top),
    waitingOnUs: radar.waitingOnUs.length,
    nextRelease: releases.versions[0] ? (({ id, name, releaseDate, verdict, headline, stats }) => ({ id, name, releaseDate, verdict: verdict || null, headline: headline || null, slack: stats?.slack ?? null }))(releases.versions[0]) : null,
    truncated: radar.truncated,
    siteUrl: radar.siteUrl,
  };
}

// ------------------------------------------------------------- project radar

export async function getProjectRadar({ client, settings, today = todayUtc(), projectKey, budgetMs = SCREEN_BUDGET_MS, clock = Date.now }) {
  const key = assertProjectKey(projectKey);
  const { graph, truncated, scanned } = await loadProjectGraph(client, key, { settings, deadline: clock() + budgetMs, clock });
  const fc = computeForecast(graph, forecastOptions(settings, today));
  const radar = buildRadar(graph, fc, { projectKey: key });
  const projects = [...new Map([...graph.nodes.values()].map((n) => [n.project?.key, n.project])).values()].filter(Boolean);
  return {
    projectKey: key,
    today,
    truncated,
    scanned,
    ...radar,
    projects,
    nodes: [...graph.nodes.values()],
    settings: pickForecastSettings(settings),
    siteUrl: await siteUrlOf(client),
  };
}

export async function atRiskSummary(args) {
  const radar = await getProjectRadar({ budgetMs: ACTION_BUDGET_MS, ...args });
  const lines = [];
  lines.push(`${radar.projectKey}: ${radar.counts.late} late, ${radar.counts.tight} tight, ${radar.counts.onTrack} on track (open issues with dependencies).`);
  if (radar.atRisk.length) {
    lines.push('At risk because of other work:');
    for (const r of radar.atRisk.slice(0, 8)) lines.push(`- ${r.key} "${r.summary}": ${stateWords(r.state)}, forecast ${r.finish}${r.needBy ? `, needed by ${r.needBy}` : ''}. Root cause ${r.rootCause}${r.causeOwner ? ` (${r.causeOwner})` : ''}.`);
  }
  if (radar.waitingOnUs.length) {
    lines.push('Other teams waiting on this project:');
    for (const w of radar.waitingOnUs.slice(0, 8)) lines.push(`- ${w.key} "${w.summary}" blocks ${w.dependentCount} issue${w.dependentCount === 1 ? '' : 's'} in ${w.dependentTeams.join(', ')}; it is ${stateWords(w.state)}.`);
  }
  if (radar.loops.length) lines.push(`Dependency loops: ${radar.loops.map((l) => l.join(' ↔ ')).join('; ')}.`);
  return { summary: lines.join('\n'), counts: radar.counts, atRisk: radar.atRisk.slice(0, 15).map(slim), waitingOnUs: radar.waitingOnUs.slice(0, 15).map(slim) };
}

const slim = ({ key, summary, projectKey, state, finish, needBy, slack, rootCause, causeOwner, dependentCount, dependentTeams }) =>
  ({ key, summary, projectKey, state, finish, needBy, slack, rootCause, causeOwner, dependentCount, dependentTeams });

// ------------------------------------------------------------------ releases

export async function getReleaseReadiness({ client, settings, today = todayUtc(), versionId, requestGraph, cloudId, store, clock = Date.now }) {
  const hardStop = clock() + SCREEN_HARD_STOP_MS;
  const ctx = await loadVersionContext(client, versionId, { settings, deadline: screenDeadline() });
  const fc = computeForecast(ctx.graph, forecastOptions(settings, today));
  const doneNodes = ctx.versionKeys.map((k) => ctx.graph.get(k)).filter((n) => n && isDone(n));
  // The Teamwork Graph lookups run side by side, in the time the Jira reads left.
  // Out of time, they are skipped: the code-trail check and goals then don't show,
  // rather than the whole screen timing out.
  const left = hardStop - clock();
  const twg = requestGraph && left >= TWG_MIN_MS;
  const releaseDate = evaluateRelease({ ...ctx, forecast: fc, devArtifacts: null }, { today, settings, readiness: settings.readiness }).stats.releaseDate;
  const [artifactsRaw, goalsRaw] = await Promise.all([
    twg ? withTimeout(fetchDevArtifacts(requestGraph, cloudId, doneNodes), left, TIMED_OUT) : null,
    twg ? withTimeout(goalsFor({ requestGraph, cloudId, graph: ctx.graph, forecast: fc, keys: ctx.versionKeys, releaseDate }), left, TIMED_OUT) : null,
  ]);
  const timedOut = artifactsRaw === TIMED_OUT || goalsRaw === TIMED_OUT;
  const goals = goalsRaw === TIMED_OUT ? null : goalsRaw;
  let devArtifacts = artifactsRaw === TIMED_OUT ? null : artifactsRaw;
  // Nothing linked anywhere, and Jira sees no pull requests in the project: most likely no
  // development tool is connected (or graph scopes were declined). Don't flag every issue.
  if (devArtifacts && !ctx.openPrKeys && [...devArtifacts.values()].every((v) => v.total === 0)) devArtifacts = null;
  const report = evaluateRelease({ ...ctx, forecast: fc, devArtifacts }, { today, settings, readiness: settings.readiness });
  // Everything the screen needs to show a key nicely.
  const index = {};
  for (const n of ctx.graph.nodes.values()) {
    const f = fc.get(n.key);
    index[n.key] = { ...briefIssue(n, f), inVersion: ctx.versionKeys.includes(n.key) };
  }
  const decisions = store ? await listDecisions(store, ctx.version.id, 10) : [];
  const codeTrail = devArtifacts ? Object.fromEntries([...devArtifacts.entries()].map(([k, v]) => [k, { pullRequests: v.pullRequests.length, repositories: v.repositories, total: v.total }])) : null;
  return { ...report, today, index, decisions, codeTrail, goals, graphAvailable: Boolean(devArtifacts), graphSkipped: Boolean(requestGraph) && (!twg || timedOut), truncated: ctx.truncated, siteUrl: await siteUrlOf(client) };
}

/** Short verdicts for the next few releases of a project. */
export async function getReleases({ client, settings, today = todayUtc(), projectKey, evaluate = 3, budgetMs = SCREEN_BUDGET_MS, clock = Date.now }) {
  const deadline = clock() + budgetMs;
  const versions = await loadUpcomingVersions(client, projectKey);
  const evaluated = await mapLimit(versions.slice(0, evaluate), 2, async (v) => {
    if (clock() > deadline) return v; // shown unchecked; opening it runs the full check
    try {
      const ctx = await loadVersionContext(client, v.id, { settings, deadline, clock });
      const fc = computeForecast(ctx.graph, forecastOptions(settings, today));
      const r = evaluateRelease({ ...ctx, forecast: fc, devArtifacts: null }, { today, settings, readiness: settings.readiness });
      const fix = r.rescue?.needed ? r.rescue.options.find((o) => o.fixes) : null;
      return { ...v, verdict: r.verdict, headline: r.headline, passed: r.passed, counted: r.counted, stats: r.stats, failing: r.checks.filter((c) => c.status === 'fail').map((c) => c.title), quickestFix: fix ? { kind: fix.kind, key: fix.key || null, gainDays: fix.gainDays || null, keys: fix.keys || null, to: fix.to || null, days: fix.days || null } : null };
    } catch (e) {
      return { ...v, error: e.message };
    }
  });
  return { projectKey, today, versions: [...evaluated, ...versions.slice(evaluate)] };
}

export async function readinessSummary({ client, settings, today = todayUtc(), projectKey, versionName, requestGraph, cloudId, clock = Date.now }) {
  const start = clock();
  const key = assertProjectKey(projectKey);
  const versions = await loadUpcomingVersions(client, key);
  if (!versions.length) return { found: false, summary: `${key} has no unreleased versions.` };
  const version = versionName
    ? versions.find((v) => v.name.toLowerCase() === String(versionName).trim().toLowerCase())
    : versions[0];
  if (!version) return { found: false, summary: `${key} has no unreleased version called "${versionName}". Upcoming: ${versions.map((v) => v.name).join(', ')}.` };
  const ctx = await loadVersionContext(client, version.id, { settings, deadline: start + ACTION_BUDGET_MS, clock });
  const fc = computeForecast(ctx.graph, forecastOptions(settings, today));
  const r = evaluateRelease({ ...ctx, forecast: fc, devArtifacts: null }, { today, settings, readiness: settings.readiness });
  const lines = [r.headline, `${r.stats.done} of ${r.stats.total} issues done; release date ${r.stats.releaseDate || 'not set'}; everything forecast to land by ${r.stats.forecastFinish || 'n/a'}.`];
  for (const c of r.checks.filter((x) => x.status === 'fail' || x.status === 'warn')) {
    lines.push(`${c.status === 'fail' ? 'FAIL' : 'RISK'}: ${c.title}. ${c.summary}`);
    for (const i of c.items.slice(0, 4)) lines.push(`  - ${i.key} "${i.summary}": ${i.reason}`);
  }
  if (r.rescue?.needed) {
    lines.push('Ways to bring it back on time:');
    for (const o of r.rescue.options) lines.push(`  - ${describeRescueOption(o)}`);
  }
  const goalTime = start + ACTION_BUDGET_MS + 4000 - clock();
  const goals = goalTime >= TWG_MIN_MS ? await withTimeout(goalsFor({ requestGraph, cloudId, graph: ctx.graph, forecast: fc, keys: ctx.versionKeys, releaseDate: r.stats.releaseDate }), goalTime, null) : null;
  if (ctx.truncated) lines.push('Note: this release is big, so Ripple checked part of it. Open it in Ripple for the full check.');
  if (goals?.length) {
    lines.push('Company goals this release supports:');
    for (const g of goals) lines.push(`  - ${describeGoal(g)}`);
  }
  return {
    goals,
    rescue: r.rescue,
    found: true,
    version: { id: r.version.id, name: r.version.name, project: key, releaseDate: r.stats.releaseDate },
    verdict: r.verdict,
    summary: lines.join('\n'),
    checks: r.checks.map((c) => ({ title: c.title, status: c.status, summary: c.summary, issues: c.items.slice(0, 6).map((i) => i.key) })),
  };
}

/** "How do we save this release?" */
export async function rescueSummary(args) {
  const r = await readinessSummary(args);
  if (!r.found) return r;
  if (!r.rescue?.needed) return { found: true, version: r.version, needed: false, summary: `${r.version.name} (${r.version.project}) is forecast to land on time, so it doesn't need rescuing.${r.verdict !== 'ready' ? ' It still has other risks: ask for the release readiness check.' : ''}` };
  const lines = [`${r.version.name} (${r.version.project}) is forecast to land ${r.rescue.lastFinish}, after its release date ${r.rescue.releaseDate}. ${r.rescue.lateCount} issue${r.rescue.lateCount === 1 ? ' is' : 's are'} late. Options, best first:`];
  r.rescue.options.forEach((o, i) => lines.push(`${i + 1}. ${describeRescueOption(o)}`));
  return { found: true, version: r.version, needed: true, summary: lines.join('\n'), options: r.rescue.options };
}

export async function getReleaseTrains({ client, settings, today = todayUtc(), maxTrains = 4, budgetMs = SCREEN_BUDGET_MS, clock = Date.now }) {
  const deadline = clock() + budgetMs;
  const all = await loadReleaseTrains(client);
  const trains = all.filter((t) => t.versions.length > 1);
  const evaluated = await mapLimit(trains.slice(0, maxTrains), 1, async (t) => {
    if (clock() > deadline) {
      // Out of time: list the train, and let the person open each release.
      return { name: t.name, checked: false, versions: t.versions.map((v) => ({ id: v.id, name: v.name, projectKey: v.projectKey, projectName: v.projectName, releaseDate: v.releaseDate })) };
    }
    const reports = await mapLimit(t.versions, 2, async (v) => {
      if (clock() > deadline) return null;
      const ctx = await loadVersionContext(client, v.id, { settings, deadline, clock });
      const fc = computeForecast(ctx.graph, forecastOptions(settings, today));
      const r = evaluateRelease({ ...ctx, forecast: fc, devArtifacts: null }, { today, settings, readiness: settings.readiness });
      return { ...r, version: { ...r.version, projectKey: v.projectKey, projectName: v.projectName } };
    });
    // Ran out of time partway: list the train unchecked rather than judge half of it.
    if (reports.some((r) => r === null)) return { name: t.name, checked: false, versions: t.versions.map((v) => ({ id: v.id, name: v.name, projectKey: v.projectKey, projectName: v.projectName, releaseDate: v.releaseDate })) };
    const train = evaluateTrain(t.name, reports);
    return {
      ...train,
      checked: true,
      reports: train.reports.map((r) => ({ version: r.version, verdict: r.verdict, headline: r.headline, stats: r.stats, passed: r.passed, counted: r.counted })),
    };
  });
  const solo = all.filter((t) => t.versions.length === 1).map((t) => t.versions[0]).slice(0, 20);
  const more = trains.slice(maxTrains).map((t) => ({ name: t.name, checked: false, versions: t.versions.map((v) => ({ id: v.id, name: v.name, projectKey: v.projectKey, projectName: v.projectName, releaseDate: v.releaseDate })) }));
  return { today, trains: [...evaluated, ...more], solo };
}

export async function saveDecision({ store, client, settings, today = todayUtc(), versionId, decision, note, user }) {
  const ctx = await loadVersionContext(client, versionId, { settings, deadline: screenDeadline() });
  // Seeing a release isn't enough to record its go/no-go: you must be able to edit its issues.
  if (ctx.version.projectKey && !(await client.hasProjectPermission(ctx.version.projectKey, 'EDIT_ISSUES'))) {
    throw new JiraError(403, `Only people who can edit issues in ${ctx.version.projectKey} can record a go/no-go decision.`, null, { friendly: true });
  }
  const fc = computeForecast(ctx.graph, forecastOptions(settings, today));
  const r = evaluateRelease({ ...ctx, forecast: fc, devArtifacts: null }, { today, settings, readiness: settings.readiness });
  const snapshot = {
    verdict: r.verdict,
    headline: r.headline,
    stats: r.stats,
    checks: r.checks.map((c) => ({ id: c.id, title: c.title, status: c.status, summary: c.summary, issues: c.items.map((i) => i.key).slice(0, 20) })),
  };
  return recordDecision(store, { versionId: ctx.version.id, versionName: ctx.version.name, projectKey: ctx.version.projectKey, decision, note, user, snapshot });
}

// --------------------------------------------------------------- slip alerts

function patchedGraph(graph, key, patch, settings) {
  const nodes = [...graph.nodes.values()].map((n) => (n.key === key ? { ...n, ...patch } : n));
  return new DependencyGraph(nodes, settings);
}

/** Read a Jira changelog for the changes Ripple cares about. */
export function slipChanges(changelogItems = []) {
  const out = [];
  for (const item of changelogItems || []) {
    const field = (item.fieldId || item.field || '').toLowerCase();
    if (field === 'duedate') out.push({ kind: 'due', from: toDay(item.from || item.fromString), to: toDay(item.to || item.toString) });
    else if ((item.field || '').toLowerCase() === 'sprint') {
      out.push({
        kind: 'sprint',
        from: item.fromString || null,
        to: item.toString || null,
        fromIds: String(item.from || '').split(',').map((x) => x.trim()).filter(Boolean),
        toIds: String(item.to || '').split(',').map((x) => x.trim()).filter(Boolean),
      });
    } else if (field === 'status') out.push({ kind: 'status', from: item.fromString, to: item.toString, fromId: item.from || null, toId: item.to || null });
  }
  return out;
}

function shouldNotify(source, affected, target, settings) {
  if (affected.isSource || affected.delayDays < settings.alerts.minDelayDays) return false;
  const lateNow = affected.afterState === 'late';
  const tightNow = affected.afterState === 'tight' && settings.alerts.notifyOnTight;
  if (!lateNow && !tightNow) return false;
  return isOtherTeam(source, target, settings);
}

function isOtherTeam(source, target, settings) {
  if (settings.alerts.scope === 'everyone') return true;
  // Default: only tell other teams. A team sees its own slips already.
  const otherProject = target.project?.key !== source.project?.key;
  const otherTeam = Boolean(target.team?.name && source.team?.name && target.team.name !== source.team.name);
  return otherProject || otherTeam;
}

function releasesHit(graph, affected) {
  return [...new Set(affected.flatMap((a) => (graph.get(a.key).fixVersions || [])
    .filter((v) => !v.released && v.releaseDate && a.afterFinish > v.releaseDate)
    .map((v) => `${v.name} (${graph.get(a.key).project?.key})`)))];
}

/** Working days of warning before `needBy`, or null when there is no date or it has passed. */
export function noticeBefore(today, needBy, settings = {}) {
  if (!needBy || !today) return null;
  const n = workdaysBetween(toDay(today), needBy, makeCalendar(settings));
  return n > 0 ? n : null;
}

/**
 * Work out who a change hurts (or helps) and tell them, once.
 * `baselinePatch` describes the source issue as it was before the change.
 * Slips get a warning; recoveries get a follow-up, but only on issues Ripple
 * warned before, so good news never arrives without bad news first.
 */
async function notifyDownstream({ client, store, settings, today, graph, sourceKey, baselinePatch, change, trigger }) {
  const source = graph.get(sourceKey);
  if (!source) return { notified: [], recovered: [], skipped: 'source not visible' };
  const baselineGraph = patchedGraph(graph, sourceKey, baselinePatch, settings);
  const before = computeForecast(baselineGraph, forecastOptions(settings, today));
  const after = computeForecast(graph, forecastOptions(settings, today));
  const affected = diffDownstream(graph, before, after, sourceKey, { settings });
  const improved = diffImprovements(graph, before, after, sourceKey, { settings });
  const sourceDelay = affected.find((a) => a.isSource)?.delayDays || 0;
  const siteUrl = await siteUrlOf(client);
  const notified = [];
  const quiet = [];
  const failed = [];
  // One issue Ripple may not comment on (permissions, a locked or archived
  // issue) must not stop the warning reaching everyone else.
  const comment = async (key, body) => {
    try {
      await client.addComment(key, body);
      return true;
    } catch (e) {
      failed.push({ key, status: e?.status || 0, reason: e?.status === 403 || e?.status === 401 ? 'Ripple may not comment on this issue.' : e?.status === 404 ? 'The issue could not be found.' : 'Jira refused the comment.' });
      return false;
    }
  };
  for (const a of affected) {
    const target = graph.get(a.key);
    if (!shouldNotify(source, a, target, settings)) {
      if (!a.isSource) quiet.push(a.key);
      continue;
    }
    if (notified.length >= settings.alerts.maxCommentsPerSlip) break;
    const dedupe = alertKey(sourceKey, a.key, a.afterFinish);
    if (await wasAlerted(store, dedupe)) continue;
    // Warning lead time: working days from now until the date the issue is needed.
    const noticeDays = noticeBefore(today, missedDate(a), settings);
    // A comment on another project's issue doesn't name this project's sprints.
    const shown = change?.kind === 'sprint' && target.project?.key !== source.project?.key ? { ...change, from: null, to: null } : change;
    const body = buildSlipComment({ source: { key: sourceKey, summary: source.summary }, affected: { ...a, noticeDays }, change: shown, siteUrl, mentionAssignee: settings.alerts.mentionAssignee });
    if (!(await comment(a.key, body))) continue;
    await markAlerted(store, dedupe, { sourceKey, delayDays: a.delayDays, afterState: a.afterState });
    notified.push({ key: a.key, projectKey: target.project?.key, afterFinish: a.afterFinish, needBy: a.needBy, missedDate: missedDate(a), delayDays: a.delayDays, state: a.afterState, noticeDays });
  }
  const recovered = [];
  if (settings.alerts.recoveryNotes !== false) {
    for (const r of improved) {
      if (recovered.length >= settings.alerts.maxCommentsPerSlip) break;
      const warned = await store.list(`alert:${r.key}:${sourceKey}:`, 20);
      if (!warned.length) continue;
      const target = graph.get(r.key);
      if (!(await comment(r.key, buildRecoveryComment({ source: { key: sourceKey }, improved: r, change, siteUrl, mentionAssignee: settings.alerts.mentionAssignee })))) continue;
      // Forget the old warnings, so a later slip warns again.
      for (const w of warned) await store.delete(w.key);
      recovered.push({ key: r.key, projectKey: target.project?.key, afterFinish: r.afterFinish, gainDays: r.gainDays, state: r.afterState });
    }
  }
  if (notified.length || recovered.length || failed.length) {
    await logActivity(store, {
      kind: notified.length || !recovered.length ? 'slip' : 'recovery',
      trigger,
      sourceKey,
      sourceSummary: source.summary,
      sourceProject: source.project?.key,
      change,
      sourceDelayDays: sourceDelay,
      notified,
      recovered,
      failed,
      releases: releasesHit(graph, affected.filter((a) => notified.some((n) => n.key === a.key) || failed.some((f) => f.key === a.key))),
    });
  }
  return { notified, recovered, quiet, failed, affected: affected.length };
}

// Status categories hardly ever change; remember them per function instance so a
// busy site doesn't pay two reads on every status change.
const statusCategories = new Map();
async function statusCategory(client, statusId) {
  if (!statusId) return null;
  if (statusCategories.has(statusId)) return statusCategories.get(statusId);
  try {
    const key = (await client.status(statusId))?.statusCategory?.key || null;
    if (key) statusCategories.set(statusId, key);
    return key;
  } catch {
    return null;
  }
}

/** Jira event: avi:jira:updated:issue. */
export async function handleIssueUpdated({ client, store, settings, today = todayUtc(), event }) {
  if (!settings.alerts.enabled) return { skipped: 'alerts off' };
  const key = event?.issue?.key;
  if (!key) return { skipped: 'no issue' };
  const all = slipChanges(event?.changelog?.items);
  if (!all.length) return { skipped: 'nothing relevant changed' };
  // This runs on every issue update on the site. Decide cheaply whether the
  // change can move a date before reading the dependency graph: most status
  // moves (To Do -> In Progress) can't; only into or out of Done can.
  const categories = new Map();
  const categoryOf = async (id) => {
    if (!categories.has(id)) categories.set(id, await statusCategory(client, id));
    return categories.get(id);
  };
  const changes = [];
  for (const c of all) {
    if (c.kind === 'due') {
      if (c.from && c.from !== c.to) changes.push(c); // a first date is a plan, not a slip
    } else if (c.kind === 'sprint') {
      if (c.fromIds.length || c.toIds.length) changes.push(c);
    } else if (c.kind === 'status') {
      const [fromCat, toCat] = await Promise.all([categoryOf(c.fromId), categoryOf(c.toId)]);
      if (fromCat === 'done' || toCat === 'done') changes.push({ ...c, fromCat, toCat });
    }
  }
  if (!changes.length) return { skipped: 'no date change' };
  const { graph } = await loadIssueGraph(client, key, { settings, deadline: eventDeadline() });
  const node = graph.get(key);
  if (!node || !graph.dependents.get(key)?.size) return { skipped: 'nothing depends on this issue' };
  const patch = {};
  let change = null;
  for (const c of changes) {
    if (c.kind === 'due') {
      // Later, removed, or earlier: the forecast diff decides whether it is news.
      patch.dueDate = c.from;
      change = c;
    } else if (c.kind === 'sprint') {
      // Jira leaves fromString/toString empty for sprints: name them from
      // the sprint itself and from the issue's current sprint.
      const named = { ...c, to: c.to || (c.toIds.length ? node.sprint?.name || null : null) };
      if (!c.fromIds.length) {
        patch.sprint = null;
        change = change || named;
        continue;
      }
      try {
        const old = await client.sprint(c.fromIds[c.fromIds.length - 1]);
        if (old && old.state !== 'closed') {
          patch.sprint = { id: old.id, name: old.name, state: old.state, startDate: toDay(old.startDate), endDate: toDay(old.endDate) };
          change = change || { ...named, from: named.from || old.name || null };
        }
      } catch {
        // old sprint not readable: skip this change
      }
    } else if (c.kind === 'status') {
      // Only a move out of done (reopened) or into done (finished early) changes dates.
      const { fromCat, toCat } = c;
      if (fromCat === 'done' && node.status?.category !== 'done') {
        patch.status = { name: c.from, category: 'done' };
        patch.resolutionDate = today;
        change = change || { kind: 'status', from: c.from, to: c.to, reopened: true };
      } else if (toCat === 'done' && fromCat && fromCat !== 'done') {
        patch.status = { name: c.from, category: fromCat };
        patch.resolutionDate = null;
        change = change || { kind: 'done', from: c.from, to: c.to };
      }
    }
  }
  if (!change) return { skipped: 'no date change' };
  return notifyDownstream({ client, store, settings, today, graph, sourceKey: key, baselinePatch: patch, change, trigger: 'update' });
}

// Forge puts the link's fields at the top level of the event
// (id, sourceIssueId, destinationIssueId, issueLinkType); older shapes nest
// them under issueLink, so both are read.
export function linkEnds(event) {
  const link = event?.issueLink || event?.issuelink || (event?.sourceIssueId ? event : {});
  const t = link.issueLinkType || null;
  return {
    id: link.id ? String(link.id) : null,
    source: link.sourceIssueId ? String(link.sourceIssueId) : null,
    destination: link.destinationIssueId ? String(link.destinationIssueId) : null,
    type: t ? { id: t.id ? String(t.id) : null, name: t.name, outward: t.outwardName ?? t.outward, inward: t.inwardName ?? t.inward } : null,
  };
}

/** The link type's wording, from the event or (if the event leaves it out) from Jira. */
async function linkTypeWording(client, type) {
  if (!type || (type.outward && type.inward) || !type.id) return type;
  try {
    const full = await client.linkType(type.id);
    return { ...type, name: type.name || full.name, outward: full.outward, inward: full.inward };
  } catch {
    return type;
  }
}

/**
 * Jira event: avi:jira:created:issuelink.
 * Someone just said "X blocks Y". If X can't finish in time for Y, say so
 * on Y now, at planning time, instead of in the release meeting.
 */
export async function handleLinkCreated({ client, store, settings, today = todayUtc(), event }) {
  if (!settings.alerts.enabled || settings.alerts.newBlockers === false) return { skipped: 'alerts off' };
  const ends = linkEnds(event);
  if (!ends.source || !ends.destination || !ends.type) return { skipped: 'not a link event' };
  ends.type = await linkTypeWording(client, ends.type);
  const meaning = classifyLinkType(ends.type, settings);
  if (!meaning) return { skipped: 'not a dependency link' };
  // The outward side is the source issue: "source <outward> destination".
  const [blockerId, blockedId] = meaning === 'blocks' ? [ends.source, ends.destination] : [ends.destination, ends.source];
  const raw = await client.bulkFetch([blockerId, blockedId], ['summary']);
  const blockerKey = raw.find((r) => String(r.id) === blockerId)?.key;
  const blockedKey = raw.find((r) => String(r.id) === blockedId)?.key;
  if (!blockerKey || !blockedKey) return { skipped: 'issues not visible' };
  const { graph } = await loadIssueGraph(client, blockedKey, { settings, deadline: eventDeadline() });
  const target = graph.get(blockedKey);
  const blocker = graph.get(blockerKey);
  if (!target || !blocker || !graph.blockers.get(blockedKey)?.has(blockerKey)) return { skipped: 'link not in graph' };
  if (blocker.status?.category === 'done' || target.status?.category === 'done') return { skipped: 'done' };
  // Baseline: the same graph without the new link.
  const without = new DependencyGraph([...graph.nodes.values()].map((n) => {
    if (n.key === blockedKey) return { ...n, links: n.links.filter((l) => l.key !== blockerKey) };
    if (n.key === blockerKey) return { ...n, links: n.links.filter((l) => l.key !== blockedKey) };
    return n;
  }), settings);
  const before = computeForecast(without, forecastOptions(settings, today));
  const after = computeForecast(graph, forecastOptions(settings, today));
  const a = after.get(blockedKey);
  const b = before.get(blockedKey);
  const delay = workdaysBetween(b.finish, a.finish, makeCalendar(settings));
  if (delay < settings.alerts.minDelayDays || a.state !== 'late') return { skipped: 'fits', delay };
  if (settings.alerts.scope !== 'everyone' && !isOtherTeam(blocker, target, settings)) return { skipped: 'same team' };
  const dedupe = `newlink:${blockedKey}:${blockerKey}`;
  if (await wasAlerted(store, dedupe)) return { skipped: 'already warned' };
  const others = [...graph.downstream(blockedKey).keys()].filter((k) => {
    const x = after.get(k);
    const y = before.get(k);
    return x && y && x.state === 'late' && y.state !== 'late';
  });
  const siteUrl = await siteUrlOf(client);
  const bf = after.get(blockerKey);
  // A comment Jira refuses (permissions, a locked issue) is recorded in the slip log
  // like every other alert, rather than failing the whole check.
  const failed = [];
  try {
    await client.addComment(blockedKey, buildNewBlockerComment({
    blocker: { key: blockerKey, finish: bf.finish, unplanned: bf.unplanned },
    target: { key: blockedKey, assignee: target.assignee, afterFinish: a.finish, needBy: a.needBy, dueDate: target.dueDate || null, pastDue: Boolean(a.pushedPastDue), delayDays: delay, noticeDays: noticeBefore(today, missedDate({ needBy: a.needBy, dueDate: target.dueDate, pastDue: a.pushedPastDue }), settings) },
    others,
    siteUrl,
    mentionAssignee: settings.alerts.mentionAssignee,
    }));
  } catch (e) {
    failed.push({ key: blockedKey, status: e?.status || 0, reason: e?.status === 403 || e?.status === 401 ? 'Ripple may not comment on this issue.' : 'Jira refused the comment.' });
  }
  if (!failed.length) await markAlerted(store, dedupe, { blockerKey, delayDays: delay });
  await logActivity(store, {
    kind: 'newBlocker', trigger: 'link', sourceKey: blockerKey, sourceSummary: blocker.summary, sourceProject: blocker.project?.key,
    change: { kind: 'link' },
    notified: failed.length ? [] : [{ key: blockedKey, projectKey: target.project?.key, afterFinish: a.finish, needBy: a.needBy, delayDays: delay, state: a.state, noticeDays: noticeBefore(today, missedDate({ needBy: a.needBy, dueDate: target.dueDate, pastDue: a.pushedPastDue }), settings) }],
    failed, recovered: [], releases: [],
  });
  return { notified: failed.length ? [] : [blockedKey], failed, others, delay };
}

/**
 * Scheduled daily: a slip is often a date that quietly passes.
 * Finds open issues whose due date passed since the last working day
 * and that block something, then tells the people downstream.
 */
export async function dailySweep({ client, store, settings, today = todayUtc(), clock = Date.now, budgetMs = 480000 }) {
  if (!settings.alerts.enabled || !settings.alerts.dailySweep) return { skipped: 'sweep off' };
  // The scheduled function may run 10 minutes; stop starting new issues at 8.
  const stopAt = clock() + budgetMs;
  // Only the last working day: an overdue issue's forecast moves each day, so a
  // wider window would warn the same teams again on each of those days.
  const since = addWorkdays(today, -1, makeCalendar(settings));
  const fieldMap = await loadFieldMap(client);
  const raw = await client.search(`duedate < ${today} AND duedate >= ${since} AND statusCategory != Done ORDER BY duedate ASC`, { fields: ['summary', 'duedate', 'issuelinks', 'parent'], max: 100 });
  const results = [];
  let unchecked = 0;
  for (const r of raw) {
    // No links and no parent: nothing can wait on it (an epic or initiative above
    // would). Skip without reading more.
    if (!(r.fields?.issuelinks || []).length && !r.fields?.parent) continue;
    if (clock() > stopAt) { unchecked += 1; continue; }
    const { nodes } = await loadNeighbourhood(client, [r.key], { settings, fieldMap, depth: 6, deadline: stopAt, clock });
    const graph = new DependencyGraph(nodes, settings);
    if (!graph.dependents.get(r.key)?.size) continue;
    const due = toDay(r.fields?.duedate);
    const out = await notifyDownstream({
      client, store, settings, today, graph, sourceKey: r.key,
      baselinePatch: { status: { name: 'Done', category: 'done' }, resolutionDate: due },
      change: { kind: 'overdue', from: due },
      trigger: 'sweep',
    });
    results.push({ key: r.key, ...out });
  }
  return { checked: raw.length, results, ...(unchecked ? { unchecked } : {}) };
}

