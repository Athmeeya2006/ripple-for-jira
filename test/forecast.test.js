import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast, criticalChain, remainingDays, worseState, STATE_ORDER, DEFAULT_FORECAST_SETTINGS } from '../src/core/forecast.js';
import { addWorkdays } from '../src/core/dates.js';
import { demoNodes } from '../src/demo/spec.js';

const MON = '2027-01-04'; // today in most tests
const SAT = '2027-01-09';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const DEPENDS = { name: 'Dependency', inward: 'is depended on by', outward: 'depends on' };

const blocks = (key) => ({ type: BLOCKS, direction: 'outward', key });
const dependsOn = (key) => ({ type: DEPENDS, direction: 'outward', key });
const DONE = { name: 'Done', category: 'done' };
const IN_PROGRESS = { name: 'In Progress', category: 'indeterminate' };
const node = (key, extra = {}) => ({ key, status: { name: 'To Do', category: 'new' }, links: [], fixVersions: [], ...extra });
const version = (id, name, releaseDate, released = false) => ({ id, name, releaseDate, released });

/** Forecast a list of nodes. graphSettings go to the graph, everything else to computeForecast. */
function forecast(nodes, { graphSettings, ...options } = {}) {
  return computeForecast(new DependencyGraph(nodes, graphSettings), { today: MON, ...options });
}

// ---------------------------------------------------------------- remainingDays

const remainingCases = [
  ['a done issue has nothing left', node('A', { status: DONE, estimateDays: 5 }), 0],
  ['remaining time is rounded up', node('A', { remainingDays: 1.2 }), 2],
  ['remaining time wins over the original estimate', node('A', { remainingDays: 3, estimateDays: 10 }), 3],
  ['a negative remaining time falls back to the estimate', node('A', { remainingDays: -1, estimateDays: 4 }), 4],
  ['the estimate is used when no time is left recorded', node('A', { estimateDays: 3 }), 3],
  ['no estimate uses the default', node('A'), DEFAULT_FORECAST_SETTINGS.defaultEstimateDays],
  ['an issue in progress has half its estimate left', node('A', { status: IN_PROGRESS, estimateDays: 4 }), 2],
  ['half of an odd estimate is rounded up', node('A', { status: IN_PROGRESS, estimateDays: 3 }), 2],
  ['an issue in progress always has at least a day left', node('A', { status: IN_PROGRESS, estimateDays: 1 }), 1],
  ['a fraction of a day counts as a whole day', node('A', { estimateDays: 0.3 }), 1],
];
for (const [name, n, expected] of remainingCases) {
  test(`remainingDays: ${name}`, () => assert.equal(remainingDays(n), expected));
}

test('remainingDays: the default estimate comes from settings', () => {
  assert.equal(remainingDays(node('A'), { ...DEFAULT_FORECAST_SETTINGS, defaultEstimateDays: 5 }), 5);
});

// ---------------------------------------------------------------- a single issue

test('forecast: an issue due in the future finishes on its due date with zero slack', () => {
  const f = forecast([node('A', { dueDate: '2027-01-08' })]).get('A');
  assert.equal(f.commitment, '2027-01-08');
  assert.equal(f.commitmentSource, 'due');
  assert.equal(f.finish, '2027-01-08');
  assert.equal(f.needBy, '2027-01-08');
  assert.deepEqual(f.needBySource, { kind: 'due' });
  assert.equal(f.slack, 0);
  assert.equal(f.overdue, false);
});

test('forecast: finishing exactly on its own due date is on track, not tight', () => {
  assert.equal(forecast([node('A', { dueDate: '2027-01-08' })]).get('A').state, 'onTrack');
});

test('forecast: a due date on a Saturday means done by the Friday before', () => {
  const f = forecast([node('A', { dueDate: SAT })]).get('A');
  assert.equal(f.commitment, '2027-01-08');
  assert.equal(f.finish, '2027-01-08');
  assert.equal(f.needBy, '2027-01-08');
});

