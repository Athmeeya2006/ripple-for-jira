import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays, workdaysBetween } from '../src/core/dates.js';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast } from '../src/core/forecast.js';
import { rescuePlan, issueRescue, describeRescueOption } from '../src/core/rescue.js';
import { demoNodes, demoVersions, DEMO_SLIP } from '../src/demo/spec.js';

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
const V = { id: '1', name: '1.0', releaseDate: '2027-01-12', projectKey: 'B' };
const inV = (extra = {}) => ({ fixVersions: [V], ...extra });

function plan(nodes, versionKeys, { version = V, options = {}, forecastOptions = {} } = {}) {
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY, ...options, ...forecastOptions });
  const result = rescuePlan({ version, graph, forecast, versionKeys }, { today: MONDAY, ...options });
  return { graph, forecast, result };
}

/** Recompute the forecast with only the given pull-in applied, and list what is still late. */
function lateWith(graph, versionKeys, releaseDate, key, commitment, options = {}) {
  const fc = computeForecast(graph, { today: MONDAY, ...options, overrides: { [key]: { commitment } } });
  return versionKeys.filter((k) => {
    const f = fc.get(k);
    return f && f.state !== 'done' && f.finish > releaseDate;
  });
}

function verifyPullIn(graph, versionKeys, releaseDate, option, options = {}) {
  const settings = options.settings;
  const still = lateWith(graph, versionKeys, releaseDate, option.key, option.target, options);
  assert.equal(still.length === 0, option.fixes, `fixes flag for ${option.key} must match a fresh forecast`);
  assert.deepEqual(still, option.stillLate);
  if (option.fixes && option.gainDays > 1) {
    const oneLess = addWorkdays(option.currentFinish, -(option.gainDays - 1), settings);
    assert.ok(lateWith(graph, versionKeys, releaseDate, option.key, oneLess, options).length > 0, 'one working day less must not be enough');
  }
}

// Basic: A-1 (due 15 Jan, outside the release) blocks B-1 (in 1.0, 12 Jan). B-1 lands 19 Jan.
const basicNodes = () => [
  node('A-1', { dueDate: '2027-01-15', assignee: { displayName: 'Ana' }, links: [blocks('B-1')] }),
  node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 2 })),
  node('K-1', inV({ dueDate: '2027-01-08' })),
];
const basicKeys = ['B-1', 'K-1'];

// ------------------------------------------------------------- not needed

test('rescuePlan: a release with no date needs no rescue and says why', () => {
  const { result } = plan(basicNodes(), basicKeys, { version: { ...V, releaseDate: null } });
  assert.deepEqual(result, { needed: false, reason: 'noDate', options: [] });
});

test('rescuePlan: an invalid release date counts as no date', () => {
  const { result } = plan(basicNodes(), basicKeys, { version: { ...V, releaseDate: '2027-02-31' } });
  assert.equal(result.reason, 'noDate');
});

test('rescuePlan: nothing late means no rescue', () => {
  const { result } = plan(basicNodes(), basicKeys, { version: { ...V, releaseDate: '2027-01-25' } });
  assert.deepEqual(result, { needed: false, options: [] });
});

test('rescuePlan: done issues are never late, whatever their date', () => {
  const nodes = [node('D-1', inV({ status: DONE, resolutionDate: '2027-01-20' }))];
  const { result } = plan(nodes, ['D-1']);
  assert.equal(result.needed, false);
});

test('rescuePlan: version keys missing from the graph are ignored', () => {
  const { result } = plan([node('K-1', inV({ dueDate: '2027-01-08' }))], ['K-1', 'GONE-1']);
  assert.equal(result.needed, false);
});

test('rescuePlan: an empty version needs no rescue', () => {
  const { result } = plan(basicNodes(), []);
  assert.equal(result.needed, false);
});

// ------------------------------------------------------------------ basics

