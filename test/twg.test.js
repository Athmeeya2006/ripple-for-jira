// Teamwork Graph: development artifacts linked to Jira work items.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEV_ARTIFACTS_QUERY, issueAri, summarizeArtifacts, fetchDevArtifacts } from '../src/twg/devArtifacts.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';

const edge = (node) => ({ node });
const answer = (edges, hasNextPage = false) => ({ data: { jiraWorkItemDevelopmentArtifacts: { edges, pageInfo: { hasNextPage, endCursor: hasNextPage ? 'c1' : null } } } });
const nodes = (n) => Array.from({ length: n }, (_, i) => ({ id: String(100 + i), key: `PAY-${i + 1}` }));
const tick = () => new Promise((r) => setImmediate(r));

describe('issueAri', () => {
  test('builds a Jira issue ARI from cloud and issue ids', () => {
    assert.equal(issueAri('cloud-1', '20004'), 'ari:cloud:jira:cloud-1:issue/20004');
  });
});

describe('DEV_ARTIFACTS_QUERY', () => {
  test('is a named query that takes the work item ARI', () => {
    assert.match(DEV_ARTIFACTS_QUERY, /^query ripple_devArtifacts\(\$workItemAri: ID!\)/);
    assert.match(DEV_ARTIFACTS_QUERY, /jiraWorkItemDevelopmentArtifacts\(id: \$workItemAri/);
  });
});

describe('summarizeArtifacts', () => {
  test('counts artifacts by type and links pull requests to their repository', () => {
    const s = summarizeArtifacts(answer([
      edge({ __typename: 'ExternalPullRequest', id: 'pr1', title: 'Fix', containerId: 'r1' }),
      edge({ __typename: 'ExternalPullRequest', id: 'pr2', title: 'Tidy', containerId: 'r2' }),
      edge({ __typename: 'ExternalRepository', id: 'r1', name: 'payments-service' }),
      edge({ __typename: 'ExternalCommit', id: 'c1' }),
      edge({ __typename: 'ExternalBranch', id: 'b1' }),
    ]));
    assert.deepEqual(s.counts, { ExternalPullRequest: 2, ExternalRepository: 1, ExternalCommit: 1, ExternalBranch: 1 });
    assert.deepEqual(s.pullRequests, [
      { id: 'pr1', title: 'Fix', containerId: 'r1', repository: 'payments-service' },
      { id: 'pr2', title: 'Tidy', containerId: 'r2', repository: null },
    ]);
    assert.deepEqual(s.repositories, ['payments-service']);
  });

  test('repositories are not counted in the total; everything else is', () => {
    const s = summarizeArtifacts(answer([
      edge({ __typename: 'ExternalRepository', id: 'r1', name: 'a' }),
      edge({ __typename: 'ExternalRepository', id: 'r2', name: 'b' }),
      edge({ __typename: 'ExternalDeployment', id: 'd1' }),
    ]));
    assert.equal(s.total, 1);
    assert.deepEqual(s.repositories, ['a', 'b']);
  });

  test('the same repository listed twice appears once', () => {
    const s = summarizeArtifacts(answer([edge({ __typename: 'ExternalRepository', id: 'r1', name: 'a' }), edge({ __typename: 'ExternalRepository', id: 'r1', name: 'a' })]));
    assert.deepEqual(s.repositories, ['a']);
  });

  test('reports when there are more pages', () => {
    assert.equal(summarizeArtifacts(answer([], true)).hasMore, true);
    assert.equal(summarizeArtifacts(answer([], false)).hasMore, false);
  });

  test('empty, null or malformed answers give an empty summary', () => {
    const empty = { pullRequests: [], repositories: [], counts: {}, total: 0, hasMore: false };
    assert.deepEqual(summarizeArtifacts(null), empty);
    assert.deepEqual(summarizeArtifacts({}), empty);
    assert.deepEqual(summarizeArtifacts({ data: null }), empty);
    assert.deepEqual(summarizeArtifacts(answer([])), empty);
  });

  test('edges without a node are skipped', () => {
    const s = summarizeArtifacts(answer([null, {}, edge(null), edge({ __typename: 'ExternalCommit', id: 'c' })]));
    assert.equal(s.total, 1);
  });
});

describe('fetchDevArtifacts', () => {
  test('returns null when there is nothing to ask or nobody to ask', async () => {
    const graph = async () => answer([]);
    assert.equal(await fetchDevArtifacts(null, 'c1', nodes(1)), null);
    assert.equal(await fetchDevArtifacts(graph, null, nodes(1)), null);
    assert.equal(await fetchDevArtifacts(graph, 'c1', []), null);
  });

  test('returns a map of key to summary', async () => {
    const graph = async (q, vars) => answer(vars.workItemAri.endsWith('/100') ? [edge({ __typename: 'ExternalCommit', id: 'c' })] : []);
    const map = await fetchDevArtifacts(graph, 'c1', nodes(2));
    assert.ok(map instanceof Map);
    assert.equal(map.get('PAY-1').total, 1);
    assert.equal(map.get('PAY-2').total, 0);
  });

  test('sends the query with the issue ARI built from the cloud id', async () => {
    const seen = [];
    await fetchDevArtifacts(async (q, vars) => { seen.push({ q, vars }); return answer([]); }, 'cloud-9', nodes(1));
    assert.equal(seen[0].q, DEV_ARTIFACTS_QUERY);
    assert.deepEqual(seen[0].vars, { workItemAri: 'ari:cloud:jira:cloud-9:issue/100' });
  });

  test('null when every request fails', async () => {
    assert.equal(await fetchDevArtifacts(async () => { throw new Error('403'); }, 'c1', nodes(3)), null);
  });

  test('null when every answer is a GraphQL error without data', async () => {
    assert.equal(await fetchDevArtifacts(async () => ({ errors: [{ message: 'not allowed' }] }), 'c1', nodes(2)), null);
  });

  test('partial failures leave the failed issues out of the map', async () => {
    const graph = async (q, vars) => {
      if (vars.workItemAri.endsWith('/101')) throw new Error('timeout');
      return answer([]);
    };
    const map = await fetchDevArtifacts(graph, 'c1', nodes(3));
    assert.deepEqual([...map.keys()].sort(), ['PAY-1', 'PAY-3']);
  });

  test('errors that come with data still count as an answer', async () => {
    const graph = async () => ({ ...answer([edge({ __typename: 'ExternalCommit', id: 'c' })]), errors: [{ message: 'partial' }] });
    const map = await fetchDevArtifacts(graph, 'c1', nodes(1));
    assert.equal(map.get('PAY-1').total, 1);
  });

  test('asks about at most `limit` issues', async () => {
    let calls = 0;
    const map = await fetchDevArtifacts(async () => { calls += 1; return answer([]); }, 'c1', nodes(40));
    assert.equal(calls, 25);
    assert.equal(map.size, 25);
    let few = 0;
    await fetchDevArtifacts(async () => { few += 1; return answer([]); }, 'c1', nodes(10), { limit: 4 });
    assert.equal(few, 4);
  });

  test('when only the asked issues fail, the result is null even if later issues were never asked', async () => {
    const map = await fetchDevArtifacts(async () => { throw new Error('x'); }, 'c1', nodes(10), { limit: 2 });
    assert.equal(map, null);
  });

  test('runs at most `concurrency` requests at once', async () => {
    let running = 0;
    let peak = 0;
    const graph = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
      return answer([]);
    };
    await fetchDevArtifacts(graph, 'c1', nodes(12));
    assert.equal(peak, 3);
    peak = 0;
    await fetchDevArtifacts(graph, 'c1', nodes(12), { concurrency: 1 });
    assert.equal(peak, 1);
  });

  test('works with the demo graph: done work has code, except the onboarding story', async () => {
    const fake = new FakeJira({ today: '2027-01-04' });
    const done = fake.nodes.filter((n) => n.status.category === 'done');
    const map = await fetchDevArtifacts(fakeTeamworkGraph(fake), 'c1', done);
    assert.equal(map.get('APP-5').total, 0);
    assert.equal(map.get('PAY-5').pullRequests.length, 1);
    assert.deepEqual(map.get('PAY-5').repositories, ['payments-service']);
  });
});
