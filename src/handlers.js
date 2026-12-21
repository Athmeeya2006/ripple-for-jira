// Handlers wired into the manifest: UI resolvers, Rovo/MCP actions and
// Jira triggers. Each one is a thin shell over services.js. The shells
// take their dependencies (Jira client, store, Teamwork Graph) from a
// `deps` object so tests can run them without Forge.

import * as svc from './services.js';
import { getSettings, listActivity, listAllDecisions, listDecisions, saveSettings } from './storage/store.js';
import { seedIssues, seedLinks, seedStatuses, seedVersions } from './demo/seed.js';
import { JiraError } from './jira/client.js';

export function friendlyError(error) {
  if (error instanceof JiraError) {
    if (error.friendly) return { status: error.status, message: error.message };
    if (error.status === 401 || error.status === 403) return { status: error.status, message: "You don't have permission to see this in Jira." };
    if (error.status === 404) return { status: 404, message: 'Jira could not find that. It may have been deleted or moved.' };
    if (error.status === 429) return { status: 429, message: 'Jira is busy right now. Try again in a minute.' };
    return { status: error.status, message: error.message };
  }
  return { status: 500, message: error?.message || 'Something went wrong.' };
}

function contextKeys(context = {}) {
  const ext = context.extension || {};
  return {
    issueKey: ext.issue?.key || null,
    projectKey: ext.project?.key || null,
    accountId: context.accountId || null,
    cloudId: context.cloudId || null,
  };
}

