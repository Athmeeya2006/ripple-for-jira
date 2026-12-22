// Regression tests from the engine audit (22 Dec): shapes real Jira sites have
// that the demo story doesn't.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast, remainingDays } from '../src/core/forecast.js';
import { evaluateRelease } from '../src/core/readiness.js';
import { buildRadar } from '../src/core/radar.js';
import { summarizeImpact } from '../src/core/impact.js';
import { normalizeIssue } from '../src/core/normalize.js';
import { buildNewBlockerComment, adfToText } from '../src/core/notify.js';

const MONDAY = '2027-01-04';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const out = (key) => ({ type: BLOCKS, direction: 'outward', key });
const DONE = { name: 'Done', category: 'done' };
const V = { id: '5', name: 'v1', releaseDate: '2027-01-29', projectKey: 'MOB' };
const FV = [{ id: '5', name: 'v1', releaseDate: '2027-01-29' }];
const n = (key, extra = {}) => ({
  key, summary: `S ${key}`, project: { key: key.split('-')[0], name: key.split('-')[0] },
  status: { name: 'To Do', category: 'new' }, type: { name: 'Story' }, priority: { name: 'Medium' },
  assignee: { accountId: 'a', displayName: 'A' }, updated: `${MONDAY}T09:00:00.000Z`, links: [], fixVersions: [], ...extra,
});
const evaluate = (nodes, versionKeys) => {
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY });
  return { graph, forecast, report: evaluateRelease({ version: V, graph, forecast, versionKeys, openPrKeys: new Set(), devArtifacts: null }, { today: MONDAY }) };
};

test('an epic blocker that itself waits on one of the epic\'s stories is not a loop', () => {
  // MOB-2 (in epic MOB-1) blocks PLT-1, and PLT-1 blocks the epic.
  const nodes = [
    n('MOB-1', { type: { name: 'Epic' }, fixVersions: FV }),
    n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-08', links: [out('PLT-1')], fixVersions: FV }),
    n('PLT-1', { dueDate: '2027-01-15', links: [out('MOB-1')] }),
  ];
  const { graph, forecast, report } = evaluate(nodes, ['MOB-1', 'MOB-2']);
  assert.deepEqual(graph.order().cycles, []);
  assert.equal(forecast.get('PLT-1').inCycle, false);
  assert.notEqual(report.checks.find((c) => c.id === 'loops')?.status, 'fail');
  // The real order still holds: a slip on MOB-2 moves PLT-1, then the epic.
  const slipped = computeForecast(graph, { today: MONDAY, overrides: { 'MOB-2': { shiftDays: 10 } } });
  assert.ok(slipped.get('PLT-1').finish > forecast.get('PLT-1').finish);
  assert.ok(slipped.get('MOB-1').finish >= slipped.get('PLT-1').finish);
});

test('a loop with a done issue in it does not fail the loops gate', () => {
  const nodes = [
    n('R-1', { status: DONE, resolutionDate: '2027-01-01', links: [out('R-2')], fixVersions: FV }),
    n('R-2', { dueDate: '2027-01-08', links: [out('R-1')], fixVersions: FV }),
  ];
  const { report } = evaluate(nodes, ['R-1', 'R-2']);
  assert.notEqual(report.checks.find((c) => c.id === 'loops')?.status, 'fail');
  assert.notEqual(report.verdict, 'notReady');
});

test('a loop of two open issues still fails the gate', () => {
  const nodes = [n('R-1', { links: [out('R-2')], fixVersions: FV }), n('R-2', { links: [out('R-1')], fixVersions: FV })];
  const { report } = evaluate(nodes, ['R-1', 'R-2']);
  assert.equal(report.checks.find((c) => c.id === 'loops').status, 'fail');
});

test('an epic\'s own stories are not dependencies outside the release', () => {
  const nodes = [
    n('MOB-1', { type: { name: 'Epic' }, fixVersions: FV }),
    n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-08' }),
    n('MOB-3', { parentKey: 'MOB-1', dueDate: '2027-01-12' }),
  ];
  const { report } = evaluate(nodes, ['MOB-1']);
  assert.equal(report.checks.find((c) => c.id === 'external').status, 'pass');
});

