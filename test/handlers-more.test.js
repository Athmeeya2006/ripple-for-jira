// Handler shells: resolvers, agent actions and triggers. They must turn
// every failure into a kind answer and keep admin-only screens closed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { JiraClient, JiraError } from '../src/jira/client.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { MemoryStore, saveSettings, logActivity } from '../src/storage/store.js';
import { actionDefs, resolverDefs, safe, safeAction, friendlyError, onIssueUpdatedDef, onLinkCreatedDef, dailySweepDef } from '../src/handlers.js';

const TODAY = '2027-01-04';

function makeDeps({ admin = true, fail } = {}) {
  const fake = new FakeJira({ today: TODAY });
  const original = fake.request.bind(fake);
  fake.request = async (method, path, body) => {
    const p = new URL(path, 'https://x.invalid').pathname;
    if (fail) {
      const status = fail(method, p);
      if (status) return { ok: false, status, json: async () => ({ errorMessages: [`Jira says ${status}`] }), text: async () => '' };
    }
    if (p === '/rest/api/3/mypermissions') {
      const wanted = (new URL(path, 'https://x.invalid').searchParams.get('permissions') || 'ADMINISTER').split(',');
      return { ok: true, status: 200, json: async () => ({}), text: async () => JSON.stringify({ permissions: Object.fromEntries(wanted.map((k) => [k, { havePermission: k === 'ADMINISTER' ? admin : true }])) }) };
    }
    return original(method, path, body);
  };
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const d = { userJira: () => client, appJira: () => client, userGraph: () => fakeTeamworkGraph(fake), store, today: TODAY };
  return { fake, client, store, d };
}

const call = (d, name, payload = {}, context = {}) => safe(resolverDefs[name], () => d)({ payload, context });
const act = (d, name, payload) => safeAction(actionDefs[name], () => d)(payload);

// ------------------------------------------------------------ friendlyError

describe('friendlyError', () => {
  test('401 and 403 become a permission message', () => {
    for (const status of [401, 403]) {
      assert.deepEqual(friendlyError(new JiraError(status, 'raw')), { status, message: "You don't have permission to see this in Jira." });
    }
  });

  test('404 says it may have been deleted or moved', () => {
    assert.deepEqual(friendlyError(new JiraError(404, 'raw')), { status: 404, message: 'Jira could not find that. It may have been deleted or moved.' });
  });

  test('429 asks to try again', () => {
    assert.equal(friendlyError(new JiraError(429, 'raw')).message, 'Jira is busy right now. Try again in a minute.');
  });

  test('other Jira errors keep their status and message', () => {
    assert.deepEqual(friendlyError(new JiraError(400, '"x" is not a Jira issue key.')), { status: 400, message: '"x" is not a Jira issue key.' });
    assert.deepEqual(friendlyError(new JiraError(502, 'Bad gateway')), { status: 502, message: 'Bad gateway' });
  });

  test('plain errors are a 500 with their message', () => {
    assert.deepEqual(friendlyError(new Error('kaput')), { status: 500, message: 'kaput' });
  });

  test('anything else gets a generic message', () => {
    assert.deepEqual(friendlyError(undefined), { status: 500, message: 'Something went wrong.' });
    assert.deepEqual(friendlyError('a string'), { status: 500, message: 'Something went wrong.' });
    assert.deepEqual(friendlyError({}), { status: 500, message: 'Something went wrong.' });
  });

  test('an admin-only refusal keeps its explanation', () => {
    const e = friendlyError(new JiraError(403, 'Only Jira admins can change Ripple settings.', null, { friendly: true }));
    assert.equal(e.status, 403);
    assert.match(e.message, /admins/);
  });

  test('a raw Jira 403 still reads as a permission problem, not Jira\'s own text', () => {
    const e = friendlyError(new JiraError(403, 'Forbidden (XSRF check failed)'));
    assert.equal(e.message, "You don't have permission to see this in Jira.");
  });
});

// ------------------------------------------------------------------ safe()

describe('safe resolver wrapper', () => {
  test('success is wrapped as ok/data', async () => {
    const r = await safe(async () => 42, () => ({}))({});
    assert.deepEqual(r, { ok: true, data: 42 });
  });

  test('a throwing definition never throws out of the wrapper', async () => {
    const r = await safe(async () => { throw new JiraError(404, 'x'); }, () => ({}))({});
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 404);
  });

  test('a failure while building deps is caught too', async () => {
    const r = await safe(async () => 1, () => { throw new Error('no forge'); })({});
    assert.deepEqual(r, { ok: false, error: { status: 500, message: 'no forge' } });
  });

  test('a synchronous throw in the definition is caught', async () => {
    const r = await safe(() => { throw new Error('sync'); }, () => ({}))({});
    assert.equal(r.ok, false);
    assert.equal(r.error.message, 'sync');
  });
});

