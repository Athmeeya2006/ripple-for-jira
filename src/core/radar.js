// Radar: the project-level view. Two lists every team lead wants:
//   "At risk because of others" - our issues pushed late by someone else's work;
//   "Others waiting on us"      - our open issues that other teams depend on,
//                                  ordered by how much damage a slip would do.

import { criticalChain, isDone, STATE_ORDER } from './forecast.js';

function ownerOf(node) {
  return node.team?.name || node.project?.name || node.project?.key || 'Unknown';
}

function brief(node, fc) {
  return {
    key: node.key,
    summary: node.summary,
    projectKey: node.project?.key,
    projectName: node.project?.name,
    team: node.team?.name || null,
    type: node.type?.name,
    typeIconUrl: node.type?.iconUrl || null,
    status: node.status?.name,
    statusCategory: node.status?.category,
    assignee: node.assignee || null,
    state: fc?.state,
    finish: fc?.finish || null,
    needBy: fc?.needBy || null,
    needBySource: fc?.needBySource || null,
    slack: fc?.slack ?? null,
    unplanned: Boolean(fc?.unplanned),
    overdue: Boolean(fc?.overdue),
    flagged: Boolean(node.flagged),
  };
}

export function buildRadar(graph, forecast, scope) {
  const inScope = (node) => (scope.projectKey ? node.project?.key === scope.projectKey : true);
  const atRisk = [];
  const waitingOnUs = [];
  for (const node of graph.nodes.values()) {
    if (!inScope(node) || isDone(node)) continue;
    const fc = forecast.get(node.key);
    if (!fc) continue;
    // Pushed by somebody else's work.
    const chain = criticalChain(forecast, node.key);
    const external = chain.find((k) => graph.get(k)?.project?.key !== node.project?.key || (graph.get(k)?.team?.name && graph.get(k)?.team?.name !== node.team?.name));
    // An epic held only by its own stories is its breakdown running late, not other work.
    const ownBreakdown = fc.drivenBy && graph.edgeKind(fc.drivenBy, node.key) === 'rollup' && !external;
    if (!ownBreakdown && (fc.pushedDays > 0 || (['late', 'tight'].includes(fc.state) && chain.length))) {
      atRisk.push({
        ...brief(node, fc),
        pushedDays: fc.pushedDays,
        drivenBy: fc.drivenBy,
        rootCause: chain.length ? chain[chain.length - 1] : null,
        externalCause: external || null,
        chain,
        causeOwner: external ? ownerOf(graph.get(external)) : null,
        rootOwner: chain.length ? ownerOf(graph.get(chain[chain.length - 1])) : null,
      });
    }
    // Others depend on this one.
    const downstream = graph.downstream(node.key);
    const others = [...downstream.keys()].map((k) => graph.get(k)).filter((n) => n && !isDone(n) && n.project?.key !== node.project?.key);
    if (others.length) {
      const teams = [...new Set(others.map(ownerOf))];
      const worst = others.map((n) => forecast.get(n.key)).filter(Boolean).sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state])[0];
      waitingOnUs.push({
        ...brief(node, fc),
        dependentCount: others.length,
        dependentTeams: teams,
        dependents: others.map((n) => n.key),
        worstDownstreamState: worst?.state || null,
      });
    }
  }
  atRisk.sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (b.pushedDays - a.pushedDays) || a.key.localeCompare(b.key));
  waitingOnUs.sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (b.dependentCount - a.dependentCount) || a.key.localeCompare(b.key));
  const counts = { late: 0, tight: 0, onTrack: 0, noDeadline: 0 };
  for (const node of graph.nodes.values()) {
    if (!inScope(node) || isDone(node)) continue;
    const s = forecast.get(node.key)?.state;
    if (s in counts) counts[s] += 1;
  }
  const loops = graph.order().cycles
    .filter((c) => c.filter((k) => graph.get(k) && !isDone(graph.get(k))).length >= 2)
    .filter((c) => c.some((k) => inScope(graph.get(k))));
  return { atRisk, waitingOnUs, counts, loops };
}

export { brief as briefIssue };
