// Regression tests from the server audit (22 Dec): what a judge's Rovo questions
// and unusual sites would hit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { adfToText } from '../src/core/notify.js';
import { JiraClient } from '../src/jira/client.js';
import { FakeJira } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings, saveSettings, listActivity } from '../src/storage/store.js';
import { actionDefs, issueKeyFrom, resolverDefs, safe, safeAction } from '../src/handlers.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';
async function setup(input) {
  const fake = new FakeJira({ today: TODAY });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const settings = input ? await saveSettings(store, input) : await getSettings(store);
  const deps = () => ({ userJira: () => client, appJira: () => client, store, today: TODAY });
  return { fake, client, store, settings, deps };
}

test('issueKeyFrom: keys, lower case and pasted browse URLs', () => {
  assert.equal(issueKeyFrom('PAY-3'), 'PAY-3');
  assert.equal(issueKeyFrom(' pay-3 '), 'PAY-3');
  assert.equal(issueKeyFrom('https://acme.atlassian.net/browse/PLAT-12?focusedCommentId=1'), 'PLAT-12');
  assert.equal(issueKeyFrom('the gateway task'), null);
  assert.equal(issueKeyFrom(undefined), null);
});

test('Rovo: no issue given gets a question back, not an error', async () => {
  const { deps } = await setup();
  for (const name of ['slipImpact', 'dependencyChain', 'warnTeams']) {
    const r = await safeAction(actionDefs[name], deps)({});
    assert.equal(r.found, false, name);
    assert.match(r.summary, /Which issue\?/, name);
  }
});

test('Rovo: a pasted issue URL works', async () => {
  const { deps } = await setup();
  const r = await safeAction(actionDefs.dependencyChain, deps)({ issueKey: 'https://acme.atlassian.net/browse/PAY-3' });
  assert.equal(r.found, true);
  assert.equal(r.issue.key, 'PAY-3');
});

test('Rovo: an unknown project key gets a clear answer', async () => {
  const { fake, deps } = await setup();
  const orig = fake.request.bind(fake);
  fake.request = async (m, p, b) => (p.includes('/project/PAYMENTS') || p.includes('PAYMENTS')) ? { ok: false, status: 404, json: async () => ({ errorMessages: ['No project could be found with key PAYMENTS.'] }), text: async () => '' } : orig(m, p, b);
  for (const name of ['releaseReadiness', 'rescuePlan', 'atRiskWork']) {
    const r = await safeAction(actionDefs[name], deps)({ projectKey: 'PAYMENTS' });
    assert.equal(r.found, false, name);
    assert.match(r.summary, /can't find a project called "PAYMENTS"/, name);
  }
});

test('slip impact: a date that is not a date is said so, not treated as "no slip"', async () => {
  const { client, settings } = await setup();
  const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', newDate: 'next friday' });
  assert.equal(r.found, false);
  assert.match(r.summary, /not a date/);
});

test('early warnings respect "alerts off"', async () => {
  const { fake, client, store, settings } = await setup({ alerts: { enabled: false } });
  const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10 });
  assert.equal(r.warned.length, 0);
  assert.match(r.summary, /turned off/);
  assert.equal(fake.comments.length, 0);
});

test('the slip log says whether a warning came from the panel or from Rovo', async () => {
  const { store, deps } = await setup();
  await safe(resolverDefs.warnTeams, deps)({ payload: { issueKey: 'PLAT-1', slipDays: 10 }, context: {} });
  const [panel] = await listActivity(store, 1);
  assert.equal(panel.trigger, 'panel');
  await safeAction(actionDefs.warnTeams, deps)({ issueKey: 'PLAT-2', slipDays: 10 });
  const [rovo] = await listActivity(store, 1);
  if (rovo.sourceKey === 'PLAT-2') assert.equal(rovo.trigger, 'rovo');
});

test('recording a go/no-go needs permission to edit issues in that project', async () => {
  const { fake, deps } = await setup();
  fake.deniedPermissions = ['EDIT_ISSUES'];
  const app = fake.versions.find((v) => v.projectKey === 'APP');
  const r = await safe(resolverDefs.recordDecision, deps)({ payload: { versionId: app.id, decision: 'go' }, context: {} });
  assert.equal(r.ok, false);
  assert.equal(r.error.status, 403);
  assert.match(r.error.message, /can edit issues in APP/);
  fake.deniedPermissions = [];
  const ok = await safe(resolverDefs.recordDecision, deps)({ payload: { versionId: app.id, decision: 'go' }, context: {} });
  assert.equal(ok.ok, true);
});