test('rescuePlan: reports how many issues are late and when the last one lands', () => {
  const { result } = plan(basicNodes(), basicKeys);
  assert.equal(result.needed, true);
  assert.equal(result.lateCount, 1);
  assert.equal(result.lastFinish, '2027-01-19');
  assert.equal(result.releaseDate, '2027-01-12');
});

test('rescuePlan: offers pull in, descope and move date, fixing options first', () => {
  const { result } = plan(basicNodes(), basicKeys);
  assert.deepEqual(result.options.map((o) => o.kind), ['pullIn', 'descope', 'moveDate']);
  assert.ok(result.options.every((o) => o.fixes));
});

test('rescuePlan: the pull-in names the root blocker, its owner and project', () => {
  const { result } = plan(basicNodes(), basicKeys);
  const o = result.options[0];
  assert.equal(o.key, 'A-1');
  assert.equal(o.summary, 'Summary of A-1');
  assert.equal(o.projectKey, 'A');
  assert.equal(o.projectName, 'Project A');
  assert.equal(o.owner, 'Ana');
  assert.equal(o.unplanned, false);
  assert.equal(o.currentFinish, '2027-01-15');
  assert.deepEqual(o.unblocks, ['B-1']);
});

test('rescuePlan: the pull-in is the smallest that saves the release', () => {
  const { result } = plan(basicNodes(), basicKeys);
  const o = result.options[0];
  assert.equal(o.gainDays, 5);
  assert.equal(o.target, '2027-01-08');
  assert.equal(o.newFinish, '2027-01-12');
  assert.deepEqual(o.stillLate, []);
});

test('rescuePlan: the basic pull-in holds when the forecast is recomputed', () => {
  const { graph, result } = plan(basicNodes(), basicKeys);
  verifyPullIn(graph, basicKeys, V.releaseDate, result.options[0]);
});

test('rescuePlan: an owner-less root reports owner null', () => {
  const nodes = basicNodes();
  delete nodes[0].assignee;
  const { result } = plan(nodes, basicKeys);
  assert.equal(result.options[0].owner, null);
});

test('rescuePlan: move date goes to the last forecast finish', () => {
  const { result } = plan(basicNodes(), basicKeys);
  const o = result.options.find((x) => x.kind === 'moveDate');
  assert.deepEqual(o, { kind: 'moveDate', to: '2027-01-19', days: 5, fixes: true });
});

test('rescuePlan: descope moves the late work and keeps the rest', () => {
  const { result } = plan(basicNodes(), basicKeys);
  const o = result.options.find((x) => x.kind === 'descope');
  assert.deepEqual(o, { kind: 'descope', keys: ['B-1'], newFinish: '2027-01-08', fixes: true, spareDays: 2 });
});

// ----------------------------------------------------------------- descope

test('rescuePlan: descope includes in-release dependents of the late work', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-15', links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 2, links: [blocks('X-1')] })),
    node('X-1', { dueDate: '2027-01-12', estimateDays: 1, links: [blocks('C-1')] }), // outside the release
    node('C-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { result } = plan(nodes, ['B-1', 'C-1', 'K-1']);
  const o = result.options.find((x) => x.kind === 'descope');
  assert.deepEqual(o.keys, ['B-1', 'C-1']);
  assert.ok(!o.keys.includes('X-1'), 'work outside the release is not moved');
  assert.ok(!o.keys.includes('K-1'), 'independent work stays');
});

