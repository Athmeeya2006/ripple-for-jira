// The screen logic that doesn't need a browser: date wording, holiday
// parsing and the impact-map layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanize, listWords, longDate, parseHolidays, plural, shortDate, signedDays, timeAgo, workdays } from '../static/ui/src/format.js';
import { layoutGraph, truncate, W } from '../static/ui/src/components/layout.js';
import { DependencyGraph } from '../src/core/graph.js';
import { addWorkdays } from '../src/core/dates.js';
import { demoNodes } from '../src/demo/spec.js';

const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const n = (key, blocks = [], extra = {}) => ({ key, summary: key, status: { category: 'new' }, type: { name: 'Story' }, fixVersions: [], links: blocks.map((k) => ({ key: k, direction: 'outward', type: BLOCKS })), ...extra });

for (const [day, today, want] of [
  ['2027-01-14', '2027-01-04', 'Jan 14'],
  ['2028-01-14', '2027-01-04', 'Jan 14, 2028'],
  ['2027-01-14', undefined, 'Jan 14, 2027'],
  [null, '2027-01-04', '—'],
]) {
  test(`shortDate: ${day} seen on ${today} reads "${want}"`, () => assert.equal(shortDate(day, today), want));
}

test('longDate: names the weekday', () => assert.equal(longDate('2027-01-25'), 'Mon, Jan 25, 2027'));

for (const [v, want] of [[1, '1 working day'], [-1, '1 working day'], [0, '0 working days'], [7, '7 working days'], [-3, '3 working days']]) {
  test(`workdays(${v}) is "${want}"`, () => assert.equal(workdays(v), want));
}

for (const [v, want] of [[null, ''], [undefined, ''], [0, 'no buffer'], [2, '2 working days buffer'], [-1, '1 working day late']]) {
  test(`signedDays(${v}) is "${want}"`, () => assert.equal(signedDays(v), want));
}

const NOW = Date.parse('2027-01-04T12:00:00Z');
for (const [iso, want] of [
  ['2027-01-04T11:59:30Z', 'just now'],
  ['2027-01-04T11:55:00Z', '5 min ago'],
  ['2027-01-04T11:00:00Z', '1 hour ago'],
  ['2027-01-04T02:00:00Z', '10 hours ago'],
  ['2027-01-03T12:00:00Z', '1 day ago'],
  ['2026-12-30T12:00:00Z', '5 days ago'],
  ['2026-12-01T12:00:00Z', 'Dec 1, 2026'],
]) {
  test(`timeAgo: ${iso} reads "${want}"`, () => assert.equal(timeAgo(iso, NOW), want));
}

test('plural and listWords read naturally', () => {
  assert.equal(plural(1, 'issue'), '1 issue');
  assert.equal(plural(3, 'issue'), '3 issues');
  assert.equal(plural(2, 'person', 'people'), '2 people');
  assert.equal(listWords([]), '');
  assert.equal(listWords(['PAY']), 'PAY');
  assert.equal(listWords(['PAY', 'APP']), 'PAY and APP');
  assert.equal(listWords(['PLAT', null, 'PAY', 'APP']), 'PLAT, PAY and APP');
});

test('humanize: swaps ISO dates inside a sentence and leaves the rest', () => {
  assert.equal(humanize('Waits on PAY-1, so it can\'t finish before 2027-01-28.', '2027-01-04'), 'Waits on PAY-1, so it can\'t finish before Jan 28.');
  assert.equal(humanize('Release 2028-02-01 and 2027-01-05', '2027-01-04'), 'Release Feb 1, 2028 and Jan 5');
  assert.equal(humanize('No dates here, PAY-2027 stays', '2027-01-04'), 'No dates here, PAY-2027 stays');
  assert.equal(humanize(null), null);
});

for (const [text, days, bad] of [
  ['2026-12-25\n2027-01-01', ['2026-12-25', '2027-01-01'], []],
  ['2027-01-01, 2026-12-25; 2027-01-01', ['2026-12-25', '2027-01-01'], []],
  ['  \n\n ', [], []],
  ['2027-02-30', [], ['2027-02-30']],
  ['2028-02-29 2027-02-29', ['2028-02-29'], ['2027-02-29']],
  ['25/12/2026 2027-1-1 tomorrow', [], ['25/12/2026', '2027-1-1', 'tomorrow']],
  ['2027-13-01 2027-12-31', ['2027-12-31'], ['2027-13-01']],
]) {
  test(`parseHolidays: ${JSON.stringify(text)}`, () => assert.deepEqual(parseHolidays(text), { days, bad }));
}

