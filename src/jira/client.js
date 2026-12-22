// A small Jira REST client. It does not import Forge, so tests can run it
// against an in-memory Jira. The Forge adapter (forge.js) supplies
// `request(method, path, body)`. Every path segment is validated and
// encoded here before it is joined.

export class JiraError extends Error {
  constructor(status, message, path, { friendly = false } = {}) {
    super(message);
    this.name = 'JiraError';
    this.status = status;
    this.path = path;
    // A message written by Ripple for people (not raw Jira text): show as is.
    this.friendly = friendly;
  }
}

const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;
const NUMERIC = /^\d+$/;

export function assertIssueKey(key) {
  if (typeof key !== 'string' || !ISSUE_KEY.test(key.trim().toUpperCase())) throw new JiraError(400, `"${key}" is not a Jira issue key.`);
  return key.trim().toUpperCase();
}

export function assertProjectKey(key) {
  if (typeof key !== 'string' || !PROJECT_KEY.test(key.trim().toUpperCase())) throw new JiraError(400, `"${key}" is not a Jira project key.`);
  return key.trim().toUpperCase();
}

export function assertId(id) {
  if (!NUMERIC.test(String(id))) throw new JiraError(400, `"${id}" is not a valid id.`);
  return String(id);
}

/** Quote a value for use inside JQL. */
export function jqlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export { mapLimit };

export class JiraClient {
  /** @param request async (method, path, body) => { ok, status, json(), text() } */
  constructor(request, options = {}) {
    this.request = request;
    this.maxPages = options.maxPages || 10;
    this._fields = null;
    // Rate limits: retry reads when Jira says when to (Retry-After), with
    // jittered back-off, inside a total wait budget that fits the caller's
    // time limit (UI resolvers have about 25 seconds).
    this.retries = options.retries ?? 3;
    this.retryBudgetMs = options.retryBudgetMs ?? 8000;
    this.sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random || Math.random;
  }

  retryDelay(res, attempt) {
    const header = typeof res.headers?.get === 'function' ? res.headers.get('Retry-After') : res.headers?.['retry-after'];
    const seconds = header === null || header === undefined || String(header).trim() === '' ? NaN : Number(header);
    const base = Number.isFinite(seconds) && seconds >= 0 ? Math.min(30000, seconds * 1000) : Math.min(30000, 2000 * 2 ** attempt);
    return Math.round(base * (0.7 + 0.6 * this.random()));
  }

