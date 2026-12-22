// Handlers wired into the manifest: UI resolvers, Rovo/MCP actions and
// Jira triggers. Each one is a thin shell over services.js. The shells
// take their dependencies (Jira client, store, Teamwork Graph) from a
// `deps` object so tests can run them without Forge.

import * as svc from './services.js';
import { getSettings, listActivity, listAllDecisions, listDecisions, saveSettings } from './storage/store.js';
import { seedIssues, seedLinks, seedStatuses, seedVersions } from './demo/seed.js';
import { JiraError, assertId, mapLimit } from './jira/client.js';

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

const keyProject = (key) => (typeof key === 'string' && key.includes('-') ? key.slice(0, key.lastIndexOf('-')) : null);

/**
 * Of some project keys, the ones the current user may browse. Stored records
 * (decisions, the alert log) can name any project, so each read is filtered
 * through Jira's own permissions: a project the user can't open answers 404.
 */
export async function visibleProjects(client, keys, limit = 50) {
  const unique = [...new Set(keys.filter((k) => typeof k === 'string' && k))].slice(0, limit);
  const seen = await mapLimit(unique, 5, async (key) => {
    try {
      await client.project(key);
      return key;
    } catch {
      // Fail closed: a project Ripple can't confirm (no permission, or Jira
      // busy) is left out, and the rest of the list still shows.
      return null;
    }
  });
  return new Set(seen.filter(Boolean));
}

// Releases in the alert log read "Name (KEY)".
const releaseProject = (r) => (typeof r === 'string' ? /\(([A-Z][A-Z0-9_]*)\)\s*$/.exec(r)?.[1] : r?.projectKey) || null;

/** Keep the records a user may see, trimming per-issue lists to visible projects. */
export async function filterActivity(client, entries) {
  const projectOf = (item) => item?.projectKey || keyProject(item?.key);
  // Source projects first, so they are checked even when the list is long.
  const sources = entries.map((e) => e.sourceProject || keyProject(e.sourceKey));
  const others = entries.flatMap((e) => [...['notified', 'recovered', 'failed'].flatMap((f) => (e[f] || []).map(projectOf)), ...(e.releases || []).map(releaseProject)]);
  const ok = await visibleProjects(client, [...sources, ...others]);
  return entries
    .filter((e) => ok.has(e.sourceProject || keyProject(e.sourceKey)))
    .map((e) => {
      const out = { ...e };
      for (const f of ['notified', 'recovered', 'failed']) if (Array.isArray(e[f])) out[f] = e[f].filter((i) => ok.has(projectOf(i)));
      if (Array.isArray(e.releases)) out.releases = e.releases.filter((r) => ok.has(releaseProject(r)));
      return out;
    })
    // A warning about one issue the person can't see says nothing to them.
    .filter((e) => !['newBlocker', 'headsUp'].includes(e.kind) || (e.notified || []).length > 0);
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
      client: deps.userJira(), settings, versionId: payload?.versionId, today: deps.today,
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
    return svc.saveDecision({ store: deps.store, client, settings, versionId: payload?.versionId, decision: payload?.decision, note: payload?.note, user: { accountId: me.accountId || contextKeys(context).accountId, displayName: me.displayName }, today: deps.today });
  },
  async decisions({ payload }, deps) {
    const client = deps.userJira();
    if (payload?.versionId) {
      // Only someone who can see the release sees its decisions.
      await client.version(assertId(payload.versionId));
      return listDecisions(deps.store, payload.versionId);
    }
    const all = await listAllDecisions(deps.store);
    const ok = await visibleProjects(client, all.map((d) => d.projectKey));
    return all.filter((d) => ok.has(d.projectKey));
  },
  async activity(_req, deps) {
    return filterActivity(deps.userJira(), await listActivity(deps.store, 30));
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
    return saveSettings(deps.store, payload?.settings || {});
  },
  /** The issue panel's "Warn the teams": preview with dryRun, then post. Runs as the person. */
  async warnTeams({ payload, context }, deps) {
    const settings = await getSettings(deps.store);
    const client = deps.userJira();
    const me = await client.myself().catch(() => null);
    return svc.warnAffectedTeams({
      client, store: deps.store, settings, today: deps.today,
      issueKey: payload?.issueKey || contextKeys(context).issueKey,
      shiftDays: payload?.slipDays,
      note: typeof payload?.note === 'string' && payload.note.trim() ? payload.note.trim().slice(0, 500) : undefined,
      dryRun: Boolean(payload?.dryRun),
      trigger: 'panel',
      sender: me ? { accountId: me.accountId, displayName: me.displayName } : null,
    });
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
    if (payload?.step === 'versions') return seedVersions(client, payload.mapping, today);
    if (payload?.step === 'issues') return seedIssues(client, payload.state, today);
    if (payload?.step === 'links') return seedLinks(client, payload.state);
    if (payload?.step === 'statuses') return seedStatuses(client, payload.state);
    throw new JiraError(400, `Unknown step ${payload?.step}`, null, { friendly: true });
  },
};

/** Wrap a definition so errors come back as data the UI can show kindly. */
/** Today's date where `timeZone` is (IANA name, e.g. "Asia/Kolkata"); null if unknown. */
export function dayIn(timeZone, now = new Date()) {
  if (!timeZone) return null;
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return null;
  }
}