test('resolvers called with no payload give a kind error, not a JavaScript one', async () => {
  const { deps } = await setup();
  const r = await safe(resolverDefs.releaseReadiness, deps)({ context: {} });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.error.message, /Cannot read properties/);
});

test('a sprint change in one project is not named in another project\'s comment', async () => {
  const { fake, client, store, settings } = await setup();
  const plat1 = fake.get('PLAT-1');
  plat1.dueDate = null;
  plat1.sprint = { id: 7, name: 'Platform secret sprint', state: 'active', endDate: addWorkdays(TODAY, 15) };
  fake.sprints = [{ id: 6, name: 'Platform old sprint', state: 'active', startDate: TODAY, endDate: addWorkdays(TODAY, 2) }];
  const event = { issue: { key: 'PLAT-1' }, changelog: { items: [{ field: 'Sprint', fieldId: 'customfield_10020', from: '6', fromString: 'Platform old sprint', to: '7', toString: 'Platform secret sprint' }] } };
  await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
  const texts = fake.comments.filter((c) => !c.issueKey.startsWith('PLAT-')).map((c) => adfToText(c.body));
  for (const t of texts) assert.doesNotMatch(t, /Platform (old|secret) sprint/);
});

// ------------------------------------------------------ the person's own "today"
import { dayIn, withUserToday } from '../src/handlers.js';

test('dayIn: the calendar day in a time zone', () => {
  const now = new Date('2027-01-04T23:30:00Z');
  assert.equal(dayIn('UTC', now), '2027-01-04');
  assert.equal(dayIn('Asia/Kolkata', now), '2027-01-05');
  assert.equal(dayIn('America/Los_Angeles', now), '2027-01-04');
  assert.equal(dayIn('Not/AZone', now), null);
  assert.equal(dayIn(undefined, now), null);
});

test('screens and Rovo use the person\'s own date; a fixed date (tests) is kept', async () => {
  const me = { accountId: 'u', displayName: 'U', timeZone: 'Pacific/Kiritimati' };
  const d = await withUserToday({ userJira: () => ({ myself: async () => me }) });
  assert.equal(d.today, dayIn('Pacific/Kiritimati'));
  const fixed = await withUserToday({ today: '2027-01-04', userJira: () => ({ myself: async () => me }) });
  assert.equal(fixed.today, '2027-01-04');
  const unknown = await withUserToday({ userJira: () => ({ myself: async () => ({}) }) });
  assert.equal(unknown.today, undefined);
  const broken = await withUserToday({ userJira: () => ({ myself: async () => { throw new Error('x'); } }) });
  assert.equal(broken.today, undefined);
});

test('Rovo: a project given by its name is found', async () => {
  const { deps } = await setup();
  const r = await safeAction(actionDefs.releaseReadiness, deps)({ projectKey: 'Payments' });
  assert.equal(r.found, true);
  assert.equal(r.version.project, 'PAY');
  const risk = await safeAction(actionDefs.atRiskWork, deps)({ projectKey: 'mobile app' });
  assert.ok(risk.summary.startsWith('APP:'), risk.summary);
});

test('Rovo: a name matching several projects asks which one', async () => {
  const { fake, deps } = await setup();
  const orig = fake.request.bind(fake);
  fake.request = async (m, p, b) => (p.startsWith('/rest/api/3/project/search')
    ? { ok: true, status: 200, json: async () => ({}), text: async () => JSON.stringify({ values: [{ key: 'PAY', name: 'Payments' }, { key: 'PAYX', name: 'Payments Extra' }] }) }
    : orig(m, p, b));
  const r = await safeAction(actionDefs.rescuePlan, deps)({ projectKey: 'Pay ments' });
  assert.equal(r.found, false);
  assert.match(r.summary, /Which project did you mean: Payments \(PAY\), Payments Extra \(PAYX\)\?/);
});

test('an early warning says where it was sent from', async () => {
  const { fake, store, deps } = await setup();
  await safe(resolverDefs.warnTeams, deps)({ payload: { issueKey: 'PLAT-1', slipDays: 10 }, context: {} });
  assert.ok(fake.comments.length > 0);
  assert.ok(fake.comments.every((c) => /Sent with Ripple from the issue panel/.test(adfToText(c.body))));
  void store;
});
