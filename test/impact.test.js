import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast } from '../src/core/forecast.js';
import { simulateSlip, diffDownstream, diffImprovements, releasesAtRisk, summarizeImpact, groupBy } from '../src/core/impact.js';
import { demoNodes, DEMO_SLIP } from '../src/demo/spec.js';

const MONDAY = '2027-01-04';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const blocks = (key) => ({ type: BLOCKS, direction: 'outward', key });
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
const release = (extra = {}) => ({ id: '9', name: '2.0', releaseDate: '2027-01-14', released: false, ...extra });

// P-1 -> Q-1 -> R-1 (R-1 in release 2.0 on 14 Jan), Z-1 unrelated.
// Baseline: P-1 6 Jan, Q-1 11 Jan, R-1 14 Jan; each has one working day of slack or less.
function chain() {
  return new DependencyGraph([
    node('P-1', { dueDate: '2027-01-06', estimateDays: 2, links: [blocks('Q-1')] }),
    node('Q-1', { dueDate: '2027-01-11', estimateDays: 2, links: [blocks('R-1')] }),
    node('R-1', { dueDate: '2027-01-14', estimateDays: 2, fixVersions: [release()] }),
    node('Z-1', { dueDate: '2027-01-06' }),
  ]);
}

// Diamond: A blocks B (short) and C (long); both block D.
function diamond() {
  return new DependencyGraph([
    node('A-1', { dueDate: '2027-01-05', estimateDays: 1, links: [blocks('B-1'), blocks('C-1')] }),
    node('B-1', { dueDate: '2027-01-06', estimateDays: 1, links: [blocks('D-1')] }),
    node('C-1', { dueDate: '2027-01-11', estimateDays: 4, links: [blocks('D-1')] }),
    node('D-1', { dueDate: '2027-01-12', estimateDays: 1 }),
  ]);
}

function demo() {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const byRef = Object.fromEntries(nodes.map((n) => [n.ref, n.key]));
  return { nodes, graph: new DependencyGraph(nodes), byRef };
}

// ------------------------------------------------------------ simulateSlip

test('simulateSlip: unknown issue throws a clear error', () => {
  assert.throws(() => simulateSlip(chain(), 'NOPE-1', { shiftDays: 2 }, { today: MONDAY }), /NOPE-1 is not in the dependency graph/);
});

test('simulateSlip: a slip of 0 days changes nothing', () => {
  const r = simulateSlip(chain(), 'P-1', { shiftDays: 0 }, { today: MONDAY });
  assert.deepEqual(r.affected, []);
  assert.deepEqual(r.releases, []);
  assert.match(r.summary, /nothing downstream moves/);
});

test('simulateSlip: a change with no shiftDays and no date is treated as no slip', () => {
  const r = simulateSlip(chain(), 'P-1', {}, { today: MONDAY });
  assert.deepEqual(r.affected, []);
});

test('simulateSlip: returns before and after forecasts as maps', () => {
  const r = simulateSlip(chain(), 'P-1', { shiftDays: 5 }, { today: MONDAY });
  assert.ok(r.before instanceof Map && r.after instanceof Map);
  assert.equal(r.before.get('P-1').finish, '2027-01-06');
  assert.equal(r.after.get('P-1').finish, '2027-01-13');
  assert.equal(r.key, 'P-1');
  assert.deepEqual(r.change, { shiftDays: 5 });
});

test('simulateSlip: a slip absorbed by slack moves only the source', () => {
  const r = simulateSlip(chain(), 'P-1', { shiftDays: 1 }, { today: MONDAY });
  assert.deepEqual(r.affected.map((a) => a.key), ['P-1']);
  assert.equal(r.affected[0].isSource, true);
  assert.equal(r.affected[0].delayDays, 1);
  assert.deepEqual(r.releases, []);
  assert.match(r.summary, /If P-1 slips 1 working day, nothing downstream moves/);
});

