// Company goals from the Teamwork Graph: which goals a slip or a late
// release puts at risk.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { GOALS_QUERY, readGoals, fetchGoals, goalsAtRisk, describeGoal } from '../src/twg/goals.js';
import { DependencyGraph } from '../src/core/graph.js';
import { computeForecast } from '../src/core/forecast.js';
import { addWorkdays } from '../src/core/dates.js';
import { demoNodes, DEMO_GOALS } from '../src/demo/spec.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { JiraClient } from '../src/jira/client.js';
import { MemoryStore, getSettings } from '../src/storage/store.js';
import * as svc from '../src/services.js';
import { graphAccess, resolverDefs } from '../src/handlers.js';

const TODAY = '2027-01-04';
const goal = (id, extra = {}) => ({ __typename: 'AtlassianGoal', id, key: id.toUpperCase(), name: `Goal ${id}`, url: `https://home.atlassian.com/goal/${id}`, archived: false, dueDateEndedAt: '2027-01-28T00:00:00.000Z', ...extra });
const answer = (...nodes) => ({ data: { jiraWorkItemGoals: { edges: nodes.map((node) => ({ node })) } } });

describe('reading goals', () => {
  test('the query asks for the documented curated field with an operation name', () => {
    assert.match(GOALS_QUERY, /^query ripple_goals\(\$workItemAri: ID!\)/);
    assert.match(GOALS_QUERY, /jiraWorkItemGoals\(id: \$workItemAri, first: 10\)/);
    assert.match(GOALS_QUERY, /\.\.\. on AtlassianGoal/);
  });

  test('reads name, key, link and the goal date', () => {
    assert.deepEqual(readGoals(answer(goal('a'))), [{ id: 'a', key: 'A', name: 'Goal a', url: 'https://home.atlassian.com/goal/a', due: '2027-01-28' }]);
  });

  for (const [label, node] of [
    ['archived goals', goal('a', { archived: true })],
    ['other node types', { __typename: 'AtlassianProject', id: 'p' }],
    ['empty nodes', null],
  ]) {
    test(`leaves out ${label}`, () => assert.deepEqual(readGoals(answer(node)), []));
  }

  test('a goal with no name falls back to its key, then to a plain label', () => {
    assert.equal(readGoals(answer(goal('a', { name: null })))[0].name, 'A');
    assert.equal(readGoals(answer(goal('a', { name: null, key: null })))[0].name, 'Untitled goal');
  });

  test('a link that is not https is dropped, so nothing unsafe is opened', () => {
    assert.equal(readGoals(answer(goal('a', { url: 'javascript:alert(1)' })))[0].url, null);
  });

  for (const json of [null, {}, { data: null }, { data: { jiraWorkItemGoals: null } }]) {
    test(`an empty answer ${JSON.stringify(json)} gives no goals`, () => assert.deepEqual(readGoals(json), []));
  }
});

describe('fetching goals', () => {
  const nodes = [{ key: 'A-1', id: '1' }, { key: 'A-2', id: '2' }, { key: 'A-3', id: '3' }];

  test('maps each issue to its goals and keeps one copy of each goal', async () => {
    const seen = [];
    const request = async (query, vars) => {
      seen.push(vars.workItemAri);
      return vars.workItemAri.endsWith('/3') ? answer() : answer(goal('g1'));
    };
    const r = await fetchGoals(request, 'cloud', nodes);
    assert.deepEqual([...r.byIssue.keys()], ['A-1', 'A-2']);
    assert.equal(r.goals.size, 1);
    assert.deepEqual(seen.sort(), ['ari:cloud:jira:cloud:issue/1', 'ari:cloud:jira:cloud:issue/2', 'ari:cloud:jira:cloud:issue/3']);
  });

  test('null when every request fails, so callers leave goals out', async () => {
    assert.equal(await fetchGoals(async () => { throw new Error('no'); }, 'cloud', nodes), null);
    assert.equal(await fetchGoals(async () => ({ errors: [{ message: 'scope' }] }), 'cloud', nodes), null);
  });

  test('some failures still give the goals that were found', async () => {
    const r = await fetchGoals(async (q, v) => { if (v.workItemAri.endsWith('/1')) throw new Error('x'); return answer(goal('g2')); }, 'cloud', nodes);
    assert.equal(r.goals.size, 1);
  });

  test('nothing to ask about, or no graph, gives null', async () => {
    assert.equal(await fetchGoals(null, 'cloud', nodes), null);
    assert.equal(await fetchGoals(async () => answer(), null, nodes), null);
    assert.equal(await fetchGoals(async () => answer(), 'cloud', []), null);
    assert.equal(await fetchGoals(async () => answer(), 'cloud', [{ key: 'A-1' }]), null);
  });

  test('asks about at most the limit', async () => {
    let n = 0;
    const many = Array.from({ length: 50 }, (_, i) => ({ key: `A-${i}`, id: String(i) }));
    await fetchGoals(async () => { n += 1; return answer(); }, 'cloud', many, { limit: 12 });
    assert.equal(n, 12);
  });
});