test('forecast: an overdue issue is late even with no release', () => {
  const f = forecast([node('A', { dueDate: '2026-12-30' })]).get('A');
  assert.equal(f.overdue, true);
  assert.equal(f.finish, MON); // it can't be done before today
  assert.equal(f.slack, -3); // 31 Dec, 1 Jan and 4 Jan
  assert.equal(f.state, 'late');
});

test('forecast: an issue due on today\'s Saturday is not overdue, but is late for its Friday deadline', () => {
  const f = forecast([node('A', { dueDate: SAT })], { today: SAT }).get('A');
  assert.equal(f.overdue, false);
  assert.equal(f.finish, '2027-01-11');
  assert.equal(f.needBy, '2027-01-08');
  assert.equal(f.state, 'late');
});

test('forecast: today can be given as a Jira timestamp', () => {
  const f = forecast([node('A', { dueDate: '2027-01-04' })], { today: '2027-01-04T22:00:00.000-0500' }).get('A');
  assert.equal(f.overdue, false);
  assert.equal(f.finish, MON);
});

test('forecast: an unplanned issue finishes its estimate after today and has no deadline', () => {
  const f = forecast([node('A', { estimateDays: 3 })]).get('A');
  assert.equal(f.finish, '2027-01-07');
  assert.equal(f.unplanned, true);
  assert.equal(f.lowConfidence, true);
  assert.equal(f.commitment, null);
  assert.equal(f.commitmentSource, 'estimate');
  assert.equal(f.needBy, null);
  assert.equal(f.slack, null);
  assert.equal(f.state, 'noDeadline');
});

test('forecast: an unplanned issue looked at on a Saturday starts counting on Monday', () => {
  assert.equal(forecast([node('A', { estimateDays: 1 })], { today: SAT }).get('A').finish, '2027-01-11');
});

// ---------------------------------------------------------------- sprints as commitments

const sprintCases = [
  ['an active sprint end is the commitment when there is no due date', { sprint: { state: 'active', endDate: '2027-01-15' } }, '2027-01-15', 'sprint'],
  ['a future sprint end also counts', { sprint: { state: 'future', endDate: '2027-01-22' } }, '2027-01-22', 'sprint'],
  ['a closed sprint is ignored', { sprint: { state: 'closed', endDate: '2027-01-15' }, estimateDays: 1 }, null, 'estimate'],
  ['a due date wins over the sprint end', { dueDate: '2027-01-08', sprint: { state: 'active', endDate: '2027-01-15' } }, '2027-01-08', 'due'],
];
for (const [name, extra, commitment, source] of sprintCases) {
  test(`forecast: ${name}`, () => {
    const f = forecast([node('A', extra)]).get('A');
    assert.equal(f.commitment, commitment);
    assert.equal(f.commitmentSource, source);
  });
}

test('forecast: a sprint end is a commitment, not a deadline', () => {
  const f = forecast([node('A', { sprint: { state: 'active', endDate: '2027-01-15' } })]).get('A');
  assert.equal(f.finish, '2027-01-15');
  assert.equal(f.needBy, null);
  assert.equal(f.state, 'noDeadline');
});

test('forecast: a sprint that already ended makes the issue late with no deadline', () => {
  const f = forecast([node('A', { sprint: { state: 'active', endDate: '2026-12-31' } })]).get('A');
  assert.equal(f.overdue, true);
  assert.equal(f.slack, null);
  assert.equal(f.state, 'late');
});

// ---------------------------------------------------------------- what-if overrides

test('forecast: a what-if date past the due date makes the issue late', () => {
  const f = forecast([node('A', { dueDate: '2027-01-08' })], { overrides: { A: { commitment: '2027-01-20' } } }).get('A');
  assert.equal(f.commitmentSource, 'whatIf');
  assert.equal(f.finish, '2027-01-20');
  assert.equal(f.needBy, '2027-01-08');
  assert.equal(f.pushedPastDue, true);
  assert.equal(f.slack, -8);
  assert.equal(f.state, 'late');
});

