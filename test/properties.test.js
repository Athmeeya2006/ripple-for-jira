// Property tests: the same rules checked on many random plans. Each seed
// gives a different plan, and the same seed always gives the same plan, so
// a failure message naming a seed can be replayed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast, criticalChain, DEFAULT_FORECAST_SETTINGS } from '../src/core/forecast.js';
import { addDays, addWorkdays, isWorkday, makeCalendar, workdaysBetween } from '../src/core/dates.js';

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);
const LOOP_SEEDS = Array.from({ length: 15 }, (_, i) => 1000 + i);
const BASE_DAY = '2027-01-04';

const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const DEPENDS = { name: 'Dependency', inward: 'is depended on by', outward: 'depends on' };
const RELATES = { name: 'Relates', inward: 'relates to', outward: 'relates to' };

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTools(seed) {
  const rand = mulberry32(seed);
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const chance = (p) => rand() < p;
  return { rand, int, pick, chance };
}

function randomCalendarSettings(r, from) {
  switch (r.int(0, 3)) {
    case 0: return {};
    case 1: return { workdays: [0, 1, 2, 3, 4] };
    case 2: return { workdays: [1, 2, 3, 4, 5, 6] };
    default: return { holidays: Array.from({ length: r.int(1, 6) }, () => addDays(from, r.int(-5, 40))) };
  }
}

/**
 * A random plan of 5-30 issues across three projects. Issues are placed in a
 * hidden order and every edge (link, rollup or inherited) points forward in
 * it, so the graph has no loops unless `loops` asks for a few back links.
 */
function randomPlan(seed, { loops = false } = {}) {
  const r = randomTools(seed);
  const today = addDays(BASE_DAY, r.int(0, 6)); // sometimes a weekend
  const settings = randomCalendarSettings(r, today);
  if (r.chance(0.3)) settings.tightThresholdDays = r.int(0, 3);
  const n = r.int(5, 30);
  const keys = Array.from({ length: n }, (_, i) => `${r.pick(['PLAT', 'PAY', 'APP'])}-${i + 1}`);
  const nodes = keys.map((key) => ({ key, status: { name: 'To Do', category: 'new' }, type: { name: 'Story' }, links: [], fixVersions: [] }));

  // Epics and their children. A child always sits before its epic.
  const minChild = new Array(n).fill(Infinity);
  for (let e = 2; e < n; e += 1) {
    if (!r.chance(0.15)) continue;
    nodes[e].type = { name: 'Epic' };
    for (let c = 0; c < e; c += 1) {
      if (nodes[c].type.name === 'Epic' || nodes[c].parentKey || !r.chance(0.3)) continue;
      nodes[c].parentKey = keys[e];
      minChild[e] = Math.min(minChild[e], c);
    }
  }

  // Links i -> j (i blocks j), written in the different ways Jira sites do.
  const addLink = (i, j) => {
    switch (r.int(0, 3)) {
      case 0: nodes[i].links.push({ type: BLOCKS, direction: 'outward', key: keys[j] }); break;
      case 1: nodes[j].links.push({ type: BLOCKS, direction: 'inward', key: keys[i] }); break;
      case 2: nodes[j].links.push({ type: DEPENDS, direction: 'outward', key: keys[i] }); break;
      default:
        nodes[i].links.push({ type: BLOCKS, direction: 'outward', key: keys[j] });
        nodes[j].links.push({ type: BLOCKS, direction: 'inward', key: keys[i] });
    }
  };
  const p = Math.min(0.3, 3 / n);
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      // What blocks an epic is inherited by its children, so it must sit before them.
      if (r.chance(p) && i < minChild[j]) addLink(i, j);
    }
    if (r.chance(0.1)) nodes[i].links.push({ type: BLOCKS, direction: 'outward', key: `GONE-${i}` });
    if (r.chance(0.1)) nodes[i].links.push({ type: RELATES, direction: 'outward', key: keys[r.int(0, n - 1)] });
  }
  if (loops) for (let k = r.int(1, 3); k > 0; k -= 1) { const j = r.int(1, n - 1); addLink(j, r.int(0, j - 1)); }

  for (const node of nodes) {
    const roll = r.rand();
    if (roll < 0.2) {
      node.status = { name: 'Done', category: 'done' };
      node.resolutionDate = addDays(today, -r.int(0, 10));
    } else if (roll < 0.5) node.status = { name: 'In Progress', category: 'indeterminate' };
    if (r.chance(0.6)) node.dueDate = addDays(today, r.int(-8, 30));
    if (r.chance(0.7)) node.estimateDays = r.pick([0.5, 1, 2, 3, 5, 8]);
    if (r.chance(0.1)) node.remainingDays = r.int(1, 4);
    if (r.chance(0.2)) node.sprint = { state: r.pick(['active', 'future', 'closed']), endDate: addDays(today, r.int(-5, 20)) };
    if (r.chance(0.15)) node.startDate = addDays(today, r.int(-5, 20));
    if (r.chance(0.3)) node.fixVersions = [{ id: String(r.int(1, 3)), name: 'Release', releaseDate: addDays(today, r.int(0, 40)), released: r.chance(0.1) }];
  }

  const graph = new DependencyGraph(nodes);
  const fc = computeForecast(graph, { today, settings });
  const cal = makeCalendar({ ...DEFAULT_FORECAST_SETTINGS, ...settings });
  const threshold = settings.tightThresholdDays ?? DEFAULT_FORECAST_SETTINGS.tightThresholdDays;
  return { seed, r, today, settings, cal, threshold, nodes, keys, graph, fc };
}