describe('goals at risk', () => {
  const setup = (slip = 0) => {
    const nodes = demoNodes({ today: TODAY, addWorkdays });
    const graph = new DependencyGraph(nodes);
    const fc = computeForecast(graph, { today: TODAY, overrides: slip ? { 'PLAT-1': { shiftDays: slip } } : {} });
    const key = (ref) => nodes.find((n) => n.ref === ref).key;
    const g = DEMO_GOALS[0];
    const found = { goals: new Map([[g.id, { id: g.id, name: g.name, key: g.key, url: null, due: addWorkdays(TODAY, g.dueIn) }]]), byIssue: new Map(g.linked.map((r) => [key(r), [g.id]])) };
    return { graph, fc, found };
  };

  test('on the demo plan with no slip, the goal is on track', () => {
    const { graph, fc, found } = setup();
    const [g] = goalsAtRisk(found, graph, fc);
    assert.equal(g.atRisk, false);
    assert.deepEqual(g.lateKeys, []);
    assert.match(describeGoal(g), /on track/);
  });

  test('a two-week slip upstream puts it at risk, through the epic\'s stories', () => {
    const { graph, fc, found } = setup(10);
    const [g] = goalsAtRisk(found, graph, fc);
    assert.equal(g.atRisk, true);
    assert.ok(g.lateKeys.includes('APP-1') && g.lateKeys.includes('APP-2'), 'stories inside the linked epic count');
    assert.equal(g.pastGoalDate, true);
    assert.match(describeGoal(g), /at risk/);
    assert.match(describeGoal(g), /after the goal's date/);
  });

  test('a release date counts: work landing after it puts the goal at risk', () => {
    const { graph, fc, found } = setup();
    const [g] = goalsAtRisk(found, graph, fc, { releaseDate: '2027-01-05' });
    assert.equal(g.atRisk, true);
  });

  test('goals at risk come first', () => {
    const { graph, fc } = setup(10);
    const found = {
      goals: new Map([['x', { id: 'x', name: 'A fine goal' }], ['y', { id: 'y', name: 'Z risky goal' }]]),
      byIssue: new Map([['PAY-2', ['x']], ['PAY-1', ['y']]]),
    };
    assert.deepEqual(goalsAtRisk(found, graph, fc).map((g) => g.id), ['y', 'x']);
  });

  test('no graph answer gives null', () => {
    const { graph, fc } = setup();
    assert.equal(goalsAtRisk(null, graph, fc), null);
  });
});

describe('goals in the app', () => {
  async function setup() {
    const fake = new FakeJira({ today: TODAY });
    const client = new JiraClient(fake.requester());
    const store = new MemoryStore();
    return { fake, client, store, settings: await getSettings(store), requestGraph: fakeTeamworkGraph(fake) };
  }

  test('a slip names the goals it puts at risk, in the Rovo answer too', async () => {
    const { client, settings, requestGraph } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, requestGraph, cloudId: 'c' });
    assert.deepEqual(r.goalsAtRisk.map((g) => g.name), ['Launch saved cards at checkout']);
    assert.match(r.summary, /Company goals at risk: Launch saved cards at checkout/);
  });

  test('a slip that hurts no goal says nothing about goals', async () => {
    const { client, settings, requestGraph } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'APP-3', shiftDays: 2, requestGraph, cloudId: 'c' });
    assert.ok(!r.goalsAtRisk || r.goalsAtRisk.length === 0);
    assert.doesNotMatch(r.summary, /goals/);
  });

  test('without the graph, answers are the same minus goals', async () => {
    const { client, settings } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10 });
    assert.equal(r.goalsAtRisk, undefined);
    assert.doesNotMatch(r.summary, /goals/);
  });

  test('the release check lists the goals its work supports', async () => {
    const { fake, client, settings, requestGraph } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph, cloudId: 'c' });
    assert.deepEqual(r.goals.map((g) => g.name), ['Launch saved cards at checkout']);
    assert.equal(r.goals[0].atRisk, false);
  });

  test('after the slip, the release check marks the goal at risk', async () => {
    const { fake, client, settings, requestGraph } = await setup();
    fake.update('PLAT-1', { dueDate: '2027-01-22' });
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph, cloudId: 'c' });
    assert.equal(r.goals[0].atRisk, true);
  });

  test('the Rovo readiness answer has a goals section', async () => {
    const { client, settings, requestGraph } = await setup();
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'APP', requestGraph, cloudId: 'c' });
    assert.match(r.summary, /Company goals this release supports:\n {2}- Launch saved cards at checkout: on track/);
  });

  test('goalsForIssues finds goals through the issue and through its epic', async () => {
    const { client, requestGraph } = await setup();
    const r = await svc.goalsForIssues({ client, requestGraph, cloudId: 'c', keys: ['APP-1', 'PAY-3', 'PAY-1'] });
    assert.equal(r.available, true);
    assert.deepEqual(r.goals.map((g) => [g.name, g.issues]), [['Launch saved cards at checkout', ['APP-1', 'PAY-3']]]);
  });

  test('goalsForIssues validates keys and caps how many it looks at', async () => {
    const { client, requestGraph } = await setup();
    await assert.rejects(() => svc.goalsForIssues({ client, requestGraph, cloudId: 'c', keys: ['PAY-1 OR 1=1'] }));
    const r = await svc.goalsForIssues({ client, requestGraph, cloudId: 'c', keys: [] });
    assert.deepEqual(r, { available: true, goals: [] });
  });

  test('goalsForIssues without the graph says it is not available', async () => {
    const { client } = await setup();
    assert.deepEqual(await svc.goalsForIssues({ client, keys: ['APP-1'] }), { available: false, goals: [] });
  });

  test('the goals resolver reads the cloud id from the context', async () => {
    const { fake, client, store } = await setup();
    const deps = { userJira: () => client, userGraph: () => fakeTeamworkGraph(fake), store, today: TODAY };
    const r = await resolverDefs.goals({ payload: { keys: ['APP-2'] }, context: { cloudId: 'c' } }, deps);
    assert.equal(r.goals[0].name, 'Launch saved cards at checkout');
    const none = await resolverDefs.goals({ payload: {}, context: { cloudId: 'c' } }, deps);
    assert.deepEqual(none.goals, []);
  });

  test('graphAccess finds the cloud id in the payload or the install context', () => {
    const deps = { userGraph: () => 'graph' };
    assert.deepEqual(graphAccess({ context: { cloudId: 'abc' } }, deps), { requestGraph: 'graph', cloudId: 'abc' });
    assert.deepEqual(graphAccess({}, { ...deps, installContext: 'ari:cloud:jira::site/1234-abcd' }), { requestGraph: 'graph', cloudId: '1234-abcd' });
    assert.deepEqual(graphAccess({}, deps), { requestGraph: null, cloudId: null });
  });
});