/**
 * "Today" for the person asking, in their Jira time zone: an issue due today
 * isn't late in the afternoon in San Francisco, even though it's already
 * tomorrow in UTC. Falls back to UTC when Jira doesn't say.
 */
export async function withUserToday(d) {
  if (d.today !== undefined || !d.userJira) return d;
  try {
    const me = await d.userJira().myself();
    return { ...d, today: dayIn(me?.timeZone) || undefined };
  } catch {
    return d;
  }
}

export function safe(fn, deps) {
  return async (req) => {
    try {
      return { ok: true, data: await fn(req, await withUserToday(deps())) };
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

/** An issue key from what a person (or Rovo) typed: "PAY-3", "pay-3" or a pasted browse URL. */
export function issueKeyFrom(value) {
  if (typeof value !== 'string') return null;
  const m = /([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(value.trim());
  return m ? m[1].toUpperCase() : null;
}

/**
 * Run a project question. People often give the project's name ("Payments")
 * rather than its key: if Jira doesn't know the key (400/404), look the name up
 * and answer for the one project it matches, or list the matches.
 */
async function forProject(client, projectKey, run) {
  try {
    return await run(projectKey);
  } catch (error) {
    if (!(error instanceof JiraError && [400, 404].includes(error.status) && !error.friendly)) throw error;
  }
  let matches = [];
  try {
    matches = await client.findProjects(projectKey);
  } catch {
    matches = [];
  }
  const exact = matches.filter((p) => p.name?.toLowerCase() === String(projectKey).trim().toLowerCase());
  const pick = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
  if (pick) return run(pick.key);
  if (matches.length) return { found: false, summary: `Which project did you mean: ${matches.slice(0, 6).map((p) => `${p.name} (${p.key})`).join(', ')}?` };
  return { found: false, summary: `I can't find a project called "${projectKey}" that you can see. Give its key (for example PAY) or its exact name.` };
}

const NEED_ISSUE = { found: false, summary: 'Which issue? Give me its key, for example PAY-3, or ask from the issue itself.' };

/** Teamwork Graph access for a Rovo action: the user's graph, and the site's cloud id. */
export function graphAccess(payload, deps) {
  const fromInstall = /site\/([0-9a-f-]+)/i.exec(String(deps.installContext || payload?.context?.installContext || ''))?.[1];
  const cloudId = payload?.context?.cloudId || payload?.cloudId || fromInstall || null;
  return { requestGraph: cloudId ? deps.userGraph?.() : null, cloudId };
}

export const actionDefs = {
  async slipImpact(payload, deps) {
    const issueKey = issueKeyFrom(actionInput(payload, 'issueKey')) || payload?.context?.jira?.issueKey;
    if (!issueKey) return NEED_ISSUE;
    const settings = await getSettings(deps.store);
    return svc.whatIf({ client: deps.userJira(), settings, issueKey, shiftDays: actionInput(payload, 'slipDays'), newDate: actionInput(payload, 'newDate'), today: deps.today, ...graphAccess(payload, deps) });
  },
  async dependencyChain(payload, deps) {
    const issueKey = issueKeyFrom(actionInput(payload, 'issueKey')) || payload?.context?.jira?.issueKey;
    if (!issueKey) return NEED_ISSUE;
    const settings = await getSettings(deps.store);
    return svc.describeDependencies({ client: deps.userJira(), settings, issueKey, today: deps.today });
  },
  async releaseReadiness(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project (for example PAY) and, if you like, which release.' };
    const client = deps.userJira();
    return forProject(client, projectKey, (key) => svc.readinessSummary({ client, settings, projectKey: key, versionName: actionInput(payload, 'versionName'), today: deps.today, ...graphAccess(payload, deps) }));
  },
  async rescuePlan(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project the release is in, for example APP.' };
    const client = deps.userJira();
    return forProject(client, projectKey, (key) => svc.rescueSummary({ client, settings, projectKey: key, versionName: actionInput(payload, 'versionName'), today: deps.today }));
  },
  async warnTeams(payload, deps) {
    const issueKey = issueKeyFrom(actionInput(payload, 'issueKey')) || payload?.context?.jira?.issueKey;
    if (!issueKey) return NEED_ISSUE;
    const settings = await getSettings(deps.store);
    const client = deps.userJira();
    const me = await client.myself().catch(() => null);
    return svc.warnAffectedTeams({
      client, store: deps.store, settings, today: deps.today,
      issueKey, trigger: 'rovo',
      shiftDays: actionInput(payload, 'slipDays'), newDate: actionInput(payload, 'newDate'), note: actionInput(payload, 'note'),
      sender: me ? { accountId: me.accountId, displayName: me.displayName } : null,
    });
  },
  async atRiskWork(payload, deps) {
    const settings = await getSettings(deps.store);
    const projectKey = actionInput(payload, 'projectKey') || payload?.context?.jira?.projectKey;
    if (!projectKey) return { found: false, summary: 'Tell me which Jira project to look at, for example PAY.' };
    const client = deps.userJira();
    return forProject(client, projectKey, (key) => svc.atRiskSummary({ client, settings, projectKey: key, today: deps.today }));
  },
};

export function safeAction(fn, deps) {
  return async (payload, context) => {
    try {
      return await fn(payload, { ...(await withUserToday(deps())), installContext: context?.installContext });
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
