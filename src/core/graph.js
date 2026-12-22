// Dependency graph. An edge A -> B means "B cannot finish until A does"
// (A blocks B). Edges come from Jira issue links. Link types differ between
// sites, so the direction is read from the link type's own wording.

const BLOCKS_WORDS = /\b(blocks|is required by|is a prerequisite (for|of)|is needed by|must finish before|precedes|is depended on by|is a dependency (for|of))\b/i;
const DEPENDS_WORDS = /\b(is blocked by|depends on|requires|needs|is dependent on|has prerequisite|follows|must finish after)\b/i;

/**
 * Work out what the outward side of a link type means.
 * Returns 'blocks' (this issue blocks the other one), 'dependsOn'
 * (this issue waits for the other one) or null (not a dependency link).
 */
export function classifyLinkType(linkType, settings = {}) {
  if (!linkType) return null;
  const name = (linkType.name || '').trim();
  const overrides = settings.linkTypeOverrides || {};
  if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name] || null;
  const outward = linkType.outward || '';
  const inward = linkType.inward || '';
  // Check the waiting side first, so "is blocked by" is never read as "blocks".
  if (DEPENDS_WORDS.test(outward) || BLOCKS_WORDS.test(inward)) return 'dependsOn';
  if (BLOCKS_WORDS.test(outward) || DEPENDS_WORDS.test(inward)) return 'blocks';
  if (/^blocks?$/i.test(name)) return 'blocks';
  if (/^depend(s|ency|ent)?$/i.test(name)) return 'dependsOn';
  return null;
}

/**
 * Turn a node's links into blocker edges.
 * A node link is { type: {name, inward, outward}, direction: 'outward'|'inward', key }.
 */
export function edgesForNode(node, settings = {}) {
  const edges = [];
  for (const link of node.links || []) {
    const meaning = classifyLinkType(link.type, settings);
    if (!meaning) continue;
    // From this node's point of view the link reads `type[direction]`.
    const thisBlocksOther =
      (meaning === 'blocks' && link.direction === 'outward') ||
      (meaning === 'dependsOn' && link.direction === 'inward');
    if (thisBlocksOther) edges.push({ from: node.key, to: link.key, linkType: link.type.name });
    else edges.push({ from: link.key, to: node.key, linkType: link.type.name });
  }
  return edges;
}

export class DependencyGraph {
  constructor(nodes = [], settings = {}) {
    this.settings = settings;
    this.nodes = new Map();
    this.blockers = new Map(); // key -> Set of keys that block it
    this.dependents = new Map(); // key -> Set of keys it blocks
    this.edgeTypes = new Map(); // 'A>B' -> link type name
    for (const node of nodes) this.addNode(node);
    this.rebuildEdges();
  }

  addNode(node) {
    this.nodes.set(node.key, node);
  }

  rebuildEdges() {
    this.blockers = new Map();
    this.dependents = new Map();
    this.edgeTypes = new Map();
    this.edgeKinds = new Map(); // 'A>B' -> 'link' | 'rollup' | 'inherited'
    for (const key of this.nodes.keys()) {
      this.blockers.set(key, new Set());
      this.dependents.set(key, new Set());
    }
    const add = (from, to, linkType, kind) => {
      if (!this.nodes.has(from) || !this.nodes.has(to) || from === to) return;
      const id = `${from}>${to}`;
      // An explicit link beats a parent/child rollup, which beats an inherited edge.
      const rank = { link: 3, rollup: 2, inherited: 1 };
      if (this.edgeKinds.has(id) && rank[this.edgeKinds.get(id)] >= rank[kind]) return;
      this.blockers.get(to).add(from);
      this.dependents.get(from).add(to);
      this.edgeTypes.set(id, linkType);
      this.edgeKinds.set(id, kind);
    };
    for (const node of this.nodes.values()) {
      for (const edge of edgesForNode(node, this.settings)) add(edge.from, edge.to, edge.linkType, 'link');
    }
    if (this.settings.hierarchy !== false) {
      // Work breakdown: a parent (an epic) can't finish before its children,
      // and whatever blocks the parent blocks the work inside it.
      const explicitBlockers = new Map([...this.blockers].map(([k, v]) => [k, new Set(v)]));
      const explicitDependents = new Map([...this.dependents].map(([k, v]) => [k, new Set(v)]));
      // Does `from` reach `to` through explicit links? Then an inherited edge to -> from
      // would invent a loop (the epic's blocker itself waits on this story).
      // Each issue's downstream set is worked out once and reused.
      const downstreamOf = new Map();
      const reaches = (from, to) => {
        if (!downstreamOf.has(from)) {
          const stack = [from];
          const seen = new Set([from]);
          while (stack.length) {
            const k = stack.pop();
            for (const d of explicitDependents.get(k) || []) if (!seen.has(d)) { seen.add(d); stack.push(d); }
          }
          downstreamOf.set(from, seen);
        }
        return downstreamOf.get(from).has(to);
      };
      for (const node of this.nodes.values()) {
        const parent = node.parentKey;
        if (!parent || !this.nodes.has(parent) || parent === node.key) continue;
        add(node.key, parent, 'Parent', 'rollup');
        // Every ancestor's blockers (story <- epic <- initiative), not just the parent's.
        const ancestors = [];
        const seen = new Set([node.key]);
        for (let a = parent; a && this.nodes.has(a) && !seen.has(a); a = this.nodes.get(a).parentKey) {
          seen.add(a);
          ancestors.push(a);
        }
        for (const a of ancestors) {
          for (const b of explicitBlockers.get(a) || []) if (!seen.has(b) && !reaches(node.key, b)) add(b, node.key, 'Parent', 'inherited');
        }
      }
    }
    this._order = null;
  }

