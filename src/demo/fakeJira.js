// An in-memory Jira that answers the REST calls Ripple makes, built from
// the demo story. The tests use it to run the real loaders, resolvers and
// triggers end to end, and the local UI preview uses it in the browser.
// It understands only the JQL shapes Ripple itself writes.

import { addWorkdays, toDay } from '../core/dates.js';
import { DEMO_GOALS, DEMO_ISSUES, demoNodes, demoVersions } from './spec.js';

const FIELD_SPRINT = 'customfield_10020';
const FIELD_POINTS = 'customfield_10016';
const FIELD_TEAM = 'customfield_10001';

const LINK_TYPES = [
  { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
  { id: '10002', name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' },
  { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' },
];

const CATEGORY_NAMES = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

function rawLinkSide(other) {
  return { key: other.key, id: other.id, fields: { summary: other.summary, status: { name: other.status.name, statusCategory: { key: other.status.category } } } };
}

export function toRawIssue(node, all, history = []) {
  const byKey = new Map(all.map((n) => [n.key, n]));
  const issuelinks = (node.links || []).map((l, i) => {
    const other = byKey.get(l.key) || { key: l.key, id: '0', summary: '', status: { name: 'To Do', category: 'new' } };
    return { id: `${node.id}${i}`, type: { name: l.type.name, inward: l.type.inward, outward: l.type.outward }, [l.direction === 'outward' ? 'outwardIssue' : 'inwardIssue']: rawLinkSide(other) };
  });
  return {
    id: node.id,
    key: node.key,
    fields: {
      summary: node.summary,
      project: { id: node.project.id, key: node.project.key, name: node.project.name },
      issuetype: { name: node.type.name, hierarchyLevel: node.type.hierarchyLevel || 0 },
      parent: node.parentKey ? { key: node.parentKey } : undefined,
      status: { name: node.status.name, statusCategory: { key: node.status.category, name: CATEGORY_NAMES[node.status.category] } },
      priority: node.priority ? { name: node.priority.name } : null,
      assignee: node.assignee ? { accountId: node.assignee.accountId, displayName: node.assignee.displayName } : null,
      duedate: node.dueDate,
      fixVersions: node.fixVersions.map((v) => ({ id: v.id, name: v.name, released: v.released, releaseDate: v.releaseDate })),
      issuelinks,
      resolutiondate: node.resolutionDate ? `${node.resolutionDate}T10:00:00.000+0000` : null,
      updated: node.updated,
      created: node.created,
      timeoriginalestimate: node.estimateDays ? node.estimateDays * 8 * 3600 : null,
      timeestimate: null,
      [FIELD_SPRINT]: null,
      [FIELD_POINTS]: null,
      [FIELD_TEAM]: null,
    },
    changelog: { histories: history },
  };
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (body === undefined || body === null ? '' : JSON.stringify(body)),
  };
}

export class FakeJira {
  constructor({ today, withOpenPrs = true } = {}) {
    this.today = today || toDay(new Date());
    this.nodes = demoNodes({ today: this.today, addWorkdays });
    this.versions = demoVersions({ today: this.today, addWorkdays });
    this.comments = [];
    this.requests = [];
    this.openPrKeys = new Set(withOpenPrs ? DEMO_ISSUES.filter((i) => i.openPr).map((i) => this.keyOfRef(i.ref)) : []);
    this.devConnected = withOpenPrs;
    this.hidden = new Set();
    this.siteUrl = 'https://your-team.atlassian.net';
  }

  keyOfRef(ref) {
    return this.nodes.find((n) => n.ref === ref)?.key;
  }

  get(key) {
    return this.nodes.find((n) => n.key === key);
  }

  /** Change an issue the way a person would in Jira, returning the changelog items. */
  update(key, patch) {
    const node = this.get(key);
    const items = [];
    if ('dueDate' in patch && patch.dueDate !== node.dueDate) {
      items.push({ field: 'duedate', fieldId: 'duedate', from: node.dueDate, fromString: node.dueDate, to: patch.dueDate, toString: patch.dueDate });
      node.dueDate = patch.dueDate;
    }
    node.updated = `${this.today}T12:00:00.000+0000`;
    return items;
  }

  raw(node) {
    const history = [];
    const spec = DEMO_ISSUES.find((i) => i.ref === node.ref);
    if (spec?.addedLate) {
      for (const v of node.fixVersions) history.push({ created: `${addWorkdays(this.today, -2)}T09:00:00.000+0000`, items: [{ field: 'Fix Version', toString: v.name }] });
    }
    return toRawIssue(node, this.nodes, history);
  }

  visible() {
    return this.nodes.filter((n) => !this.hidden.has(n.key));
  }

  matchClause(node, clause) {
    let m;
    if ((m = clause.match(/^project = "?([A-Z0-9_]+)"?$/))) return node.project.key === m[1];
    if ((m = clause.match(/^statusCategory (!?=) (\w+)$/))) return m[1] === '=' ? node.status.category === m[2].toLowerCase() : node.status.category !== m[2].toLowerCase();
    if ((m = clause.match(/^fixVersion = (\d+)$/))) return node.fixVersions.some((v) => v.id === m[1]);
    if ((m = clause.match(/^development\[pullrequests\]\.open > 0$/))) return this.openPrKeys.has(node.key);
    if ((m = clause.match(/^development\[pullrequests\]\.all > 0$/))) return this.devConnected && this.openPrKeys.size > 0;
    if ((m = clause.match(/^parent in \(([^)]*)\)$/))) return m[1].split(',').map((x) => x.trim()).includes(node.parentKey);
    if ((m = clause.match(/^key in \(([^)]*)\)$/))) return m[1].split(',').map((s) => s.trim().replace(/"/g, '')).includes(node.key);
    if ((m = clause.match(/^duedate < (\d{4}-\d{2}-\d{2})$/))) return Boolean(node.dueDate) && node.dueDate < m[1];
    if ((m = clause.match(/^duedate >= (\d{4}-\d{2}-\d{2})$/))) return Boolean(node.dueDate) && node.dueDate >= m[1];
    if ((m = clause.match(/^issueLinkType in \((.*)\)$/))) return node.links.length > 0;
    throw new Error(`FakeJira does not understand JQL clause: ${clause}`);
  }

  search(jql) {
    const where = jql.split(/ ORDER BY /i)[0].trim();
    const clauses = where.split(/ AND /);
    return this.visible().filter((n) => clauses.every((c) => this.matchClause(n, c.trim())));
  }

  async request(method, path, body) {
    this.requests.push({ method, path, body });
    const url = new URL(path, 'https://jira.invalid');
    const p = url.pathname;
    let m;
    if (method === 'GET' && p === '/rest/api/3/field') {
      return response(200, [
        { id: 'summary', name: 'Summary', schema: { type: 'string' } },
        { id: FIELD_SPRINT, name: 'Sprint', schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } },
        { id: FIELD_POINTS, name: 'Story point estimate', schema: { custom: 'com.pyxis.greenhopper.jira:jsw-story-points' } },
        { id: FIELD_TEAM, name: 'Team', schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team' } },
      ]);
    }
    if (method === 'GET' && p === '/rest/api/3/search/jql') {
      const jql = url.searchParams.get('jql');
      const max = Number(url.searchParams.get('maxResults') || 50);
      const hits = this.search(jql).slice(0, max).map((n) => this.raw(n));
      return response(200, { issues: hits, isLast: true });
    }
    if (method === 'POST' && p === '/rest/api/3/issue/bulkfetch') {
      const wanted = new Set(body.issueIdsOrKeys);
      const issues = this.visible().filter((n) => wanted.has(n.key) || wanted.has(String(n.id))).map((n) => this.raw(n));
      const issueErrors = [...wanted].filter((k) => !issues.some((i) => i.key === k || String(i.id) === k)).map((k) => ({ issueIdOrKey: k, errorMessage: 'not found' }));
      return response(200, { issues, issueErrors });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/issue\/([A-Z0-9_]+-\d+)$/))) {
      const node = this.get(m[1]);
      return node && !this.hidden.has(node.key) ? response(200, this.raw(node)) : response(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
    }
    if (method === 'POST' && (m = p.match(/^\/rest\/api\/3\/issue\/([A-Z0-9_]+-\d+)\/comment$/))) {
      const comment = { id: String(this.comments.length + 1), issueKey: m[1], body: body.body };
      this.comments.push(comment);
      return response(201, comment);
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/version\/(\d+)$/))) {
      const v = this.versions.find((x) => x.id === m[1]);
      if (!v) return response(404, { errorMessages: ['Version not found'] });
      const project = this.nodes.find((n) => n.project.key === v.projectKey).project;
      return response(200, { ...v, projectId: Number(project.id) });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/project\/([A-Z0-9_]+)\/versions$/))) {
      // Like Jira: a project that doesn't exist (or can't be seen) is a 404, not an empty list.
      if (!this.nodes.some((n) => n.project.key === m[1])) return response(404, { errorMessages: [`No project could be found with key '${m[1]}'.`] });
      return response(200, this.versions.filter((v) => v.projectKey === m[1]).map((v) => ({ ...v })));
    }
    if (method === 'GET' && p === '/rest/api/3/project/search') {
      const q = (url.searchParams.get('query') || '').toLowerCase();
      const projects = [...new Map(this.nodes.map((n) => [n.project.key, n.project])).values()]
        .filter((pr) => !q || pr.key.toLowerCase().includes(q) || pr.name.toLowerCase().includes(q));
      return response(200, { values: projects.map((pr) => ({ id: pr.id, key: pr.key, name: pr.name })) });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/project\/([A-Z0-9_]+)$/))) {
      const project = this.nodes.map((n) => n.project).find((pr) => pr.key === m[1] || pr.id === m[1]);
      return project ? response(200, { id: project.id, key: project.key, name: project.name }) : response(404, { errorMessages: ['No project'] });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/status\/(\w+)$/))) {
      const cat = { 1: 'new', 3: 'indeterminate', 10001: 'done' }[m[1]];
      return cat ? response(200, { id: m[1], statusCategory: { key: cat } }) : response(404, { errorMessages: ['No status'] });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/agile\/1.0\/sprint\/(\d+)$/))) {
      const sp = (this.sprints || []).find((x) => String(x.id) === m[1]);
      return sp ? response(200, sp) : response(404, { errorMessages: ['No sprint'] });
    }
    if (method === 'GET' && p === '/rest/api/3/serverInfo') return response(200, { baseUrl: this.siteUrl });
    if (method === 'GET' && p === '/rest/api/3/mypermissions') {
      const wanted = (url.searchParams.get('permissions') || 'ADMINISTER').split(',');
      return response(200, { permissions: Object.fromEntries(wanted.map((k) => [k, { havePermission: !(this.deniedPermissions || []).includes(k) }])) });
    }
    if (method === 'GET' && p === '/rest/api/3/issueLinkType') return response(200, { issueLinkTypes: LINK_TYPES });
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/issueLinkType\/(\d+)$/))) {
      const t = LINK_TYPES.find((x) => x.id === m[1]);
      return t ? response(200, t) : response(404, { errorMessages: ['No issue link type with this id.'] });
    }
    if (method === 'GET' && p === '/rest/api/3/myself') return response(200, { accountId: 'demo-me', displayName: 'You' });
    return response(404, { errorMessages: [`FakeJira has no route for ${method} ${p}`] });
  }

  requester() {
    return (method, path, body) => this.request(method, path, body);
  }
}

