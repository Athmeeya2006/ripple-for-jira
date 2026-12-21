// Loaders: fetch just enough of Jira to answer one question, then hand
// plain nodes to the engine. Every walk is bounded so a resolver call
// stays well inside Forge's time limit on large sites.

import { DependencyGraph, classifyLinkType } from '../core/graph.js';
import { addedToVersionAt, discoverFields, fieldsFor, normalizeIssue } from '../core/normalize.js';
import { toDay } from '../core/dates.js';
import { assertId, assertIssueKey, assertProjectKey, jqlString, mapLimit } from './client.js';

export const LIMITS = { depth: 6, maxNodes: 250, projectSeeds: 300, versionIssues: 300 };

export async function loadFieldMap(client) {
  try {
    return discoverFields(await client.fields());
  } catch {
    return {};
  }
}

function dependencyKeys(node, settings) {
  const keys = (node.links || []).filter((l) => classifyLinkType(l.type, settings)).map((l) => l.key);
  if (settings.hierarchy !== false && node.parentKey) keys.push(node.parentKey);
  return keys;
}

const isContainer = (n) => (n.type?.hierarchyLevel || 0) >= 1;

/** Open children of epics (and other parents), so their dates roll up. */
async function fetchChildren(client, parents, fields, room) {
  if (!parents.length) return { issues: [], full: false };
  if (room <= 0) return { issues: [], full: true };
  const out = [];
  let full = false;
  for (let i = 0; i < parents.length; i += 40) {
    if (out.length >= room) { full = true; break; }
    const chunk = parents.slice(i, i + 40);
    const max = Math.min(100, room - out.length);
    try {
      // Ask for one more than fits, to know whether anything was left out.
      const raw = await client.search(`parent in (${chunk.join(', ')}) AND statusCategory != Done ORDER BY rank`, { fields, max: max + 1 });
      if (raw.length > max) full = true;
      out.push(...raw.slice(0, max));
    } catch {
      // parent searches can fail on very old sites; hierarchy is a bonus, not a requirement
    }
  }
  return { issues: out, full };
}

/**
 * Breadth-first fetch of the dependency neighbourhood around some seed issues.
 * Follows dependency links, and (unless switched off) parents and the open
 * children of epics. Returns normalized nodes; hidden issues are simply absent.
 */
export async function loadNeighbourhood(client, seeds, { settings = {}, fieldMap, depth = LIMITS.depth, maxNodes = LIMITS.maxNodes, known = [], deadline = Infinity, clock = Date.now } = {}) {
  const map = fieldMap || (await loadFieldMap(client));
  const fields = fieldsFor(map);
  const nodes = new Map(known.map((n) => [n.key, n]));
  let truncated = false;
  const seedKeys = [];
  for (const seed of seeds) {
    if (typeof seed === 'string') seedKeys.push(assertIssueKey(seed));
    else if (seed && seed.key) nodes.set(seed.key, seed);
  }
  if (seedKeys.length) {
    const raw = await client.bulkFetch(seedKeys.filter((k) => !nodes.has(k)), fields);
    for (const r of raw) nodes.set(r.key, normalizeIssue(r, map, settings));
  }
  const expanded = new Set();
  let added = [...nodes.values()];
  for (let level = 0; level <= depth && added.length; level += 1) {
    // Forge gives a screen about 25 seconds: stop widening the search in time
    // and say the picture is partial, rather than time out with nothing.
    if (level > 0 && clock() > deadline) { truncated = true; break; }
    // Children of containers found at this level.
    if (settings.hierarchy !== false) {
      const parents = added.filter((n) => isContainer(n) && !expanded.has(n.key) && n.status?.category !== 'done').map((n) => n.key);
      parents.forEach((k) => expanded.add(k));
      const { issues: kids, full } = await fetchChildren(client, parents, fields, maxNodes - nodes.size);
      if (full) truncated = true;
      const fresh = kids.map((r) => normalizeIssue(r, map, settings)).filter((n) => !nodes.has(n.key));
      for (const n of fresh) nodes.set(n.key, n);
      added = [...added, ...fresh];
    }
    if (level === depth) break;
    const wanted = [...new Set(added.flatMap((n) => dependencyKeys(n, settings)))].filter((k) => !nodes.has(k));
    if (!wanted.length) break;
    const room = maxNodes - nodes.size;
    if (room <= 0) { truncated = true; break; }
    if (wanted.length > room) truncated = true;
    const raw = await client.bulkFetch(wanted.slice(0, room), fields);
    added = raw.map((r) => normalizeIssue(r, map, settings));
    for (const n of added) nodes.set(n.key, n);
  }
  return { nodes: [...nodes.values()], truncated, fieldMap: map };
}

export async function loadIssueGraph(client, issueKey, { settings = {}, deadline, clock } = {}) {
  const key = assertIssueKey(issueKey);
  const { nodes, truncated, fieldMap } = await loadNeighbourhood(client, [key], { settings, deadline, clock });
  return { graph: new DependencyGraph(nodes, settings), truncated, fieldMap, focus: key };
}

