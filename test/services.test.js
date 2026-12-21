import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { JiraClient, JiraError, assertIssueKey } from '../src/jira/client.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings, saveSettings, sanitizeSettings, listActivity, listDecisions } from '../src/storage/store.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';

async function setup(opts = {}) {
  const fake = new FakeJira({ today: TODAY, ...opts });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const settings = await getSettings(store);
  return { fake, client, store, settings, today: TODAY };
}

test('client: keys are validated before they reach a URL', () => {
  assert.equal(assertIssueKey('pay-12'), 'PAY-12');
  assert.throws(() => assertIssueKey('../../admin'), JiraError);
  assert.throws(() => assertIssueKey('PAY-12?x=1'), JiraError);
});

test('issue view: loads the whole chain around an issue', async () => {
  const { fake, client, settings } = await setup();
  const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'PAY-3' });
  const keys = view.nodes.map((n) => n.key).sort();
  for (const k of ['PLAT-1', 'PLAT-2', 'PAY-1', 'PAY-2', 'PAY-3', 'APP-1', 'APP-2', 'APP-3']) assert.ok(keys.includes(k), `missing ${k}`);
  assert.ok(!keys.includes('APP-4'), 'unrelated issues are left out');
  assert.equal(view.siteUrl, fake.siteUrl);
});

test('issue view: issues the user cannot see are skipped, not fatal', async () => {
  const { fake, client, settings } = await setup();
  fake.hidden.add('PAY-1');
  const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'PAY-3' });
  assert.ok(!view.nodes.some((n) => n.key === 'PAY-1'));
  assert.ok(view.nodes.some((n) => n.key === 'PAY-2'));
});

test('agent answers: dependencies, what-if and at-risk work in plain words', async () => {
  const { client, settings } = await setup();
  const deps = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'APP-1' });
  assert.equal(deps.found, true);
  assert.match(deps.summary, /APP-1 "Save card at checkout \(iOS\)" is/);
  assert.deepEqual(deps.blockers.map((b) => b.key), ['PAY-3']);

  const wi = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10 });
  assert.match(wi.summary, /If PLAT-1 slips 10 working days/);
  assert.equal(wi.releasesAtRisk.length, 2);
  assert.ok(wi.affected.every((a) => a.key !== 'PLAT-1'));

  const missing = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'NOPE-9' });
  assert.equal(missing.found, false);

  const radar = await svc.atRiskSummary({ client, settings, today: TODAY, projectKey: 'PLAT' });
  assert.match(radar.summary, /Other teams waiting on this project/);
});

test('radar: project view lists who waits on the project', async () => {
  const { client, settings } = await setup();
  const radar = await svc.getProjectRadar({ client, settings, today: TODAY, projectKey: 'PLAT' });
  const gateway = radar.waitingOnUs.find((w) => w.key === 'PLAT-1');
  assert.ok(gateway);
  assert.equal(gateway.dependentCount, 6);
  assert.equal(radar.nodes.length, 10); // PLAT-1..3, PAY-1..3, APP-1..3, APP-7
});

test('release readiness: full report with Teamwork Graph code trail and open PRs', async () => {
  const { fake, client, settings, store } = await setup();
  const app = fake.versions.find((v) => v.projectKey === 'APP');
  const pay = fake.versions.find((v) => v.projectKey === 'PAY');
  const graphRequest = fakeTeamworkGraph(fake);
  const appReport = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: graphRequest, cloudId: 'cloud-1', store });
  assert.equal(appReport.version.projectKey, 'APP');
  assert.equal(appReport.verdict, 'notReady');
  assert.equal(appReport.graphAvailable, true);
  const trail = appReport.checks.find((c) => c.id === 'codeTrail');
  assert.equal(trail.status, 'warn'); // APP-5 is done with no linked code
  assert.deepEqual(trail.items.map((i) => i.key), ['APP-5']);
  assert.equal(appReport.checks.find((c) => c.id === 'scope').status, 'warn');
  assert.ok(appReport.index['PAY-3']);

  const payReport = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: pay.id, store });
  assert.equal(payReport.checks.find((c) => c.id === 'unmerged').status, 'fail');
  assert.deepEqual(payReport.checks.find((c) => c.id === 'unmerged').items.map((i) => i.key), ['PAY-5']);
});

test('release readiness: no dev tool means the PR check is skipped, not failed', async () => {
  const { fake, client, settings } = await setup({ withOpenPrs: false });
  const pay = fake.versions.find((v) => v.projectKey === 'PAY');
  const report = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: pay.id });
  assert.equal(report.checks.find((c) => c.id === 'unmerged').status, 'skipped');
  assert.equal(report.graphAvailable, false);
});