const PLANS = SEEDS.map((seed) => randomPlan(seed));
const LOOP_PLANS = LOOP_SEEDS.map((seed) => randomPlan(seed, { loops: true }));
const ALL_PLANS = [...PLANS, ...LOOP_PLANS];

/** Every open issue of every plan, with what the checks need. */
function* openIssues(plans) {
  for (const plan of plans) {
    for (const key of plan.keys) {
      const f = plan.fc.get(key);
      if (f.state !== 'done') yield { plan, key, f, at: `seed ${plan.seed}, ${key}` };
    }
  }
}

const crossesComponents = (plan, a, b) => {
  const { componentOf } = plan.graph.order();
  return componentOf.get(a) !== componentOf.get(b);
};

// ---------------------------------------------------------------- graph shape

test('random plans: the generator builds loop-free graphs with no dangling edges', () => {
  for (const plan of PLANS) {
    assert.equal(plan.graph.order().cycles.length, 0, `seed ${plan.seed}`);
    for (const { from, to } of plan.graph.edges()) {
      assert.ok(plan.graph.get(from) && plan.graph.get(to), `seed ${plan.seed}: ${from}>${to}`);
      assert.notEqual(from, to);
    }
  }
});

test('random plans: order() lists every issue once, blockers before dependents', () => {
  for (const plan of ALL_PLANS) {
    const { keys, componentOf } = plan.graph.order();
    assert.deepEqual([...keys].sort(), [...plan.keys].sort(), `seed ${plan.seed}`);
    const at = new Map(keys.map((k, i) => [k, i]));
    for (const { from, to } of plan.graph.edges()) {
      if (componentOf.get(from) === componentOf.get(to)) continue;
      assert.ok(at.get(from) < at.get(to), `seed ${plan.seed}: ${from} should come before ${to}`);
    }
    // The members of a loop are listed next to each other.
    for (const cycle of plan.graph.order().cycles) {
      const positions = cycle.map((k) => at.get(k)).sort((a, b) => a - b);
      assert.equal(positions.at(-1) - positions[0], cycle.length - 1, `seed ${plan.seed}`);
    }
  }
});

test('random plans: layers() puts every issue to the right of its blockers', () => {
  for (const plan of PLANS) {
    const focus = plan.keys[plan.r.int(0, plan.keys.length - 1)];
    const layer = plan.graph.layers(focus, plan.keys.length);
    assert.equal(layer.get(focus), 0);
    for (const k of plan.graph.upstream(focus).keys()) assert.ok(layer.get(k) < 0, `seed ${plan.seed}: ${k} is upstream`);
    for (const k of plan.graph.downstream(focus).keys()) assert.ok(layer.get(k) > 0, `seed ${plan.seed}: ${k} is downstream`);
    for (const { from, to } of plan.graph.edges()) {
      if (!layer.has(from) || !layer.has(to)) continue;
      assert.ok(layer.get(from) < layer.get(to), `seed ${plan.seed}, focus ${focus}: ${from} (${layer.get(from)}) should be left of ${to} (${layer.get(to)})`);
    }
  }
});