test('truncate: keeps short text and adds an ellipsis to long text', () => {
  assert.equal(truncate('Short', 10), 'Short');
  assert.equal(truncate('Exactly ten', 11), 'Exactly ten');
  assert.equal(truncate('Upgrade API gateway', 10), 'Upgrade A…');
  assert.equal(truncate('', 5), '');
  assert.equal(truncate(undefined, 5), '');
});

function rightOfBlockers(layout, graph) {
  const at = layout.at;
  for (const e of layout.edges) assert.ok(at.get(e.from).x < at.get(e.to).x, `${e.from} should be left of ${e.to}`);
  assert.ok(layout.nodes.every((p) => graph.get(p.key)));
}

test('layout: every issue sits right of what it waits on (focus on one issue)', () => {
  const g = new DependencyGraph([n('F', ['A', 'B', 'C']), n('A', ['B']), n('B', ['C']), n('C')]);
  const layout = layoutGraph(g, { focusKey: 'F', maxDepth: 1 });
  rightOfBlockers(layout, g);
  assert.equal(layout.nodes.length, 4);
});

test('layout: the whole graph, without a focus, is drawn by longest path', () => {
  const g = new DependencyGraph([n('A', ['B', 'D']), n('B', ['C']), n('C'), n('D', ['C'])]);
  const layout = layoutGraph(g, {});
  rightOfBlockers(layout, g);
  const xs = new Set(layout.nodes.map((p) => p.x));
  assert.equal(xs.size, 3);
});

test('layout: an epic is drawn after its stories, with its edges marked', () => {
  const today = '2027-01-04';
  const g = new DependencyGraph(demoNodes({ today, addWorkdays }));
  const layout = layoutGraph(g, { focusKey: 'PLAT-1', maxDepth: 6 });
  rightOfBlockers(layout, g);
  const kinds = new Set(layout.edges.map((e) => e.kind));
  assert.ok(kinds.has('link'));
  assert.ok(kinds.has('rollup'));
  assert.ok(kinds.has('inherited'));
});

test('layout: boxes never overlap and fit inside the drawing', () => {
  const g = new DependencyGraph(demoNodes({ today: '2027-01-04', addWorkdays }));
  const layout = layoutGraph(g, {});
  const seen = new Set();
  for (const p of layout.nodes) {
    const id = `${p.x}:${p.y}`;
    assert.ok(!seen.has(id), `two issues drawn at ${id}`);
    seen.add(id);
    assert.ok(p.x >= 0 && p.x + W <= layout.width);
    assert.ok(p.y >= 0 && p.y <= layout.height);
  }
});

test('layout: a loop still gets a drawing and nothing is lost', () => {
  const g = new DependencyGraph([n('A', ['B']), n('B', ['C']), n('C', ['A']), n('D', ['A'])]);
  const layout = layoutGraph(g, { focusKey: 'D', maxDepth: 4 });
  assert.equal(layout.nodes.length, 4);
});

test('layout: an issue with no links draws alone', () => {
  const g = new DependencyGraph([n('A')]);
  const layout = layoutGraph(g, { focusKey: 'A' });
  assert.equal(layout.nodes.length, 1);
  assert.equal(layout.edges.length, 0);
});

// ------------------------------------------------------------- slip log headline
import { maxNotice, warningLead } from '../static/ui/src/feed.js';

test('warningLead: averages the notice across warned issues, counts slips and teams', () => {
  const items = [
    { kind: 'slip', notified: [{ projectKey: 'PAY', noticeDays: 9 }, { projectKey: 'APP', noticeDays: 15 }] },
    { kind: 'headsUp', notified: [{ projectKey: 'APP', noticeDays: 12 }] },
    { kind: 'recovery', notified: [], recovered: [{ projectKey: 'APP' }] },
  ];
  assert.deepEqual(warningLead(items), { slips: 2, teams: 2, avgDays: 12 });
});

test('warningLead: nothing to say without a dated warning', () => {
  assert.equal(warningLead([]), null);
  assert.equal(warningLead(undefined), null);
  assert.equal(warningLead([{ kind: 'slip', notified: [{ projectKey: 'PAY', noticeDays: null }] }]), null);
  assert.equal(warningLead([{ kind: 'recovery', notified: [{ projectKey: 'PAY', noticeDays: 4 }] }]), null);
});

test('maxNotice: the most notice in a list, 0 when none', () => {
  assert.equal(maxNotice([{ noticeDays: 3 }, { noticeDays: 18 }, {}]), 18);
  assert.equal(maxNotice([]), 0);
  assert.equal(maxNotice(undefined), 0);
});