test('rescuePlan: descope never moves a done dependent', () => {
  const nodes = [
    node('B-1', inV({ dueDate: '2027-01-15', links: [blocks('C-1')] })),
    node('C-1', inV({ status: DONE, resolutionDate: '2027-01-01' })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { result } = plan(nodes, ['B-1', 'C-1', 'K-1']);
  assert.deepEqual(result.options.find((x) => x.kind === 'descope').keys, ['B-1']);
});

test('rescuePlan: no descope when every open issue is late', () => {
  const nodes = [node('B-1', inV({ dueDate: '2027-01-15' })), node('C-1', inV({ status: DONE, resolutionDate: '2027-01-01' }))];
  const { result } = plan(nodes, ['B-1', 'C-1']);
  assert.ok(!result.options.some((o) => o.kind === 'descope'));
  assert.deepEqual(result.options.map((o) => o.kind), ['pullIn', 'moveDate']);
});

test('rescuePlan: descope keys are sorted', () => {
  const nodes = [
    node('Z-9', inV({ dueDate: '2027-01-15' })),
    node('B-2', inV({ dueDate: '2027-01-14' })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { result } = plan(nodes, ['Z-9', 'B-2', 'K-1']);
  assert.deepEqual(result.options.find((x) => x.kind === 'descope').keys, ['B-2', 'Z-9']);
});

test('rescuePlan: descope spare days are zero when the rest lands on the date', () => {
  const nodes = [node('B-1', inV({ dueDate: '2027-01-15' })), node('K-1', inV({ dueDate: '2027-01-12' }))];
  const { result } = plan(nodes, ['B-1', 'K-1']);
  const o = result.options.find((x) => x.kind === 'descope');
  assert.equal(o.spareDays, 0);
  assert.equal(o.fixes, true);
});

// ------------------------------------------------------------ root causes

test('rescuePlan: when the late issue sets its own date, it is the one to pull in', () => {
  const nodes = [node('B-1', inV({ dueDate: '2027-01-15' })), node('K-1', inV({ dueDate: '2027-01-08' }))];
  const { graph, result } = plan(nodes, ['B-1', 'K-1']);
  const o = result.options[0];
  assert.equal(o.kind, 'pullIn');
  assert.equal(o.key, 'B-1');
  assert.deepEqual(o.unblocks, ['B-1']);
  assert.equal(o.gainDays, 3);
  assert.equal(o.target, '2027-01-12');
  verifyPullIn(graph, ['B-1', 'K-1'], V.releaseDate, o);
});

test('rescuePlan: a done blocker never becomes the root cause', () => {
  const nodes = [
    node('A-1', { status: DONE, resolutionDate: '2027-01-01', links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-14' })),
  ];
  const { result } = plan(nodes, ['B-1']);
  const pulls = result.options.filter((o) => o.kind === 'pullIn');
  assert.deepEqual(pulls.map((o) => o.key), ['B-1']);
});

test('rescuePlan: the root of a long chain is the one to pull in', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-13', links: [blocks('M-1')] }),
    node('M-1', { dueDate: '2027-01-06', estimateDays: 1, links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-07', estimateDays: 1 })),
  ];
  const { graph, result } = plan(nodes, ['B-1']);
  const o = result.options.find((x) => x.kind === 'pullIn');
  assert.equal(o.key, 'A-1');
  assert.equal(o.target, '2027-01-08'); // A 8th, M 11th, B 12th
  assert.equal(o.gainDays, 3);
  verifyPullIn(graph, ['B-1'], V.releaseDate, o);
});

test('rescuePlan: an unplanned root is offered as "give it a date"', () => {
  const nodes = [
    node('U-1', { estimateDays: 10, links: [blocks('B-1')] }), // no date: lands 18 Jan
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { graph, forecast, result } = plan(nodes, ['B-1', 'K-1']);
  assert.equal(forecast.get('U-1').unplanned, true);
  const o = result.options.find((x) => x.kind === 'pullIn');
  assert.equal(o.key, 'U-1');
  assert.equal(o.unplanned, true);
  assert.equal(o.currentFinish, '2027-01-18');
  assert.equal(o.target, '2027-01-11');
  assert.equal(o.gainDays, 5);
  verifyPullIn(graph, ['B-1', 'K-1'], V.releaseDate, o);
  assert.match(describeRescueOption(o), /^Give U-1 a date: it needs to be done by 2027-01-11/);
});

test('rescuePlan: an overdue root that can only finish today gets no pull-in', () => {
  const nodes = [
    node('A-1', { dueDate: '2026-12-30', links: [blocks('B-1')] }), // overdue: finish = today
    node('B-1', inV({ dueDate: '2027-01-05', estimateDays: 5 })),
    node('K-1', inV({ dueDate: '2027-01-05' })),
  ];
  const { forecast, result } = plan(nodes, ['B-1', 'K-1'], { version: { ...V, releaseDate: '2027-01-08' } });
  assert.equal(forecast.get('A-1').finish, MONDAY);
  assert.equal(forecast.get('B-1').finish, '2027-01-11');
  assert.ok(!result.options.some((o) => o.kind === 'pullIn'));
  assert.deepEqual(result.options.map((o) => o.kind), ['descope', 'moveDate']);
});

test('rescuePlan: when even finishing the root today is not enough, the option says so', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-08', links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 10 })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { graph, result } = plan(nodes, ['B-1', 'K-1']);
  const o = result.options.find((x) => x.kind === 'pullIn');
  assert.equal(o.fixes, false);
  assert.equal(o.gainDays, 4); // everything there is: finish today
  assert.equal(o.target, MONDAY);
  assert.deepEqual(o.stillLate, ['B-1']);
  assert.equal(o.newFinish, '2027-01-18');
  verifyPullIn(graph, ['B-1', 'K-1'], V.releaseDate, o);
  assert.equal(result.options.at(-1), o, 'an option that does not fix comes last');
});

// Two independent roots: A-1 -> B-1 and C-1 -> D-1, both late in the release.
const twoRootNodes = () => [
  node('A-1', { dueDate: '2027-01-13', links: [blocks('B-1')] }),
  node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
  node('C-1', { dueDate: '2027-01-15', links: [blocks('D-1')] }),
  node('D-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
  node('K-1', inV({ dueDate: '2027-01-08' })),
];
const twoRootKeys = ['B-1', 'D-1', 'K-1'];

test('rescuePlan: two independent roots: neither pull-in alone fixes the release', () => {
  const { result } = plan(twoRootNodes(), twoRootKeys);
  const pulls = result.options.filter((o) => o.kind === 'pullIn');
  assert.equal(pulls.length, 2);
  assert.ok(pulls.every((o) => o.fixes === false));
  assert.deepEqual(pulls.find((o) => o.key === 'A-1').stillLate, ['D-1']);
  assert.deepEqual(pulls.find((o) => o.key === 'C-1').stillLate, ['B-1']);
});

test('rescuePlan: two independent roots: fixing options come before the pull-ins', () => {
  const { result } = plan(twoRootNodes(), twoRootKeys);
  assert.deepEqual(result.options.map((o) => o.kind), ['descope', 'moveDate', 'pullIn', 'pullIn']);
  assert.equal(result.lateCount, 2);
});

test('rescuePlan: two independent roots: pull-ins that do not fix are sorted by size', () => {
  const { result } = plan(twoRootNodes(), twoRootKeys);
  const pulls = result.options.filter((o) => o.kind === 'pullIn');
  assert.deepEqual(pulls.map((o) => o.key), ['A-1', 'C-1']);
  assert.ok(pulls[0].gainDays <= pulls[1].gainDays);
});

test('rescuePlan: two independent roots: fixes flags hold on a fresh forecast', () => {
  const { graph, result } = plan(twoRootNodes(), twoRootKeys);
  for (const o of result.options.filter((x) => x.kind === 'pullIn')) verifyPullIn(graph, twoRootKeys, V.releaseDate, o);
});

test('rescuePlan: two late issues behind one root give one pull-in', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-14', links: [blocks('B-1'), blocks('C-1')] }),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
    node('C-1', inV({ dueDate: '2027-01-12', estimateDays: 2 })),
  ];
  const { graph, result } = plan(nodes, ['B-1', 'C-1']);
  const pulls = result.options.filter((o) => o.kind === 'pullIn');
  assert.equal(pulls.length, 1);
  assert.deepEqual(pulls[0].unblocks, ['B-1', 'C-1']);
  // The longer dependent (C-1, 2 days of work) decides: A must finish by 8 Jan.
  assert.equal(pulls[0].target, '2027-01-08');
  verifyPullIn(graph, ['B-1', 'C-1'], V.releaseDate, pulls[0]);
});

test('rescuePlan: the root may itself be in the release', () => {
  const nodes = [
    node('A-1', inV({ dueDate: '2027-01-14', links: [blocks('B-1')] })),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 1 })),
    node('K-1', inV({ dueDate: '2027-01-08' })),
  ];
  const { graph, result } = plan(nodes, ['A-1', 'B-1', 'K-1']);
  const o = result.options.find((x) => x.kind === 'pullIn');
  assert.equal(o.key, 'A-1');
  assert.deepEqual(o.unblocks.sort(), ['A-1', 'B-1']);
  assert.equal(o.target, '2027-01-11');
  verifyPullIn(graph, ['A-1', 'B-1', 'K-1'], V.releaseDate, o);
  assert.deepEqual(result.options.find((x) => x.kind === 'descope').keys, ['A-1', 'B-1']);
});

test('rescuePlan: holidays change the target date of a pull-in', () => {
  const settings = { holidays: ['2027-01-11'] };
  const { graph, result } = plan(basicNodes(), basicKeys, { options: { settings } });
  const o = result.options[0];
  assert.equal(o.target, '2027-01-07');
  assert.equal(o.gainDays, 5);
  verifyPullIn(graph, basicKeys, V.releaseDate, o, { settings });
});

test('rescuePlan: holidays are not counted in move-date days', () => {
  const settings = { holidays: ['2027-01-14'] };
  const { result } = plan(basicNodes(), basicKeys, { options: { settings } });
  const o = result.options.find((x) => x.kind === 'moveDate');
  assert.equal(o.to, '2027-01-19'); // A-1 15 Jan, then two working days of B-1
  assert.equal(o.days, 4); // 13, 15, 18, 19 Jan: the 14th is a holiday
  assert.equal(o.days, workdaysBetween('2027-01-12', o.to, { days: [1, 2, 3, 4, 5], holidays: new Set(['2027-01-14']) }));
});

test('rescuePlan: issues in a loop are skipped by the pull-in search but still late', () => {
  const nodes = [
    node('L-1', inV({ dueDate: '2027-01-15', links: [blocks('L-2')] })),
    node('L-2', inV({ dueDate: '2027-01-15', links: [blocks('L-1')] })),
  ];
  const { result } = plan(nodes, ['L-1', 'L-2']);
  assert.equal(result.needed, true);
  assert.equal(result.lateCount, 2);
  assert.ok(result.options.some((o) => o.kind === 'moveDate'));
});

// --------------------------------------------------------------- demo story

function demoAfterSlip() {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const graph = new DependencyGraph(nodes);
  const byRef = Object.fromEntries(nodes.map((n) => [n.ref, n.key]));
  const forecast = computeForecast(graph, { today: MONDAY, overrides: { [byRef[DEMO_SLIP.ref]]: { shiftDays: DEMO_SLIP.shiftDays } } });
  const versions = demoVersions({ today: MONDAY, addWorkdays });
  const keysOf = (v) => nodes.filter((n) => n.fixVersions.some((f) => f.id === v.id)).map((n) => n.key);
  return { nodes, graph, forecast, versions, keysOf, byRef };
}

for (const project of ['PAY', 'APP']) {
  test(`rescuePlan: demo ${project} release is saved by pulling in the gateway upgrade`, () => {
    const { graph, forecast, versions, keysOf, byRef } = demoAfterSlip();
    const version = versions.find((v) => v.projectKey === project);
    const keys = keysOf(version);
    const r = rescuePlan({ version, graph, forecast, versionKeys: keys }, { today: MONDAY });
    assert.equal(r.needed, true);
    const o = r.options[0];
    assert.equal(o.kind, 'pullIn');
    assert.equal(o.key, byRef.plat1);
    assert.equal(o.fixes, true);
    assert.equal(o.owner, 'Priya Raman');
    assert.equal(o.gainDays, 3);
    // The pull-in is checked against the graph as it is (no slip), like rescuePlan itself.
    verifyPullIn(graph, keys, version.releaseDate, o);
  });
}

test('rescuePlan: demo PAY descope moves the tokenisation work and the API that waits on it', () => {
  const { graph, forecast, versions, keysOf } = demoAfterSlip();
  const version = versions.find((v) => v.projectKey === 'PAY');
  const r = rescuePlan({ version, graph, forecast, versionKeys: keysOf(version) }, { today: MONDAY });
  const d = r.options.find((o) => o.kind === 'descope');
  assert.deepEqual(d.keys, ['PAY-1', 'PAY-3']);
  assert.equal(d.fixes, true);
  assert.deepEqual(r.options.find((o) => o.kind === 'moveDate'), { kind: 'moveDate', to: '2027-01-28', days: 3, fixes: true });
});

test('rescuePlan: demo baseline needs no rescue', () => {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY });
  for (const version of demoVersions({ today: MONDAY, addWorkdays })) {
    const keys = nodes.filter((n) => n.fixVersions.some((f) => f.id === version.id)).map((n) => n.key);
    assert.equal(rescuePlan({ version, graph, forecast, versionKeys: keys }, { today: MONDAY }).needed, false);
  }
});