/** A Teamwork Graph stand-in: linked development artifacts per issue. */
export function fakeTeamworkGraph(fake, { goals = true } = {}) {
  return async (query, variables) => {
    const issueId = String(variables.workItemAri).split('/').pop();
    const node = fake.nodes.find((n) => n.id === issueId);
    if (query.includes('jiraWorkItemGoals')) {
      const edges = (goals ? DEMO_GOALS : []).filter((g) => node && g.linked.includes(node.ref)).map((g) => ({
        node: { __typename: 'AtlassianGoal', id: g.id, key: g.key, name: g.name, url: `https://home.atlassian.com/o/demo/goal/${g.key}`, archived: false, dueDateEndedAt: `${addWorkdays(fake.today, g.dueIn)}T00:00:00.000Z` },
      }));
      return { data: { jiraWorkItemGoals: { edges } } };
    }
    const done = node?.status.category === 'done';
    const hasCode = done && node.ref !== 'app5';
    const edges = hasCode
      ? [
        { node: { __typename: 'ExternalPullRequest', id: `pr-${node.key}`, title: `${node.key}: ${node.summary}`, containerId: 'repo-1' } },
        { node: { __typename: 'ExternalRepository', id: 'repo-1', name: node.project.key === 'APP' ? 'mobile-app' : 'payments-service' } },
      ]
      : [];
    return { data: { jiraWorkItemDevelopmentArtifacts: { edges, pageInfo: { hasNextPage: false } } } };
  };
}
