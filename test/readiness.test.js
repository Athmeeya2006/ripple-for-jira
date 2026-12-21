import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays, toDay } from '../src/core/dates.js';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast } from '../src/core/forecast.js';
import { evaluateRelease, evaluateTrain, DEFAULT_READINESS_SETTINGS } from '../src/core/readiness.js';
import { demoNodes, demoVersions, DEMO_ISSUES, DEMO_SLIP } from '../src/demo/spec.js';

const MONDAY = '2027-01-04';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const blocks = (key) => ({ type: BLOCKS, direction: 'outward', key });
const DONE = { name: 'Done', category: 'done' };
const IN_PROGRESS = { name: 'In Progress', category: 'indeterminate' };
const VERSION = { id: '5', name: '1.1', releaseDate: '2027-01-15', projectKey: 'K' };
const FV = [{ id: '5', name: '1.1', releaseDate: '2027-01-15' }];
const SAM = { accountId: 's', displayName: 'Sam' };

const node = (key, extra = {}) => ({
  key,
  summary: `Summary of ${key}`,
  project: { key: key.split('-')[0], name: `Project ${key.split('-')[0]}` },
  status: { name: 'To Do', category: 'new' },
  type: { name: 'Story' },
  priority: { name: 'Medium' },
  assignee: SAM,
  updated: `${MONDAY}T09:00:00.000Z`,
  links: [],
  fixVersions: FV,
  ...extra,
});
const doneNode = (key, extra = {}) => node(key, { status: DONE, resolutionDate: '2027-01-01', ...extra });

/** A clean release: one done, one open and on time. */
const cleanNodes = () => [doneNode('K-1'), node('K-2', { dueDate: '2027-01-06' })];

function evaluate({ nodes = cleanNodes(), keys, version = VERSION, openPrKeys = new Set(), devArtifacts = null, addedAt = null, options = {}, forecastOverrides } = {}) {
  const graph = new DependencyGraph(nodes);
  const versionKeys = keys || nodes.filter((n) => n.fixVersions.some((v) => v.id === version.id)).map((n) => n.key);
  const forecast = computeForecast(graph, { today: MONDAY, settings: options.settings, overrides: forecastOverrides });
  return evaluateRelease({ version, graph, forecast, versionKeys, openPrKeys, devArtifacts, addedAt }, { today: MONDAY, ...options });
}
const check = (report, id) => report.checks.find((c) => c.id === id);

// ---------------------------------------------------------------- baseline

test('readiness: a clean release is ready, every counted check passes', () => {
  const r = evaluate();
  assert.equal(r.verdict, 'ready');
  assert.equal(r.headline, '1.1 is ready to ship.');
  assert.equal(r.passed, r.counted);
  assert.ok(r.checks.every((c) => c.status === 'pass'));
  assert.equal(r.rescue.needed, false);
});

test('readiness: the default set of checks', () => {
  const r = evaluate();
  assert.deepEqual(r.checks.map((c) => c.id), ['forecast', 'external', 'unplanned', 'unmerged', 'bugs', 'owners', 'stale']);
});

test('readiness: gates are marked on the checks that stop a release', () => {
  const r = evaluate();
  const gates = r.checks.filter((c) => c.gate).map((c) => c.id);
  assert.deepEqual(gates, ['forecast', 'unmerged', 'bugs']);
});

test('readiness: every check has an items array', () => {
  const r = evaluate({ openPrKeys: null });
  for (const c of r.checks) assert.ok(Array.isArray(c.items), c.id);
});

test('readiness: the version comes back with a plain release date', () => {
  const r = evaluate({ version: { ...VERSION, releaseDate: '2027-01-15T00:00:00.000Z' } });
  assert.equal(r.version.releaseDate, '2027-01-15');
  assert.equal(r.version.name, '1.1');
});

test('readiness: stats count done and open work', () => {
  const nodes = [doneNode('K-1'), node('K-2', { dueDate: '2027-01-06' }), node('K-3', { dueDate: '2027-01-11' })];
  const r = evaluate({ nodes });
  assert.deepEqual(r.stats, {
    total: 3,
    done: 1,
    open: 2,
    percentDone: 33,
    forecastFinish: '2027-01-11',
    releaseDate: '2027-01-15',
    slack: 4,
    externalProjects: [],
  });
});

test('readiness: stats for an empty release', () => {
  const r = evaluate({ nodes: [], keys: [] });
  assert.equal(r.stats.total, 0);
  assert.equal(r.stats.percentDone, 0);
  assert.equal(r.stats.forecastFinish, null);
  assert.equal(r.stats.slack, null);
  assert.equal(check(r, 'forecast').summary, 'Nothing left open.');
});

test('readiness: stats for a release where everything is done', () => {
  const r = evaluate({ nodes: [doneNode('K-1'), doneNode('K-2')] });
  assert.equal(r.stats.percentDone, 100);
  assert.equal(r.stats.forecastFinish, null);
  assert.equal(check(r, 'forecast').summary, 'Nothing left open.');
  assert.equal(r.verdict, 'ready');
});