  async call(method, path, body) {
    // Only safe calls are retried: reads, and bulk fetch (a read sent as POST).
    const idempotent = method === 'GET' || path === '/rest/api/3/issue/bulkfetch';
    let res;
    let waited = 0;
    for (let attempt = 0; ; attempt += 1) {
      res = await this.request(method, path, body);
      const busy = res.status === 429 || res.status === 503;
      if (!busy || !idempotent || attempt >= this.retries) break;
      const delay = this.retryDelay(res, attempt);
      if (waited + delay > this.retryBudgetMs) break;
      waited += delay;
      await this.sleep(delay);
    }
    if (res.status === 204) return null;
    if (!res.ok) {
      let message = `Jira returned ${res.status}`;
      try {
        const err = await res.json();
        const parts = [...(err.errorMessages || []), ...Object.values(err.errors || {})];
        if (parts.length) message = parts.join(' ');
      } catch {
        // body was not JSON
      }
      throw new JiraError(res.status, message, path);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  get(path) { return this.call('GET', path); }
  post(path, body) { return this.call('POST', path, body); }
  put(path, body) { return this.call('PUT', path, body); }

  /** JQL search with token paging (GET /rest/api/3/search/jql). */
  async search(jql, { fields = ['summary'], expand, max = 500 } = {}) {
    const issues = [];
    let nextPageToken;
    for (let page = 0; page < this.maxPages && issues.length < max; page += 1) {
      const params = new URLSearchParams({ jql, maxResults: String(Math.min(100, max - issues.length)), fields: fields.join(',') });
      if (expand) params.set('expand', expand);
      if (nextPageToken) params.set('nextPageToken', nextPageToken);
      const data = await this.get(`/rest/api/3/search/jql?${params}`);
      issues.push(...(data.issues || []));
      if (data.isLast || !data.nextPageToken) break;
      nextPageToken = data.nextPageToken;
    }
    return issues;
  }

  /** Fetch issues by key or id. Issues the user cannot see are left out, not errors. */
  async bulkFetch(keys, fields) {
    // Keys (PAY-3) or numeric ids (10042): Jira events carry ids.
    const unique = [...new Set(keys.map((k) => (NUMERIC.test(String(k)) ? assertId(k) : assertIssueKey(k))))];
    const chunks = [];
    for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
    const pages = await mapLimit(chunks, 3, (chunk) => this.post('/rest/api/3/issue/bulkfetch', { issueIdsOrKeys: chunk, fields }));
    return pages.flatMap((p) => p?.issues || []);
  }

  async fields() {
    if (!this._fields) this._fields = await this.get('/rest/api/3/field');
    return this._fields;
  }

  issue(key, fields) {
    const params = new URLSearchParams({ fields: fields.join(',') });
    return this.get(`/rest/api/3/issue/${encodeURIComponent(assertIssueKey(key))}?${params}`);
  }

  projectVersions(projectKey) {
    return this.get(`/rest/api/3/project/${encodeURIComponent(assertProjectKey(projectKey))}/versions`);
  }

  version(id) {
    return this.get(`/rest/api/3/version/${assertId(id)}`);
  }

  project(projectIdOrKey) {
    const ref = NUMERIC.test(String(projectIdOrKey)) ? String(projectIdOrKey) : assertProjectKey(projectIdOrKey);
    return this.get(`/rest/api/3/project/${encodeURIComponent(ref)}`);
  }

  async projects(max = 50) {
    const params = new URLSearchParams({ maxResults: String(max), orderBy: 'lastIssueUpdatedTime', typeKey: 'software', status: 'live' });
    const data = await this.get(`/rest/api/3/project/search?${params}`);
    return data?.values || [];
  }

  /** Projects the user can see whose name or key matches `query` (Jira's own search). */
  async findProjects(query, max = 10) {
    const params = new URLSearchParams({ query: String(query).slice(0, 100), maxResults: String(max) });
    const data = await this.get(`/rest/api/3/project/search?${params}`);
    return data?.values || [];
  }

  sprint(id) {
    return this.get(`/rest/agile/1.0/sprint/${assertId(id)}`);
  }

  status(id) {
    return this.get(`/rest/api/3/status/${encodeURIComponent(String(id))}`);
  }

  serverInfo() {
    return this.get('/rest/api/3/serverInfo');
  }

  myself() {
    return this.get('/rest/api/3/myself');
  }

  addComment(key, adfBody) {
    return this.post(`/rest/api/3/issue/${encodeURIComponent(assertIssueKey(key))}/comment`, { body: adfBody });
  }

  createIssue(fields) {
    return this.post('/rest/api/3/issue', { fields });
  }

  createVersion(body) {
    return this.post('/rest/api/3/version', body);
  }

  createLink(type, blockerKey, blockedKey) {
    // For "Blocks", inwardIssue is the issue that blocks and outwardIssue is the one blocked.
    return this.post('/rest/api/3/issueLink', { type: { name: type }, inwardIssue: { key: assertIssueKey(blockerKey) }, outwardIssue: { key: assertIssueKey(blockedKey) } });
  }

  deleteLink(id) {
    return this.call('DELETE', `/rest/api/3/issueLink/${assertId(id)}`);
  }

  linkTypes() {
    return this.get('/rest/api/3/issueLinkType');
  }

  linkType(id) {
    return this.get(`/rest/api/3/issueLinkType/${assertId(id)}`);
  }

  issueTypes(projectKey) {
    return this.get(`/rest/api/3/issue/createmeta/${encodeURIComponent(assertProjectKey(projectKey))}/issuetypes`);
  }

  transitions(key) {
    return this.get(`/rest/api/3/issue/${encodeURIComponent(assertIssueKey(key))}/transitions`);
  }

  transition(key, id) {
    return this.post(`/rest/api/3/issue/${encodeURIComponent(assertIssueKey(key))}/transitions`, { transition: { id: assertId(id) } });
  }

  /** Does the current user (or app) hold a project permission, e.g. EDIT_ISSUES? */
  async hasProjectPermission(projectKeyOrId, permission) {
    const ref = String(projectKeyOrId);
    const params = new URLSearchParams(/^\d+$/.test(ref) ? { projectId: ref, permissions: permission } : { projectKey: assertProjectKey(ref), permissions: permission });
    const data = await this.get(`/rest/api/3/mypermissions?${params}`);
    return Boolean(data?.permissions?.[permission]?.havePermission);
  }

  async isAdmin() {
    const data = await this.get('/rest/api/3/mypermissions?permissions=ADMINISTER');
    return Boolean(data?.permissions?.ADMINISTER?.havePermission);
  }

  priorities() {
    return this.get('/rest/api/3/priority');
  }
}