test('simulateSlip: a 2-day slip reaches Q-1 but R-1 still absorbs it', () => {
  const r = simulateSlip(chain(), 'P-1', { shiftDays: 2 }, { today: MONDAY });
  assert.deepEqual(r.affected.map((a) => a.key).sort(), ['P-1', 'Q-1']);
  const q = r.affected.find((a) => a.key === 'Q-1');
  assert.equal(q.beforeFinish, '2027-01-11');
  assert.equal(q.afterFinish, '2027-01-12');
  assert.equal(q.delayDays, 1);
  assert.equal(q.afterState, 'late');
  assert.equal(q.becameLate, true);
  assert.deepEqual(r.releases, []);
});

test('simulateSlip: a 5-day slip ripples to the end and puts the release at risk', () => {
  const r = simulateSlip(chain(), 'P-1', { shiftDays: 5 }, { today: MONDAY });
  const byKey = Object.fromEntries(r.affected.map((a) => [a.key, a]));
  assert.equal(byKey['Q-1'].afterFinish, '2027-01-15');
  assert.equal(byKey['R-1'].afterFinish, '2027-01-19');
  assert.equal(byKey['R-1'].delayDays, 3);
  assert.equal(byKey['R-1'].distance, 2);
  assert.equal(byKey['Q-1'].distance, 1);
  assert.equal(byKey['P-1'].distance, 0);
  assert.deepEqual(byKey['R-1'].chain, ['Q-1', 'P-1']);
  assert.equal(r.releases.length, 1);
  assert.equal(r.releases[0].afterLatest, '2027-01-19');
  assert.equal(r.releases[0].newlyLate, true);
  assert.ok(!byKey['Z-1'], 'an unrelated issue never moves');
});

test('simulateSlip: affected entries carry the details a comment needs', () => {
  const g = new DependencyGraph([
    node('P-1', { dueDate: '2027-01-06', estimateDays: 2, links: [blocks('Q-1')] }),
    node('Q-1', { dueDate: '2027-01-07', estimateDays: 1, team: { name: 'Blue' }, assignee: { accountId: 'x', displayName: 'Kim' } }),
  ]);
  const r = simulateSlip(g, 'P-1', { shiftDays: 3 }, { today: MONDAY });
  const q = r.affected.find((a) => a.key === 'Q-1');
  assert.equal(q.summary, 'Summary of Q-1');
  assert.equal(q.projectKey, 'Q');
  assert.equal(q.projectName, 'Project Q');
  assert.equal(q.team, 'Blue');
  assert.deepEqual(q.assignee, { accountId: 'x', displayName: 'Kim' });
  assert.equal(q.isSource, false);
  assert.equal(q.needBySource.kind, 'due');
  assert.equal(q.slack, -3);
});

test('simulateSlip: a slip over a weekend counts working days, not calendar days', () => {
  const g = new DependencyGraph([node('W-1', { dueDate: '2027-01-08', links: [blocks('W-2')] }), node('W-2', { dueDate: '2027-01-08', estimateDays: 1 })]);
  const r = simulateSlip(g, 'W-1', { shiftDays: 1 }, { today: MONDAY });
  const src = r.affected.find((a) => a.key === 'W-1');
  assert.equal(src.afterFinish, '2027-01-11');
  assert.equal(src.delayDays, 1);
  const dep = r.affected.find((a) => a.key === 'W-2');
  assert.equal(dep.afterFinish, '2027-01-12');
  assert.equal(dep.delayDays, 1);
});

test('simulateSlip: a holiday in the calendar is skipped by the slip', () => {
  const g = new DependencyGraph([node('H-1', { dueDate: '2027-01-08' })]);
  const r = simulateSlip(g, 'H-1', { shiftDays: 1 }, { today: MONDAY, settings: { holidays: ['2027-01-11'] } });
  assert.equal(r.affected[0].afterFinish, '2027-01-12');
  assert.equal(r.affected[0].delayDays, 1, 'the holiday is not counted as a day of delay');
});