// ---------------------------------------------------------------- forward pass

test('random plans: every issue gets a forecast, and done issues stay done', () => {
  for (const plan of ALL_PLANS) {
    assert.equal(plan.fc.size, plan.keys.length, `seed ${plan.seed}`);
    for (const node of plan.nodes) {
      if (node.status.category !== 'done') continue;
      const f = plan.fc.get(node.key);
      assert.equal(f.state, 'done', `seed ${plan.seed}, ${node.key}`);
      assert.equal(f.remaining, 0);
      assert.equal(f.finish, node.resolutionDate);
    }
  }
});

test('random plans: an open issue never finishes before today or its own commitment', () => {
  for (const { plan, f, at } of openIssues(ALL_PLANS)) {
    assert.ok(isWorkday(f.finish, plan.cal), `${at}: ${f.finish} is not a working day`);
    assert.ok(f.finish >= addWorkdays(plan.today, 0, plan.cal), `${at}: finishes before today`);
    if (f.commitment) assert.ok(f.finish >= f.commitment, `${at}: finishes before its commitment ${f.commitment}`);
    assert.ok(f.finish >= f.ownFinish, `${at}: finishes before its own date`);
  }
});

test('random plans: an unplanned issue finishes no sooner than its remaining work allows', () => {
  for (const { plan, f, at } of openIssues(ALL_PLANS)) {
    if (!f.unplanned) continue;
    assert.equal(f.commitment, null, at);
    assert.equal(f.lowConfidence, true, at);
    assert.ok(f.finish >= addWorkdays(plan.today, f.remaining, plan.cal), `${at}: too early for ${f.remaining} days of work`);
  }
});

test('random plans: no issue finishes before an open blocker, plus its own effort unless it is a rollup', () => {
  for (const { plan, key, f, at } of openIssues(ALL_PLANS)) {
    for (const b of plan.graph.blockers.get(key)) {
      const fb = plan.fc.get(b);
      if (fb.state === 'done' || !crossesComponents(plan, b, key)) continue;
      if (plan.graph.edgeKind(b, key) === 'rollup') {
        assert.ok(f.finish >= fb.finish, `${at}: a parent finishes before its child ${b}`);
      } else {
        assert.ok(f.finish >= addWorkdays(fb.finish, f.remaining, plan.cal), `${at}: finishes before ${b} plus ${f.remaining} days`);
        assert.ok(f.finish > fb.finish, `${at}: finishes with ${b}`);
      }
    }
  }
});

test('random plans: pushedDays and drivenBy explain every push', () => {
  for (const { plan, key, f, at } of openIssues(ALL_PLANS)) {
    assert.equal(f.pushedDays, Math.max(0, workdaysBetween(f.ownFinish, f.finish, plan.cal)), at);
    if (f.drivenBy) {
      assert.ok(plan.graph.blockers.get(key).has(f.drivenBy), `${at}: driven by ${f.drivenBy}, which does not block it`);
      assert.ok(f.finish > f.ownFinish && f.pushedDays > 0, `${at}: driven but not pushed`);
    } else {
      assert.equal(f.finish, f.ownFinish, `${at}: pushed with no driver`);
    }
  }
});

test('random plans: the critical chain follows real, open blockers', () => {
  for (const { plan, key, at } of openIssues(ALL_PLANS)) {
    let current = key;
    for (const link of criticalChain(plan.fc, key)) {
      assert.ok(plan.graph.blockers.get(current).has(link), `${at}: ${link} does not block ${current}`);
      assert.notEqual(plan.fc.get(link).state, 'done', at);
      current = link;
    }
  }
});