describe('safeAction wrapper', () => {
  test('passes the result through on success', async () => {
    assert.deepEqual(await safeAction(async () => ({ found: true }), () => ({}))({}), { found: true });
  });

  test('a failure becomes a found:false answer with a sentence', async () => {
    const r = await safeAction(async () => { throw new JiraError(429, 'x'); }, () => ({}))({});
    assert.deepEqual(r, { found: false, error: 'Jira is busy right now. Try again in a minute.', summary: "I couldn't answer that: Jira is busy right now. Try again in a minute." });
  });
});

// --------------------------------------------------------------- resolvers

describe('resolvers: inputs and context', () => {
  test('issueView prefers the payload key over the page context', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'issueView', { issueKey: 'APP-4' }, { extension: { issue: { key: 'PAY-3' } } });
    assert.equal(r.data.focus, 'APP-4');
  });

  test('issueView with no key anywhere is a kind 400', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'issueView', {}, {});
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 400);
    assert.match(r.error.message, /not a Jira issue key/);
  });

  test('issueView with an injection attempt never reaches Jira', async () => {
    const { fake, d } = makeDeps();
    const r = await call(d, 'issueView', { issueKey: 'PAY-1/../../rest/api/3/myself' });
    assert.equal(r.ok, false);
    assert.equal(fake.requests.length, 0);
  });

  test('projectRadar falls back to the project in context', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'projectRadar', {}, { extension: { project: { key: 'PAY' } } });
    assert.equal(r.data.projectKey, 'PAY');
  });

  test('projectRadar with a bad project key is a kind 400', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'projectRadar', { projectKey: 'pay; drop' });
    assert.equal(r.error.status, 400);
    assert.match(r.error.message, /not a Jira project key/);
  });

  test('releaseReadiness passes the cloud id to the graph', async () => {
    const { fake, d } = makeDeps();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const seen = [];
    d.userGraph = () => async (q, vars) => { seen.push(vars.workItemAri); return fakeTeamworkGraph(fake)(q, vars); };
    const r = await call(d, 'releaseReadiness', { versionId: app.id }, { cloudId: 'cloud-xyz' });
    assert.equal(r.ok, true);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((ari) => ari.startsWith('ari:cloud:jira:cloud-xyz:issue/')));
  });

  test('releaseReadiness without a graph still answers', async () => {
    const { fake, d } = makeDeps();
    delete d.userGraph;
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await call(d, 'releaseReadiness', { versionId: app.id }, {});
    assert.equal(r.ok, true);
    assert.equal(r.data.graphAvailable, false);
  });

  test('releaseReadiness with no payload is a kind error, not a crash', async () => {
    const { d } = makeDeps();
    const r = await safe(resolverDefs.releaseReadiness, () => d)({ context: {} });
    assert.equal(r.ok, false);
  });

  test('recordDecision stores the Jira user who made the call', async () => {
    const { fake, d } = makeDeps();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await call(d, 'recordDecision', { versionId: app.id, decision: 'noGo', note: 'not yet' }, { accountId: 'ctx-user' });
    assert.deepEqual(r.data.user, { accountId: 'demo-me', displayName: 'You' });
  });

  test('recordDecision with a bad decision is a kind error', async () => {
    const { fake, d } = makeDeps();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await call(d, 'recordDecision', { versionId: app.id, decision: 'perhaps' });
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Decision must be/);
  });

  test('decisions lists one version or every version', async () => {
    const { fake, d } = makeDeps();
    const [pay, app] = ['PAY', 'APP'].map((k) => fake.versions.find((v) => v.projectKey === k));
    await call(d, 'recordDecision', { versionId: pay.id, decision: 'go' });
    await call(d, 'recordDecision', { versionId: app.id, decision: 'noGo' });
    assert.equal((await call(d, 'decisions', { versionId: pay.id })).data.length, 1);
    assert.equal((await call(d, 'decisions', {})).data.length, 2);
    assert.equal((await safe(resolverDefs.decisions, () => d)({ context: {} })).data.length, 2);
  });

  test('activity returns at most 30 entries, newest first', async () => {
    const { store, d } = makeDeps();
    for (let i = 0; i < 35; i += 1) await logActivity(store, { n: i, sourceKey: 'PAY-1', sourceProject: 'PAY' }, 1_000_000 + i);
    const r = await call(d, 'activity');
    assert.equal(r.data.length, 30);
    assert.equal(r.data[0].n, 34);
  });

  test('decisions leave out projects the user cannot browse', async () => {
    const hide = (method, p) => (p === '/rest/api/3/project/APP' || /^\/rest\/api\/3\/version\//.test(p) && hidden.has(p) ? 404 : 0);
    const hidden = new Set();
    const { fake, d } = makeDeps({ fail: (m, p) => hide(m, p) });
    const [pay, app] = ['PAY', 'APP'].map((k) => fake.versions.find((v) => v.projectKey === k));
    await call(d, 'recordDecision', { versionId: pay.id, decision: 'go' });
    await call(d, 'recordDecision', { versionId: app.id, decision: 'noGo' }).catch(() => null);
    const { store } = d;
    // A decision written while the user still could see APP:
    const { recordDecision } = await import('../src/storage/store.js');
    await recordDecision(store, { versionId: app.id, versionName: app.name, projectKey: 'APP', decision: 'noGo', note: 'secret plan' });
    const all = (await call(d, 'decisions', {})).data;
    assert.ok(all.length >= 1);
    assert.ok(all.every((x) => x.projectKey !== 'APP'));
    hidden.add(`/rest/api/3/version/${app.id}`);
    const one = await call(d, 'decisions', { versionId: app.id });
    assert.equal(one.ok, false);
    assert.equal(one.error.status, 404);
  });

  test('decisions for one version reject a bad id', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'decisions', { versionId: '1 OR 1=1' });
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 400);
  });

  test('activity hides entries and issues from projects the user cannot browse', async () => {
    const { store, d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/project/APP' ? 403 : 0) });
    await logActivity(store, { kind: 'slip', sourceKey: 'APP-1', sourceProject: 'APP', sourceSummary: 'secret' }, 1_000_000);
    await logActivity(store, {
      kind: 'slip', sourceKey: 'PAY-1', sourceProject: 'PAY',
      notified: [{ key: 'PAY-3', projectKey: 'PAY' }, { key: 'APP-7', projectKey: 'APP' }],
      failed: [{ key: 'APP-2', status: 403 }], recovered: [],
      releases: ['Cards 3.0 (PAY)', 'Saved cards (APP)'],
    }, 1_000_001);
    const r = await call(d, 'activity');
    assert.equal(r.ok, true);
    assert.equal(r.data.length, 1);
    assert.deepEqual(r.data[0].notified.map((n) => n.key), ['PAY-3']);
    assert.deepEqual(r.data[0].failed, []);
    assert.deepEqual(r.data[0].releases, ['Cards 3.0 (PAY)']);
  });

  test('activity fails closed when Jira is busy: that project is hidden, the rest still shows', async () => {
    const { store, d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/project/PAY' ? 429 : 0) });
    await logActivity(store, { kind: 'slip', sourceKey: 'PAY-1', sourceProject: 'PAY' }, 1_000_000);
    await logActivity(store, { kind: 'slip', sourceKey: 'APP-1', sourceProject: 'APP' }, 1_000_001);
    const r = await call(d, 'activity');
    assert.equal(r.ok, true);
    assert.deepEqual(r.data.map((e) => e.sourceKey), ['APP-1']);
  });

  test('a blocker or early warning whose only issue is hidden is left out', async () => {
    const { store, d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/project/APP' ? 404 : 0) });
    await logActivity(store, { kind: 'newBlocker', sourceKey: 'PAY-1', sourceProject: 'PAY', notified: [{ key: 'APP-2', projectKey: 'APP' }] }, 1_000_000);
    await logActivity(store, { kind: 'headsUp', sourceKey: 'PAY-2', sourceProject: 'PAY', notified: [{ key: 'APP-3', projectKey: 'APP' }] }, 1_000_001);
    await logActivity(store, { kind: 'slip', sourceKey: 'PAY-3', sourceProject: 'PAY', notified: [{ key: 'APP-4', projectKey: 'APP' }] }, 1_000_002);
    const r = await call(d, 'activity');
    assert.deepEqual(r.data.map((e) => e.sourceKey), ['PAY-3']);
  });

  test('source projects are checked first, so a long log keeps its own entries', async () => {
    const { handlers } = { handlers: await import('../src/handlers.js') };
    const asked = [];
    const client = { project: async (k) => { asked.push(k); return { key: k }; } };
    const entries = Array.from({ length: 30 }, (_, i) => ({ kind: 'slip', sourceKey: `S${i}-1`, sourceProject: `S${i}`, notified: [{ key: `N${i}-1`, projectKey: `N${i}` }, { key: `M${i}-1`, projectKey: `M${i}` }] }));
    const out = await handlers.filterActivity(client, entries);
    assert.equal(out.length, 30);
    assert.deepEqual(asked.slice(0, 30).sort(), entries.map((e) => e.sourceProject).sort());
  });

  test('whoami reports admin rights, and a failing permission check means not admin', async () => {
    const { d } = makeDeps({ admin: false });
    assert.deepEqual((await call(d, 'whoami')).data, { accountId: 'demo-me', displayName: 'You', isAdmin: false });
    const failing = makeDeps({ fail: (m, p) => (p === '/rest/api/3/mypermissions' ? 500 : 0) });
    assert.equal((await call(failing.d, 'whoami')).data.isAdmin, false);
  });

  test('getSettings returns defaults on a fresh install', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'getSettings');
    assert.equal(r.data.alerts.enabled, true);
    assert.deepEqual(r.data.workdays, [1, 2, 3, 4, 5]);
  });

  test('projects are mapped to key, name, string id and avatar', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'projects');
    assert.deepEqual(r.data.find((p) => p.key === 'PAY'), { key: 'PAY', name: 'Payments', id: '30001', avatarUrl: null });
  });

  test('linkTypes copes with an empty answer', async () => {
    const { d } = makeDeps({ fail: () => 0 });
    d.userJira = () => ({ linkTypes: async () => ({}) });
    assert.deepEqual((await call(d, 'linkTypes')).data, []);
  });
});