test('forecast: a slip moves a dated issue by working days', () => {
  const f = forecast([node('A', { dueDate: '2027-01-08' })], { overrides: { A: { shiftDays: 3 } } }).get('A');
  assert.equal(f.commitment, '2027-01-13');
  assert.equal(f.finish, '2027-01-13');
});

test('forecast: a slip adds to an unplanned issue\'s estimate', () => {
  const f = forecast([node('A', { estimateDays: 2 })], { overrides: { A: { shiftDays: 3 } } }).get('A');
  assert.equal(f.finish, '2027-01-11');
});

test('forecast: an override for another issue changes nothing here', () => {
  const f = forecast([node('A', { dueDate: '2027-01-08' })], { overrides: { Z: { shiftDays: 9 } } }).get('A');
  assert.equal(f.finish, '2027-01-08');
});

// ---------------------------------------------------------------- planned start dates

const startCases = [
  ['work that starts later finishes start + effort', { startDate: '2027-01-18', estimateDays: 3 }, '2027-01-20', true],
  ['a start on a Saturday counts from Monday', { startDate: '2027-01-16', estimateDays: 1 }, '2027-01-18', true],
  ['a start that still fits before the due date changes nothing', { startDate: '2027-01-18', estimateDays: 3, dueDate: '2027-01-25' }, '2027-01-25', undefined],
  ['a start date in the past is ignored', { startDate: '2026-12-28', estimateDays: 3 }, '2027-01-07', undefined],
  ['work already in progress ignores its start date', { startDate: '2027-01-18', estimateDays: 4, status: IN_PROGRESS }, '2027-01-06', undefined],
];
for (const [name, extra, finish, constrained] of startCases) {
  test(`forecast: start dates - ${name}`, () => {
    const f = forecast([node('A', extra)]).get('A');
    assert.equal(f.finish, finish);
    assert.equal(f.startConstrained, constrained);
  });
}

// ---------------------------------------------------------------- blockers

test('forecast: a chain of blockers pushes each issue by its own effort', () => {
  const fc = forecast([
    node('A', { dueDate: '2027-01-07', links: [blocks('B')] }),
    node('B', { dueDate: '2027-01-07', estimateDays: 1, links: [blocks('C')] }),
    node('C', { dueDate: '2027-01-07', estimateDays: 2 }),
  ]);
  assert.equal(fc.get('B').finish, '2027-01-08');
  assert.equal(fc.get('C').finish, '2027-01-12'); // over the weekend
  assert.equal(fc.get('C').pushedDays, 3);
  assert.deepEqual(criticalChain(fc, 'C'), ['B', 'A']);
});

test('forecast: a blocker that finishes in time does not push', () => {
  const f = forecast([node('A', { dueDate: '2027-01-05', links: [blocks('B')] }), node('B', { dueDate: '2027-01-15', estimateDays: 2 })]).get('B');
  assert.equal(f.finish, '2027-01-15');
  assert.equal(f.drivenBy, null);
  assert.equal(f.pushedDays, 0);
});

test('forecast: with two blockers the later one drives the date', () => {
  const f = forecast([
    node('A', { dueDate: '2027-01-06', links: [blocks('C')] }),
    node('B', { dueDate: '2027-01-11', links: [blocks('C')] }),
    node('C', { dueDate: MON, estimateDays: 1 }),
  ]).get('C');
  assert.equal(f.finish, '2027-01-12');
  assert.equal(f.drivenBy, 'B');
  assert.equal(f.overdue, false);
});

test('forecast: a "depends on" link across projects pushes like a Blocks link', () => {
  const fc = forecast([node('PLAT-1', { dueDate: '2027-01-08' }), node('APP-1', { dueDate: '2027-01-08', estimateDays: 2, links: [dependsOn('PLAT-1')] })]);
  assert.equal(fc.get('APP-1').finish, '2027-01-12');
  assert.equal(fc.get('APP-1').drivenBy, 'PLAT-1');
});