test('simulateSlip: a custom work week changes the landing day', () => {
  const g = new DependencyGraph([node('S-1', { dueDate: '2027-01-07' })]); // Thursday
  const r = simulateSlip(g, 'S-1', { shiftDays: 1 }, { today: MONDAY, settings: { workdays: [0, 1, 2, 3, 4] } });
  assert.equal(r.affected[0].afterFinish, '2027-01-10'); // Sunday is a working day here
  assert.equal(r.affected[0].delayDays, 1);
});

test('simulateSlip: diamond graphs take the later of the two paths', () => {
  const r = simulateSlip(diamond(), 'A-1', { shiftDays: 3 }, { today: MONDAY });
  const d = r.affected.find((a) => a.key === 'D-1');
  assert.equal(d.afterFinish, '2027-01-15');
  assert.equal(d.delayDays, 3);
  assert.deepEqual(d.chain, ['C-1', 'A-1']);
  assert.equal(r.after.get('D-1').drivenBy, 'C-1');
});

test('simulateSlip: diamond, the short path alone is absorbed', () => {
  const g = diamond();
  const r = simulateSlip(g, 'B-1', { shiftDays: 3 }, { today: MONDAY });
  // B-1 moves to 11 Jan; D-1 could start after that and still land 12 Jan.
  assert.deepEqual(r.affected.map((a) => a.key), ['B-1']);
});