describe('resolvers: Jira errors become kind messages', () => {
  test('a 403 from Jira is a permission message', async () => {
    const { d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/issue/bulkfetch' ? 403 : 0) });
    const r = await call(d, 'issueView', { issueKey: 'PAY-3' });
    assert.deepEqual(r, { ok: false, error: { status: 403, message: "You don't have permission to see this in Jira." } });
  });

  test('a 401 is a permission message too', async () => {
    const { d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/project/search' ? 401 : 0) });
    const r = await call(d, 'projects');
    assert.equal(r.error.status, 401);
  });

  test('a 404 says it may have moved', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'releaseReadiness', { versionId: '999999' });
    assert.equal(r.error.status, 404);
    assert.match(r.error.message, /deleted or moved/);
  });

  test('a 429 asks to try again', async () => {
    const { d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/search/jql' ? 429 : 0) });
    const r = await call(d, 'projectRadar', { projectKey: 'PAY' });
    assert.equal(r.error.status, 429);
  });

  test('a 500 keeps the message Jira sent', async () => {
    const { d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/issueLinkType' ? 500 : 0) });
    const r = await call(d, 'linkTypes');
    assert.deepEqual(r.error, { status: 500, message: 'Jira says 500' });
  });
});

describe('resolvers: admin-only actions', () => {
  test('saveSettings is refused for non-admins and nothing is stored', async () => {
    const { store, d } = makeDeps({ admin: false });
    const r = await call(d, 'saveSettings', { settings: { tightThresholdDays: 5 } });
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 403);
    assert.match(r.error.message, /Only Jira admins/);
    assert.equal(store.data.size, 0);
  });

  test('saveSettings for admins stores cleaned settings', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'saveSettings', { settings: { tightThresholdDays: 50, junk: 1 } });
    assert.equal(r.data.tightThresholdDays, 10);
    assert.equal(r.data.junk, undefined);
  });

  test('saveSettings is refused when the permission check itself fails', async () => {
    const { store, d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/mypermissions' ? 500 : 0) });
    const r = await call(d, 'saveSettings', { settings: { tightThresholdDays: 5 } });
    assert.equal(r.ok, false);
    assert.equal(store.data.size, 0);
  });

  test('seedStep is refused for non-admins before anything is written', async () => {
    const { fake, d } = makeDeps({ admin: false });
    const r = await call(d, 'seedStep', { step: 'versions', mapping: {} });
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 403);
    assert.ok(fake.requests.every((x) => x.method === 'GET'));
  });

  test('seedStep with an unknown step is a kind error', async () => {
    const { d } = makeDeps();
    const r = await call(d, 'seedStep', { step: 'everything' });
    assert.deepEqual(r, { ok: false, error: { status: 400, message: 'Unknown step everything' } });
  });
});