test('forecast: an unplanned blocker lowers confidence all the way down', () => {
  const fc = forecast([
    node('U', { estimateDays: 2, links: [blocks('D')] }),
    node('D', { dueDate: '2027-01-20', links: [blocks('E')] }),
    node('E', { dueDate: '2027-01-25' }),
  ]);
  assert.equal(fc.get('D').lowConfidence, true);
  assert.equal(fc.get('E').lowConfidence, true);
});

test('forecast: holidays in settings delay a pushed issue', () => {
  const nodes = [node('A', { dueDate: '2027-01-08', links: [blocks('B')] }), node('B', { dueDate: MON, estimateDays: 2 })];
  assert.equal(forecast(nodes).get('B').finish, '2027-01-12');
  assert.equal(forecast(nodes, { settings: { holidays: ['2027-01-11'] } }).get('B').finish, '2027-01-13');
});

test('forecast: a Sunday-Thursday week schedules work on Sunday', () => {
  const nodes = [node('A', { dueDate: '2027-01-07', links: [blocks('B')] }), node('B', { dueDate: MON, estimateDays: 1 })];
  assert.equal(forecast(nodes, { settings: { workdays: [0, 1, 2, 3, 4] } }).get('B').finish, '2027-01-10');
});

// ---------------------------------------------------------------- done issues

test('forecast: a done issue finished on its resolution day', () => {
  const f = forecast([node('A', { status: DONE, resolutionDate: '2027-01-01', dueDate: '2026-12-20' })]).get('A');
  assert.equal(f.state, 'done');
  assert.equal(f.finish, '2027-01-01');
  assert.equal(f.remaining, 0);
  assert.equal(f.commitment, null);
  assert.equal(f.commitmentSource, 'done');
  assert.equal(f.needBy, undefined);
});

test('forecast: a done issue with no resolution day uses the written day it was last updated', () => {
  assert.equal(forecast([node('A', { status: DONE, updated: '2027-01-02T23:00:00.000-0500' })]).get('A').finish, '2027-01-02');
});

test('forecast: a done issue with no dates at all finished today', () => {
  assert.equal(forecast([node('A', { status: DONE })]).get('A').finish, MON);
});

test('forecast: a done blocker never pushes its dependent', () => {
  const f = forecast([node('A', { status: DONE, resolutionDate: '2027-03-01', links: [blocks('B')] }), node('B', { dueDate: '2027-01-08' })]).get('B');
  assert.equal(f.finish, '2027-01-08');
  assert.equal(f.drivenBy, null);
});

// ---------------------------------------------------------------- epics

function epic(childExtra = {}) {
  return [
    node('E', { type: { name: 'Epic' }, dueDate: '2027-01-15' }),
    node('S1', { parentKey: 'E', dueDate: '2027-01-12', estimateDays: 2 }),
    node('S2', { parentKey: 'E', dueDate: '2027-01-20', estimateDays: 3, ...childExtra }),
  ];
}

test('forecast: an epic finishes when its last story does, with no extra work', () => {
  const f = forecast(epic()).get('E');
  assert.equal(f.finish, '2027-01-20');
  assert.equal(f.drivenBy, 'S2');
  assert.equal(f.state, 'late');
});

test('forecast: a done story does not hold up its epic', () => {
  const f = forecast(epic({ status: DONE, resolutionDate: '2027-01-02' })).get('E');
  assert.equal(f.finish, '2027-01-15');
  assert.equal(f.state, 'onTrack');
});

test('forecast: a story is needed by its epic\'s date', () => {
  const f = forecast(epic()).get('S1');
  assert.equal(f.needBy, '2027-01-15');
  assert.deepEqual(f.needBySource, { kind: 'downstream', key: 'E' });
});