// ---------------------------------------------------------- suspected bugs

test('rescuePlan: what-if overrides in options are kept when options are tried', () => {
  // S-1 is late only because of a what-if slip. Pulling in A-1 fixes B-1 but not S-1.
  const nodes = [...basicNodes(), node('S-1', inV({ dueDate: '2027-01-08' }))];
  const keys = ['B-1', 'K-1', 'S-1'];
  const overrides = { 'S-1': { shiftDays: 5 } };
  const { result } = plan(nodes, keys, { options: { overrides } });
  const o = result.options.find((x) => x.kind === 'pullIn' && x.key === 'A-1');
  assert.equal(o.fixes, false, 'S-1 is still late under the what-if');
  assert.deepEqual(o.stillLate, ['S-1']);
});

test('issueRescue: what-if overrides in options are kept when options are tried', () => {
  // B-1 waits on A-1 and on S-1; S-1 has a what-if slip that makes it the later blocker.
  const nodes = [
    node('A-1', { dueDate: '2027-01-15', links: [blocks('B-1')] }),
    node('S-1', { dueDate: '2027-01-06', links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 2 })),
  ];
  const graph = new DependencyGraph(nodes);
  const overrides = { 'S-1': { commitment: '2027-01-14' } };
  const forecast = computeForecast(graph, { today: MONDAY, overrides });
  // Under the what-if, A-1 (15th) still drives B-1; pulling A-1 to the 8th leaves S-1 (14th) in the way.
  const r = issueRescue(graph, forecast, 'B-1', { today: MONDAY, overrides });
  assert.equal(r.root, 'A-1');
  assert.equal(r.possible, false);
});

