// Preview-only stand-in for @forge/bridge. It runs Ripple's real resolver
// code (src/handlers.js and everything under it) against the simulated
// Jira in src/demo/fakeJira.js, inside the browser. Never shipped to Forge.
//
// URL parameters:  ?surface=issue|project|global|admin|modal
//                  &issue=PAY-3  &project=APP  &theme=dark  &today=2027-01-04
//                  &slip=1 (apply the demo slip first)  &empty=1 (no links)

import { resolverDefs } from '../../../../src/handlers.js';
import { FakeJira, fakeTeamworkGraph } from '../../../../src/demo/fakeJira.js';
import { MemoryStore } from '../../../../src/storage/store.js';
import { JiraClient } from '../../../../src/jira/client.js';
import { addWorkdays } from '../../../../src/core/dates.js';
import * as svc from '../../../../src/services.js';
import { getSettings } from '../../../../src/storage/store.js';

const params = new URLSearchParams(window.location.search);
const today = params.get('today') || new Date().toISOString().slice(0, 10);
const fake = new FakeJira({ today });
const store = new MemoryStore();
const client = new JiraClient(fake.requester());
const deps = { userJira: () => client, appJira: () => client, userGraph: () => fakeTeamworkGraph(fake), store, today };

const ready = (async () => {
  if (params.get('empty')) for (const n of fake.nodes) n.links = [];
  if (params.get('slip')) {
    const key = fake.keyOfRef('plat1');
    const oldDue = fake.get(key).dueDate;
    const items = fake.update(key, { dueDate: addWorkdays(oldDue, 10) });
    await svc.handleIssueUpdated({ client, store, settings: await getSettings(store), today, event: { issue: { key }, changelog: { items } } });
  }
  if (params.get('decision')) {
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    await resolverDefs.recordDecision({ payload: { versionId: app.id, decision: 'noGo', note: 'Hold until the payment sheet crash is fixed and Payments confirms the token API date.' }, context: {} }, deps);
  }
})();

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function invoke(name, payload) {
  await ready;
  await delay(Number(params.get('latency') || 250));
  const fn = resolverDefs[name];
  if (!fn) return { ok: false, error: { status: 404, message: `No resolver ${name}` } };
  try {
    const surface = params.get('surface') || 'issue';
    const context = { accountId: 'demo-me', cloudId: 'cloud-demo', extension: { issue: { key: params.get('issue') || 'PAY-3' }, project: { key: params.get('project') || 'APP' }, type: surface, gadgetConfiguration: params.get('project') ? { projectKey: params.get('project') } : {} } };
    return { ok: true, data: await fn({ payload, context }, deps) };
  } catch (e) {
    return { ok: false, error: { status: 500, message: e.message } };
  }
}

const SURFACES = {
  issue: 'jira:issueContext',
  project: 'jira:projectPage',
  global: 'jira:globalPage',
  admin: 'jira:adminPage',
  gadget: 'jira:dashboardGadget',
  'gadget-edit': 'jira:dashboardGadget',
};

export const view = {
  async getContext() {
    const surface = params.get('surface') || 'issue';
    const modal = surface === 'modal' ? { view: 'impact', issueKey: params.get('issue') || 'PLAT-1' } : undefined;
    return {
      accountId: 'demo-me',
      cloudId: 'cloud-demo',
      siteUrl: fake.siteUrl,
      locale: 'en-US',
      timezone: 'Asia/Kolkata',
      moduleKey: `ripple-${surface}`,
      theme: { colorMode: params.get('theme') === 'dark' ? 'dark' : 'light' },
      extension: {
        type: SURFACES[surface] || 'jira:issueContext',
        issue: { key: params.get('issue') || 'PAY-3' },
        project: { key: params.get('project') || 'APP' },
        modal,
        entryPoint: surface === 'gadget-edit' ? 'edit' : undefined,
        gadgetConfiguration: params.get('project') ? { projectKey: params.get('project') } : {},
      },
    };
  },
  async submit(payload) {
    window.dispatchEvent(new CustomEvent('ripple-preview-flag', { detail: { title: 'Gadget saved', description: JSON.stringify(payload) } }));
  },
  async close() {
    window.dispatchEvent(new CustomEvent('ripple-preview-close'));
  },
  async submit() {},
};
view.theme = {
  // Jira injects the theme in production. Here we add the same token CSS.
  async enable() {
    const files = await Promise.all([
      import('@atlaskit/tokens/dist/esm/artifacts/themes/atlassian-light.js'),
      import('@atlaskit/tokens/dist/esm/artifacts/themes/atlassian-dark.js'),
      import('@atlaskit/tokens/dist/esm/artifacts/themes/atlassian-typography.js'),
      import('@atlaskit/tokens/dist/esm/artifacts/themes/atlassian-spacing.js'),
      import('@atlaskit/tokens/dist/esm/artifacts/themes/atlassian-shape.js'),
    ]);
    for (const f of files) {
      const style = document.createElement('style');
      style.textContent = f.default;
      document.head.appendChild(style);
    }
    const mode = params.get('theme') === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-color-mode', mode);
    document.documentElement.setAttribute('data-theme', 'dark:dark light:light spacing:spacing typography:typography shape:shape');
  },
};

export const router = {
  async navigate(url) {
    console.log('navigate', url);
  },
  async open(url) {
    console.log('open', url);
  },
};

export class Modal {
  constructor(options) {
    this.options = options;
  }
  async open() {
    window.dispatchEvent(new CustomEvent('ripple-preview-modal', { detail: this.options }));
  }
}

export const showFlag = (opts) => {
  window.dispatchEvent(new CustomEvent('ripple-preview-flag', { detail: opts }));
  return { close: async () => {} };
};

export const requestJira = async () => ({ ok: false, status: 501, json: async () => ({}) });

// Jira issue events: call window.rippleIssueChanged() in the console to
// pretend someone edited the issue.
const listeners = new Map();
export const events = {
  async on(name, cb) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(cb);
    return { unsubscribe: () => listeners.get(name)?.delete(cb) };
  },
  async emit(name, payload) {
    for (const cb of listeners.get(name) || []) cb(payload);
  },
};
window.rippleIssueChanged = () => events.emit('JIRA_ISSUE_CHANGED', { issueId: '1', projectId: '1', changes: [{ changeType: 'updated', atlassianId: 'demo-me' }] });

export const rovo = {
  async isEnabled() {
    return params.get('rovo') !== '0';
  },
  async open(payload) {
    window.dispatchEvent(new CustomEvent('ripple-preview-flag', { detail: { title: `Rovo: ${payload.agentName}`, description: payload.prompt } }));
  },
};
