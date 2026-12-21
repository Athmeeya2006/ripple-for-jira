import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays, workdaysBetween, toDay, isWorkday } from '../src/core/dates.js';
import { DependencyGraph, classifyLinkType } from '../src/core/graph.js';
import { computeForecast, criticalChain, remainingDays } from '../src/core/forecast.js';
import { simulateSlip } from '../src/core/impact.js';
import { evaluateRelease, evaluateTrain } from '../src/core/readiness.js';
import { buildRadar } from '../src/core/radar.js';
import { buildSlipComment, slipCommentText, alertKey } from '../src/core/notify.js';
import { demoNodes, demoVersions, DEMO_SLIP } from '../src/demo/spec.js';

const MONDAY = '2027-01-04';
const blocks = (key) => ({ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, direction: 'outward', key });
const blockedBy = (key) => ({ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, direction: 'inward', key });
const node = (key, extra = {}) => ({
  key,
  summary: key,
  project: { key: key.split('-')[0], name: key.split('-')[0] },
  status: { name: 'To Do', category: 'new' },
  type: { name: 'Story' },
  links: [],
  fixVersions: [],
  ...extra,
});

test('dates: working day arithmetic skips weekends', () => {
  assert.equal(addWorkdays(MONDAY, 1), '2027-01-05');
  assert.equal(addWorkdays('2027-01-08', 1), '2027-01-11'); // Fri + 1 = Mon
  assert.equal(addWorkdays('2027-01-11', -1), '2027-01-08'); // Mon - 1 = Fri
  assert.equal(addWorkdays('2027-01-09', 0), '2027-01-11'); // Sat rolls to Mon
  assert.equal(addWorkdays(MONDAY, 10), '2027-01-18');
  assert.equal(workdaysBetween(MONDAY, '2027-01-18'), 10);
  assert.equal(workdaysBetween('2027-01-18', MONDAY), -10);
  assert.equal(workdaysBetween('2027-01-08', '2027-01-11'), 1);
  assert.equal(workdaysBetween(MONDAY, MONDAY), 0);
  assert.equal(toDay('2027-01-04T23:10:00.000Z'), '2027-01-04');
  assert.equal(isWorkday('2027-01-09'), false);
  // Round trip for many offsets.
  for (let n = -30; n <= 30; n += 1) assert.equal(workdaysBetween(MONDAY, addWorkdays(MONDAY, n)), n);
});

test('dates: custom work week (Sunday to Thursday)', () => {
  const week = [0, 1, 2, 3, 4];
  assert.equal(addWorkdays('2027-01-07', 1, week), '2027-01-10'); // Thu + 1 = Sun
  assert.equal(workdaysBetween('2027-01-07', '2027-01-10', week), 1);
});

test('graph: link direction is read from the link type wording', () => {
  assert.equal(classifyLinkType({ name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }), 'blocks');
  assert.equal(classifyLinkType({ name: 'Dependency', inward: 'is depended on by', outward: 'depends on' }), 'dependsOn');
  assert.equal(classifyLinkType({ name: 'Relates', inward: 'relates to', outward: 'relates to' }), null);
  assert.equal(classifyLinkType({ name: 'Cloners', inward: 'is cloned by', outward: 'clones' }), null);
  assert.equal(classifyLinkType({ name: 'Relates', inward: 'relates to', outward: 'relates to' }, { linkTypeOverrides: { Relates: 'blocks' } }), 'blocks');

  const g = new DependencyGraph([
    node('A-1', { links: [blocks('B-1')] }),
    node('B-1', { links: [blockedBy('A-1'), { type: { name: 'Dependency', inward: 'is depended on by', outward: 'depends on' }, direction: 'outward', key: 'C-1' }] }),
    node('C-1'),
  ]);
  assert.deepEqual([...g.blockers.get('B-1')].sort(), ['A-1', 'C-1']);
  assert.deepEqual([...g.dependents.get('A-1')], ['B-1']);
  assert.equal(g.edges().length, 2); // the A-1/B-1 link appears on both issues but is one edge
});

