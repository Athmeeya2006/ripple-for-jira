import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient } from '../src/jira/client.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { MemoryStore } from '../src/storage/store.js';
import { actionDefs, resolverDefs, safe, safeAction, onIssueUpdatedDef } from '../src/handlers.js';
import { addWorkdays } from '../src/core/dates.js';

const TODAY = '2027-01-04';
function deps() {
  const fake = new FakeJira({ today: TODAY });
  const client = new JiraClient(fake.requester());
  return { fake, d: { userJira: () => client, appJira: () => client, userGraph: () => fakeTeamworkGraph(fake), store: new MemoryStore(), today: TODAY } };
}

test('resolvers: every screen loads through the same shells Forge uses', async () => {
  const { fake, d } = deps();
  const ctx = { extension: { issue: { key: 'PAY-3' }, project: { key: 'APP' } }, cloudId: 'c1', accountId: 'me' };
  const wrap = (name, payload = {}) => safe(resolverDefs[name], () => d)({ payload, context: ctx });
  const issue = await wrap('issueView');
  assert.equal(issue.ok, true);
  assert.equal(issue.data.focus, 'PAY-3');
  assert.equal((await wrap('projectRadar')).data.projectKey, 'APP');
  assert.equal((await wrap('releases')).data.versions.length, 1);
  const app = fake.versions.find((v) => v.projectKey === 'APP');
  const rr = await wrap('releaseReadiness', { versionId: app.id });
  assert.equal(rr.data.graphAvailable, true);
  assert.equal((await wrap('trains')).data.trains.length, 1);
  assert.equal((await wrap('recordDecision', { versionId: app.id, decision: 'go', note: 'ok' })).ok, true);
  assert.equal((await wrap('decisions')).data.length, 1);
  assert.equal((await wrap('whoami')).data.isAdmin, true);
  const saved = await wrap('saveSettings', { settings: { tightThresholdDays: 3 } });
  assert.equal(saved.data.tightThresholdDays, 3);
  assert.equal((await wrap('getSettings')).data.tightThresholdDays, 3);
  assert.equal((await wrap('linkTypes')).data.length, 4);
  assert.equal((await wrap('projects')).data.length, 3);
});

test('resolvers: errors come back as kind messages, not crashes', async () => {
  const { d } = deps();
  const bad = await safe(resolverDefs.issueView, () => d)({ payload: { issueKey: '../etc' }, context: {} });
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /not a Jira issue key/);
  const missing = await safe(resolverDefs.releaseReadiness, () => d)({ payload: { versionId: '999' }, context: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.status, 404);
});

test('rovo actions: answers use the page context when no key is given', async () => {
  const { d } = deps();
  const impact = await safeAction(actionDefs.slipImpact, () => d)({ context: { jira: { issueKey: 'PLAT-1' } }, slipDays: 10 });
  assert.equal(impact.found, true);
  assert.equal(impact.releasesAtRisk.length, 2);
  const chain = await safeAction(actionDefs.dependencyChain, () => d)({ issueKey: 'app-3' });
  assert.match(chain.summary, /APP-3/);
  const ready = await safeAction(actionDefs.releaseReadiness, () => d)({ projectKey: 'PAY' });
  assert.equal(ready.verdict, 'notReady');
  const risk = await safeAction(actionDefs.atRiskWork, () => d)({ context: { jira: { projectKey: 'APP' } } });
  assert.ok(risk.summary.startsWith('APP:'));
  const noProject = await safeAction(actionDefs.atRiskWork, () => d)({});
  assert.equal(noProject.found, false);
  const broken = await safeAction(actionDefs.dependencyChain, () => d)({ issueKey: 'not a key' });
  assert.equal(broken.found, false);
  assert.match(broken.summary, /couldn't answer/);
});

test('trigger: an issue update event posts slip comments as the app', async () => {
  const { fake, d } = deps();
  const items = fake.update('PLAT-1', { dueDate: addWorkdays(fake.get('PLAT-1').dueDate, 10) });
  const result = await onIssueUpdatedDef({ issue: { key: 'PLAT-1' }, changelog: { items } }, d);
  assert.equal(result.notified.length, 6);
});
