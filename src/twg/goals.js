// Teamwork Graph: the company goals (Atlassian Goals) that Jira work is
// linked to. Ripple uses them to say which goals a late release or a slip
// puts at risk, so a delay is described in terms leaders care about.
// Uses the documented curated query `jiraWorkItemGoals`.

import { mapLimit } from '../jira/client.js';
import { toDay } from '../core/dates.js';
import { issueAri } from './devArtifacts.js';

export const GOALS_QUERY = `query ripple_goals($workItemAri: ID!) {
  jiraWorkItemGoals(id: $workItemAri, first: 10) {
    edges {
      node {
        __typename
        ... on AtlassianGoal { id key name url archived dueDateEndedAt }
      }
    }
  }
}`;

/** Goals in one curated-query answer (archived goals left out). */
export function readGoals(json) {
  const edges = json?.data?.jiraWorkItemGoals?.edges || [];
  const out = [];
  for (const edge of edges) {
    const n = edge?.node;
    if (!n || n.__typename !== 'AtlassianGoal' || n.archived) continue;
    out.push({ id: String(n.id), key: n.key || null, name: n.name || n.key || 'Untitled goal', url: typeof n.url === 'string' && /^https:\/\//.test(n.url) ? n.url : null, due: toDay(n.dueDateEndedAt) });
  }
  return out;
}

/**
 * Look up the goals linked to some issues.
 * @returns { goals: Map id -> goal, byIssue: Map key -> [goal id] }, or null
 *          when the graph cannot be reached at all.
 */
export async function fetchGoals(requestGraph, cloudId, nodes, { limit = 30, concurrency = 4 } = {}) {
  if (!requestGraph || !cloudId || !nodes.length) return null;
  const picked = nodes.filter((n) => n?.id).slice(0, limit);
  if (!picked.length) return null;
  let failures = 0;
  const goals = new Map();
  const byIssue = new Map();
  await mapLimit(picked, concurrency, async (node) => {
    try {
      const json = await requestGraph(GOALS_QUERY, { workItemAri: issueAri(cloudId, node.id) });
      if (json?.errors?.length && !json?.data) throw new Error(json.errors[0].message);
      const found = readGoals(json);
      if (found.length) byIssue.set(node.key, found.map((g) => g.id));
      for (const g of found) goals.set(g.id, g);
    } catch {
      failures += 1;
    }
  });
  if (failures === picked.length) return null;
  return { goals, byIssue };
}

/**
 * Which goals are at risk. A goal is at risk when work linked to it, or
 * work inside an epic linked to it, is forecast late (or to land after the
 * release date, when one is given).
 */
export function goalsAtRisk(found, graph, forecast, { releaseDate = null } = {}) {
  if (!found) return null;
  const late = (key) => {
    const f = forecast.get(key);
    if (!f || f.state === 'done') return false;
    return f.state === 'late' || Boolean(releaseDate && f.finish > releaseDate);
  };
  const out = [];
  for (const goal of found.goals.values()) {
    const linked = [...found.byIssue.entries()].filter(([, ids]) => ids.includes(goal.id)).map(([k]) => k);
    const covered = new Set(linked);
    // Work inside a linked epic counts for the goal too.
    for (const k of linked) for (const n of graph.nodes.values()) if (n.parentKey === k) covered.add(n.key);
    const lateKeys = [...covered].filter(late).sort();
    const lastFinish = [...covered].map((k) => forecast.get(k)).filter((f) => f && f.state !== 'done').map((f) => f.finish).sort().pop() || null;
    out.push({ ...goal, issues: linked.sort(), lateKeys, atRisk: lateKeys.length > 0, lastFinish, pastGoalDate: Boolean(goal.due && lastFinish && lastFinish > goal.due) });
  }
  return out.sort((a, b) => Number(b.atRisk) - Number(a.atRisk) || a.name.localeCompare(b.name));
}

/** One line per goal, for Rovo and copied summaries. */
export function describeGoal(g) {
  if (!g.atRisk) return `${g.name}: on track${g.lastFinish ? `, linked work lands by ${g.lastFinish}` : ''}.`;
  return `${g.name}: at risk, ${g.lateKeys.join(', ')} ${g.lateKeys.length === 1 ? 'is' : 'are'} late${g.pastGoalDate ? `, and the work lands ${g.lastFinish}, after the goal's date ${g.due}` : ''}.`;
}