test('an epic held only by its own story is not "at risk because of other work"', () => {
  const nodes = [
    n('MOB-1', { type: { name: 'Epic' }, dueDate: '2027-01-06' }),
    n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-08' }),
  ];
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY });
  const radar = buildRadar(graph, forecast, { projectKey: 'MOB' });
  assert.ok(!radar.atRisk.some((r) => r.key === 'MOB-1'));
});

test('an undated epic with open stories takes its date from them, and is not "unplanned"', () => {
  const nodes = [
    n('MOB-1', { type: { name: 'Epic' } }),
    n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-05' }),
  ];
  const graph = new DependencyGraph(nodes);
  const fc = computeForecast(graph, { today: MONDAY });
  assert.equal(fc.get('MOB-1').unplanned, false);
  assert.equal(fc.get('MOB-1').lowConfidence, false);
  assert.equal(fc.get('MOB-1').finish, '2027-01-05');
  assert.equal(fc.get('MOB-1').commitmentSource, 'children');
});

test('an undated epic whose stories are all done falls back to an estimate', () => {
  const nodes = [n('MOB-1', { type: { name: 'Epic' } }), n('MOB-2', { parentKey: 'MOB-1', status: DONE, resolutionDate: '2027-01-01' })];
  const fc = computeForecast(new DependencyGraph(nodes), { today: MONDAY });
  assert.equal(fc.get('MOB-1').unplanned, true);
});

test('a time estimate fully logged (remaining 0) means about a day left, not the whole estimate', () => {
  const raw = { key: 'K-1', fields: { summary: 's', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, issuetype: { name: 'Task' }, project: { key: 'K', name: 'K' }, timeoriginalestimate: 40 * 3600, timeestimate: 0, issuelinks: [] } };
  const node = normalizeIssue(raw, {}, {});
  assert.equal(node.remainingDays, 0);
  assert.equal(remainingDays(node), 1);
});

test('one open issue reads in the singular', () => {
  const nodes = [n('K-1', { dueDate: '2027-01-06', fixVersions: FV })];
  const { report } = evaluate(nodes, ['K-1']);
  assert.equal(report.checks.find((c) => c.id === 'forecast').summary, 'The 1 open issue is forecast to land by 2027-01-29.');
});

test('impact summary: a missing slip is 0 days, a negative one moves earlier', () => {
  const graph = new DependencyGraph([n('A-1')]);
  assert.match(summarizeImpact(graph, 'A-1', {}, [], []), /slips 0 working days/);
  assert.match(summarizeImpact(graph, 'A-1', { shiftDays: -3 }, [], []), /moves 3 working days earlier/);
  assert.match(summarizeImpact(graph, 'A-1', { shiftDays: -1 }, [], []), /moves 1 working day earlier/);
});

test('new-blocker comment names the missed due date when that comes first', () => {
  const t = adfToText(buildNewBlockerComment({ blocker: { key: 'P-1', finish: '2027-01-13' }, target: { key: 'A-4', afterFinish: '2027-01-14', needBy: '2027-01-20', dueDate: '2027-01-11', pastDue: true, delayDays: 3, noticeDays: 5 }, mentionAssignee: false }));
  assert.match(t, /can't finish before 2027-01-14, past its own due date 2027-01-11:/);
  assert.match(t, /5 working days before 2027-01-11/);
});

test('an undated epic with a future start still finishes with its stories, not before it starts', () => {
  const nodes = [n('MOB-1', { type: { name: 'Epic' }, startDate: '2027-01-11' }), n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-15' })];
  const fc = computeForecast(new DependencyGraph(nodes), { today: MONDAY });
  assert.equal(fc.get('MOB-1').finish, '2027-01-15');
  assert.ok(!fc.get('MOB-1').startConstrained);
});

test('an epic in a loop with its own story is not a container with a confident date', () => {
  const nodes = [n('MOB-1', { type: { name: 'Epic' }, links: [out('MOB-2')] }), n('MOB-2', { parentKey: 'MOB-1', dueDate: '2027-01-08' })];
  const fc = computeForecast(new DependencyGraph(nodes), { today: MONDAY });
  assert.notEqual(fc.get('MOB-1').commitmentSource, 'children');
  assert.equal(fc.get('MOB-1').lowConfidence, true);
});