test('readiness: version keys missing from the graph are left out', () => {
  const r = evaluate({ keys: ['K-1', 'K-2', 'GONE-1'] });
  assert.equal(r.stats.total, 2);
});

// ---------------------------------------------------------------- forecast

test('readiness: forecast gate passes and counts the open issues', () => {
  assert.equal(check(evaluate(), 'forecast').summary, 'All 1 open issues are forecast to land by 2027-01-15.');
});

test('readiness: an issue past the release date fails the forecast gate', () => {
  const r = evaluate({ nodes: [doneNode('K-1'), node('K-2', { dueDate: '2027-01-20' })] });
  const c = check(r, 'forecast');
  assert.equal(c.status, 'fail');
  assert.equal(c.summary, '1 issue will land after 2027-01-15, up to 3 working days late.');
  assert.equal(c.items[0].key, 'K-2');
  assert.equal(c.items[0].finish, '2027-01-20');
  assert.equal(c.items[0].daysLate, 3);
  assert.equal(c.items[0].reason, 'Its own date (2027-01-20) is after the release.');
  assert.deepEqual(c.items[0].chain, []);
  assert.equal(r.verdict, 'notReady');
});

test('readiness: late issues are sorted worst first, with singular day wording', () => {
  const nodes = [node('K-2', { dueDate: '2027-01-18' }), node('K-3', { dueDate: '2027-01-20' })];
  const c = check(evaluate({ nodes }), 'forecast');
  assert.deepEqual(c.items.map((i) => i.key), ['K-3', 'K-2']);
  assert.equal(c.summary, '2 issues will land after 2027-01-15, up to 3 working days late.');
  const one = check(evaluate({ nodes: [node('K-2', { dueDate: '2027-01-18' })] }), 'forecast');
  assert.equal(one.summary, '1 issue will land after 2027-01-15, up to 1 working day late.');
});

test('readiness: a late issue pushed by a blocker explains the chain', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-18', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-06', estimateDays: 1 }),
  ];
  const c = check(evaluate({ nodes }), 'forecast');
  assert.equal(c.items[0].reason, "Waits on X-1, so it can't finish before 2027-01-19.");
  assert.deepEqual(c.items[0].chain, ['X-1']);
});

test('readiness: no release date means no forecast check and a date warning', () => {
  const r = evaluate({ version: { ...VERSION, releaseDate: null } });
  assert.equal(check(r, 'forecast'), undefined);
  const d = check(r, 'date');
  assert.equal(d.status, 'warn');
  assert.equal(d.summary, 'No release date is set, so timing cannot be checked.');
  assert.equal(r.verdict, 'atRisk');
  assert.equal(r.stats.slack, null);
});

// ---------------------------------------------------------------- external

test('readiness: an open blocker outside the release is a warning', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-05', links: [blocks('K-2')], project: { key: 'X', name: 'Platform' } }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 1 }),
  ];
  const r = evaluate({ nodes });
  const c = check(r, 'external');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 open dependency outside this release, owned by X.');
  assert.equal(c.items[0].blockerKey, 'X-1');
  assert.equal(c.items[0].blockerFinish, '2027-01-05');
  assert.equal(c.items[0].reason, 'Waiting on X-1 (Platform), forecast 2027-01-05.');
  assert.deepEqual(r.stats.externalProjects, ['X']);
  assert.equal(r.verdict, 'atRisk');
});

test('readiness: a blocker landing after the release fails the external check', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-18', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 1 }),
  ];
  assert.equal(check(evaluate({ nodes }), 'external').status, 'fail');
});

test('readiness: an unplanned outside blocker says it has no date', () => {
  const nodes = [node('X-1', { fixVersions: [], links: [blocks('K-2')] }), node('K-2', { dueDate: '2027-01-12' })];
  const c = check(evaluate({ nodes }), 'external');
  assert.equal(c.items[0].blockerUnplanned, true);
  assert.equal(c.items[0].reason, 'Waiting on X-1 (Project X), which has no date.');
});

test('readiness: several outside blockers use the plural and list each project once', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-05', links: [blocks('K-2')] }),
    node('X-2', { fixVersions: [], dueDate: '2027-01-05', links: [blocks('K-2')] }),
    node('Y-1', { fixVersions: [], dueDate: '2027-01-05', links: [blocks('K-3')] }),
    node('K-2', { dueDate: '2027-01-08' }),
    node('K-3', { dueDate: '2027-01-08' }),
  ];
  const c = check(evaluate({ nodes }), 'external');
  assert.equal(c.items.length, 3);
  assert.equal(c.summary, '3 open dependencies outside this release, owned by X, Y.');
});

