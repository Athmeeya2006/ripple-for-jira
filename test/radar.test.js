import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast } from '../src/core/forecast.js';
import { buildRadar, briefIssue } from '../src/core/radar.js';
import { demoNodes, DEMO_SLIP } from '../src/demo/spec.js';

const MONDAY = '2027-01-04';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const blocks = (key) => ({ type: BLOCKS, direction: 'outward', key });
const DONE = { name: 'Done', category: 'done' };
const node = (key, extra = {}) => ({
  key,
  summary: `Summary of ${key}`,
  project: { key: key.split('-')[0], name: `Project ${key.split('-')[0]}` },
  status: { name: 'To Do', category: 'new' },
  type: { name: 'Story' },
  links: [],
  fixVersions: [],
  ...extra,
});

function radar(nodes, scope = {}, overrides) {
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY, overrides });
  return { graph, forecast, r: buildRadar(graph, forecast, scope) };
}

// X-1 (another project) pushes K-2 past its due date.
const crossProject = () => [
  node('X-1', { dueDate: '2027-01-11', links: [blocks('K-2')] }),
  node('K-2', { dueDate: '2027-01-08', estimateDays: 2 }),
];

// ------------------------------------------------------------------ at risk

test('radar: an issue pushed late by another project names the cause and its owner', () => {
  const { r } = radar(crossProject(), { projectKey: 'K' });
  assert.equal(r.atRisk.length, 1);
  const a = r.atRisk[0];
  assert.equal(a.key, 'K-2');
  assert.equal(a.state, 'late');
  assert.equal(a.drivenBy, 'X-1');
  assert.equal(a.rootCause, 'X-1');
  assert.equal(a.externalCause, 'X-1');
  assert.equal(a.causeOwner, 'Project X');
  assert.equal(a.rootOwner, 'Project X');
  assert.equal(a.pushedDays, 3);
  assert.equal(a.finish, '2027-01-13');
  assert.deepEqual(a.chain, ['X-1']);
});

test('radar: a cause in the same project is a root cause but not an external one', () => {
  const nodes = [node('K-1', { dueDate: '2027-01-11', links: [blocks('K-2')] }), node('K-2', { dueDate: '2027-01-08', estimateDays: 2 })];
  const a = radar(nodes, { projectKey: 'K' }).r.atRisk.find((x) => x.key === 'K-2');
  assert.equal(a.rootCause, 'K-1');
  assert.equal(a.externalCause, null);
  assert.equal(a.causeOwner, null);
  assert.equal(a.rootOwner, 'Project K');
});

test('radar: another team in the same project counts as an external cause', () => {
  const nodes = [
    node('K-1', { dueDate: '2027-01-11', team: { name: 'Blue' }, links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 2, team: { name: 'Red' } }),
  ];
  const a = radar(nodes, { projectKey: 'K' }).r.atRisk.find((x) => x.key === 'K-2');
  assert.equal(a.externalCause, 'K-1');
  assert.equal(a.causeOwner, 'Blue');
  assert.equal(a.team, 'Red');
});

test('radar: the same team in the same project is not external', () => {
  const nodes = [
    node('K-1', { dueDate: '2027-01-11', team: { name: 'Blue' }, links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 2, team: { name: 'Blue' } }),
  ];
  assert.equal(radar(nodes, { projectKey: 'K' }).r.atRisk[0].externalCause, null);
});

