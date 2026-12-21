// Loaders: bounded walks over Jira that build the dependency graph.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient, JiraError } from '../src/jira/client.js';
import { FakeJira } from '../src/demo/fakeJira.js';
import { LIMITS, loadFieldMap, loadNeighbourhood, loadIssueGraph, loadProjectGraph, loadUpcomingVersions, loadVersionContext, loadReleaseTrains } from '../src/jira/loaders.js';

const TODAY = '2027-01-04';

function setup(opts = {}) {
  const fake = new FakeJira({ today: TODAY, ...opts });
  return { fake, client: new JiraClient(fake.requester()) };
}

const keysOf = (r) => r.nodes.map((n) => n.key).sort();
const bulkBodies = (fake) => fake.requests.filter((r) => r.path === '/rest/api/3/issue/bulkfetch').map((r) => r.body.issueIdsOrKeys);
const searches = (fake) => fake.requests.filter((r) => r.path.startsWith('/rest/api/3/search/jql')).map((r) => new URL(r.path, 'https://x.invalid').searchParams.get('jql'));

function failSearch(fake, pattern) {
  const original = fake.request.bind(fake);
  fake.request = async (method, path, body) => {
    if (path.startsWith('/rest/api/3/search/jql') && pattern.test(new URL(path, 'https://x.invalid').searchParams.get('jql'))) {
      return { ok: false, status: 400, json: async () => ({ errorMessages: ['unsupported'] }), text: async () => '' };
    }
    return original(method, path, body);
  };
}

test('limits keep every walk small', () => {
  assert.deepEqual(LIMITS, { depth: 6, maxNodes: 250, projectSeeds: 300, versionIssues: 300 });
});

describe('loadFieldMap', () => {
  test('discovers the custom fields the engine needs', async () => {
    const { client } = setup();
    const map = await loadFieldMap(client);
    assert.equal(map.sprint, 'customfield_10020');
    assert.equal(map.storyPoints, 'customfield_10016');
    assert.equal(map.team, 'customfield_10001');
  });

  test('a failing field list gives an empty map instead of an error', async () => {
    const client = { fields: async () => { throw new JiraError(403, 'no'); } };
    assert.deepEqual(await loadFieldMap(client), {});
  });
});

describe('loadNeighbourhood: depth', () => {
  test('depth 0 fetches only the seed', async () => {
    const { client } = setup();
    assert.deepEqual(keysOf(await loadNeighbourhood(client, ['PAY-3'], { depth: 0 })), ['PAY-3']);
  });

  test('depth 1 adds direct links, plus the open children of a linked epic', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['PAY-3'], { depth: 1 });
    assert.deepEqual(keysOf(r), ['APP-1', 'APP-2', 'APP-7', 'PAY-1', 'PAY-2', 'PAY-3', 'PLAT-3']);
    assert.equal(r.truncated, false);
  });

  test('depth 2 reaches two links away', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['PAY-3'], { depth: 2 });
    assert.ok(keysOf(r).includes('PLAT-1'));
    assert.ok(keysOf(r).includes('APP-3'));
  });

  test('the default depth reaches the whole connected story and stops when nothing is new', async () => {
    const { fake, client } = setup();
    const r = await loadNeighbourhood(client, ['PLAT-1']);
    assert.equal(r.nodes.length, 10);
    assert.ok(bulkBodies(fake).length < LIMITS.depth + 2);
  });

  test('unrelated issues are never fetched', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['PLAT-1']);
    for (const k of ['APP-4', 'APP-5', 'APP-6', 'PAY-4', 'PAY-5']) assert.ok(!keysOf(r).includes(k), k);
  });

  test('every issue is fetched at most once', async () => {
    const { fake, client } = setup();
    await loadNeighbourhood(client, ['PAY-3']);
    const all = bulkBodies(fake).flat();
    assert.equal(all.length, new Set(all).size);
  });
});

describe('loadNeighbourhood: maxNodes and truncation', () => {
  for (const maxNodes of [1, 3, 5]) {
    test(`maxNodes ${maxNodes} caps the graph and marks it truncated`, async () => {
      const { client } = setup();
      const r = await loadNeighbourhood(client, ['PAY-3'], { maxNodes });
      assert.ok(r.nodes.length <= maxNodes);
      assert.equal(r.truncated, true);
    });
  }

  test('a graph that fits is not truncated', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['PAY-3'], { maxNodes: 10 });
    assert.equal(r.nodes.length, 10);
    assert.equal(r.truncated, false);
  });

  test('stopping at the depth limit is not reported as truncation', async () => {
    const { client } = setup();
    assert.equal((await loadNeighbourhood(client, ['PAY-3'], { depth: 0 })).truncated, false);
  });

  test('an epic whose open children do not all fit is marked truncated', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['APP-7'], { depth: 0, maxNodes: 2 });
    assert.equal(r.nodes.length, 2);
    assert.equal(r.truncated, true);
  });
});