test('rescuePlan: a weekend release date is read the way the forecast reads it', () => {
  // Release on Saturday 9 Jan: done by Friday 8 Jan is on time, Monday 11 Jan is late, in both.
  const v = { id: '2', name: 'W', releaseDate: '2027-01-09' };
  const onTime = plan([node('W-1', { dueDate: '2027-01-08', fixVersions: [v] })], ['W-1'], { version: v });
  assert.notEqual(onTime.forecast.get('W-1').state, 'late');
  assert.equal(onTime.result.needed, false);
  const late = plan([node('W-1', { dueDate: '2027-01-11', fixVersions: [v] })], ['W-1'], { version: v });
  assert.equal(late.forecast.get('W-1').state, 'late');
  assert.equal(late.result.needed, true);
});

// --------------------------------------------------------------- issueRescue

function rescueOf(nodes, key, options = {}) {
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY, ...options });
  return { graph, forecast, r: issueRescue(graph, forecast, key, { today: MONDAY, ...options }) };
}

function stateWith(graph, key, root, commitment, options = {}) {
  return computeForecast(graph, { today: MONDAY, ...options, overrides: { [root]: { commitment } } }).get(key).state;
}

test('issueRescue: an issue that is not late gets null', () => {
  assert.equal(rescueOf(basicNodes(), 'K-1').r, null);
});

