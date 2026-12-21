import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyGraph, classifyLinkType, edgesForNode } from '../src/core/graph.js';

const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const DEPENDS = { name: 'Dependency', inward: 'is depended on by', outward: 'depends on' };
const RELATES = { name: 'Relates', inward: 'relates to', outward: 'relates to' };

const link = (type, direction, key) => ({ type, direction, key });
const blocks = (key) => link(BLOCKS, 'outward', key);
const blockedBy = (key) => link(BLOCKS, 'inward', key);
const node = (key, extra = {}) => ({ key, status: { category: 'new' }, links: [], fixVersions: [], ...extra });

/** Build a graph from a compact edge list such as ['A>B', 'B>C'] (A blocks B). */
function chain(edgeList, extraNodes = [], settings) {
  const keys = new Set(extraNodes);
  const out = new Map();
  for (const e of edgeList) {
    const [from, to] = e.split('>');
    keys.add(from); keys.add(to);
    if (!out.has(from)) out.set(from, []);
    out.get(from).push(blocks(to));
  }
  return new DependencyGraph([...keys].map((k) => node(k, { links: out.get(k) || [] })), settings);
}

const sorted = (iterable) => [...iterable].sort();

// ---------------------------------------------------------------- classifyLinkType

const classifyCases = [
  ['the standard Blocks type', BLOCKS, 'blocks'],
  ['a Dependency type whose outward side waits', DEPENDS, 'dependsOn'],
  ['Relates is not a dependency', RELATES, null],
  ['Cloners is not a dependency', { name: 'Cloners', inward: 'is cloned by', outward: 'clones' }, null],
  ['Duplicate is not a dependency', { name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' }, null],
  ['outward "is required by" blocks', { name: 'Requirement', inward: 'requires', outward: 'is required by' }, 'blocks'],
  ['outward "requires" waits', { name: 'Requirement', inward: 'is required by', outward: 'requires' }, 'dependsOn'],
  ['outward "precedes" blocks', { name: 'Sequence', inward: 'follows', outward: 'precedes' }, 'blocks'],
  ['outward "follows" waits', { name: 'Sequence', inward: 'precedes', outward: 'follows' }, 'dependsOn'],
  ['outward "is a prerequisite for" blocks', { name: 'Prereq', inward: 'has prerequisite', outward: 'is a prerequisite for' }, 'blocks'],
  ['outward "has prerequisite" waits', { name: 'Prereq', inward: 'is a prerequisite of', outward: 'has prerequisite' }, 'dependsOn'],
  ['outward "must finish before" blocks', { name: 'Finish-Start', inward: 'must finish after', outward: 'must finish before' }, 'blocks'],
  ['outward "is needed by" blocks', { name: 'Needs', inward: 'needs', outward: 'is needed by' }, 'blocks'],
  ['a reversed Blocks type (outward "is blocked by") waits', { name: 'Blocked', inward: 'blocks', outward: 'is blocked by' }, 'dependsOn'],
  ['wording is matched without regard to case', { name: 'X', inward: 'IS BLOCKED BY', outward: 'BLOCKS' }, 'blocks'],
  ['only the inward side worded ("is blocked by") still reads as blocks', { name: 'Custom', inward: 'is blocked by', outward: '' }, 'blocks'],
  ['a type named Blocks with no wording', { name: 'Blocks' }, 'blocks'],
  ['a type named Block with no wording', { name: 'Block' }, 'blocks'],
  ['a type named Dependency with no wording', { name: 'Dependency' }, 'dependsOn'],
  ['a type named Depends with no wording', { name: 'Depends' }, 'dependsOn'],
  ['unknown custom wording is ignored', { name: 'Implements', inward: 'is implemented by', outward: 'implements' }, null],
  ['a missing link type', null, null],
];
for (const [name, type, expected] of classifyCases) {
  test(`classifyLinkType: ${name}`, () => assert.equal(classifyLinkType(type), expected));
}

test('classifyLinkType: a site override wins over the wording', () => {
  assert.equal(classifyLinkType(RELATES, { linkTypeOverrides: { Relates: 'blocks' } }), 'blocks');
  assert.equal(classifyLinkType(BLOCKS, { linkTypeOverrides: { Blocks: 'dependsOn' } }), 'dependsOn');
});

test('classifyLinkType: an override of null switches a dependency type off', () => {
  assert.equal(classifyLinkType(BLOCKS, { linkTypeOverrides: { Blocks: null } }), null);
});

test('classifyLinkType: an override matches the trimmed type name', () => {
  assert.equal(classifyLinkType({ ...RELATES, name: '  Relates ' }, { linkTypeOverrides: { Relates: 'dependsOn' } }), 'dependsOn');
});

// ---------------------------------------------------------------- edgesForNode

const edgeCases = [
  ['an outward Blocks link: this issue blocks the other', blocks('B-1'), { from: 'A-1', to: 'B-1' }],
  ['an inward Blocks link: the other issue blocks this one', blockedBy('B-1'), { from: 'B-1', to: 'A-1' }],
  ['an outward Dependency link: this issue waits for the other', link(DEPENDS, 'outward', 'B-1'), { from: 'B-1', to: 'A-1' }],
  ['an inward Dependency link: the other issue waits for this one', link(DEPENDS, 'inward', 'B-1'), { from: 'A-1', to: 'B-1' }],
];
for (const [name, l, expected] of edgeCases) {
  test(`edgesForNode: ${name}`, () => {
    assert.deepEqual(edgesForNode(node('A-1', { links: [l] })), [{ ...expected, linkType: l.type.name }]);
  });
}

test('edgesForNode: links that are not dependencies give no edges', () => {
  assert.deepEqual(edgesForNode(node('A-1', { links: [link(RELATES, 'outward', 'B-1')] })), []);
  assert.deepEqual(edgesForNode({ key: 'A-1' }), []);
});

// ---------------------------------------------------------------- building the graph

test('graph: a self-link is ignored', () => {
  const g = new DependencyGraph([node('A-1', { links: [blocks('A-1'), blockedBy('A-1')] })]);
  assert.equal(g.edges().length, 0);
  assert.equal(g.order().cycles.length, 0);
});

test('graph: the same link listed on both issues and repeated is one edge', () => {
  const g = new DependencyGraph([
    node('A-1', { links: [blocks('B-1'), blocks('B-1')] }),
    node('B-1', { links: [blockedBy('A-1'), link(DEPENDS, 'outward', 'A-1')] }),
  ]);
  assert.equal(g.edges().length, 1);
  assert.deepEqual(sorted(g.blockers.get('B-1')), ['A-1']);
});

test('graph: links to issues outside the graph are dropped', () => {
  const g = new DependencyGraph([node('A-1', { links: [blocks('OUT-9'), blockedBy('OUT-8')] })]);
  assert.equal(g.edges().length, 0);
  assert.equal(g.blockers.has('OUT-9'), false);
  assert.equal(g.size, 1);
});

test('graph: edges carry their link type name and kind', () => {
  const g = new DependencyGraph([node('A-1', { links: [link(DEPENDS, 'outward', 'B-1')] }), node('B-1')]);
  assert.deepEqual(g.edges(), [{ from: 'B-1', to: 'A-1', linkType: 'Dependency', kind: 'link' }]);
});

test('graph: site overrides are applied when edges are built', () => {
  const g = new DependencyGraph([node('A-1', { links: [link(RELATES, 'outward', 'B-1')] }), node('B-1')], { linkTypeOverrides: { Relates: 'blocks' } });
  assert.deepEqual(sorted(g.dependents.get('A-1')), ['B-1']);
});

test('graph: get, size and an unknown pair defaulting to a plain link', () => {
  const g = chain(['A>B']);
  assert.equal(g.size, 2);
  assert.equal(g.get('A').key, 'A');
  assert.equal(g.get('Z'), undefined);
  assert.equal(g.edgeKind('A', 'B'), 'link');
  assert.equal(g.edgeKind('B', 'A'), 'link'); // no such edge: the default kind
});

// ---------------------------------------------------------------- walks

test('walks: downstream distances are the shortest number of hops', () => {
  const g = chain(['A>B', 'B>C', 'A>C', 'C>D']);
  assert.deepEqual(Object.fromEntries(g.downstream('A')), { B: 1, C: 1, D: 2 });
});

test('walks: upstream follows blockers', () => {
  const g = chain(['A>B', 'B>C', 'X>C']);
  assert.deepEqual(Object.fromEntries(g.upstream('C')), { B: 1, X: 1, A: 2 });
});

test('walks: maxDepth stops the walk', () => {
  const g = chain(['A>B', 'B>C', 'C>D']);
  assert.deepEqual(sorted(g.downstream('A', 2).keys()), ['B', 'C']);
  assert.equal(g.downstream('A', 0).size, 0);
});

test('walks: the start issue is never in its own walk, even in a loop', () => {
  const g = chain(['A>B', 'B>A']);
  assert.deepEqual(sorted(g.downstream('A').keys()), ['B']);
});

test('walks: an unknown issue has nothing up- or downstream', () => {
  const g = chain(['A>B']);
  assert.equal(g.downstream('Z').size, 0);
  assert.equal(g.upstream('A').size, 0);
});

// ---------------------------------------------------------------- loops and order

test('loops: a two-issue loop is found', () => {
  const { cycles, inCycle } = chain(['A>B', 'B>A', 'B>C']).order();
  assert.deepEqual(cycles.map(sorted), [['A', 'B']]);
  assert.equal(inCycle.has('C'), false);
});

test('loops: a three-issue loop is found as one component', () => {
  const { cycles } = chain(['A>B', 'B>C', 'C>A']).order();
  assert.deepEqual(cycles.map(sorted), [['A', 'B', 'C']]);
});

test('loops: two separate loops are reported separately', () => {
  const { cycles } = chain(['A>B', 'B>A', 'C>D', 'D>E', 'E>C', 'B>C']).order();
  assert.deepEqual(cycles.map(sorted).sort(), [['A', 'B'], ['C', 'D', 'E']]);
});

test('loops: a graph without loops reports none and every issue is its own component', () => {
  const g = chain(['A>B', 'B>C', 'A>C']);
  assert.equal(g.order().cycles.length, 0);
  assert.equal(g.components().length, 3);
});

test('order: blockers come before dependents and every issue appears once', () => {
  const g = chain(['D>C', 'C>B', 'B>A', 'D>A'], ['Z']);
  const { keys } = g.order();
  assert.deepEqual(sorted(keys), ['A', 'B', 'C', 'D', 'Z']);
  assert.ok(keys.indexOf('D') < keys.indexOf('C'));
  assert.ok(keys.indexOf('C') < keys.indexOf('B'));
  assert.ok(keys.indexOf('B') < keys.indexOf('A'));
});

test('order: a loop is listed together, after what blocks it and before what it blocks', () => {
  const { keys } = chain(['S>A', 'A>B', 'B>A', 'B>T']).order();
  assert.deepEqual(keys, ['S', 'A', 'B', 'T']);
});

test('order: the result is cached until the edges are rebuilt', () => {
  const g = chain(['A>B']);
  const first = g.order();
  assert.equal(g.order(), first);
  g.addNode(node('C', { links: [blocks('A')] }));
  g.rebuildEdges();
  const second = g.order();
  assert.notEqual(second, first);
  assert.deepEqual(second.keys, ['C', 'A', 'B']);
});

// ---------------------------------------------------------------- epics and hierarchy

function epicGraph(settings) {
  return new DependencyGraph([
    node('X-1', { links: [blocks('E-1')] }), // blocks the epic
    node('E-1', { type: { name: 'Epic' }, links: [blockedBy('X-1')] }),
    node('S-1', { parentKey: 'E-1' }),
    node('S-2', { parentKey: 'E-1', status: { category: 'done' } }),
  ], settings);
}

test('hierarchy: every child rolls up into its parent', () => {
  const g = epicGraph();
  assert.deepEqual(sorted(g.blockers.get('E-1')), ['S-1', 'S-2', 'X-1']);
  assert.equal(g.edgeKind('S-1', 'E-1'), 'rollup');
  assert.equal(g.edgeTypes.get('S-1>E-1'), 'Parent');
});

test('hierarchy: a done child still rolls up (the forecast decides it pushes nothing)', () => {
  assert.equal(epicGraph().edgeKind('S-2', 'E-1'), 'rollup');
});

test('hierarchy: what blocks the epic blocks each child', () => {
  const g = epicGraph();
  assert.ok(g.blockers.get('S-1').has('X-1'));
  assert.ok(g.blockers.get('S-2').has('X-1'));
  assert.equal(g.edgeKind('X-1', 'S-1'), 'inherited');
});

test('hierarchy: switched off with { hierarchy: false }, only explicit links remain', () => {
  const g = epicGraph({ hierarchy: false });
  assert.deepEqual(g.edges(), [{ from: 'X-1', to: 'E-1', linkType: 'Blocks', kind: 'link' }]);
});

test('hierarchy: a parent outside the graph and a self-parent are ignored', () => {
  const g = new DependencyGraph([node('S-1', { parentKey: 'GONE-1' }), node('S-2', { parentKey: 'S-2' })]);
  assert.equal(g.edges().length, 0);
});

test('hierarchy: an explicit link between child and parent wins over the rollup', () => {
  const g = new DependencyGraph([node('E-1'), node('S-1', { parentKey: 'E-1', links: [blocks('E-1')] })]);
  assert.equal(g.edgeKind('S-1', 'E-1'), 'link');
  assert.equal(g.edges().length, 1);
});

test('hierarchy: a child is never made to block itself through its parent', () => {
  const g = new DependencyGraph([node('E-1'), node('S-1', { parentKey: 'E-1', links: [blocks('E-1')] }), node('S-2', { parentKey: 'E-1' })]);
  assert.equal(g.blockers.get('S-1').has('S-1'), false);
  assert.ok(g.blockers.get('S-2').has('S-1')); // the sibling blocks the epic, so it blocks the work inside
});

test('hierarchy: a story inherits blockers of the epic\'s own parent', () => {
  const g = new DependencyGraph([
    node('X-1', { links: [blocks('I-1')] }),
    node('I-1', { links: [blockedBy('X-1')] }),
    node('E-1', { parentKey: 'I-1' }),
    node('S-1', { parentKey: 'E-1' }),
  ]);
  assert.ok(g.blockers.get('E-1').has('X-1'));
  assert.ok(g.upstream('S-1').has('X-1'), 'what blocks the initiative should reach the story inside it');
});

// ---------------------------------------------------------------- layers

test('layers: a chain is laid out left to right around the focus', () => {
  const g = chain(['A>B', 'B>C', 'C>D']);
  assert.deepEqual(Object.fromEntries(g.layers('B')), { B: 0, A: -1, C: 1, D: 2 });
});

test('layers: an epic sits to the right of all its stories', () => {
  const g = new DependencyGraph([
    node('F-1', { links: [blocks('E-1')] }),
    node('E-1', { links: [blockedBy('F-1')] }),
    node('S-1', { parentKey: 'E-1' }),
  ]);
  // F-1 blocks the epic and, through it, the story. The epic waits on the story.
  const layer = g.layers('F-1');
  assert.equal(layer.get('S-1'), 1);
  assert.equal(layer.get('E-1'), 2);
});

test('layers: upstream issues are stretched so blockers stay to the left', () => {
  const g = chain(['A>B', 'B>F', 'A>F']);
  const layer = g.layers('F');
  assert.equal(layer.get('B'), -1);
  assert.equal(layer.get('A'), -2);
});

test('layers: maxDepth limits how far the layout reaches', () => {
  const g = chain(['A>B', 'B>C', 'C>D', 'D>E']);
  assert.deepEqual(sorted(g.layers('A', 2).keys()), ['A', 'B', 'C']);
});

test('layers: a loop does not hang the layout', () => {
  const g = chain(['F>A', 'A>B', 'B>A']);
  const layer = g.layers('F');
  assert.equal(layer.get('F'), 0);
  assert.ok(layer.has('A') && layer.has('B'));
});

test('layers: a long chain within the depth limit still runs left to right', () => {
  // F blocks all three directly, so all are at depth 1, but A blocks B blocks C.
  const g = chain(['F>A', 'F>B', 'F>C', 'A>B', 'B>C']);
  const layer = g.layers('F', 1);
  for (const { from, to } of g.edges()) {
    assert.ok(layer.get(from) < layer.get(to), `${from} (${layer.get(from)}) should be left of ${to} (${layer.get(to)})`);
  }
});