test('graph: walks and loops', () => {
  const g = new DependencyGraph([
    node('A-1', { links: [blocks('A-2')] }),
    node('A-2', { links: [blocks('A-3')] }),
    node('A-3', { links: [blocks('A-2')] }), // loop A-2 <-> A-3
    node('A-4'),
  ]);
  assert.deepEqual([...g.downstream('A-1').entries()], [['A-2', 1], ['A-3', 2]]);
  assert.deepEqual([...g.upstream('A-3').keys()].sort(), ['A-1', 'A-2']);
  const { cycles, inCycle, keys } = g.order();
  assert.equal(cycles.length, 1);
  assert.ok(inCycle.has('A-2') && inCycle.has('A-3'));
  assert.equal(keys.indexOf('A-1') < keys.indexOf('A-2'), true);
  assert.equal(keys.length, 4);
});

test('graph: deep chains do not overflow the stack', () => {
  const nodes = [];
  for (let i = 1; i <= 5000; i += 1) nodes.push(node(`X-${i}`, { links: i < 5000 ? [blocks(`X-${i + 1}`)] : [] }));
  const g = new DependencyGraph(nodes);
  assert.equal(g.order().keys.length, 5000);
  const fc = computeForecast(g, { today: MONDAY });
  assert.equal(fc.size, 5000);
});

test('forecast: blockers push finish dates forward', () => {
  const g = new DependencyGraph([
    node('P-1', { dueDate: '2027-01-08', estimateDays: 3, links: [blocks('Q-1')] }),
    node('Q-1', { dueDate: '2027-01-08', estimateDays: 2, links: [blockedBy('P-1')] }),
  ]);
  const fc = computeForecast(g, { today: MONDAY });
  assert.equal(fc.get('P-1').finish, '2027-01-08');
  assert.equal(fc.get('Q-1').finish, '2027-01-12'); // Fri + 2 working days
  assert.equal(fc.get('Q-1').drivenBy, 'P-1');
  assert.equal(fc.get('Q-1').pushedDays, 2);
  assert.equal(fc.get('Q-1').state, 'late');
  assert.equal(fc.get('Q-1').slack, -2);
  // Backward pass: P-1 must finish 2 working days before Q-1's due date.
  assert.equal(fc.get('P-1').needBy, '2027-01-06');
  assert.deepEqual(fc.get('P-1').needBySource, { kind: 'downstream', key: 'Q-1' });
  assert.equal(fc.get('P-1').state, 'late');
  assert.deepEqual(criticalChain(fc, 'Q-1'), ['P-1']);
});

test('forecast: unplanned, overdue, done and in-progress issues', () => {
  const g = new DependencyGraph([
    node('U-1', { estimateDays: 3, links: [blocks('D-1')] }), // no date at all
    node('D-1', { dueDate: '2027-01-20', links: [blockedBy('U-1')] }),
    node('O-1', { dueDate: '2026-12-30' }), // overdue
    node('F-1', { status: { name: 'Done', category: 'done' }, resolutionDate: '2027-01-01', links: [blocks('W-1')] }),
    node('W-1', { dueDate: '2027-01-05', links: [blockedBy('F-1')] }),
    node('I-1', { status: { name: 'In Progress', category: 'indeterminate' }, estimateDays: 4 }),
  ]);
  const fc = computeForecast(g, { today: MONDAY });
  assert.equal(fc.get('U-1').unplanned, true);
  assert.equal(fc.get('U-1').finish, '2027-01-07');
  assert.equal(fc.get('D-1').lowConfidence, true);
  assert.equal(fc.get('O-1').overdue, true);
  assert.equal(fc.get('O-1').state, 'late');
  assert.equal(fc.get('F-1').state, 'done');
  assert.equal(fc.get('W-1').state, 'onTrack'); // a done blocker never pushes
  assert.equal(fc.get('W-1').pushedDays, 0);
  assert.equal(remainingDays(g.get('I-1')), 2); // half left when in progress
});