/** UI resolver definitions: name -> async ({ payload, context }, deps) => result */
export const resolverDefs = {
  async issueView({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const issueKey = payload?.issueKey || contextKeys(context).issueKey;
    return svc.getIssueView({ client: deps.userJira(), settings, issueKey, today: deps.today });
  },
  async projectRadar({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = payload?.projectKey || contextKeys(context).projectKey;
    return svc.getProjectRadar({ client: deps.userJira(), settings, projectKey, today: deps.today });
  },
  async releases({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = payload?.projectKey || contextKeys(context).projectKey;
    return svc.getReleases({ client: deps.userJira(), settings, projectKey, today: deps.today });
  },
  async releaseReadiness({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    return svc.getReleaseReadiness({
      client: deps.userJira(), settings, versionId: payload.versionId, today: deps.today,
      requestGraph: deps.userGraph?.(), cloudId: contextKeys(context).cloudId, store: deps.store,
    });
  },
  async trains(_req, deps) {
    const settings = await getSettings(deps.store);
    return svc.getReleaseTrains({ client: deps.userJira(), settings, today: deps.today });
  },
  async recordDecision({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const client = deps.userJira();
    const me = await client.myself();
    return svc.saveDecision({ store: deps.store, client, settings, versionId: payload.versionId, decision: payload.decision, note: payload.note, user: { accountId: me.accountId || contextKeys(context).accountId, displayName: me.displayName }, today: deps.today });
  },
  async decisions({ payload }, deps) {
    return payload?.versionId ? listDecisions(deps.store, payload.versionId) : listAllDecisions(deps.store);
  },
  async activity(_req, deps) {
    return listActivity(deps.store, 30);
  },
  async gadget({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = payload?.projectKey || context?.extension?.gadgetConfiguration?.projectKey;
    if (!projectKey) return { needsSetup: true };
    return svc.getGadgetSummary({ client: deps.userJira(), settings, projectKey, today: deps.today });
  },
  async goals({ payload, context }, deps) {
    const keys = Array.isArray(payload?.keys) ? payload.keys.slice(0, 30) : [];
    return svc.goalsForIssues({ client: deps.userJira(), requestGraph: deps.userGraph?.(), cloudId: contextKeys(context).cloudId, keys });
  },
  async whoami(_req, deps) {
    const client = deps.userJira();
    const [me, admin] = await Promise.all([client.myself(), client.isAdmin().catch(() => false)]);
    return { accountId: me.accountId, displayName: me.displayName, isAdmin: admin };
  },
  async getSettings(_req, deps) {
    return getSettings(deps.store);
  },
  async saveSettings({ payload }, deps) {
    if (!(await deps.userJira().isAdmin())) throw new JiraError(403, 'Only Jira admins can change Ripple settings.', null, { friendly: true });
    return saveSettings(deps.store, payload.settings);
  },
  async linkTypes(_req, deps) {
    const data = await deps.userJira().linkTypes();
    return data.issueLinkTypes || [];
  },
  async projects(_req, deps) {
    return (await deps.userJira().projects(50)).map((p) => ({ key: p.key, name: p.name, id: String(p.id), avatarUrl: p.avatarUrls?.['24x24'] || null }));
  },
  async seedStep({ payload }, deps) {
    const client = deps.userJira();
    if (!(await client.isAdmin())) throw new JiraError(403, 'Only Jira admins can load demo data.', null, { friendly: true });
    const today = deps.today;
    if (payload.step === 'versions') return seedVersions(client, payload.mapping, today);
    if (payload.step === 'issues') return seedIssues(client, payload.state, today);
    if (payload.step === 'links') return seedLinks(client, payload.state);
    if (payload.step === 'statuses') return seedStatuses(client, payload.state);
    throw new Error(`Unknown step ${payload.step}`);
  },
};

/** Wrap a definition so errors come back as data the UI can show kindly. */
export function safe(fn, deps) {
  return async (req) => {
    try {
      return { ok: true, data: await fn(req, deps()) };
    } catch (error) {
      console.error(`Ripple resolver failed: ${error?.message}`);
      return { ok: false, error: friendlyError(error) };
    }
  };
}

// ----------------------------------------------------------- Rovo / MCP

function actionInput(payload, name) {
  const v = payload?.[name];
  return typeof v === 'string' ? v.trim() : v;
}

/** Teamwork Graph access for a Rovo action: the user's graph, and the site's cloud id. */
export function graphAccess(payload, deps) {
  const fromInstall = /site\/([0-9a-f-]+)/i.exec(String(deps.installContext || payload?.context?.installContext || ''))?.[1];
  const cloudId = payload?.context?.cloudId || payload?.cloudId || fromInstall || null;
  return { requestGraph: cloudId ? deps.userGraph?.() : null, cloudId };
}

export const actionDefs = {
  async slipImpact(payload, deps) {
    const settings = await getSettings(deps.store);
    return svc.whatIf({ client: deps.userJira(), settings, issueKey: actionInput(payload, 'issueKey') || payload?.context?.jira?.issueKey, shiftDays: actionInput(payload, 'slipDays'), newDate: actionInput(payload, 'newDate'), today: deps.today, ...graphAccess(payload, deps) });
  },
  async dependencyChain(payload, deps) {
    const settings = await getSettings(deps.store);
    return svc.describeDependencies({ client: deps.userJira(), settings, issueKey: actionInput(payload, 'issueKey') || payload?.context?.jira?.issueKey, today: deps.today });
  },
  async releaseReadiness(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project (for example PAY) and, if you like, which release.' };
    return svc.readinessSummary({ client: deps.userJira(), settings, projectKey, versionName: actionInput(payload, 'versionName'), today: deps.today, ...graphAccess(payload, deps) });
  },
  async rescuePlan(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project the release is in, for example APP.' };
    return svc.rescueSummary({ client: deps.userJira(), settings, projectKey, versionName: actionInput(payload, 'versionName'), today: deps.today });
  },
  async atRiskWork(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project to look at, for example PAY.' };
    return svc.atRiskSummary({ client: deps.userJira(), settings, projectKey, today: deps.today });
  },
};

export function safeAction(fn, deps) {
  return async (payload, context) => {
    try {
      return await fn(payload, { ...deps(), installContext: context?.installContext });
    } catch (error) {
      const e = friendlyError(error);
      return { found: false, error: e.message, summary: `I couldn't answer that: ${e.message}` };
    }
  };
}

// --------------------------------------------------------------- triggers

export async function onIssueUpdatedDef(event, deps) {
  const settings = await getSettings(deps.store);
  const result = await svc.handleIssueUpdated({ client: deps.appJira(), store: deps.store, settings, event, today: deps.today });
  console.log(`Ripple slip check for ${event?.issue?.key}: ${JSON.stringify({ notified: result.notified?.length ?? 0, recovered: result.recovered?.length ?? 0, skipped: result.skipped })}`);
  return result;
}

export async function onLinkCreatedDef(event, deps) {
  const settings = await getSettings(deps.store);
  const result = await svc.handleLinkCreated({ client: deps.appJira(), store: deps.store, settings, event, today: deps.today });
  console.log(`Ripple new-link check: ${JSON.stringify({ notified: result.notified?.length ?? 0, skipped: result.skipped })}`);
  return result;
}

export async function dailySweepDef(deps) {
  const settings = await getSettings(deps.store);
  const result = await svc.dailySweep({ client: deps.appJira(), store: deps.store, settings, today: deps.today });
  console.log(`Ripple daily sweep: ${JSON.stringify({ checked: result.checked ?? 0, skipped: result.skipped })}`);
  return result;
}