/** Every open issue in a project that has a dependency link, plus what they connect to. */
export async function loadProjectGraph(client, projectKey, { settings = {}, deadline, clock } = {}) {
  const key = assertProjectKey(projectKey);
  const fieldMap = await loadFieldMap(client);
  const raw = await client.search(`project = ${jqlString(key)} AND statusCategory != Done ORDER BY updated DESC`, { fields: fieldsFor(fieldMap), max: LIMITS.projectSeeds });
  const seeds = raw.map((r) => normalizeIssue(r, fieldMap, settings)).filter((n) => dependencyKeys(n, settings).length);
  const { nodes, truncated } = await loadNeighbourhood(client, seeds, { settings, fieldMap, depth: LIMITS.depth, deadline, clock });
  // A project with more open issues than Ripple reads is a partial picture too.
  return { graph: new DependencyGraph(nodes, settings), truncated: truncated || raw.length >= LIMITS.projectSeeds, fieldMap, projectKey: key, scanned: raw.length };
}

function normalizeVersion(v, projectKey) {
  return {
    id: String(v.id),
    name: v.name,
    description: v.description || '',
    projectKey: projectKey || null,
    projectId: v.projectId ? String(v.projectId) : null,
    released: Boolean(v.released),
    archived: Boolean(v.archived),
    releaseDate: toDay(v.releaseDate),
    startDate: toDay(v.startDate),
    overdue: Boolean(v.overdue),
  };
}

export async function loadUpcomingVersions(client, projectKey) {
  const key = assertProjectKey(projectKey);
  const versions = await client.projectVersions(key);
  return (versions || [])
    .filter((v) => !v.released && !v.archived)
    .map((v) => normalizeVersion(v, key))
    .sort((a, b) => (a.releaseDate || '9999').localeCompare(b.releaseDate || '9999'));
}

/** Are pull requests visible to Jira for this project at all? */
async function devToolConnected(client, projectKey) {
  try {
    const hits = await client.search(`project = ${jqlString(projectKey)} AND development[pullrequests].all > 0`, { fields: ['summary'], max: 1 });
    return hits.length > 0;
  } catch {
    return false;
  }
}

/** Everything the readiness check needs for one version. */
export async function loadVersionContext(client, versionId, { settings = {}, deadline, clock } = {}) {
  const id = assertId(versionId);
  const fieldMap = await loadFieldMap(client);
  const rawVersion = await client.version(id);
  let projectKey = null;
  if (rawVersion.projectId) {
    try {
      projectKey = (await client.project(String(rawVersion.projectId))).key;
    } catch {
      projectKey = null;
    }
  }
  const version = normalizeVersion(rawVersion, projectKey);
  const raw = await client.search(`fixVersion = ${id} ORDER BY rank`, { fields: fieldsFor(fieldMap), expand: 'changelog', max: LIMITS.versionIssues });
  const issues = raw.map((r) => normalizeIssue(r, fieldMap, settings));
  if (!version.projectKey && issues[0]) version.projectKey = issues[0].project?.key || null;
  const addedAt = new Map();
  for (const r of raw) addedAt.set(r.key, addedToVersionAt(r, version.name) || toDay(r.fields?.created));
  const { nodes, truncated } = await loadNeighbourhood(client, issues, { settings, fieldMap, depth: LIMITS.depth, deadline, clock });
  let openPrKeys = null;
  if (version.projectKey && (await devToolConnected(client, version.projectKey))) {
    try {
      const open = await client.search(`fixVersion = ${id} AND statusCategory = Done AND development[pullrequests].open > 0`, { fields: ['summary'], max: 200 });
      openPrKeys = new Set(open.map((r) => r.key));
    } catch {
      openPrKeys = null;
    }
  }
  return {
    version,
    graph: new DependencyGraph(nodes, settings),
    versionKeys: issues.map((n) => n.key),
    addedAt,
    openPrKeys,
    // A release bigger than Ripple reads is judged on part of its issues: say so.
    truncated: truncated || raw.length >= LIMITS.versionIssues,
  };
}

/**
 * Same-named unreleased versions across projects ("release trains").
 * Jira versions belong to one project; teams that ship together name them
 * alike. This finds them without any setup.
 */
export async function loadReleaseTrains(client, { projectLimit = 30 } = {}) {
  const projects = await client.projects(projectLimit);
  const perProject = await mapLimit(projects, 5, async (p) => {
    try {
      return (await client.projectVersions(p.key))
        .filter((v) => !v.released && !v.archived)
        .map((v) => ({ ...normalizeVersion(v, p.key), projectName: p.name, projectAvatar: p.avatarUrls?.['24x24'] || null }));
    } catch {
      return [];
    }
  });
  const byName = new Map();
  for (const v of perProject.flat()) {
    const name = v.name.trim().toLowerCase();
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(v);
  }
  return [...byName.values()]
    .map((versions) => ({ name: versions[0].name, versions: versions.sort((a, b) => a.projectKey.localeCompare(b.projectKey)) }))
    .sort((a, b) => (b.versions.length - a.versions.length) || ((a.versions[0].releaseDate || '9999').localeCompare(b.versions[0].releaseDate || '9999')));
}
