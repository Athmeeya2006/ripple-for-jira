// Teamwork Graph: which code (pull requests, commits, branches, builds,
// deployments) is linked to a Jira work item. Used by the release check to
// spot done work that has no code trail, and by the issue view to show the
// code behind a blocker. Uses the documented curated query
// `jiraWorkItemDevelopmentArtifacts`. If the graph is not available on a
// site (it is in Preview), Ripple carries on without it.

import { mapLimit } from '../jira/client.js';

export const DEV_ARTIFACTS_QUERY = `query ripple_devArtifacts($workItemAri: ID!) {
  jiraWorkItemDevelopmentArtifacts(id: $workItemAri, first: 25) {
    edges {
      node {
        __typename
        ... on ExternalPullRequest { id title containerId }
        ... on ExternalRepository { id name }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

export function issueAri(cloudId, issueId) {
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

export function summarizeArtifacts(json) {
  const edges = json?.data?.jiraWorkItemDevelopmentArtifacts?.edges || [];
  const repos = new Map();
  const pullRequests = [];
  const counts = {};
  for (const edge of edges) {
    const n = edge?.node;
    if (!n) continue;
    counts[n.__typename] = (counts[n.__typename] || 0) + 1;
    if (n.__typename === 'ExternalRepository') repos.set(n.id, n.name);
    if (n.__typename === 'ExternalPullRequest') pullRequests.push({ id: n.id, title: n.title, containerId: n.containerId });
  }
  for (const pr of pullRequests) pr.repository = repos.get(pr.containerId) || null;
  const total = Object.entries(counts).filter(([type]) => type !== 'ExternalRepository').reduce((s, [, c]) => s + c, 0);
  return { pullRequests, repositories: [...repos.values()], counts, total, hasMore: Boolean(json?.data?.jiraWorkItemDevelopmentArtifacts?.pageInfo?.hasNextPage) };
}

/**
 * @param requestGraph async (query, variables) => parsed JSON
 * @returns Map key -> summary, or null when the graph cannot be reached
 */
export async function fetchDevArtifacts(requestGraph, cloudId, nodes, { limit = 25, concurrency = 3 } = {}) {
  if (!requestGraph || !cloudId || !nodes.length) return null;
  const picked = nodes.slice(0, limit);
  let failures = 0;
  const results = await mapLimit(picked, concurrency, async (node) => {
    try {
      const json = await requestGraph(DEV_ARTIFACTS_QUERY, { workItemAri: issueAri(cloudId, node.id) });
      if (json?.errors?.length && !json?.data) throw new Error(json.errors[0].message);
      return [node.key, summarizeArtifacts(json)];
    } catch {
      failures += 1;
      return null;
    }
  });
  if (failures === picked.length) return null;
  return new Map(results.filter(Boolean));
}