test('issueRescue: an unknown issue gets null', () => {
  assert.equal(rescueOf(basicNodes(), 'NOPE-1').r, null);
});

test('issueRescue: a done issue gets null', () => {
  assert.equal(rescueOf([node('D-1', { status: DONE, resolutionDate: '2027-01-01' })], 'D-1').r, null);
});

test('issueRescue: names the root blocker and the latest it can finish', () => {
  const { graph, r } = rescueOf(basicNodes(), 'B-1');
  assert.deepEqual(r, { root: 'A-1', possible: true, gainDays: 5, target: '2027-01-08', chain: ['A-1'], rootIsSelf: false });
  assert.notEqual(stateWith(graph, 'B-1', 'A-1', r.target), 'late');
  assert.equal(stateWith(graph, 'B-1', 'A-1', addWorkdays(r.target, 1)), 'late', 'one day later is not enough');
});

test('issueRescue: an issue pushed past its own due date', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-08', links: [blocks('B-1')] }),
    node('B-1', { dueDate: '2027-01-08', estimateDays: 2 }),
  ];
  const { graph, forecast, r } = rescueOf(nodes, 'B-1');
  assert.equal(forecast.get('B-1').state, 'late');
  assert.equal(r.root, 'A-1');
  assert.equal(r.gainDays, 2);
  assert.equal(r.target, '2027-01-06');
  assert.notEqual(stateWith(graph, 'B-1', 'A-1', r.target), 'late');
});