// ------------------------------------------------------------ Rovo actions

describe('Rovo actions', () => {
  test('slipImpact reads the issue from payload.context.jira and trims input', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'slipImpact', { context: { jira: { issueKey: 'PLAT-1' } }, slipDays: ' 10 ' });
    assert.equal(r.issueKey, 'PLAT-1');
    assert.deepEqual(r.change, { shiftDays: 10 });
  });

  test('an explicit issue key wins over the context', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'dependencyChain', { issueKey: '  app-4 ', context: { jira: { issueKey: 'PLAT-1' } } });
    assert.equal(r.issue.key, 'APP-4');
  });

  test('slipImpact accepts a new date instead of a slip', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'slipImpact', { issueKey: 'PLAT-1', newDate: '2027-02-01' });
    assert.deepEqual(r.change, { newDate: '2027-02-01' });
  });

  test('dependencyChain with no key at all is a kind answer', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'dependencyChain', {});
    assert.equal(r.found, false);
    assert.match(r.summary, /Which issue\?/);
  });

  test('releaseReadiness and rescuePlan use the project in context', async () => {
    const { d } = makeDeps();
    const ready = await act(d, 'releaseReadiness', { context: { jira: { projectKey: 'PAY' } } });
    assert.equal(ready.version.project, 'PAY');
    const rescue = await act(d, 'rescuePlan', { context: { jira: { projectKey: 'APP' } } });
    assert.equal(rescue.found, true);
    assert.equal(rescue.needed, false);
  });

  test('release actions ask for a project when none is known', async () => {
    const { d } = makeDeps();
    for (const name of ['releaseReadiness', 'rescuePlan', 'atRiskWork']) {
      const r = await act(d, name, { context: {} });
      assert.equal(r.found, false);
      assert.match(r.summary, /which Jira project/);
    }
  });

  test('a blank project key counts as missing', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'atRiskWork', { projectKey: '   ' });
    assert.equal(r.found, false);
    assert.match(r.summary, /which Jira project/);
  });

  test('releaseReadiness picks a named version', async () => {
    const { d } = makeDeps();
    const r = await act(d, 'releaseReadiness', { projectKey: 'APP', versionName: 'Nope 1.0' });
    assert.equal(r.found, false);
    assert.match(r.summary, /Upcoming: Checkout 3\.0/);
  });

  test('a null payload does not crash any action', async () => {
    const { d } = makeDeps();
    for (const name of Object.keys(actionDefs)) {
      const r = await act(d, name, null);
      assert.equal(r.found, false, name);
    }
  });

  test('a permission error from Jira becomes a sentence', async () => {
    const { d } = makeDeps({ fail: (m, p) => (p === '/rest/api/3/issue/bulkfetch' ? 403 : 0) });
    const r = await act(d, 'slipImpact', { issueKey: 'PLAT-1' });
    assert.equal(r.found, false);
    assert.equal(r.summary, "I couldn't answer that: You don't have permission to see this in Jira.");
  });
});