  edgeKind(from, to) {
    return this.edgeKinds.get(`${from}>${to}`) || 'link';
  }

  get size() {
    return this.nodes.size;
  }

  get(key) {
    return this.nodes.get(key);
  }

  edges() {
    const out = [];
    for (const [to, froms] of this.blockers) for (const from of froms) out.push({ from, to, linkType: this.edgeTypes.get(`${from}>${to}`), kind: this.edgeKind(from, to) });
    return out;
  }

  /** Breadth-first walk. direction 'up' follows blockers, 'down' follows dependents. */
  walk(startKey, direction = 'down', maxDepth = Infinity) {
    const next = direction === 'up' ? this.blockers : this.dependents;
    const depth = new Map([[startKey, 0]]);
    const queue = [startKey];
    while (queue.length) {
      const key = queue.shift();
      const d = depth.get(key);
      if (d >= maxDepth) continue;
      for (const neighbour of next.get(key) || []) {
        if (depth.has(neighbour)) continue;
        depth.set(neighbour, d + 1);
        queue.push(neighbour);
      }
    }
    depth.delete(startKey);
    return depth; // Map key -> distance
  }

  upstream(key, maxDepth) {
    return this.walk(key, 'up', maxDepth);
  }

  downstream(key, maxDepth) {
    return this.walk(key, 'down', maxDepth);
  }

  /**
   * Strongly connected components (Tarjan). Components with more than one
   * node are dependency loops: A blocks B blocks A. Jira allows them, and
   * they can never be scheduled, so Ripple reports them instead of hanging.
   */
  components() {
    let index = 0;
    const indices = new Map();
    const low = new Map();
    const onStack = new Set();
    const stack = [];
    const result = [];
    const strongConnect = (start) => {
      // Iterative version so very deep chains do not overflow the call stack.
      const work = [{ key: start, iter: null }];
      while (work.length) {
        const frame = work[work.length - 1];
        if (frame.iter === null) {
          indices.set(frame.key, index);
          low.set(frame.key, index);
          index += 1;
          stack.push(frame.key);
          onStack.add(frame.key);
          frame.iter = [...(this.dependents.get(frame.key) || [])][Symbol.iterator]();
        }
        const step = frame.iter.next();
        if (!step.done) {
          const w = step.value;
          if (!indices.has(w)) work.push({ key: w, iter: null });
          else if (onStack.has(w)) low.set(frame.key, Math.min(low.get(frame.key), indices.get(w)));
          continue;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1].key;
          low.set(parent, Math.min(low.get(parent), low.get(frame.key)));
        }
        if (low.get(frame.key) === indices.get(frame.key)) {
          const component = [];
          let w;
          do {
            w = stack.pop();
            onStack.delete(w);
            component.push(w);
          } while (w !== frame.key);
          result.push(component);
        }
      }
    };
    for (const key of [...this.nodes.keys()].sort()) if (!indices.has(key)) strongConnect(key);
    return result;
  }

  /**
   * Topological order of the condensed graph (blockers before dependents),
   * plus the set of nodes that sit inside a loop.
   */
  order() {
    if (this._order) return this._order;
    const components = this.components();
    const componentOf = new Map();
    components.forEach((c, i) => c.forEach((k) => componentOf.set(k, i)));
    const cycles = components.filter((c) => c.length > 1);
    const inCycle = new Set(cycles.flat());
    // Kahn's algorithm over components.
    const indegree = new Array(components.length).fill(0);
    const succ = components.map(() => new Set());
    for (const { from, to } of this.edges()) {
      const a = componentOf.get(from);
      const b = componentOf.get(to);
      if (a === b || succ[a].has(b)) continue;
      succ[a].add(b);
      indegree[b] += 1;
    }
    const ready = [];
    indegree.forEach((deg, i) => deg === 0 && ready.push(i));
    const keyOrder = [];
    while (ready.length) {
      ready.sort((x, y) => (components[x][0] < components[y][0] ? -1 : 1));
      const i = ready.shift();
      keyOrder.push(...[...components[i]].sort());
      for (const j of succ[i]) {
        indegree[j] -= 1;
        if (indegree[j] === 0) ready.push(j);
      }
    }
    this._order = { keys: keyOrder, inCycle, cycles, componentOf };
    return this._order;
  }

  /** Layered layout data for drawing: depth relative to a focus node. */
  layers(focusKey, maxDepth = 4) {
    const up = this.upstream(focusKey, maxDepth);
    const down = this.downstream(focusKey, maxDepth);
    const layer = new Map([[focusKey, 0]]);
    for (const [k, d] of up) layer.set(k, -d);
    for (const [k, d] of down) if (!layer.has(k)) layer.set(k, d);
    // Stretch to the longest path, so that an issue always sits to the
    // right of everything it waits on (an epic after its stories). In a
    // loop the pass limit stops it: no issue moves more than one column a
    // pass, so nothing goes further than the number of issues shown.
    const keys = [...layer.keys()];
    for (let pass = 0; pass < keys.length; pass += 1) {
      let moved = false;
      for (const k of keys) {
        const l = layer.get(k);
        if (l > 0) {
          let want = l;
          for (const b of this.blockers.get(k) || []) if (layer.has(b) && layer.get(b) >= 0) want = Math.max(want, layer.get(b) + 1);
          if (want > l) { layer.set(k, want); moved = true; }
        } else if (l < 0) {
          let want = l;
          for (const d of this.dependents.get(k) || []) if (layer.has(d) && layer.get(d) <= 0) want = Math.min(want, layer.get(d) - 1);
          if (want < l) { layer.set(k, want); moved = true; }
        }
      }
      if (!moved) break;
    }
    return layer;
  }
}