test('forecast: what blocks an epic pushes the stories inside it', () => {
  const nodes = [
    node('X', { dueDate: '2027-01-08', links: [blocks('E')] }),
    node('E', { type: { name: 'Epic' }, dueDate: '2027-01-15' }),
    node('S', { parentKey: 'E', dueDate: '2027-01-06', estimateDays: 2 }),
  ];
  const f = forecast(nodes).get('S');
  assert.equal(f.finish, '2027-01-12');
  assert.equal(f.drivenBy, 'X');
  assert.equal(forecast(nodes, { graphSettings: { hierarchy: false } }).get('S').finish, '2027-01-06');
});

// ---------------------------------------------------------------- loops

test('forecast: issues in a loop are flagged and do not push each other', () => {
  const fc = forecast([
    node('A', { dueDate: '2027-01-06', estimateDays: 3, links: [blocks('B')] }),
    node('B', { dueDate: '2027-01-07', estimateDays: 3, links: [blocks('A'), blocks('C')] }),
    node('C', { dueDate: '2027-01-07', estimateDays: 1 }),
  ]);
  assert.equal(fc.get('A').inCycle, true);
  assert.equal(fc.get('B').inCycle, true);
  assert.equal(fc.get('C').inCycle, false);
  assert.equal(fc.get('A').finish, '2027-01-06');
  assert.equal(fc.get('B').finish, '2027-01-07');
  assert.equal(fc.get('A').drivenBy, null);
  assert.equal(fc.get('C').finish, '2027-01-08'); // the loop still pushes what is outside it
  assert.equal(fc.get('B').needBy, '2027-01-06'); // needed by C, but not by A
  assert.deepEqual(fc.get('A').needBySource, { kind: 'due' });
});

// ---------------------------------------------------------------- need-by dates

test('forecast: the earliest unreleased version with a date sets the need-by date', () => {
  const f = forecast([node('R', { estimateDays: 2, fixVersions: [
    version('10', '1.0', '2027-01-05', true),
    version('20', '2.0', '2027-01-22'),
    version('15', '1.5', '2027-01-16'), // a Saturday
    { id: '30', name: 'Someday', released: false },
  ] })]).get('R');
  assert.equal(f.needBy, '2027-01-15'); // the Friday before the Saturday release
  assert.deepEqual(f.needBySource, { kind: 'release', version: '1.5', versionId: '15' });
  assert.equal(f.slack, 7);
  assert.equal(f.state, 'onTrack');
});

test('forecast: a dependent needs its blocker done its own effort earlier', () => {
  const fc = forecast([node('A', { links: [blocks('B')] }), node('B', { dueDate: '2027-01-15', estimateDays: 3 })]);
  assert.equal(fc.get('A').needBy, '2027-01-12');
  assert.deepEqual(fc.get('A').needBySource, { kind: 'downstream', key: 'B' });
});

test('forecast: need-by dates travel up a chain of dependents', () => {
  const fc = forecast([
    node('A', { links: [blocks('B')] }),
    node('B', { estimateDays: 3, links: [blocks('C')] }),
    node('C', { dueDate: '2027-01-20', estimateDays: 2 }),
  ]);
  assert.equal(fc.get('B').needBy, '2027-01-18');
  assert.equal(fc.get('A').needBy, '2027-01-13');
});

test('forecast: a dependent with no deadline creates no need', () => {
  const f = forecast([node('A', { estimateDays: 1, links: [blocks('B')] }), node('B', { estimateDays: 1 })]).get('A');
  assert.equal(f.needBy, null);
  assert.equal(f.state, 'noDeadline');
});

test('forecast: a done dependent creates no need', () => {
  const f = forecast([node('A', { estimateDays: 1, links: [blocks('B')] }), node('B', { status: DONE, dueDate: '2027-01-05' })]).get('A');
  assert.equal(f.needBy, null);
});