// ---------------------------------------------------------------- triggers

describe('triggers', () => {
  test('onIssueUpdatedDef reads settings from the store', async () => {
    const { fake, store, d } = makeDeps();
    await saveSettings(store, { alerts: { enabled: false } });
    const items = fake.update('PLAT-1', { dueDate: addWorkdays(fake.get('PLAT-1').dueDate, 10) });
    const r = await onIssueUpdatedDef({ issue: { key: 'PLAT-1' }, changelog: { items } }, d);
    assert.deepEqual(r, { skipped: 'alerts off' });
    assert.equal(fake.comments.length, 0);
  });

  test('onIssueUpdatedDef uses the app client, not the user client', async () => {
    const { fake, d } = makeDeps();
    d.userJira = () => { throw new Error('user client must not be used by triggers'); };
    const items = fake.update('PLAT-1', { dueDate: addWorkdays(fake.get('PLAT-1').dueDate, 10) });
    const r = await onIssueUpdatedDef({ issue: { key: 'PLAT-1' }, changelog: { items } }, d);
    assert.equal(r.notified.length, 6);
  });

  test('onLinkCreatedDef ignores links that are not dependencies', async () => {
    const { d } = makeDeps();
    const r = await onLinkCreatedDef({ issueLink: { id: '1', sourceIssueId: '20000', destinationIssueId: '20003', issueLinkType: { name: 'Relates', outwardName: 'relates to', inwardName: 'relates to' } } }, d);
    assert.deepEqual(r, { skipped: 'not a dependency link' });
  });

  test('dailySweepDef runs the sweep with stored settings', async () => {
    const { fake, d } = makeDeps();
    fake.get('PLAT-1').dueDate = addWorkdays(TODAY, -1);
    const r = await dailySweepDef(d);
    assert.equal(r.checked, 1);
  });

  test('dailySweepDef respects a switched-off sweep', async () => {
    const { store, d } = makeDeps();
    await saveSettings(store, { alerts: { dailySweep: false } });
    assert.deepEqual(await dailySweepDef(d), { skipped: 'sweep off' });
  });
});