test('simulateSlip: each downstream issue appears once in a diamond', () => {
  const r = simulateSlip(diamond(), 'A-1', { shiftDays: 5 }, { today: MONDAY });
  const keys = r.affected.map((a) => a.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual([...keys].sort(), ['A-1', 'B-1', 'C-1', 'D-1']);
});

test('simulateSlip: newDate moves the commitment to that date', () => {
  const r = simulateSlip(chain(), 'P-1', { newDate: '2027-01-13' }, { today: MONDAY });
  assert.equal(r.after.get('P-1').finish, '2027-01-13');
  assert.equal(r.after.get('P-1').commitmentSource, 'whatIf');
  assert.match(r.summary, /^If P-1 moves to 2027-01-13, 2 downstream issues move/);
});

test('simulateSlip: newDate on a weekend means done by the Friday before', () => {
  const r = simulateSlip(chain(), 'P-1', { newDate: '2027-01-09' }, { today: MONDAY });
  assert.equal(r.after.get('P-1').finish, '2027-01-08');
});

test('simulateSlip: newDate earlier than before moves nothing downstream', () => {
  const r = simulateSlip(chain(), 'Q-1', { newDate: '2027-01-08' }, { today: MONDAY });
  assert.deepEqual(r.affected, []);
});

test('simulateSlip: a negative shift (pull in) makes nothing worse', () => {
  const r = simulateSlip(chain(), 'Q-1', { shiftDays: -1 }, { today: MONDAY });
  assert.deepEqual(r.affected, []);
});

test('simulateSlip: a done issue cannot slip', () => {
  const g = new DependencyGraph([
    node('F-1', { status: { name: 'Done', category: 'done' }, resolutionDate: '2027-01-01', links: [blocks('F-2')] }),
    node('F-2', { dueDate: '2027-01-06' }),
  ]);
  const r = simulateSlip(g, 'F-1', { shiftDays: 10 }, { today: MONDAY });
  assert.deepEqual(r.affected, []);
});

test('simulateSlip: a released version is never reported at risk', () => {
  const g = new DependencyGraph([
    node('P-1', { dueDate: '2027-01-06', links: [blocks('Q-1')] }),
    node('Q-1', { dueDate: '2027-01-07', estimateDays: 1, fixVersions: [release({ releaseDate: '2027-01-07', released: true })] }),
  ]);
  const r = simulateSlip(g, 'P-1', { shiftDays: 5 }, { today: MONDAY });
  assert.ok(r.affected.some((a) => a.key === 'Q-1'));
  assert.deepEqual(r.releases, []);
});

test('simulateSlip: a version with no release date is never at risk', () => {
  const g = new DependencyGraph([node('P-1', { dueDate: '2027-01-06', fixVersions: [release({ releaseDate: null })] })]);
  const r = simulateSlip(g, 'P-1', { shiftDays: 5 }, { today: MONDAY });
  assert.deepEqual(r.releases, []);
});

test('simulateSlip: a supplied baseline is used as the before picture', () => {
  const g = chain();
  const baseline = computeForecast(g, { today: MONDAY });
  const r = simulateSlip(g, 'P-1', { shiftDays: 2 }, { today: MONDAY, baseline });
  assert.equal(r.before, baseline);
});

test('simulateSlip: existing overrides are kept when the slip is applied', () => {
  const g = chain();
  // Q-1 already has its own what-if date; slipping P-1 by 1 must not undo it.
  const r = simulateSlip(g, 'P-1', { shiftDays: 1 }, { today: MONDAY, overrides: { 'Q-1': { commitment: '2027-01-18' } } });
  assert.equal(r.after.get('Q-1').finish, '2027-01-18');
  assert.equal(r.before.get('Q-1').finish, '2027-01-18');
});

test('simulateSlip: rollup edges move an epic with its child', () => {
  const g = new DependencyGraph([
    node('E-1', { type: { name: 'Epic' }, dueDate: '2027-01-08' }),
    node('E-2', { dueDate: '2027-01-08', parentKey: 'E-1' }),
  ]);
  const r = simulateSlip(g, 'E-2', { shiftDays: 2 }, { today: MONDAY });
  const epic = r.affected.find((a) => a.key === 'E-1');
  assert.ok(epic, 'the epic waits for its story');
  assert.equal(epic.afterFinish, '2027-01-12'); // no extra work after a child
});

test('simulateSlip: the demo gateway slip reaches both projects', () => {
  const { graph, byRef } = demo();
  const r = simulateSlip(graph, byRef[DEMO_SLIP.ref], { shiftDays: DEMO_SLIP.shiftDays }, { today: MONDAY });
  const late = r.affected.filter((a) => !a.isSource && a.afterState === 'late').map((a) => a.key).sort();
  assert.deepEqual(late, ['APP-1', 'APP-2', 'APP-3', 'APP-7', 'PAY-1', 'PAY-3']);
  assert.ok(!r.affected.some((a) => a.key === 'PAY-2'), 'the vault does not wait on the gateway');
  assert.deepEqual(r.releases.map((x) => `${x.projectKey}:${x.releaseDate}`), ['PAY:2027-01-25', 'APP:2027-01-28']);
  assert.match(r.summary, /6 downstream issues move across 2 projects \(Payments, Mobile App\)/);
  assert.match(r.summary, /6 would be late: .* and more\./);
});

test('simulateSlip: the demo gateway slip of 1 day is fully absorbed', () => {
  const { graph, byRef } = demo();
  const r = simulateSlip(graph, byRef.plat1, { shiftDays: 1 }, { today: MONDAY });
  assert.deepEqual(r.affected.filter((a) => !a.isSource), []);
});

test('simulateSlip: the unplanned demo blocker has a lot of room', () => {
  const { graph, byRef } = demo();
  const r = simulateSlip(graph, byRef.plat2, { shiftDays: 3 }, { today: MONDAY });
  assert.deepEqual(r.affected.filter((a) => !a.isSource), []);
});

// ---------------------------------------------------------- diffDownstream

test('diffDownstream: sorted by state, then delay, then distance, then key', () => {
  const g = chain();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  const list = diffDownstream(g, before, after, 'P-1');
  for (let i = 1; i < list.length; i += 1) {
    const a = list[i - 1];
    const b = list[i];
    const order = { late: 0, tight: 1, noDeadline: 2, onTrack: 3, done: 4 };
    assert.ok(order[a.afterState] < order[b.afterState] || (order[a.afterState] === order[b.afterState] && a.delayDays >= b.delayDays));
  }
  assert.equal(list[0].key, 'P-1'); // 5 days of delay, the most
});

test('diffDownstream: identical forecasts give an empty list', () => {
  const g = chain();
  const fc = computeForecast(g, { today: MONDAY });
  assert.deepEqual(diffDownstream(g, fc, fc, 'P-1'), []);
});

test('diffDownstream: an issue that gets worse without moving is included', () => {
  const g = new DependencyGraph([node('A-1', { dueDate: '2027-01-11' })]);
  const fc = computeForecast(g, { today: MONDAY });
  const after = new Map(fc);
  after.set('A-1', { ...fc.get('A-1'), state: 'late' });
  const list = diffDownstream(g, fc, after, 'A-1');
  assert.equal(list.length, 1);
  assert.equal(list[0].delayDays, 0);
  assert.equal(list[0].becameLate, true);
});

test('diffDownstream: an issue already late stays not "became late"', () => {
  const g = new DependencyGraph([node('A-1', { dueDate: '2026-12-30' })]);
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-1': { commitment: '2027-01-12' } } });
  const list = diffDownstream(g, before, after, 'A-1');
  assert.equal(before.get('A-1').state, 'late');
  assert.equal(list[0].becameLate, false);
});

test('diffDownstream: issues missing from either forecast are skipped', () => {
  const g = chain();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  after.delete('R-1');
  const keys = diffDownstream(g, before, after, 'P-1').map((a) => a.key);
  assert.ok(!keys.includes('R-1'));
});

test('diffDownstream: uses the calendar from options to count delay', () => {
  const g = new DependencyGraph([node('A-1', { dueDate: '2027-01-08' })]);
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-1': { commitment: '2027-01-12' } } });
  assert.equal(diffDownstream(g, before, after, 'A-1')[0].delayDays, 2);
  assert.equal(diffDownstream(g, before, after, 'A-1', { settings: { holidays: ['2027-01-11'] } })[0].delayDays, 1);
});

// -------------------------------------------------------- diffImprovements

test('diffImprovements: the reverse of a slip is a recovery', () => {
  const g = chain();
  const slipped = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  const baseline = computeForecast(g, { today: MONDAY });
  const list = diffImprovements(g, slipped, baseline, 'P-1');
  assert.deepEqual(list.map((x) => x.key), ['Q-1', 'R-1']); // 4 and 3 days gained
  assert.equal(list[0].gainDays, 4);
  assert.equal(list[1].gainDays, 3);
  assert.equal(list[0].backOnTrack, true);
  assert.equal(list[1].distance, 2);
});

test('diffImprovements: the source itself is not listed', () => {
  const g = chain();
  const slipped = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  const baseline = computeForecast(g, { today: MONDAY });
  assert.ok(!diffImprovements(g, slipped, baseline, 'P-1').some((x) => x.key === 'P-1'));
});

test('diffImprovements: nothing better gives an empty list', () => {
  const g = chain();
  const fc = computeForecast(g, { today: MONDAY });
  const slipped = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  assert.deepEqual(diffImprovements(g, fc, fc, 'P-1'), []);
  assert.deepEqual(diffImprovements(g, fc, slipped, 'P-1'), [], 'a slip is not an improvement');
});

test('diffImprovements: a partial recovery is still late', () => {
  const g = chain();
  const big = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 8 } } });
  const small = computeForecast(g, { today: MONDAY, overrides: { 'P-1': { shiftDays: 5 } } });
  const r = diffImprovements(g, big, small, 'P-1').find((x) => x.key === 'R-1');
  assert.equal(r.gainDays, 3);
  assert.equal(r.afterState, 'late');
  assert.equal(r.backOnTrack, false);
});