test('random plans: issues in a loop are flagged and never drive each other', () => {
  let loopsSeen = 0;
  for (const plan of LOOP_PLANS) {
    const { inCycle, componentOf } = plan.graph.order();
    loopsSeen += inCycle.size;
    for (const key of plan.keys) {
      const f = plan.fc.get(key);
      if (f.state === 'done') continue;
      assert.equal(f.inCycle, inCycle.has(key), `seed ${plan.seed}, ${key}`);
      if (f.drivenBy) assert.notEqual(componentOf.get(f.drivenBy), componentOf.get(key), `seed ${plan.seed}, ${key}`);
    }
  }
  assert.ok(loopsSeen > 0, 'the loop seeds should produce at least one loop');
});

// ---------------------------------------------------------------- backward pass

test('random plans: slack agrees with the state', () => {
  for (const { plan, f, at } of openIssues(ALL_PLANS)) {
    if (f.needBy === null) {
      assert.equal(f.slack, null, at);
      assert.ok(['late', 'noDeadline'].includes(f.state), `${at}: ${f.state} with no need-by date`);
      assert.equal(f.state === 'late', f.overdue, at);
      continue;
    }
    assert.equal(f.slack, workdaysBetween(f.finish, f.needBy, plan.cal), at);
    assert.notEqual(f.state, 'noDeadline', at);
    if (f.slack < 0) assert.equal(f.state, 'late', `${at}: negative slack but ${f.state}`);
    if (f.state === 'tight') assert.ok(f.slack >= 0 && f.slack <= plan.threshold, `${at}: tight with slack ${f.slack}`);
    if (f.state === 'onTrack') assert.ok(f.slack >= 0, `${at}: on track with slack ${f.slack}`);
    if (f.state !== 'late') assert.ok(!f.overdue && !f.pushedPastDue, `${at}: ${f.state} but overdue or past due`);
    if (f.latestFinish) assert.ok(f.latestFinish <= f.needBy, `${at}: latest finish after need-by`);
  }
});

test('random plans: a blocker is never needed later than its dependent can wait', () => {
  for (const { plan, key, f, at } of openIssues(PLANS)) {
    for (const d of plan.graph.dependents.get(key)) {
      const fd = plan.fc.get(d);
      if (fd.state === 'done' || !fd.latestFinish) continue;
      const lag = plan.graph.edgeKind(key, d) === 'rollup' ? 0 : fd.remaining;
      assert.ok(f.latestFinish && f.latestFinish <= addWorkdays(fd.latestFinish, -lag, plan.cal), `${at}: needed after ${d} allows`);
    }
  }
});

// ---------------------------------------------------------------- slips

function slipped(plan) {
  const key = plan.keys[plan.r.int(0, plan.keys.length - 1)];
  const days = plan.r.int(1, 10);
  const after = computeForecast(plan.graph, { today: plan.today, settings: plan.settings, overrides: { [key]: { shiftDays: days } } });
  return { key, days, after };
}
const SLIPS = ALL_PLANS.map((plan) => ({ plan, ...slipped(plan) }));

test('random plans: a slip never moves any issue earlier', () => {
  for (const { plan, key, days, after } of SLIPS) {
    for (const k of plan.keys) {
      assert.ok(after.get(k).finish >= plan.fc.get(k).finish, `seed ${plan.seed}: ${key} +${days} moved ${k} earlier`);
    }
  }
});

test('random plans: a slip leaves everything outside its downstream untouched', () => {
  for (const { plan, key, after } of SLIPS) {
    const reach = plan.graph.downstream(key);
    for (const k of plan.keys) {
      if (k === key || reach.has(k)) continue;
      assert.equal(after.get(k).finish, plan.fc.get(k).finish, `seed ${plan.seed}: slipping ${key} moved ${k}`);
    }
  }
});

test('random plans: a slip on a done issue changes nothing', () => {
  for (const plan of ALL_PLANS) {
    const done = plan.keys.find((k) => plan.fc.get(k).state === 'done');
    if (!done) continue;
    const after = computeForecast(plan.graph, { today: plan.today, settings: plan.settings, overrides: { [done]: { shiftDays: 7 } } });
    for (const k of plan.keys) assert.equal(after.get(k).finish, plan.fc.get(k).finish, `seed ${plan.seed}: ${k}`);
  }
});