describe('loadNeighbourhood: epics and parents', () => {
  test('an open epic pulls in its open children', async () => {
    const { fake, client } = setup();
    const r = await loadNeighbourhood(client, ['APP-7'], { depth: 0 });
    assert.deepEqual(keysOf(r), ['APP-1', 'APP-2', 'APP-7']);
    assert.ok(searches(fake).some((q) => q === 'parent in (APP-7) AND statusCategory != Done ORDER BY rank'));
  });

  test('done children are left out', async () => {
    const { fake, client } = setup();
    fake.get('APP-2').status = { name: 'Done', category: 'done' };
    const r = await loadNeighbourhood(client, ['APP-7'], { depth: 0 });
    assert.deepEqual(keysOf(r), ['APP-1', 'APP-7']);
  });

  test('a done epic does not look for children', async () => {
    const { fake, client } = setup();
    fake.get('APP-7').status = { name: 'Done', category: 'done' };
    await loadNeighbourhood(client, ['APP-7'], { depth: 0 });
    assert.deepEqual(searches(fake), []);
  });

  test('a child follows its parent link up to the epic', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['APP-2'], { depth: 1 });
    assert.ok(keysOf(r).includes('APP-7'));
  });

  test('hierarchy off: no children, no parents', async () => {
    const { fake, client } = setup();
    const epic = await loadNeighbourhood(client, ['APP-7'], { depth: 0, settings: { hierarchy: false } });
    assert.deepEqual(keysOf(epic), ['APP-7']);
    const child = await loadNeighbourhood(client, ['APP-2'], { depth: 3, settings: { hierarchy: false } });
    assert.deepEqual(keysOf(child), ['APP-2']);
    assert.deepEqual(searches(fake), []);
  });

  test('a failing parent search is tolerated', async () => {
    const { fake, client } = setup();
    failSearch(fake, /^parent in/);
    const r = await loadNeighbourhood(client, ['APP-7'], { depth: 0 });
    assert.deepEqual(keysOf(r), ['APP-7']);
  });
});

describe('loadNeighbourhood: seeds and visibility', () => {
  test('issues the user cannot see are simply absent', async () => {
    const { fake, client } = setup();
    fake.hidden.add('PAY-1');
    const r = await loadNeighbourhood(client, ['PAY-3']);
    assert.ok(!keysOf(r).includes('PAY-1'));
    assert.ok(!keysOf(r).includes('PLAT-1'), 'reachable only through the hidden issue');
  });

  test('a hidden seed gives an empty result', async () => {
    const { fake, client } = setup();
    fake.hidden.add('APP-4');
    assert.deepEqual((await loadNeighbourhood(client, ['APP-4'])).nodes, []);
  });

  test('known nodes are kept and not fetched again', async () => {
    const { fake, client } = setup();
    const known = (await loadNeighbourhood(client, ['PAY-1'], { depth: 0 })).nodes;
    fake.requests.length = 0;
    const r = await loadNeighbourhood(client, ['PAY-1'], { depth: 1, known });
    assert.ok(!bulkBodies(fake).flat().includes('PAY-1'));
    assert.ok(keysOf(r).includes('PLAT-1'));
  });

  test('node objects can be used as seeds without a fetch', async () => {
    const { fake, client } = setup();
    const [seed] = (await loadNeighbourhood(client, ['APP-4'], { depth: 0 })).nodes;
    fake.requests.length = 0;
    const r = await loadNeighbourhood(client, [seed], { depth: 1, fieldMap: {} });
    assert.deepEqual(keysOf(r), ['APP-4']);
    assert.equal(fake.requests.length, 0);
  });

  test('a bad seed key throws before any issue is fetched', async () => {
    const { fake, client } = setup();
    await assert.rejects(loadNeighbourhood(client, ['PAY-1 OR 1=1'], { fieldMap: {} }), JiraError);
    assert.deepEqual(bulkBodies(fake), []);
  });

  test('a lower-case seed key is normalized', async () => {
    const { client } = setup();
    assert.deepEqual(keysOf(await loadNeighbourhood(client, ['app-4'], { depth: 0 })), ['APP-4']);
  });

  test('the field map is returned for reuse', async () => {
    const { client } = setup();
    const r = await loadNeighbourhood(client, ['APP-4'], { depth: 0 });
    assert.equal(r.fieldMap.sprint, 'customfield_10020');
  });
});