// ---------------------------------------------------------- releasesAtRisk

function releaseGraph() {
  return new DependencyGraph([
    node('A-1', { dueDate: '2027-01-08', fixVersions: [{ id: '1', name: 'Early', releaseDate: '2027-01-08' }] }),
    node('A-2', { dueDate: '2027-01-08', fixVersions: [{ id: '2', name: 'Late', releaseDate: '2027-01-20' }] }),
    node('A-3', { dueDate: '2027-01-08', fixVersions: [{ name: 'NoId', releaseDate: '2027-01-11' }] }),
    node('A-4', { dueDate: '2027-01-08', fixVersions: [{ id: '4', name: 'Shipped', releaseDate: '2027-01-08', released: true }] }),
  ]);
}

test('releasesAtRisk: only versions now late are listed, earliest first', () => {
  const g = releaseGraph();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, {
    today: MONDAY,
    overrides: { 'A-1': { commitment: '2027-01-13' }, 'A-2': { commitment: '2027-01-21' }, 'A-3': { commitment: '2027-01-12' } },
  });
  const r = releasesAtRisk(g, before, after, ['A-1', 'A-2', 'A-3', 'A-4']);
  assert.deepEqual(r.map((x) => x.name), ['Early', 'NoId', 'Late']);
});

test('releasesAtRisk: a version with no id is keyed by project and name', () => {
  const g = releaseGraph();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-3': { commitment: '2027-01-12' } } });
  const r = releasesAtRisk(g, before, after, ['A-3']);
  assert.equal(r[0].id, 'A:NoId');
  assert.equal(r[0].projectKey, 'A');
  assert.deepEqual(r[0].keys, ['A-3']);
});