test('issueRescue: an issue late by its own date is its own root', () => {
  const nodes = [node('B-1', inV({ dueDate: '2027-01-15' }))];
  const { r } = rescueOf(nodes, 'B-1');
  assert.equal(r.root, 'B-1');
  assert.equal(r.rootIsSelf, true);
  assert.equal(r.target, '2027-01-12');
  assert.equal(r.gainDays, 3);
  assert.deepEqual(r.chain, []);
});

test('issueRescue: a long chain reports its root and the chain', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-13', links: [blocks('M-1')] }),
    node('M-1', { dueDate: '2027-01-06', estimateDays: 1, links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-07', estimateDays: 1 })),
  ];
  const { r } = rescueOf(nodes, 'B-1');
  assert.equal(r.root, 'A-1');
  assert.deepEqual(r.chain, ['M-1', 'A-1']);
  assert.equal(r.possible, true);
});

test('issueRescue: impossible when finishing the root today is not enough', () => {
  const nodes = [
    node('A-1', { dueDate: '2027-01-08', links: [blocks('B-1')] }),
    node('B-1', inV({ dueDate: '2027-01-12', estimateDays: 10 })),
  ];
  const { r } = rescueOf(nodes, 'B-1');
  assert.deepEqual(r, { root: 'A-1', possible: false, chain: ['A-1'] });
});

test('issueRescue: an overdue issue cannot be saved by moving dates', () => {
  const { r } = rescueOf([node('O-1', { dueDate: '2026-12-30' })], 'O-1');
  assert.equal(r.possible, false);
  assert.equal(r.root, 'O-1');
});

test('issueRescue: holidays move the target', () => {
  const settings = { holidays: ['2027-01-11'] };
  const { r } = rescueOf(basicNodes(), 'B-1', { settings });
  assert.equal(r.target, '2027-01-07');
});

test('issueRescue: demo story after the slip, the mobile story waits on the gateway', () => {
  const { graph, forecast, byRef } = demoAfterSlip();
  const r = issueRescue(graph, forecast, byRef.app1, { today: MONDAY });
  assert.equal(r.root, byRef.plat1);
  assert.deepEqual(r.chain, [byRef.pay3, byRef.pay1, byRef.plat1]);
  assert.equal(r.gainDays, 5);
  assert.equal(r.target, '2027-01-15');
  assert.notEqual(stateWith(graph, byRef.app1, r.root, r.target), 'late');
  assert.equal(stateWith(graph, byRef.app1, r.root, addWorkdays(r.target, 1)), 'late');
});