test('forecast: the earliest need wins between a release and a dependent', () => {
  const f = forecast([
    node('A', { dueDate: '2027-01-06', fixVersions: [version('1', '2.0', '2027-01-22')], links: [blocks('B')] }),
    node('B', { dueDate: '2027-01-12', estimateDays: 2 }),
  ]).get('A');
  assert.equal(f.needBy, '2027-01-08');
  assert.equal(f.needBySource.kind, 'downstream');
});

test('forecast: an issue\'s own due date limits what its blockers may take', () => {
  const fc = forecast([
    node('Z', { links: [blocks('A')] }),
    node('A', { dueDate: '2027-01-08', estimateDays: 2, fixVersions: [version('1', '2.0', '2027-01-22')] }),
  ]);
  assert.equal(fc.get('A').latestFinish, '2027-01-08');
  assert.equal(fc.get('A').needBy, '2027-01-22');
  assert.equal(fc.get('A').slack, 10);
  assert.equal(fc.get('Z').needBy, '2027-01-06');
});

// ---------------------------------------------------------------- tight

const tightCases = [
  ['one day of slack before a release is tight', '2027-01-07', '2027-01-08', undefined, 1, 'tight'],
  ['zero slack before a release is tight', '2027-01-08', '2027-01-08', undefined, 0, 'tight'],
  ['two days of slack is on track at the default threshold', '2027-01-06', '2027-01-08', undefined, 2, 'onTrack'],
  ['two days of slack is tight with a threshold of 2', '2027-01-06', '2027-01-08', 2, 2, 'tight'],
  ['one day of slack is on track with a threshold of 0', '2027-01-07', '2027-01-08', 0, 1, 'onTrack'],
];
for (const [name, due, release, threshold, slack, state] of tightCases) {
  test(`forecast: tight - ${name}`, () => {
    const settings = threshold === undefined ? {} : { tightThresholdDays: threshold };
    const f = forecast([node('A', { dueDate: due, fixVersions: [version('1', '1.0', release)] })], { settings }).get('A');
    assert.equal(f.slack, slack);
    assert.equal(f.state, state);
  });
}

// ---------------------------------------------------------------- bad input

test('forecast: an issue whose due date is not a real day is treated as undated', () => {
  const f = forecast([node('A', { dueDate: '2027-02-30', estimateDays: 2 })]).get('A');
  assert.equal(f.unplanned, true);
  assert.equal(f.needBy, null);
});

// ---------------------------------------------------------------- criticalChain and states

test('criticalChain: respects the limit and stops at loops and unknown keys', () => {
  const fc = new Map([['A', { drivenBy: 'B' }], ['B', { drivenBy: 'C' }], ['C', { drivenBy: 'A' }]]);
  assert.deepEqual(criticalChain(fc, 'A'), ['B', 'C']);
  assert.deepEqual(criticalChain(fc, 'A', 1), ['B']);
  assert.deepEqual(criticalChain(fc, 'Z'), []);
});

test('worseState: picks the more urgent of two states', () => {
  assert.equal(worseState('onTrack', 'late'), 'late');
  assert.equal(worseState('tight', 'noDeadline'), 'tight');
  assert.equal(worseState('done', 'onTrack'), 'onTrack');
  assert.deepEqual(Object.keys(STATE_ORDER).sort((a, b) => STATE_ORDER[a] - STATE_ORDER[b]), ['late', 'tight', 'noDeadline', 'onTrack', 'done']);
});

test('demo: every issue gets an entry and the epic is no earlier than its stories', () => {
  const nodes = demoNodes({ today: MON, addWorkdays });
  const g = new DependencyGraph(nodes);
  const fc = computeForecast(g, { today: MON });
  assert.equal(fc.size, nodes.length);
  const epicNode = nodes.find((n) => n.type.name === 'Epic');
  for (const story of nodes.filter((n) => n.parentKey === epicNode.key)) {
    assert.ok(fc.get(epicNode.key).finish >= fc.get(story.key).finish, `${epicNode.key} finishes before ${story.key}`);
  }
});