test('releasesAtRisk: a version not passed in the keys is ignored', () => {
  const g = releaseGraph();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-1': { commitment: '2027-01-13' } } });
  assert.deepEqual(releasesAtRisk(g, before, after, ['A-2']), []);
});

test('releasesAtRisk: landing on the release date exactly is not late', () => {
  const g = releaseGraph();
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-2': { commitment: '2027-01-20' } } });
  assert.deepEqual(releasesAtRisk(g, before, after, ['A-2']), []);
});

test('releasesAtRisk: a version that was already late is not newly late', () => {
  const g = releaseGraph();
  const before = computeForecast(g, { today: MONDAY, overrides: { 'A-1': { commitment: '2027-01-11' } } });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'A-1': { commitment: '2027-01-13' } } });
  const [r] = releasesAtRisk(g, before, after, ['A-1']);
  assert.equal(r.newlyLate, false);
  assert.equal(r.beforeLatest, '2027-01-11');
  assert.equal(r.afterLatest, '2027-01-13');
});

test('releasesAtRisk: the latest issue of the version sets its landing day', () => {
  const v = { id: '7', name: 'Multi', releaseDate: '2027-01-12' };
  const g = new DependencyGraph([node('M-1', { dueDate: '2027-01-08', fixVersions: [v] }), node('M-2', { dueDate: '2027-01-08', fixVersions: [v] })]);
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'M-1': { commitment: '2027-01-13' }, 'M-2': { commitment: '2027-01-15' } } });
  const [r] = releasesAtRisk(g, before, after, ['M-1', 'M-2']);
  assert.equal(r.afterLatest, '2027-01-15');
  assert.deepEqual(r.keys, ['M-1', 'M-2']);
});

test('releasesAtRisk: an issue in two versions can put both at risk', () => {
  const g = new DependencyGraph([node('T-1', { dueDate: '2027-01-08', fixVersions: [{ id: 'a', name: 'A', releaseDate: '2027-01-11' }, { id: 'b', name: 'B', releaseDate: '2027-01-12' }] })]);
  const before = computeForecast(g, { today: MONDAY });
  const after = computeForecast(g, { today: MONDAY, overrides: { 'T-1': { commitment: '2027-01-14' } } });
  assert.deepEqual(releasesAtRisk(g, before, after, ['T-1']).map((r) => r.name), ['A', 'B']);
});

// ---------------------------------------------------------- summarizeImpact

const entry = (key, extra = {}) => ({ key, isSource: false, projectKey: key.split('-')[0], projectName: null, afterState: 'tight', ...extra });