test('forecast: release dates set the need-by date', () => {
  const g = new DependencyGraph([
    node('R-1', { dueDate: '2027-01-15', fixVersions: [{ id: '1', name: '1.0', releaseDate: '2027-01-12', released: false }] }),
  ]);
  const fc = computeForecast(g, { today: MONDAY });
  assert.equal(fc.get('R-1').needBy, '2027-01-12');
  assert.equal(fc.get('R-1').needBySource.kind, 'release');
  assert.equal(fc.get('R-1').state, 'late');
});

test('impact: a slip ripples downstream and is summarised in plain words', () => {
  const g = new DependencyGraph([
    node('P-1', { dueDate: '2027-01-06', estimateDays: 2, links: [blocks('Q-1')] }),
    node('Q-1', { dueDate: '2027-01-11', estimateDays: 2, links: [blockedBy('P-1'), blocks('R-1')] }),
    node('R-1', { dueDate: '2027-01-14', estimateDays: 2, links: [blockedBy('Q-1')], fixVersions: [{ id: '9', name: '2.0', releaseDate: '2027-01-14' }] }),
    node('Z-1', { dueDate: '2027-01-06' }),
  ]);
  const none = simulateSlip(g, 'P-1', { shiftDays: 0 }, { today: MONDAY });
  assert.equal(none.affected.length, 0);
  const result = simulateSlip(g, 'P-1', { shiftDays: 5 }, { today: MONDAY });
  const keys = result.affected.map((a) => a.key);
  assert.deepEqual(keys.sort(), ['P-1', 'Q-1', 'R-1']);
  const r1 = result.affected.find((a) => a.key === 'R-1');
  assert.equal(r1.afterState, 'late');
  assert.equal(r1.distance, 2);
  assert.deepEqual(r1.chain, ['Q-1', 'P-1']);
  assert.equal(result.releases.length, 1);
  assert.equal(result.releases[0].name, '2.0');
  assert.match(result.summary, /If P-1 slips 5 working days, 2 downstream issues move across 2 projects/);
  assert.ok(!keys.includes('Z-1'));
});

test('demo story: baseline is calm, the gateway slip breaks both releases', () => {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const g = new DependencyGraph(nodes);
  const fc = computeForecast(g, { today: MONDAY });
  const late = [...fc.values()].filter((f) => f.state === 'late').map((f) => f.key);
  assert.deepEqual(late, [], `baseline should have no late issues, got ${late}`);
  const slipKey = nodes.find((n) => n.ref === DEMO_SLIP.ref).key;
  const sim = simulateSlip(g, slipKey, { shiftDays: DEMO_SLIP.shiftDays }, { today: MONDAY });
  const lateAfter = sim.affected.filter((a) => a.afterState === 'late').map((a) => a.key).sort();
  assert.ok(lateAfter.length >= 5, `expected a wide ripple, got ${lateAfter}`);
  assert.ok(lateAfter.some((k) => k.startsWith('APP-')) && lateAfter.some((k) => k.startsWith('PAY-')));
  assert.deepEqual(sim.releases.map((r) => r.projectKey).sort(), ['APP', 'PAY']);
});

test('readiness: verdict, gates and plain headlines on the demo release', () => {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const g = new DependencyGraph(nodes);
  const versions = demoVersions({ today: MONDAY, addWorkdays });
  const appVersion = versions.find((v) => v.projectKey === 'APP');
  const keys = nodes.filter((n) => n.fixVersions.some((v) => v.id === appVersion.id)).map((n) => n.key);
  const fc = computeForecast(g, { today: MONDAY });
  const addedAt = new Map(nodes.map((n) => [n.key, toDay(n.created)]));
  const report = evaluateRelease({ version: appVersion, graph: g, forecast: fc, versionKeys: keys, openPrKeys: new Set(), devArtifacts: null, addedAt }, { today: MONDAY });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId.forecast.status, 'pass');
  assert.equal(byId.external.status, 'warn');
  assert.equal(byId.bugs.status, 'fail'); // Highest bug open
  assert.equal(byId.scope.status, 'warn');
  assert.equal(byId.stale.status, 'warn');
  assert.equal(byId.unplanned.status, 'warn');
  assert.equal(report.verdict, 'notReady');
  assert.match(report.headline, /^Checkout 3.0 is not ready/);
  assert.equal(report.stats.total, keys.length);

  // After the slip, the forecast gate fails too, with the chain explained.
  const slipKey = nodes.find((n) => n.ref === DEMO_SLIP.ref).key;
  const after = computeForecast(g, { today: MONDAY, overrides: { [slipKey]: { shiftDays: DEMO_SLIP.shiftDays } } });
  const report2 = evaluateRelease({ version: appVersion, graph: g, forecast: after, versionKeys: keys, openPrKeys: null, devArtifacts: null, addedAt: null }, { today: MONDAY });
  const forecastCheck = report2.checks.find((c) => c.id === 'forecast');
  assert.equal(forecastCheck.status, 'fail');
  assert.ok(forecastCheck.items[0].chain.includes(slipKey));
  assert.equal(report2.checks.find((c) => c.id === 'unmerged').status, 'skipped');

  const train = evaluateTrain('Checkout 3.0', [report, report2]);
  assert.equal(train.verdict, 'notReady');
});