describe('loadIssueGraph', () => {
  test('returns a graph with edges and the normalized focus key', async () => {
    const { client } = setup();
    const r = await loadIssueGraph(client, 'pay-3');
    assert.equal(r.focus, 'PAY-3');
    assert.ok(r.graph.blockers.get('PAY-3').has('PAY-1'));
    assert.ok(r.graph.dependents.get('PAY-3').has('APP-7'));
  });

  test('an invalid key makes no request at all', async () => {
    const { fake, client } = setup();
    await assert.rejects(loadIssueGraph(client, '../x'), JiraError);
    assert.equal(fake.requests.length, 0);
  });
});

describe('loadProjectGraph', () => {
  test('seeds from open issues with dependency links and counts every open issue scanned', async () => {
    const { fake, client } = setup();
    const r = await loadProjectGraph(client, 'pay');
    assert.equal(r.projectKey, 'PAY');
    assert.equal(r.scanned, 4); // PAY-1..4 are open
    assert.ok(!r.graph.get('PAY-4'), 'an open issue with no links is not part of the graph');
    assert.ok(!r.graph.get('PAY-5'), 'done issues are not scanned');
    assert.ok(r.graph.get('APP-3'), 'what the seeds connect to is followed');
    assert.ok(searches(fake).includes('project = "PAY" AND statusCategory != Done ORDER BY updated DESC'));
  });

  test('rejects a bad project key before searching', async () => {
    const { fake, client } = setup();
    await assert.rejects(loadProjectGraph(client, 'PAY" OR 1=1'), JiraError);
    assert.equal(fake.requests.length, 0);
  });
});

describe('loadUpcomingVersions', () => {
  const client = (versions) => ({ projectVersions: async () => versions });

  test('keeps unreleased, unarchived versions, soonest first, undated last', async () => {
    const r = await loadUpcomingVersions(client([
      { id: 1, name: 'Later', releaseDate: '2027-03-01' },
      { id: 2, name: 'Undated' },
      { id: 3, name: 'Shipped', released: true, releaseDate: '2027-01-01' },
      { id: 4, name: 'Old', archived: true, releaseDate: '2027-01-02' },
      { id: 5, name: 'Soon', releaseDate: '2027-02-01' },
    ]), 'pay');
    assert.deepEqual(r.map((v) => v.name), ['Soon', 'Later', 'Undated']);
  });

  test('normalizes ids, dates and project key', async () => {
    const [v] = await loadUpcomingVersions(client([{ id: 7, name: 'X', projectId: 30001, releaseDate: '2027-02-01', startDate: 'nonsense' }]), 'PAY');
    assert.deepEqual(v, { id: '7', name: 'X', description: '', projectKey: 'PAY', projectId: '30001', released: false, archived: false, releaseDate: '2027-02-01', startDate: null, overdue: false });
  });

  test('copes with a null answer', async () => {
    assert.deepEqual(await loadUpcomingVersions(client(null), 'PAY'), []);
  });

  test('rejects a bad project key', async () => {
    await assert.rejects(loadUpcomingVersions(client([]), 'P A Y'), JiraError);
  });
});

describe('loadVersionContext', () => {
  test('loads the version, its issues and their neighbourhood', async () => {
    const { fake, client } = setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const ctx = await loadVersionContext(client, app.id);
    assert.equal(ctx.version.projectKey, 'APP');
    assert.deepEqual(ctx.versionKeys.sort(), ['APP-1', 'APP-2', 'APP-3', 'APP-4', 'APP-5', 'APP-6']);
    assert.ok(ctx.graph.get('PLAT-1'), 'upstream work outside the version is loaded');
    assert.equal(ctx.truncated, false);
  });

  test('records when each issue joined the version', async () => {
    const { fake, client } = setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const ctx = await loadVersionContext(client, app.id);
    assert.equal(ctx.addedAt.get('APP-3'), '2026-12-31'); // added two working days ago
    assert.equal(ctx.addedAt.get('APP-1'), fake.get('APP-1').created.slice(0, 10));
  });

  test('open pull requests are collected when a dev tool is connected', async () => {
    const { fake, client } = setup();
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    const ctx = await loadVersionContext(client, pay.id);
    assert.deepEqual([...ctx.openPrKeys], ['PAY-5']);
  });

  test('with no dev tool connected, open pull requests are unknown (null)', async () => {
    const { fake, client } = setup({ withOpenPrs: false });
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    assert.equal((await loadVersionContext(client, pay.id)).openPrKeys, null);
  });

  test('a failing development search means unknown, not an error', async () => {
    const { fake, client } = setup();
    failSearch(fake, /development\[pullrequests\]\.open/);
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    assert.equal((await loadVersionContext(client, pay.id)).openPrKeys, null);
  });

  test('when the project cannot be read, its key comes from the issues', async () => {
    const { fake, client } = setup();
    const original = fake.request.bind(fake);
    fake.request = async (method, path, body) => (path.startsWith('/rest/api/3/project/3')
      ? { ok: false, status: 403, json: async () => ({}), text: async () => '' }
      : original(method, path, body));
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    assert.equal((await loadVersionContext(client, pay.id)).version.projectKey, 'PAY');
  });

  test('a non-numeric version id is refused before any request', async () => {
    const { fake, client } = setup();
    await assert.rejects(loadVersionContext(client, '10000 OR 1=1'), JiraError);
    assert.equal(fake.requests.length, 0);
  });
});