test('readiness: done outside blockers and blockers inside the release are not external', () => {
  const nodes = [
    doneNode('X-1', { fixVersions: [], links: [blocks('K-2')] }),
    node('K-3', { dueDate: '2027-01-05', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08' }),
  ];
  const c = check(evaluate({ nodes }), 'external');
  assert.equal(c.status, 'pass');
  assert.equal(c.summary, 'This release does not wait on anything outside it.');
});

test('readiness: a done issue waiting on an outside blocker is not counted', () => {
  const nodes = [node('X-1', { fixVersions: [], dueDate: '2027-01-05', links: [blocks('K-1')] }), doneNode('K-1')];
  assert.equal(check(evaluate({ nodes }), 'external').status, 'pass');
});

// --------------------------------------------------------------- unplanned

test('readiness: an unplanned blocker upstream is a warning', () => {
  const nodes = [
    node('U-1', { fixVersions: [], links: [blocks('M-1')] }),
    node('M-1', { fixVersions: [], dueDate: '2027-01-08', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-12' }),
  ];
  const c = check(evaluate({ nodes }), 'unplanned');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 blocker has no due date or sprint. Ripple assumes they start today.');
  assert.deepEqual(c.items.map((i) => i.key), ['U-1']);
  assert.equal(c.items[0].blocks, 'K-2');
});

test('readiness: two unplanned blockers use the plural', () => {
  const nodes = [
    node('U-1', { fixVersions: [], links: [blocks('K-2')] }),
    node('U-2', { fixVersions: [], links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-12' }),
  ];
  const c = check(evaluate({ nodes }), 'unplanned');
  assert.equal(c.summary, '2 blockers have no due date or sprint. Ripple assumes they start today.');
});

test('readiness: a blocker in a sprint counts as planned', () => {
  const nodes = [
    node('S-1', { fixVersions: [], sprint: { state: 'active', endDate: '2027-01-08' }, links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-12' }),
  ];
  assert.equal(check(evaluate({ nodes }), 'unplanned').status, 'pass');
});

test('readiness: an unplanned issue in the release with nothing waiting on it is not a blocker', () => {
  const nodes = [doneNode('K-1'), node('K-2')];
  assert.equal(check(evaluate({ nodes }), 'unplanned').status, 'pass');
});

// ---------------------------------------------------------------- unmerged

test('readiness: a done issue with an open pull request fails the merge gate', () => {
  const r = evaluate({ openPrKeys: new Set(['K-1']) });
  const c = check(r, 'unmerged');
  assert.equal(c.status, 'fail');
  assert.equal(c.summary, '1 done issue has an open pull request.');
  assert.equal(c.items[0].reason, 'Marked done, but a pull request is still open.');
  assert.equal(r.verdict, 'notReady');
  assert.equal(r.headline, '1.1 is not ready: 1 done issue has an open pull request.');
});

test('readiness: two unmerged issues use the plural', () => {
  const nodes = [doneNode('K-1'), doneNode('K-3'), node('K-2', { dueDate: '2027-01-06' })];
  assert.equal(check(evaluate({ nodes, openPrKeys: new Set(['K-1', 'K-3']) }), 'unmerged').summary, '2 done issues have an open pull request.');
});

test('readiness: an open issue with an open pull request is fine', () => {
  assert.equal(check(evaluate({ openPrKeys: new Set(['K-2']) }), 'unmerged').status, 'pass');
});

test('readiness: the merge check is skipped when pull requests are unknown', () => {
  const r = evaluate({ openPrKeys: null });
  const c = check(r, 'unmerged');
  assert.equal(c.status, 'skipped');
  assert.equal(c.gate, true);
  assert.match(c.summary, /No development tool is connected/);
  assert.equal(r.counted, r.checks.length - 1, 'a skipped check is not counted');
  assert.equal(r.verdict, 'ready', 'a skipped gate does not stop the release');
});

// -------------------------------------------------------------- code trail

test('readiness: done stories with no code trail are a warning', () => {
  const devArtifacts = new Map([['K-1', { pullRequests: [], total: 0 }]]);
  const c = check(evaluate({ devArtifacts }), 'codeTrail');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 done issue has no linked code. Check they really ship in this release.');
});

test('readiness: no code-trail check without dev artifacts or with an empty map', () => {
  assert.equal(check(evaluate({ devArtifacts: null }), 'codeTrail'), undefined);
  assert.equal(check(evaluate({ devArtifacts: new Map() }), 'codeTrail'), undefined);
});

test('readiness: code trail passes when linked work exists', () => {
  const devArtifacts = new Map([['K-1', { pullRequests: [{}], total: 1 }]]);
  const c = check(evaluate({ devArtifacts }), 'codeTrail');
  assert.equal(c.status, 'pass');
  assert.equal(c.summary, 'Every done issue links to code.');
});

test('readiness: code trail ignores issue types that carry no code and keys it was not told about', () => {
  const nodes = [doneNode('K-1', { type: { name: 'Epic' } }), doneNode('K-3'), node('K-2', { dueDate: '2027-01-06' })];
  const devArtifacts = new Map([['K-1', { total: 0 }], ['K-9', { total: 0 }]]);
  assert.equal(check(evaluate({ nodes, devArtifacts }), 'codeTrail').status, 'pass');
});

test('readiness: code trail issue types match without regard to case', () => {
  const nodes = [doneNode('K-1', { type: { name: 'bug' } })];
  const devArtifacts = new Map([['K-1', { total: 0 }]]);
  assert.equal(check(evaluate({ nodes, devArtifacts }), 'codeTrail').status, 'warn');
});

// -------------------------------------------------------------------- bugs

const bug = (key, priority, extra = {}) => node(key, { type: { name: 'Bug' }, priority: { name: priority }, dueDate: '2027-01-06', ...extra });

const bugCases = [
  { name: 'a Highest bug fails', bugs: [bug('K-5', 'Highest')], status: 'fail', summary: '1 bug at Highest priority still open.' },
  { name: 'a High bug warns', bugs: [bug('K-5', 'High')], status: 'warn', summary: '1 high-priority bug still open.' },
  { name: 'Highest and High together', bugs: [bug('K-5', 'Highest'), bug('K-6', 'High')], status: 'fail', summary: '1 bug at Highest priority and 1 high-priority bug still open.' },
  { name: 'two blocking priorities are listed once each', bugs: [bug('K-5', 'Highest'), bug('K-6', 'Critical'), bug('K-7', 'Highest')], status: 'fail', summary: '3 bugs at Highest/Critical priority still open.' },
  { name: 'two High bugs', bugs: [bug('K-5', 'High'), bug('K-6', 'Major')], status: 'warn', summary: '2 high-priority bugs still open.' },
  { name: 'a Medium bug passes', bugs: [bug('K-5', 'Medium')], status: 'pass', summary: 'No high-priority bugs are open.' },
  { name: 'a done Highest bug passes', bugs: [bug('K-5', 'Highest', { status: DONE, resolutionDate: '2027-01-01' })], status: 'pass', summary: 'No high-priority bugs are open.' },
  { name: 'a Highest story is not a bug', bugs: [node('K-5', { priority: { name: 'Highest' }, dueDate: '2027-01-06' })], status: 'pass', summary: 'No high-priority bugs are open.' },
  { name: 'a Defect counts as a bug', bugs: [bug('K-5', 'P0', { type: { name: 'Defect' } })], status: 'fail', summary: '1 bug at P0 priority still open.' },
  { name: 'an Incident counts as a bug', bugs: [bug('K-5', 'P2', { type: { name: 'Incident' } })], status: 'warn', summary: '1 high-priority bug still open.' },
  { name: 'a bug with no priority passes', bugs: [bug('K-5', 'x', { priority: null })], status: 'pass', summary: 'No high-priority bugs are open.' },
];

for (const c of bugCases) {
  test(`readiness bugs: ${c.name}`, () => {
    const b = check(evaluate({ nodes: [...cleanNodes(), ...c.bugs] }), 'bugs');
    assert.equal(b.status, c.status);
    assert.equal(b.summary, c.summary);
  });
}

test('readiness bugs: blocking bugs are listed before warning bugs, with a reason', () => {
  const b = check(evaluate({ nodes: [...cleanNodes(), bug('K-6', 'High'), bug('K-5', 'Highest')] }), 'bugs');
  assert.deepEqual(b.items.map((i) => i.key), ['K-5', 'K-6']);
  assert.equal(b.items[0].priority, 'Highest');
  assert.equal(b.items[0].reason, 'Highest priority bug, To Do.');
});

test('readiness bugs: priorities can be changed in settings', () => {
  const nodes = [...cleanNodes(), bug('K-5', 'High')];
  const r = evaluate({ nodes, options: { readiness: { blockingPriorities: ['High'], warningPriorities: [] } } });
  assert.equal(check(r, 'bugs').status, 'fail');
  assert.equal(r.verdict, 'notReady');
});

test('readiness bugs: only a warning bug makes the release at risk, not blocked', () => {
  const r = evaluate({ nodes: [...cleanNodes(), bug('K-5', 'High')] });
  assert.equal(r.verdict, 'atRisk');
  assert.equal(r.headline, '1.1 can ship, with 1 risk to discuss. First: 1 high-priority bug still open.');
});

// ------------------------------------------------------------------- scope

test('readiness scope: an issue added after the release started is a warning', () => {
  const addedAt = new Map([['K-1', '2026-12-01'], ['K-2', '2027-01-04']]);
  const c = check(evaluate({ version: { ...VERSION, startDate: '2026-12-21' }, addedAt }), 'scope');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 issue was added after 2026-12-21.');
  assert.equal(c.items[0].key, 'K-2');
  assert.equal(c.items[0].addedAt, '2027-01-04');
  assert.equal(c.items[0].reason, 'Added on 2027-01-04, after the release started (2026-12-21).');
});

test('readiness scope: two late additions use the plural', () => {
  const addedAt = new Map([['K-1', '2027-01-04'], ['K-2', '2027-01-04']]);
  assert.equal(check(evaluate({ version: { ...VERSION, startDate: '2026-12-21' }, addedAt }), 'scope').summary, '2 issues were added after 2026-12-21.');
});

test('readiness scope: with no start date, the freeze is five working days before release', () => {
  const addedAt = new Map([['K-1', '2027-01-08'], ['K-2', '2027-01-11']]);
  const c = check(evaluate({ addedAt }), 'scope');
  assert.deepEqual(c.items.map((i) => i.key), ['K-2']);
  assert.equal(c.items[0].reason, 'Added on 2027-01-11, after the scope freeze (2027-01-08).');
});

test('readiness scope: the freeze length can be changed', () => {
  const addedAt = new Map([['K-1', '2027-01-13'], ['K-2', '2027-01-14']]); // freeze: 13 Jan
  const c = check(evaluate({ addedAt, options: { readiness: { freezeDays: 2 } } }), 'scope');
  assert.deepEqual(c.items.map((i) => i.key), ['K-2']);
});

test('readiness scope: nothing added late passes', () => {
  const addedAt = new Map([['K-1', '2026-12-01']]);
  const c = check(evaluate({ version: { ...VERSION, startDate: '2026-12-21' }, addedAt }), 'scope');
  assert.equal(c.status, 'pass');
  assert.equal(c.summary, 'Nothing added after 2026-12-21.');
});

test('readiness scope: with no dates at all there is nothing to compare', () => {
  const addedAt = new Map([['K-1', '2027-01-04']]);
  const c = check(evaluate({ version: { ...VERSION, releaseDate: null }, addedAt }), 'scope');
  assert.equal(c.status, 'pass');
  assert.equal(c.summary, 'No start date to compare against.');
});

test('readiness scope: no check when add dates are unknown', () => {
  assert.equal(check(evaluate({ addedAt: null }), 'scope'), undefined);
});

// ------------------------------------------------------------------ owners

test('readiness owners: unassigned open work is a warning', () => {
  const nodes = [doneNode('K-1', { assignee: null }), node('K-2', { dueDate: '2027-01-06', assignee: null })];
  const c = check(evaluate({ nodes }), 'owners');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 open issue has no assignee.');
  assert.deepEqual(c.items.map((i) => i.key), ['K-2'], 'done work needs no owner');
  assert.equal(c.items[0].assignee, null);
});

test('readiness owners: plural wording', () => {
  const nodes = [node('K-2', { dueDate: '2027-01-06', assignee: null }), node('K-3', { dueDate: '2027-01-06', assignee: null })];
  assert.equal(check(evaluate({ nodes }), 'owners').summary, '2 open issues have no assignee.');
});

test('readiness owners: items show the assignee name when there is one', () => {
  const r = evaluate({ nodes: [...cleanNodes(), bug('K-5', 'High')] });
  assert.equal(check(r, 'bugs').items[0].assignee, 'Sam');
});

// ------------------------------------------------------------------- stale

test('readiness stale: in-progress work untouched for a week is a warning', () => {
  const nodes = [...cleanNodes(), node('K-3', { status: IN_PROGRESS, dueDate: '2027-01-08', updated: '2026-12-24T10:00:00Z' })];
  const c = check(evaluate({ nodes }), 'stale');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 issue has not moved in 5 working days.');
  assert.equal(c.items[0].updated, '2026-12-24');
  assert.equal(c.items[0].reason, 'In progress, but not updated since 2026-12-24.');
});

test('readiness stale: updated exactly at the cut-off is not stale', () => {
  // Five working days before Monday 4 Jan is Monday 28 Dec.
  const nodes = [...cleanNodes(), node('K-3', { status: IN_PROGRESS, dueDate: '2027-01-08', updated: '2026-12-28T10:00:00Z' })];
  assert.equal(check(evaluate({ nodes }), 'stale').status, 'pass');
});

test('readiness stale: work not started yet is never stale', () => {
  const nodes = [...cleanNodes(), node('K-3', { dueDate: '2027-01-08', updated: '2026-11-01T10:00:00Z' })];
  assert.equal(check(evaluate({ nodes }), 'stale').status, 'pass');
});

test('readiness stale: the stale window can be changed', () => {
  const nodes = [...cleanNodes(), node('K-3', { status: IN_PROGRESS, dueDate: '2027-01-08', updated: '2026-12-31T10:00:00Z' })];
  assert.equal(check(evaluate({ nodes }), 'stale').status, 'pass');
  const c = check(evaluate({ nodes, options: { readiness: { staleDays: 1 } } }), 'stale');
  assert.equal(c.status, 'warn');
  assert.equal(c.summary, '1 issue has not moved in 1 working days.');
});

test('readiness stale: an issue with no update time is not stale', () => {
  const nodes = [...cleanNodes(), node('K-3', { status: IN_PROGRESS, dueDate: '2027-01-08', updated: null })];
  assert.equal(check(evaluate({ nodes }), 'stale').status, 'pass');
});

// ------------------------------------------------------------------- loops

test('readiness loops: a dependency loop fails a gate', () => {
  const nodes = [
    node('K-2', { dueDate: '2027-01-06', links: [blocks('K-3')] }),
    node('K-3', { dueDate: '2027-01-06', links: [blocks('K-2')] }),
  ];
  const r = evaluate({ nodes });
  const c = check(r, 'loops');
  assert.equal(c.status, 'fail');
  assert.equal(c.gate, true);
  assert.equal(c.summary, '2 issues are in a dependency loop.');
  assert.deepEqual(c.items.map((i) => i.key).sort(), ['K-2', 'K-3']);
  assert.equal(r.verdict, 'notReady');
});

test('readiness loops: no loops, no loops check', () => {
  assert.equal(check(evaluate(), 'loops'), undefined);
});

test('readiness loops: a loop outside the release is not counted', () => {
  const nodes = [
    ...cleanNodes(),
    node('X-1', { fixVersions: [], links: [blocks('X-2')] }),
    node('X-2', { fixVersions: [], links: [blocks('X-1')] }),
  ];
  assert.equal(check(evaluate({ nodes }), 'loops'), undefined);
});

// -------------------------------------------------------------------- date

test('readiness date: a past release date that is not released fails a gate', () => {
  const r = evaluate({ nodes: [doneNode('K-1')], version: { ...VERSION, releaseDate: '2027-01-01' } });
  const c = check(r, 'date');
  assert.equal(c.status, 'fail');
  assert.equal(c.gate, true);
  assert.equal(c.summary, 'The release date (2027-01-01) has passed and the version is not released.');
  assert.equal(r.verdict, 'notReady');
});

test('readiness date: a released version with a past date has no date check', () => {
  const r = evaluate({ nodes: [doneNode('K-1')], version: { ...VERSION, releaseDate: '2027-01-01', released: true } });
  assert.equal(check(r, 'date'), undefined);
  assert.equal(r.verdict, 'ready');
});

test('readiness date: a release date of today has not passed', () => {
  const r = evaluate({ nodes: [doneNode('K-1')], version: { ...VERSION, releaseDate: MONDAY } });
  assert.equal(check(r, 'date'), undefined);
});

// ------------------------------------------------------- verdicts, headlines

test('readiness: a failing check that is not a gate only puts the release at risk', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-18', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 1 }),
  ];
  const r = evaluate({ nodes, keys: ['K-2'], options: { readiness: { disabledChecks: ['forecast'] } } });
  assert.equal(check(r, 'external').status, 'fail');
  assert.equal(r.verdict, 'atRisk');
});

test('readiness: the at-risk headline counts the risks and names the first', () => {
  const nodes = [doneNode('K-1'), node('K-2', { dueDate: '2027-01-06', assignee: null }), bug('K-5', 'High')];
  const r = evaluate({ nodes });
  assert.equal(r.verdict, 'atRisk');
  assert.equal(r.headline, '1.1 can ship, with 2 risks to discuss. First: 1 high-priority bug still open.');
});

test('readiness: the not-ready headline joins every failing gate', () => {
  const nodes = [doneNode('K-1'), node('K-2', { dueDate: '2027-01-20' }), bug('K-5', 'Highest')];
  const r = evaluate({ nodes, openPrKeys: new Set(['K-1']) });
  assert.equal(r.headline, '1.1 is not ready: 1 issue will land after 2027-01-15, up to 3 working days late; 1 done issue has an open pull request; 1 bug at Highest priority still open.');
});

test('readiness: the not-ready headline leaves out failing checks that are not gates', () => {
  const nodes = [
    node('X-1', { fixVersions: [], dueDate: '2027-01-18', links: [blocks('K-2')] }),
    node('K-2', { dueDate: '2027-01-08', estimateDays: 1 }),
  ];
  const r = evaluate({ nodes, keys: ['K-2'] });
  assert.equal(r.verdict, 'notReady');
  assert.ok(!r.headline.includes('dependenc'), r.headline);
});

test('readiness: disabled checks are left out entirely', () => {
  const r = evaluate({ nodes: [...cleanNodes(), bug('K-5', 'Highest')], options: { readiness: { disabledChecks: ['bugs', 'stale'] } } });
  assert.equal(check(r, 'bugs'), undefined);
  assert.equal(check(r, 'stale'), undefined);
  assert.equal(r.verdict, 'ready');
});

test('readiness: settings are merged with the defaults', () => {
  const r = evaluate({ nodes: [...cleanNodes(), bug('K-5', 'Highest')], options: { readiness: { staleDays: 3 } } });
  assert.equal(check(r, 'bugs').status, 'fail', 'default blocking priorities still apply');
  assert.equal(DEFAULT_READINESS_SETTINGS.staleDays, 5);
});

test('readiness: a late release carries a rescue plan', () => {
  const r = evaluate({ nodes: [doneNode('K-1'), node('K-2', { dueDate: '2027-01-20' }), node('K-3', { dueDate: '2027-01-06' })] });
  assert.equal(r.rescue.needed, true);
  assert.deepEqual(r.rescue.options.map((o) => o.kind), ['pullIn', 'descope', 'moveDate']);
});

test('readiness: holidays in the settings change days late', () => {
  const nodes = [node('K-2', { dueDate: '2027-01-20' })];
  const r = evaluate({ nodes, options: { settings: { holidays: ['2027-01-18'] } } });
  assert.equal(check(r, 'forecast').items[0].daysLate, 2);
});

test('readiness: a weekend release date is read the way the forecast reads it', () => {
  // Release on Saturday 16 Jan: work must be done by Friday 15 Jan, in the forecast and in the check alike.
  const fv = [{ id: '6', name: 'Sat', releaseDate: '2027-01-16' }];
  const version = { id: '6', name: 'Sat', releaseDate: '2027-01-16' };
  for (const [due, state, status] of [['2027-01-15', 'tight', 'pass'], ['2027-01-18', 'late', 'fail']]) {
    const graph = new DependencyGraph([node('K-2', { dueDate: due, fixVersions: fv })]);
    const forecast = computeForecast(graph, { today: MONDAY });
    assert.equal(forecast.get('K-2').state, state, due);
    const r = evaluateRelease({ version, graph, forecast, versionKeys: ['K-2'], openPrKeys: new Set() }, { today: MONDAY });
    assert.equal(check(r, 'forecast').status, status, due);
  }
});

// --------------------------------------------------------------- demo story

function demoReport(project, { slip = false, openPr = true } = {}) {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const graph = new DependencyGraph(nodes);
  const byRef = Object.fromEntries(nodes.map((n) => [n.ref, n.key]));
  const version = demoVersions({ today: MONDAY, addWorkdays }).find((v) => v.projectKey === project);
  const versionKeys = nodes.filter((n) => n.fixVersions.some((v) => v.id === version.id)).map((n) => n.key);
  const overrides = slip ? { [byRef[DEMO_SLIP.ref]]: { shiftDays: DEMO_SLIP.shiftDays } } : {};
  const forecast = computeForecast(graph, { today: MONDAY, overrides });
  const openPrKeys = openPr ? new Set(DEMO_ISSUES.filter((i) => i.openPr).map((i) => byRef[i.ref])) : null;
  const addedAt = new Map(nodes.map((n) => [n.key, toDay(n.created)]));
  return evaluateRelease({ version, graph, forecast, versionKeys, openPrKeys, devArtifacts: null, addedAt }, { today: MONDAY });
}

test('readiness demo: Payments release is blocked by the unmerged fraud rules', () => {
  const r = demoReport('PAY');
  assert.equal(check(r, 'unmerged').status, 'fail');
  assert.deepEqual(check(r, 'unmerged').items.map((i) => i.key), ['PAY-5']);
  assert.equal(r.verdict, 'notReady');
});

test('readiness demo: Payments has a High bug with no owner', () => {
  const r = demoReport('PAY');
  assert.equal(check(r, 'bugs').status, 'warn');
  assert.deepEqual(check(r, 'owners').items.map((i) => i.key), ['PAY-4']);
});

test('readiness demo: Payments waits on two Platform tasks, one with no date', () => {
  const r = demoReport('PAY');
  const ext = check(r, 'external');
  assert.deepEqual(ext.items.map((i) => i.blockerKey).sort(), ['PLAT-1', 'PLAT-2']);
  assert.deepEqual(r.stats.externalProjects, ['PLAT']);
  assert.deepEqual(check(r, 'unplanned').items.map((i) => i.key), ['PLAT-2']);
});

test('readiness demo: Payments stats before the slip', () => {
  const r = demoReport('PAY');
  assert.equal(r.stats.total, 5);
  assert.equal(r.stats.done, 1);
  assert.equal(r.stats.percentDone, 20);
  assert.equal(r.stats.releaseDate, '2027-01-25');
  assert.equal(check(r, 'forecast').status, 'pass');
});

test('readiness demo: Mobile release has the late-added reorder story and a stale issue', () => {
  const r = demoReport('APP');
  assert.deepEqual(check(r, 'scope').items.map((i) => i.key), ['APP-3']);
  assert.deepEqual(check(r, 'stale').items.map((i) => i.key), ['APP-6']);
  assert.match(check(r, 'bugs').summary, /^1 bug at Highest priority/);
});

test('readiness demo: after the gateway slip, both releases fail the forecast gate', () => {
  for (const project of ['PAY', 'APP']) {
    const r = demoReport(project, { slip: true });
    const c = check(r, 'forecast');
    assert.equal(c.status, 'fail', project);
    assert.ok(c.items.every((i) => i.chain.includes('PLAT-1')), project);
    assert.equal(r.rescue.needed, true);
  }
});

test('readiness demo: unknown pull requests skip the merge check', () => {
  const r = demoReport('PAY', { openPr: false });
  assert.equal(check(r, 'unmerged').status, 'skipped');
  assert.equal(r.verdict, 'atRisk');
});

// ------------------------------------------------------------------- train

const fakeReport = (projectKey, verdict, releaseDate, extra = {}) => ({
  verdict,
  version: { projectKey, releaseDate },
  stats: { total: 4, done: 2, forecastFinish: releaseDate, ...extra },
});

test('train: the worst verdict wins', () => {
  assert.equal(evaluateTrain('3.0', [fakeReport('A', 'ready', '2027-01-15'), fakeReport('B', 'atRisk', '2027-01-15')]).verdict, 'atRisk');
  assert.equal(evaluateTrain('3.0', [fakeReport('A', 'atRisk', '2027-01-15'), fakeReport('B', 'notReady', '2027-01-15')]).verdict, 'notReady');
  assert.equal(evaluateTrain('3.0', [fakeReport('A', 'ready', '2027-01-15'), fakeReport('B', 'ready', '2027-01-15')]).verdict, 'ready');
});

test('train: different dates across projects are misaligned', () => {
  const t = evaluateTrain('3.0', [fakeReport('A', 'ready', '2027-01-18'), fakeReport('B', 'ready', '2027-01-15')]);
  assert.equal(t.misaligned, true);
  assert.equal(t.earliest, '2027-01-15');
  assert.equal(t.latest, '2027-01-18');
});

test('train: the same date everywhere is aligned', () => {
  const t = evaluateTrain('3.0', [fakeReport('A', 'ready', '2027-01-15'), fakeReport('B', 'ready', '2027-01-15')]);
  assert.equal(t.misaligned, false);
});

test('train: a release with no date is left out of the dates', () => {
  const t = evaluateTrain('3.0', [fakeReport('A', 'ready', null), fakeReport('B', 'ready', '2027-01-15')]);
  assert.equal(t.misaligned, false);
  assert.equal(t.earliest, '2027-01-15');
  assert.equal(t.latest, '2027-01-15');
});

test('train: no dates at all', () => {
  const t = evaluateTrain('3.0', [fakeReport('A', 'ready', null)]);
  assert.equal(t.earliest, null);
  assert.equal(t.latest, null);
  assert.equal(t.misaligned, false);
});

test('train: stats add up across projects and keep the latest finish', () => {
  const t = evaluateTrain('3.0', [fakeReport('A', 'ready', '2027-01-15', { forecastFinish: '2027-01-20' }), fakeReport('B', 'ready', '2027-01-15', { total: 6, done: 1, forecastFinish: null })]);
  assert.deepEqual(t.stats, { total: 10, done: 3, forecastFinish: '2027-01-20' });
  assert.deepEqual(t.projects, ['A', 'B']);
  assert.equal(t.name, '3.0');
  assert.equal(t.reports.length, 2);
});

test('train: an empty train is ready with nothing in it', () => {
  const t = evaluateTrain('3.0', []);
  assert.equal(t.verdict, 'ready');
  assert.deepEqual(t.stats, { total: 0, done: 0, forecastFinish: null });
});

test('train: the demo Checkout 3.0 train spans both projects on different dates', () => {
  const t = evaluateTrain('Checkout 3.0', [demoReport('PAY'), demoReport('APP')]);
  assert.deepEqual(t.projects, ['PAY', 'APP']);
  assert.equal(t.misaligned, true);
  assert.equal(t.earliest, '2027-01-25');
  assert.equal(t.latest, '2027-01-28');
  assert.equal(t.verdict, 'notReady');
  assert.equal(t.stats.total, 11);
});

test('readiness: a blocker flagged in Jira is called out in the dependencies check', () => {
  const fv = [{ id: '9', name: 'F', releaseDate: '2027-01-29' }];
  const nodes = [
    node('R-1', { dueDate: '2027-01-27', fixVersions: fv }),
    node('X-1', { dueDate: '2027-01-12', flagged: true, links: [] }),
  ];
  nodes[1].project = { key: 'X', name: 'Platform' };
  nodes[1].links = [{ key: 'R-1', direction: 'outward', type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' } }];
  nodes[0].links = [{ key: 'X-1', direction: 'inward', type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' } }];
  const graph = new DependencyGraph(nodes);
  const forecast = computeForecast(graph, { today: MONDAY });
  const r = evaluateRelease({ version: { id: '9', name: 'F', releaseDate: '2027-01-29' }, graph, forecast, versionKeys: ['R-1'], openPrKeys: new Set() }, { today: MONDAY });
  const c = check(r, 'external');
  assert.match(c.summary, /1 of the blockers is flagged as blocked/);
  assert.equal(c.items[0].blockerFlagged, true);
  assert.match(c.items[0].reason, /flagged as blocked/);
});