test('releases and trains: same-named versions across projects become one train', async () => {
  const { client, settings } = await setup();
  const list = await svc.getReleases({ client, settings, today: TODAY, projectKey: 'APP' });
  assert.equal(list.versions.length, 1);
  assert.ok(list.versions[0].verdict);
  const trains = await svc.getReleaseTrains({ client, settings, today: TODAY });
  assert.equal(trains.trains.length, 1);
  assert.equal(trains.trains[0].name, 'Checkout 3.0');
  assert.deepEqual(trains.trains[0].projects.sort(), ['APP', 'PAY']);
  assert.equal(trains.trains[0].misaligned, true);
  const summary = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'APP', versionName: 'checkout 3.0' });
  assert.equal(summary.found, true);
  assert.match(summary.summary, /FAIL: No serious bugs open/);
});

test('decisions: a go/no-go call is stored with a snapshot of the evidence', async () => {
  const { fake, client, settings, store } = await setup();
  const app = fake.versions.find((v) => v.projectKey === 'APP');
  const record = await svc.saveDecision({ store, client, settings, today: TODAY, versionId: app.id, decision: 'noGo', note: 'Wait for the crash fix.', user: { accountId: 'u1', displayName: 'Lee' } });
  assert.equal(record.snapshot.verdict, 'notReady');
  const list = await listDecisions(store, app.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].note, 'Wait for the crash fix.');
  await assert.rejects(() => svc.saveDecision({ store, client, settings, today: TODAY, versionId: app.id, decision: 'maybe' }));
});

test('slip alerts: a due date moving tells the other teams once, and only them', async () => {
  const { fake, client, settings, store } = await setup();
  const oldDue = fake.get('PLAT-1').dueDate;
  const newDue = addWorkdays(oldDue, 10);
  const items = fake.update('PLAT-1', { dueDate: newDue });
  const event = { issue: { key: 'PLAT-1' }, changelog: { items } };
  const result = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
  const keys = result.notified.map((n) => n.key).sort();
  assert.deepEqual(keys, ['APP-1', 'APP-2', 'APP-3', 'APP-7', 'PAY-1', 'PAY-3']);
  assert.equal(fake.comments.length, 6);
  const comment = fake.comments.find((c) => c.issueKey === 'APP-1');
  const text = JSON.stringify(comment.body);
  assert.match(text, /through PAY-1 → PAY-3/);
  assert.match(text, new RegExp(`due date moved from ${oldDue} to ${newDue}`));
  // Same event again: nothing new is posted.
  const again = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
  assert.equal(again.notified.length, 0);
  assert.equal(fake.comments.length, 6);
  const activity = await listActivity(store);
  assert.equal(activity.length, 1);
  assert.equal(activity[0].sourceKey, 'PLAT-1');
  assert.equal(activity[0].releases.length, 2);
});

test('slip alerts: small slips absorbed by slack stay quiet, and alerts can be switched off', async () => {
  const { fake, client, store } = await setup();
  const settings = await saveSettings(store, { alerts: { enabled: true } });
  const oldDue = fake.get('PLAT-2').dueDate; // no date: setting one is not a slip
  const items = fake.update('PLAT-2', { dueDate: addWorkdays(TODAY, 3) });
  const r1 = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: { issue: { key: 'PLAT-2' }, changelog: { items } } });
  assert.equal(oldDue, null);
  assert.equal(r1.skipped, 'no date change');
  const items2 = fake.update('PLAT-2', { dueDate: addWorkdays(TODAY, 4) }); // one day later, still inside slack
  const r2 = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: { issue: { key: 'PLAT-2' }, changelog: { items: items2 } } });
  assert.equal(r2.notified.length, 0);
  const off = await saveSettings(store, { alerts: { enabled: false } });
  const r3 = await svc.handleIssueUpdated({ client, store, settings: off, today: TODAY, event: { issue: { key: 'PLAT-1' }, changelog: { items: [] } } });
  assert.equal(r3.skipped, 'alerts off');
  assert.equal(fake.comments.length, 0);
});

test('daily sweep: a due date that quietly passed is a slip too', async () => {
  const { fake, client, settings, store } = await setup();
  // Make the gateway work overdue: due last Friday, today is Monday.
  fake.get('PLAT-1').dueDate = addWorkdays(TODAY, -1);
  fake.get('PAY-1').dueDate = TODAY; // and leave no slack downstream
  const result = await svc.dailySweep({ client, store, settings, today: TODAY });
  assert.equal(result.checked, 1);
  assert.ok(result.results[0].notified.some((n) => n.key === 'PAY-1'));
  const comment = fake.comments.find((c) => c.issueKey === 'PAY-1');
  assert.match(JSON.stringify(comment.body), /passed and it is not done/);
});

test('settings: unknown keys and silly values are cleaned', () => {
  const s = sanitizeSettings({ workdays: [1, 2, 9, 'x'], defaultEstimateDays: 999, alerts: { scope: 'nope', minDelayDays: -4 }, evil: true, linkTypeOverrides: { Relates: 'blocks', Bad: 'delete' } });
  assert.deepEqual(s.workdays, [1, 2]);
  assert.equal(s.defaultEstimateDays, 30);
  assert.equal(s.alerts.scope, 'crossTeam');
  assert.equal(s.alerts.minDelayDays, 1);
  assert.equal(s.evil, undefined);
  assert.deepEqual(s.linkTypeOverrides, { Relates: 'blocks' });
});