describe('loadReleaseTrains', () => {
  function client(byProject) {
    return {
      projects: async () => Object.keys(byProject).map((key) => ({ key, name: `${key} team`, avatarUrls: { '24x24': `https://img/${key}` } })),
      projectVersions: async (key) => {
        if (byProject[key] instanceof Error) throw byProject[key];
        return byProject[key];
      },
    };
  }

  test('groups same-named versions across projects, ignoring case and spaces', async () => {
    const trains = await loadReleaseTrains(client({
      PAY: [{ id: 1, name: 'Checkout 3.0', releaseDate: '2027-01-25' }],
      APP: [{ id: 2, name: ' checkout 3.0 ', releaseDate: '2027-01-28' }],
      WEB: [{ id: 3, name: 'Web 9', releaseDate: '2027-01-10' }],
    }));
    assert.equal(trains.length, 2);
    assert.equal(trains[0].versions.length, 2);
    assert.deepEqual(trains[0].versions.map((v) => v.projectKey), ['APP', 'PAY']);
    assert.equal(trains[0].versions[0].projectName, 'APP team');
    assert.equal(trains[0].versions[0].projectAvatar, 'https://img/APP');
  });

  test('bigger trains first, then the earliest release date', async () => {
    const trains = await loadReleaseTrains(client({
      A: [{ id: 1, name: 'Late', releaseDate: '2027-05-01' }, { id: 2, name: 'Early', releaseDate: '2027-02-01' }],
      B: [{ id: 3, name: 'Big' }],
      C: [{ id: 4, name: 'Big' }],
    }));
    assert.deepEqual(trains.map((t) => t.name), ['Big', 'Early', 'Late']);
  });

  test('released and archived versions are ignored', async () => {
    const trains = await loadReleaseTrains(client({ A: [{ id: 1, name: 'Old', released: true }, { id: 2, name: 'Gone', archived: true }] }));
    assert.deepEqual(trains, []);
  });

  test('a project whose versions cannot be read is skipped', async () => {
    const trains = await loadReleaseTrains(client({ A: new JiraError(403, 'no'), B: [{ id: 1, name: 'V' }] }));
    assert.deepEqual(trains.map((t) => t.versions[0].projectKey), ['B']);
  });

  test('works against the demo site', async () => {
    const { client: jira } = setup();
    const trains = await loadReleaseTrains(jira);
    assert.equal(trains[0].name, 'Checkout 3.0');
    assert.equal(trains[0].versions.length, 2);
  });
});

describe('time budget', () => {
  test('past the deadline, the search stops widening and says it is partial', async () => {
    const { FakeJira: F } = await import('../src/demo/fakeJira.js');
    const { JiraClient: C } = await import('../src/jira/client.js');
    const { loadIssueGraph: load } = await import('../src/jira/loaders.js');
    const fake = new F({ today: '2027-01-04' });
    const client = new C(fake.requester());
    const full = await load(client, 'PLAT-1');
    let t = 0;
    const partial = await load(client, 'PLAT-1', { deadline: 1, clock: () => (t += 1) });
    assert.equal(full.truncated, false);
    assert.equal(partial.truncated, true);
    assert.ok(partial.graph.nodes.size < full.graph.nodes.size);
    assert.ok(partial.graph.get('PLAT-1'));
  });

  test('with time to spare, the deadline changes nothing', async () => {
    const { FakeJira: F } = await import('../src/demo/fakeJira.js');
    const { JiraClient: C } = await import('../src/jira/client.js');
    const { loadIssueGraph: load } = await import('../src/jira/loaders.js');
    const fake = new F({ today: '2027-01-04' });
    const client = new C(fake.requester());
    const a = await load(client, 'PAY-3');
    const b = await load(client, 'PAY-3', { deadline: Date.now() + 60000 });
    assert.deepEqual([...b.graph.nodes.keys()].sort(), [...a.graph.nodes.keys()].sort());
  });
});