test('random plans: the slipped issue\'s own date moves by exactly n working days', () => {
  for (const { plan, key, days, after } of SLIPS) {
    const before = plan.fc.get(key);
    const now = after.get(key);
    if (before.state === 'done') continue;
    const at = `seed ${plan.seed}: ${key} +${days}`;
    if (before.commitment) assert.equal(workdaysBetween(before.commitment, now.commitment, plan.cal), days, at);
    else if (!before.startConstrained && !now.startConstrained) assert.equal(workdaysBetween(before.ownFinish, now.ownFinish, plan.cal), days, at);
  }
});

test('random plans: the slipped issue finishes at least n working days later when nothing else held it', () => {
  let checked = 0;
  for (const { plan, key, days, after } of SLIPS) {
    const before = plan.fc.get(key);
    if (before.state === 'done' || before.drivenBy || before.startConstrained) continue;
    // An overdue date is clamped to today, so a small slip of it may not show.
    if (before.commitment && before.commitment < addWorkdays(plan.today, 0, plan.cal)) continue;
    checked += 1;
    assert.ok(workdaysBetween(before.finish, after.get(key).finish, plan.cal) >= days, `seed ${plan.seed}: ${key} +${days}`);
  }
  assert.ok(checked > 10, `only ${checked} slips were checked`);
});

// ---------------------------------------------------------------- calendars

function randomCalendar(r) {
  const days = [0, 1, 2, 3, 4, 5, 6].filter(() => r.chance(0.6));
  if (!days.length) days.push(r.int(0, 6));
  const holidays = Array.from({ length: r.int(0, 8) }, () => addDays('2027-06-01', r.int(-200, 400)));
  return r.chance(0.3) ? days : makeCalendar({ workdays: days, holidays });
}

const CALENDAR_SEEDS = Array.from({ length: 60 }, (_, i) => 500 + i);

test('random calendars: workdaysBetween(a, addWorkdays(a, n)) === n', () => {
  for (const seed of CALENDAR_SEEDS) {
    const r = randomTools(seed);
    const cal = randomCalendar(r);
    for (let i = 0; i < 40; i += 1) {
      const a = addDays('2027-06-01', r.int(-200, 400));
      const n = r.int(-40, 40);
      // From a non-working day, n = 0 rolls forward and a backward count
      // starts at the next working day, so only these starts round-trip.
      if (!(isWorkday(a, cal) || n > 0)) continue;
      const b = addWorkdays(a, n, cal);
      assert.equal(workdaysBetween(a, b, cal), n, `seed ${seed}: ${a} ${n >= 0 ? '+' : ''}${n} -> ${b}`);
    }
  }
});

test('random calendars: addWorkdays always lands on a working day, on the right side', () => {
  for (const seed of CALENDAR_SEEDS) {
    const r = randomTools(seed);
    const cal = randomCalendar(r);
    for (let i = 0; i < 40; i += 1) {
      const a = addDays('2027-06-01', r.int(-200, 400));
      const n = r.int(-15, 15);
      const b = addWorkdays(a, n, cal);
      assert.ok(isWorkday(b, cal), `seed ${seed}: ${a} ${n} -> ${b}`);
      if (n > 0) assert.ok(b > a);
      if (n < 0) assert.ok(b < a);
      if (n === 0) assert.ok(b >= a);
    }
  }
});

test('random calendars: workdaysBetween is antisymmetric and adds up across a middle day', () => {
  for (const seed of CALENDAR_SEEDS) {
    const r = randomTools(seed);
    const cal = randomCalendar(r);
    for (let i = 0; i < 40; i += 1) {
      const [a, b, c] = [0, 0, 0].map(() => addDays('2027-06-01', r.int(-200, 400)));
      const ab = workdaysBetween(a, b, cal);
      assert.equal(ab + 0, -workdaysBetween(b, a, cal) + 0, `seed ${seed}: ${a} ${b}`); // + 0 folds -0 into 0
      assert.equal(workdaysBetween(a, c, cal) + 0, ab + workdaysBetween(b, c, cal) + 0, `seed ${seed}: ${a} ${b} ${c}`);
    }
  }
});
