// Pure layout for the impact map, kept apart from React so it can be tested.

export const W = 172;
export const H = 66;
const GAP_X = 48;
const GAP_Y = 16;
const PAD = 20;

export function truncate(text, n) {
  if (!text) return '';
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

/**
 * Layered left-to-right drawing of a dependency graph: blockers on the
 * left, the work that waits on them on the right. With a `before`
 * forecast it shows how far each issue moved.
 */
export function layoutGraph(graph, { focusKey, maxDepth = 4, keys: onlyKeys } = {}) {
  let layer;
  if (focusKey && graph.get(focusKey)) {
    layer = graph.layers(focusKey, maxDepth);
  } else {
    // Longest path from any source, over the chosen keys.
    const keys = onlyKeys ? [...onlyKeys] : [...graph.nodes.keys()];
    const set = new Set(keys);
    const { keys: order } = graph.order();
    layer = new Map();
    for (const k of order) {
      if (!set.has(k)) continue;
      let d = 0;
      for (const b of graph.blockers.get(k) || []) if (layer.has(b)) d = Math.max(d, layer.get(b) + 1);
      layer.set(k, d);
    }
  }
  const columns = new Map();
  for (const [k, l] of layer) {
    if (!columns.has(l)) columns.set(l, []);
    columns.get(l).push(k);
  }
  const colIds = [...columns.keys()].sort((a, b) => a - b);
  // Order each column by the average position of its neighbours (two sweeps).
  const pos = new Map();
  colIds.forEach((c) => columns.get(c).sort().forEach((k, i) => pos.set(k, i)));
  for (let sweep = 0; sweep < 2; sweep += 1) {
    for (const c of colIds) {
      const col = columns.get(c);
      const score = (k) => {
        const ns = [...(graph.blockers.get(k) || []), ...(graph.dependents.get(k) || [])].filter((n) => pos.has(n) && layer.get(n) !== c);
        return ns.length ? ns.reduce((s, n) => s + pos.get(n), 0) / ns.length : pos.get(k);
      };
      col.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
      col.forEach((k, i) => pos.set(k, i));
    }
  }
  const tallest = Math.max(...colIds.map((c) => columns.get(c).length));
  const height = PAD * 2 + tallest * H + (tallest - 1) * GAP_Y;
  const nodes = [];
  colIds.forEach((c, ci) => {
    const col = columns.get(c);
    const colHeight = col.length * H + (col.length - 1) * GAP_Y;
    const top = (height - colHeight) / 2;
    col.forEach((k, i) => nodes.push({ key: k, x: PAD + ci * (W + GAP_X), y: top + i * (H + GAP_Y), layer: c }));
  });
  const width = PAD * 2 + colIds.length * W + (colIds.length - 1) * GAP_X;
  const at = new Map(nodes.map((n) => [n.key, n]));
  const edges = [];
  for (const n of nodes) {
    for (const d of graph.dependents.get(n.key) || []) if (at.has(d)) edges.push({ from: n.key, to: d, kind: graph.edgeKind ? graph.edgeKind(n.key, d) : 'link' });
  }
  return { nodes, edges, width, height, at };
}

