// Forge adapters: the only file (with index.js) that imports Forge.
// Everything else is plain JavaScript that tests run directly.

// Named imports only: these packages are CommonJS, and this app is an ES module,
// so a default import would get the whole module object, not the API.
import { asApp, asUser, assumeTrustedRoute } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { JiraClient } from './jira/client.js';

function requester(asWho) {
  return async (method, path, body) => {
    const init = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    // Paths are built by JiraClient from validated, encoded parts.
    return asWho.requestJira(assumeTrustedRoute(path), init);
  };
}

/** Jira as the person using the app: they only ever see what they may see. */
export const userJira = () => new JiraClient(requester(asUser()));

/** Jira as the app: used by triggers, which run with no user present. */
export const appJira = () => new JiraClient(requester(asApp()));

/** Teamwork Graph, as the user (the API is not available to apps acting alone). */
export function userTeamworkGraph() {
  return async (query, variables) => {
    // The operation name is the one written in the query ("query ripple_goals(...)").
    const operationName = /query\s+(\w+)/.exec(query)?.[1] || 'ripple_query';
    const res = await asUser().requestTeamworkGraph(query, variables, operationName);
    return res.json();
  };
}

export const forgeStore = {
  get: (key) => kvs.get(key),
  set: (key, value, options) => kvs.set(key, value, options),
  delete: (key) => kvs.delete(key),
  async list(prefix, limit = 100) {
    const out = [];
    let cursor;
    do {
      let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(Math.min(100, limit - out.length));
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany();
      out.push(...page.results.map((r) => ({ key: r.key, value: r.value })));
      cursor = page.nextCursor;
    } while (cursor && out.length < limit);
    return out;
  },
};