const summaryCases = [
  {
    name: 'nothing downstream, plural days',
    args: ['X-1', { shiftDays: 3 }, [entry('X-1', { isSource: true })], []],
    expect: 'If X-1 slips 3 working days, nothing downstream moves. Everything waiting on it still has room.',
  },
  {
    name: 'one issue in one project uses singular words',
    args: ['X-1', { shiftDays: 1 }, [entry('Y-1')], []],
    expect: 'If X-1 slips 1 working day, 1 downstream issue moves across 1 project (Y).',
  },
  {
    name: 'two issues across two projects use project names when present',
    args: ['X-1', { shiftDays: 2 }, [entry('Y-1', { projectName: 'Yellow' }), entry('Z-1', { projectName: 'Zebra' })], []],
    expect: 'If X-1 slips 2 working days, 2 downstream issues move across 2 projects (Yellow, Zebra).',
  },
  {
    name: 'late issues are named',
    args: ['X-1', { shiftDays: 2 }, [entry('Y-1', { afterState: 'late' }), entry('Y-2')], []],
    expect: 'If X-1 slips 2 working days, 2 downstream issues move across 1 project (Y). 1 would be late: Y-1.',
  },
  {
    name: 'more than five late issues are cut with "and more"',
    args: ['X-1', { shiftDays: 2 }, ['Y-1', 'Y-2', 'Y-3', 'Y-4', 'Y-5', 'Y-6'].map((k) => entry(k, { afterState: 'late' })), []],
    expect: 'If X-1 slips 2 working days, 6 downstream issues move across 1 project (Y). 6 would be late: Y-1, Y-2, Y-3, Y-4, Y-5 and more.',
  },
  {
    name: 'exactly five late issues have no "and more"',
    args: ['X-1', { shiftDays: 2 }, ['Y-1', 'Y-2', 'Y-3', 'Y-4', 'Y-5'].map((k) => entry(k, { afterState: 'late' })), []],
    expect: 'If X-1 slips 2 working days, 5 downstream issues move across 1 project (Y). 5 would be late: Y-1, Y-2, Y-3, Y-4, Y-5.',
  },
  {
    name: 'one release at risk',
    args: ['X-1', { shiftDays: 2 }, [entry('Y-1')], [{ name: '3.0', projectKey: 'Y', releaseDate: '2027-02-01' }]],
    expect: 'If X-1 slips 2 working days, 1 downstream issue moves across 1 project (Y). Release at risk: 3.0 (Y, due 2027-02-01).',
  },
  {
    name: 'two releases at risk',
    args: ['X-1', { shiftDays: 2 }, [entry('Y-1')], [{ name: '3.0', projectKey: 'Y', releaseDate: '2027-02-01' }, { name: '4.0', projectKey: 'Z', releaseDate: '2027-03-01' }]],
    expect: 'If X-1 slips 2 working days, 1 downstream issue moves across 1 project (Y). Releases at risk: 3.0 (Y, due 2027-02-01), 4.0 (Z, due 2027-03-01).',
  },
  {
    name: 'a new date is described as a move',
    args: ['X-1', { newDate: '2027-02-10' }, [], []],
    expect: 'If X-1 moves to 2027-02-10, nothing downstream moves. Everything waiting on it still has room.',
  },
  {
    name: 'the source entry is not counted as downstream',
    args: ['X-1', { shiftDays: 4 }, [entry('X-1', { isSource: true, afterState: 'late' }), entry('Y-1')], []],
    expect: 'If X-1 slips 4 working days, 1 downstream issue moves across 1 project (Y).',
  },
  {
    name: 'two issues in the same project count it once',
    args: ['X-1', { shiftDays: 2 }, [entry('Y-1'), entry('Y-2'), entry('Y-3')], []],
    expect: 'If X-1 slips 2 working days, 3 downstream issues move across 1 project (Y).',
  },
];

for (const c of summaryCases) {
  test(`summarizeImpact: ${c.name}`, () => {
    const [key, change, affected, releases] = c.args;
    assert.equal(summarizeImpact(null, key, change, affected, releases), c.expect);
  });
}

// ------------------------------------------------------------------ groupBy

test('groupBy: keeps insertion order within and across groups', () => {
  const m = groupBy([{ p: 'A', n: 1 }, { p: 'B', n: 2 }, { p: 'A', n: 3 }], (x) => x.p);
  assert.deepEqual([...m.keys()], ['A', 'B']);
  assert.deepEqual(m.get('A').map((x) => x.n), [1, 3]);
});

test('groupBy: empty input gives an empty map', () => {
  assert.equal(groupBy([], (x) => x).size, 0);
});