test('radar: across a long chain the nearest external issue is the cause, the far end the root', () => {
  const nodes = [
    node('Y-1', { dueDate: '2027-01-11', links: [blocks('X-1')] }),
    node('X-1', { dueDate: '2027-01-05', estimateDays: 1, links: [blocks('K-1')] }),
    node('K-1', { dueDate: '2027-01-05', estimateDays: 1, links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-06', estimateDays: 1 }),
  ];
  const a = radar(nodes, { projectKey: 'K' }).r.atRisk.find((x) => x.key === 'K-2');
  assert.deepEqual(a.chain, ['K-1', 'X-1', 'Y-1']);
  assert.equal(a.externalCause, 'X-1');
  assert.equal(a.causeOwner, 'Project X');
  assert.equal(a.rootCause, 'Y-1');
  assert.equal(a.rootOwner, 'Project Y');
});

test('radar: an issue late by its own date, with nothing pushing it, is not "at risk because of others"', () => {
  const { r } = radar([node('K-1', { dueDate: '2026-12-30' })], { projectKey: 'K' });
  assert.deepEqual(r.atRisk, []);
  assert.equal(r.counts.late, 1);
});

test('radar: a slip absorbed by slack still lists the pushed issue', () => {
  const nodes = [node('X-1', { dueDate: '2027-01-06', links: [blocks('K-2')] }), node('K-2', { estimateDays: 1, fixVersions: [{ id: '1', name: 'v', releaseDate: '2027-01-29' }] })];
  const a = radar(nodes, { projectKey: 'K' }).r.atRisk[0];
  assert.equal(a.key, 'K-2');
  assert.equal(a.state, 'onTrack');
  assert.equal(a.pushedDays, 2); // on its own 5 Jan, but X-1 (6 Jan) plus a day of work gives 7 Jan
});

test('radar: done issues and issues of other projects are left out', () => {
  const nodes = [...crossProject(), node('X-2', { dueDate: '2027-01-11', links: [blocks('K-3')] }), node('K-3', { status: DONE, resolutionDate: '2027-01-01' })];
  const { r } = radar(nodes, { projectKey: 'K' });
  assert.deepEqual(r.atRisk.map((a) => a.key), ['K-2']);
  assert.ok(r.atRisk.every((a) => a.projectKey === 'K'));
});

test('radar: with no project in scope every project is included', () => {
  const nodes = [...crossProject(), node('Y-1', { dueDate: '2027-01-11', links: [blocks('Z-1')] }), node('Z-1', { dueDate: '2027-01-08', estimateDays: 2 })];
  const { r } = radar(nodes, {});
  assert.deepEqual(r.atRisk.map((a) => a.key).sort(), ['K-2', 'Z-1']);
});

test('radar: at-risk issues are sorted by state, then by days pushed, then by key', () => {
  const nodes = [
    node('X-1', { dueDate: '2027-01-13', links: [blocks('K-1'), blocks('K-2')] }),
    node('K-1', { dueDate: '2027-01-08', estimateDays: 1 }), // late
    node('K-2', { dueDate: '2027-01-05', estimateDays: 3 }), // later still
    node('X-2', { dueDate: '2027-01-06', links: [blocks('K-3')] }),
    node('K-3', { estimateDays: 1, fixVersions: [{ id: '1', name: 'v', releaseDate: '2027-01-08' }] }), // tight: lands 7 Jan, needed 8 Jan
  ];
  const { r } = radar(nodes, { projectKey: 'K' });
  assert.deepEqual(r.atRisk.map((a) => `${a.key}:${a.state}`), ['K-2:late', 'K-1:late', 'K-3:tight']);
});

// -------------------------------------------------------------- waiting on us

test('radar: an issue another project waits on is listed with who waits', () => {
  const { r } = radar(crossProject(), { projectKey: 'X' });
  assert.equal(r.waitingOnUs.length, 1);
  const w = r.waitingOnUs[0];
  assert.equal(w.key, 'X-1');
  assert.equal(w.dependentCount, 1);
  assert.deepEqual(w.dependents, ['K-2']);
  assert.deepEqual(w.dependentTeams, ['Project K']);
  assert.equal(w.worstDownstreamState, 'late');
});

test('radar: dependents are counted through the whole chain, across projects', () => {
  const nodes = [
    node('X-1', { dueDate: '2027-01-05', links: [blocks('K-1')] }),
    node('K-1', { dueDate: '2027-01-08', links: [blocks('Y-1')] }),
    node('Y-1', { dueDate: '2027-01-15', team: { name: 'Mobile' } }),
  ];
  const w = radar(nodes, { projectKey: 'X' }).r.waitingOnUs[0];
  assert.equal(w.dependentCount, 2);
  assert.deepEqual(w.dependentTeams.sort(), ['Mobile', 'Project K']);
});

test('radar: dependents in the same project, and done dependents, do not count', () => {
  const nodes = [
    node('X-1', { dueDate: '2027-01-05', links: [blocks('X-2'), blocks('K-1')] }),
    node('X-2', { dueDate: '2027-01-08' }),
    node('K-1', { status: DONE, resolutionDate: '2027-01-01' }),
  ];
  assert.deepEqual(radar(nodes, { projectKey: 'X' }).r.waitingOnUs, []);
});

test('radar: the issue with more dependents comes first when states match', () => {
  const nodes = [
    node('X-1', { dueDate: '2027-01-05', links: [blocks('K-1')] }),
    node('X-2', { dueDate: '2027-01-05', links: [blocks('K-2'), blocks('K-3')] }),
    node('K-1', { dueDate: '2027-01-20' }),
    node('K-2', { dueDate: '2027-01-20' }),
    node('K-3', { dueDate: '2027-01-20' }),
  ];
  assert.deepEqual(radar(nodes, { projectKey: 'X' }).r.waitingOnUs.map((w) => w.key), ['X-2', 'X-1']);
});

// ------------------------------------------------------------ counts, loops

test('radar: counts open issues by state, in scope only', () => {
  const nodes = [
    node('K-1', { dueDate: '2026-12-30' }), // late
    node('K-2', { dueDate: '2027-01-08', fixVersions: [{ id: '1', name: 'v', releaseDate: '2027-01-08' }] }), // tight
    node('K-3', { dueDate: '2027-01-08' }), // on track
    node('K-4'), // no deadline
    node('K-5', { status: DONE, resolutionDate: '2027-01-01' }),
    node('X-1', { dueDate: '2026-12-30' }),
  ];
  assert.deepEqual(radar(nodes, { projectKey: 'K' }).r.counts, { late: 1, tight: 1, onTrack: 1, noDeadline: 1 });
});

test('radar: loops that touch the project are reported, others are not', () => {
  const nodes = [
    node('K-1', { links: [blocks('X-1')] }),
    node('X-1', { links: [blocks('K-1')] }),
    node('Y-1', { links: [blocks('Y-2')] }),
    node('Y-2', { links: [blocks('Y-1')] }),
  ];
  const { r } = radar(nodes, { projectKey: 'K' });
  assert.equal(r.loops.length, 1);
  assert.deepEqual([...r.loops[0]].sort(), ['K-1', 'X-1']);
  assert.equal(radar(nodes, {}).r.loops.length, 2);
});

test('radar: an empty graph gives empty lists', () => {
  const { r } = radar([], { projectKey: 'K' });
  assert.deepEqual(r, { atRisk: [], waitingOnUs: [], counts: { late: 0, tight: 0, onTrack: 0, noDeadline: 0 }, loops: [] });
});

// --------------------------------------------------------------- briefIssue

test('briefIssue: copies what a list row needs', () => {
  const n = node('K-1', { type: { name: 'Bug', iconUrl: 'https://x/icon.png' }, assignee: { accountId: 'a', displayName: 'Ana' }, team: { name: 'Blue' } });
  const b = briefIssue(n, { state: 'tight', finish: '2027-01-08', needBy: '2027-01-08', needBySource: { kind: 'due' }, slack: 0, unplanned: false, overdue: false });
  assert.deepEqual(b, {
    key: 'K-1',
    summary: 'Summary of K-1',
    projectKey: 'K',
    projectName: 'Project K',
    team: 'Blue',
    type: 'Bug',
    typeIconUrl: 'https://x/icon.png',
    status: 'To Do',
    statusCategory: 'new',
    assignee: { accountId: 'a', displayName: 'Ana' },
    state: 'tight',
    finish: '2027-01-08',
    needBy: '2027-01-08',
    needBySource: { kind: 'due' },
    slack: 0,
    unplanned: false,
    overdue: false,
    flagged: false,
  });
});

test('briefIssue: zero slack is kept, missing values become null', () => {
  const b = briefIssue(node('K-1'), { state: 'tight', slack: 0 });
  assert.equal(b.slack, 0);
  assert.equal(b.finish, null);
  assert.equal(b.team, null);
  assert.equal(b.assignee, null);
  assert.equal(b.typeIconUrl, null);
});

test('briefIssue: works without a forecast entry', () => {
  const b = briefIssue(node('K-1'), undefined);
  assert.equal(b.state, undefined);
  assert.equal(b.slack, null);
  assert.equal(b.unplanned, false);
  assert.equal(b.overdue, false);
});

// --------------------------------------------------------------- demo story

function demoRadar(projectKey, slip = true) {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const byRef = Object.fromEntries(nodes.map((n) => [n.ref, n.key]));
  return radar(nodes, { projectKey }, slip ? { [byRef[DEMO_SLIP.ref]]: { shiftDays: DEMO_SLIP.shiftDays } } : undefined).r;
}

test('radar demo: after the slip, Mobile is at risk because of Payments, rooted in Platform', () => {
  const r = demoRadar('APP');
  assert.deepEqual(r.atRisk.map((a) => a.key).sort(), ['APP-1', 'APP-2', 'APP-3', 'APP-7']);
  assert.ok(r.atRisk.every((a) => a.rootCause === 'PLAT-1' && a.rootOwner === 'Platform'));
  assert.ok(r.atRisk.every((a) => a.externalCause === 'PAY-3' && a.causeOwner === 'Payments'));
  assert.deepEqual(r.waitingOnUs, []);
});

test('radar demo: after the slip, Payments is at risk because of Platform', () => {
  const r = demoRadar('PAY');
  assert.deepEqual(r.atRisk.map((a) => a.key), ['PAY-1', 'PAY-3']);
  assert.equal(r.atRisk[0].pushedDays, 9);
  assert.ok(r.atRisk.every((a) => a.causeOwner === 'Platform'));
});

test('radar demo: both Platform tasks have Payments and Mobile waiting on them', () => {
  const r = demoRadar('PLAT');
  assert.deepEqual(r.waitingOnUs.map((w) => w.key), ['PLAT-1', 'PLAT-2']);
  for (const w of r.waitingOnUs) {
    assert.equal(w.dependentCount, 6);
    assert.deepEqual([...w.dependentTeams].sort(), ['Mobile App', 'Payments']);
  }
  assert.deepEqual(r.counts, { late: 1, tight: 0, onTrack: 1, noDeadline: 0 });
});

test('radar demo: the baseline has nothing at risk', () => {
  const r = buildRadar(new DependencyGraph(demoNodes({ today: MONDAY, addWorkdays })), computeForecast(new DependencyGraph(demoNodes({ today: MONDAY, addWorkdays })), { today: MONDAY }), {});
  assert.deepEqual(r.atRisk, []);
  assert.equal(r.counts.late, 0);
});