test('readiness: a clean release is ready', () => {
  const g = new DependencyGraph([
    node('K-1', { status: { name: 'Done', category: 'done' }, resolutionDate: '2027-01-01', fixVersions: [{ id: '5', name: '1.1' }] }),
    node('K-2', { dueDate: '2027-01-06', assignee: { displayName: 'Sam' }, updated: '2027-01-04T10:00:00Z', fixVersions: [{ id: '5', name: '1.1' }] }),
  ]);
  const fc = computeForecast(g, { today: MONDAY });
  const report = evaluateRelease({ version: { id: '5', name: '1.1', releaseDate: '2027-01-15', projectKey: 'K' }, graph: g, forecast: fc, versionKeys: ['K-1', 'K-2'], openPrKeys: new Set(), devArtifacts: null, addedAt: null }, { today: MONDAY });
  assert.equal(report.verdict, 'ready');
  assert.equal(report.headline, '1.1 is ready to ship.');
  assert.equal(report.passed, report.counted);
});

test('radar: who is at risk because of others, and who waits on us', () => {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const g = new DependencyGraph(nodes);
  const slipKey = nodes.find((n) => n.ref === DEMO_SLIP.ref).key;
  const fc = computeForecast(g, { today: MONDAY, overrides: { [slipKey]: { shiftDays: DEMO_SLIP.shiftDays } } });
  const appRadar = buildRadar(g, fc, { projectKey: 'APP' });
  assert.ok(appRadar.atRisk.length >= 2);
  assert.ok(appRadar.atRisk.every((r) => r.projectKey === 'APP'));
  assert.ok(appRadar.atRisk.some((r) => r.externalCause && r.externalCause.startsWith('PAY')));
  const platRadar = buildRadar(g, fc, { projectKey: 'PLAT' });
  const gateway = platRadar.waitingOnUs.find((w) => w.key === slipKey);
  assert.ok(gateway.dependentCount >= 4);
  assert.deepEqual(gateway.dependentTeams.sort(), ['Mobile App', 'Payments']);
});

test('notify: the slip comment says what moved, what it does, and is never sent twice', () => {
  const affected = {
    key: 'APP-1', distance: 2, chain: ['PAY-3', 'PLAT-1'], afterState: 'late', afterFinish: '2027-01-21',
    needBy: '2027-01-19', delayDays: 5, slack: -2, assignee: { accountId: 'abc', displayName: 'Aisha' },
  };
  const args = { source: { key: 'PLAT-1' }, affected, change: { kind: 'due', from: '2027-01-12', to: '2027-01-19' }, siteUrl: 'https://acme.atlassian.net' };
  const doc = buildSlipComment(args);
  assert.equal(doc.type, 'doc');
  assert.equal(doc.content[0].content[0].type, 'mention');
  const text = slipCommentText(args);
  assert.match(text, /through PAY-3/);
  assert.match(text, /due date moved from 2027-01-12 to 2027-01-19/);
  assert.match(text, /needed by 2027-01-19/);
  assert.equal(alertKey('PLAT-1', 'APP-1', '2027-01-21'), 'alert:APP-1:PLAT-1:2027-01-21');
});