// ------------------------------------------------------- describeRescueOption

const pull = (extra = {}) => ({ kind: 'pullIn', key: 'A-1', gainDays: 3, target: '2027-01-08', fixes: true, stillLate: [], unplanned: false, projectName: 'Platform', owner: 'Ana', ...extra });

const describeCases = [
  ['pull in that fixes, with project and owner', pull(), 'Pull A-1 in by 3 working days, to finish by 2027-01-08 (Platform, Ana). That alone brings the release back on time.'],
  ['pull in by one day is singular', pull({ gainDays: 1 }), 'Pull A-1 in by 1 working day, to finish by 2027-01-08 (Platform, Ana). That alone brings the release back on time.'],
  ['pull in with a project but no owner', pull({ owner: null }), 'Pull A-1 in by 3 working days, to finish by 2027-01-08 (Platform). That alone brings the release back on time.'],
  ['pull in with no project leaves out the brackets', pull({ projectName: null }), 'Pull A-1 in by 3 working days, to finish by 2027-01-08. That alone brings the release back on time.'],
  ['pull in that leaves one issue late', pull({ fixes: false, stillLate: ['B-1'] }), 'Pull A-1 in by 3 working days, to finish by 2027-01-08 (Platform, Ana). The release would still have 1 late issue.'],
  ['pull in that leaves two issues late', pull({ fixes: false, stillLate: ['B-1', 'C-1'] }), 'Pull A-1 in by 3 working days, to finish by 2027-01-08 (Platform, Ana). The release would still have 2 late issues.'],
  ['unplanned root asks for a date', pull({ unplanned: true }), 'Give A-1 a date: it needs to be done by 2027-01-08 (Platform, Ana). That alone brings the release back on time.'],
  ['descope with spare days', { kind: 'descope', keys: ['B-1', 'C-1'], newFinish: '2027-01-08', fixes: true, spareDays: 2 }, 'Move B-1, C-1 to a later release. The rest lands by 2027-01-08, 2 working days to spare.'],
  ['descope with one spare day', { kind: 'descope', keys: ['B-1'], newFinish: '2027-01-11', fixes: true, spareDays: 1 }, 'Move B-1 to a later release. The rest lands by 2027-01-11, 1 working day to spare.'],
  ['descope with no spare days', { kind: 'descope', keys: ['B-1'], newFinish: '2027-01-12', fixes: true, spareDays: 0 }, 'Move B-1 to a later release. The rest lands by 2027-01-12.'],
  ['descope where the rest is done', { kind: 'descope', keys: ['B-1'], newFinish: null, fixes: true, spareDays: null }, 'Move B-1 to a later release. Everything left is already done.'],
  ['descope that does not fix', { kind: 'descope', keys: ['B-1'], newFinish: '2027-01-14', fixes: false, spareDays: -2 }, 'Move B-1 to a later release. The rest still lands 2027-01-14, after the release date.'],
  ['move date by several days', { kind: 'moveDate', to: '2027-01-19', days: 5, fixes: true }, 'Move the release date to 2027-01-19, 5 working days later, when the work is forecast to land.'],
  ['move date by one day', { kind: 'moveDate', to: '2027-01-13', days: 1, fixes: true }, 'Move the release date to 2027-01-13, 1 working day later, when the work is forecast to land.'],
];

for (const [name, option, expected] of describeCases) {
  test(`describeRescueOption: ${name}`, () => {
    assert.equal(describeRescueOption(option), expected);
  });
}

test('describeRescueOption: every option of a real plan reads as one sentence or two', () => {
  const { result } = plan(twoRootNodes(), twoRootKeys);
  for (const o of result.options) {
    const line = describeRescueOption(o);
    assert.ok(line.length > 20 && !line.includes('undefined') && !line.includes('null'), line);
  }
});
