// Services beyond the alert flow: the answers behind every screen and agent action.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { JiraClient, JiraError } from '../src/jira/client.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings, saveSettings, listDecisions, listAllDecisions } from '../src/storage/store.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';

async function setup(opts = {}) {
  const fake = new FakeJira({ today: TODAY, ...opts });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const settings = await getSettings(store);
  return { fake, client, store, settings, today: TODAY };
}

/** Wrap the fake's request so selected routes answer with an error status. */
function failRoute(fake, match, status = 500) {
  const original = fake.request.bind(fake);
  fake.request = async (method, path, body) => {
    if (match(method, path)) {
      fake.requests.push({ method, path, body, failed: status });
      return { ok: false, status, json: async () => ({ errorMessages: [`boom ${status}`] }), text: async () => '' };
    }
    return original(method, path, body);
  };
}

function slipPlat1(fake, days = 10) {
  const n = fake.get('PLAT-1');
  n.dueDate = addWorkdays(n.dueDate, days);
}

// ---------------------------------------------------------------- issue view

describe('getIssueView', () => {
  test('normalizes the focus key and reports today', async () => {
    const { client, settings } = await setup();
    const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: ' pay-3 ' });
    assert.equal(view.focus, 'PAY-3');
    assert.equal(view.today, TODAY);
    assert.equal(view.truncated, false);
  });

  test('an issue with no dependencies comes back on its own', async () => {
    const { client, settings } = await setup();
    const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'APP-4' });
    assert.deepEqual(view.nodes.map((n) => n.key), ['APP-4']);
  });

  test('includes upstream and downstream but not siblings that only share a blocker', async () => {
    const { client, settings } = await setup();
    const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'PAY-1' });
    const keys = view.nodes.map((n) => n.key);
    assert.ok(keys.includes('PLAT-1'));
    assert.ok(keys.includes('APP-3'));
    assert.ok(!keys.includes('PAY-2'), 'PAY-2 shares a dependent with PAY-1 but is not connected to it');
  });

  test('passes only forecast settings to the screen', async () => {
    const { client, store } = await setup();
    const settings = await saveSettings(store, { holidays: ['2027-01-06'], alerts: { scope: 'everyone' } });
    const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'APP-4' });
    assert.deepEqual(Object.keys(view.settings).sort(), ['defaultEstimateDays', 'hierarchy', 'holidays', 'linkTypeOverrides', 'tightThresholdDays', 'workdays']);
    assert.deepEqual(view.settings.holidays, ['2027-01-06']);
  });

  test('a failing server info call leaves siteUrl empty instead of failing', async () => {
    const { fake, client, settings } = await setup();
    failRoute(fake, (m, p) => p === '/rest/api/3/serverInfo');
    const view = await svc.getIssueView({ client, settings, today: TODAY, issueKey: 'APP-4' });
    assert.equal(view.siteUrl, null);
  });

  test('a bad key is rejected before Jira is called', async () => {
    const { fake, client, settings } = await setup();
    await assert.rejects(svc.getIssueView({ client, settings, today: TODAY, issueKey: 'PAY-1" OR 1=1' }), JiraError);
    assert.equal(fake.requests.length, 0);
  });
});

describe('pickForecastSettings', () => {
  test('hierarchy is on unless switched off explicitly', () => {
    assert.equal(svc.pickForecastSettings({}).hierarchy, true);
    assert.equal(svc.pickForecastSettings({ hierarchy: undefined }).hierarchy, true);
    assert.equal(svc.pickForecastSettings({ hierarchy: false }).hierarchy, false);
  });

  test('missing holidays become an empty list', () => {
    assert.deepEqual(svc.pickForecastSettings({}).holidays, []);
  });
});

// -------------------------------------------------------- describeDependencies

describe('describeDependencies', () => {
  test('an unblocked issue says nothing blocks it and counts its dependents', async () => {
    const { client, settings } = await setup();
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'PLAT-1' });
    assert.equal(d.found, true);
    assert.equal(d.downstreamCount, 6);
    assert.match(d.summary, /Nothing blocks it\./);
    assert.match(d.summary, /6 issues downstream depend on it\./);
    assert.equal(d.issue.assignee, 'Priya Raman');
  });

  test('an issue with idle blockers names them', async () => {
    const { client, settings } = await setup();
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'PAY-3' });
    assert.deepEqual(d.blockers.map((b) => b.key).sort(), ['PAY-1', 'PAY-2', 'PLAT-3']);
    assert.match(d.summary, /none of which is pushing it/);
  });

  test('singular wording for one dependent', async () => {
    const { client, settings } = await setup();
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'APP-1' });
    assert.equal(d.downstreamCount, 2);
    const app2 = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'APP-2' });
    assert.match(app2.summary, /1 issue downstream depends on it\./);
  });

  test('a late issue explains which blocker sets its date and how to recover', async () => {
    const { fake, client, settings } = await setup();
    slipPlat1(fake);
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'APP-3' });
    assert.equal(d.issue.state, 'late');
    assert.ok(d.criticalChain.length > 0);
    assert.match(d.summary, /Its date is set by/);
    assert.ok(d.recovery);
    assert.equal(d.recovery.root, 'PLAT-1');
    assert.match(d.summary, /PLAT-1 needs to finish by/);
  });

  test('an issue the user cannot see comes back as not found', async () => {
    const { fake, client, settings } = await setup();
    fake.hidden.add('PAY-3');
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'PAY-3' });
    assert.equal(d.found, false);
    assert.match(d.summary, /can't see PAY-3/);
  });

  test('a lower-case key is accepted', async () => {
    const { client, settings } = await setup();
    const d = await svc.describeDependencies({ client, settings, today: TODAY, issueKey: 'app-4' });
    assert.equal(d.issue.key, 'APP-4');
  });
});

describe('stateWords', () => {
  test('every forecast state has plain words', () => {
    assert.equal(svc.stateWords('late'), 'late');
    assert.equal(svc.stateWords('tight'), 'on track with almost no buffer');
    assert.equal(svc.stateWords('onTrack'), 'on track');
    assert.equal(svc.stateWords('noDeadline'), 'not tied to any deadline');
    assert.equal(svc.stateWords('done'), 'done');
  });

  test('unknown states pass through', () => {
    assert.equal(svc.stateWords('mystery'), 'mystery');
  });
});

// ------------------------------------------------------------------- whatIf

describe('whatIf', () => {
  test('defaults to five working days when no shift is given', async () => {
    const { client, settings } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1' });
    assert.deepEqual(r.change, { shiftDays: 5 });
  });

  test('clamps the shift to 0..60 and rounds it', async () => {
    const { client, settings } = await setup();
    assert.deepEqual((await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 500 })).change, { shiftDays: 60 });
    assert.deepEqual((await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: -4 })).change, { shiftDays: 0 });
    assert.deepEqual((await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: '3.6' })).change, { shiftDays: 4 });
    assert.deepEqual((await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 'lots' })).change, { shiftDays: 5 });
  });

  test('a zero shift moves nothing', async () => {
    const { client, settings } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: -1 });
    assert.deepEqual(r.affected, []);
    assert.match(r.summary, /nothing downstream moves/);
  });

  test('a new date replaces the shift and is normalized', async () => {
    const { client, settings } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'plat-1', newDate: '2027-02-01T10:00:00.000Z', shiftDays: 2 });
    assert.deepEqual(r.change, { newDate: '2027-02-01' });
    assert.equal(r.issueKey, 'PLAT-1');
    assert.equal(r.affected.length, 6);
    assert.ok(r.affected.every((a) => a.nowLate));
  });

  test('affected issues carry before/after dates and owners', async () => {
    const { client, settings } = await setup();
    const r = await svc.whatIf({ client, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10 });
    const pay1 = r.affected.find((a) => a.key === 'PAY-1');
    assert.equal(pay1.assignee, 'Marco Silva');
    assert.equal(pay1.project, 'Payments');
    assert.ok(pay1.after > pay1.before);
    assert.ok(pay1.delayDays > 0);
    assert.deepEqual(r.releasesAtRisk.map((x) => x.project).sort(), ['APP', 'PAY']);
  });

  test('an invalid key throws a 400 JiraError', async () => {
    const { client, settings } = await setup();
    await assert.rejects(svc.whatIf({ client, settings, today: TODAY, issueKey: 'nope' }), (e) => e instanceof JiraError && e.status === 400);
  });
});

// -------------------------------------------------------------- project radar

describe('getProjectRadar and atRiskSummary', () => {
  test('lower-case project keys work and every project touched is listed', async () => {
    const { client, settings } = await setup();
    const r = await svc.getProjectRadar({ client, settings, today: TODAY, projectKey: 'app' });
    assert.equal(r.projectKey, 'APP');
    assert.deepEqual(r.projects.map((p) => p.key).sort(), ['APP', 'PAY', 'PLAT']);
    assert.equal(r.truncated, false);
    assert.equal(typeof r.scanned, 'number');
  });

  test('an invalid project key is rejected before Jira is called', async () => {
    const { fake, client, settings } = await setup();
    await assert.rejects(svc.getProjectRadar({ client, settings, today: TODAY, projectKey: 'APP" OR project = "X' }), JiraError);
    assert.equal(fake.requests.length, 0);
  });

  test('after a slip, the radar lists issues at risk because of other teams', async () => {
    const { fake, client, settings } = await setup();
    slipPlat1(fake);
    const r = await svc.getProjectRadar({ client, settings, today: TODAY, projectKey: 'APP' });
    assert.ok(r.counts.late > 0);
    assert.ok(r.atRisk.some((x) => x.key === 'APP-1'));
  });

  test('atRiskSummary gives slimmed lists and a readable summary', async () => {
    const { fake, client, settings } = await setup();
    slipPlat1(fake);
    const r = await svc.atRiskSummary({ client, settings, today: TODAY, projectKey: 'APP' });
    assert.match(r.summary, /^APP: \d+ late/);
    assert.match(r.summary, /At risk because of other work:/);
    assert.match(r.summary, /Root cause PLAT-1/);
    assert.deepEqual(Object.keys(r.atRisk[0]).sort(), ['causeOwner', 'dependentCount', 'dependentTeams', 'finish', 'key', 'needBy', 'projectKey', 'rootCause', 'slack', 'state', 'summary'].sort());
  });

  test('a project with nothing at risk says so only through counts', async () => {
    const { client, settings } = await setup();
    const r = await svc.atRiskSummary({ client, settings, today: TODAY, projectKey: 'PAY' });
    assert.ok(!r.summary.includes('At risk because of other work'));
    assert.deepEqual(r.atRisk, []);
    assert.equal(r.waitingOnUs.length, 3);
  });
});

// ----------------------------------------------------------------- releases

describe('getReleaseReadiness', () => {
  test('includes recent decisions for the version when a store is given', async () => {
    const { fake, client, settings, store } = await setup();
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    await svc.saveDecision({ store, client, settings, today: TODAY, versionId: pay.id, decision: 'noGo', note: 'wait' });
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: pay.id, store });
    assert.equal(r.decisions.length, 1);
    assert.equal(r.decisions[0].decision, 'noGo');
  });

  test('without a store there are no decisions and without a graph no code trail', async () => {
    const { fake, client, settings } = await setup();
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: pay.id });
    assert.deepEqual(r.decisions, []);
    assert.equal(r.codeTrail, null);
    assert.equal(r.graphAvailable, false);
  });

  test('a graph that fails every request is treated as unavailable', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: async () => { throw new Error('no graph'); }, cloudId: 'c1' });
    assert.equal(r.graphAvailable, false);
    assert.equal(r.codeTrail, null);
  });

  test('an empty graph with no dev tool connected is ignored, so done work is not flagged', async () => {
    const { fake, client, settings } = await setup({ withOpenPrs: false });
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const empty = async () => ({ data: { jiraWorkItemDevelopmentArtifacts: { edges: [], pageInfo: { hasNextPage: false } } } });
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: empty, cloudId: 'c1' });
    assert.equal(r.graphAvailable, false);
  });

  test('the code trail summarizes linked pull requests per done issue', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: fakeTeamworkGraph(fake), cloudId: 'c1' });
    assert.deepEqual(r.codeTrail['APP-5'], { pullRequests: 0, repositories: [], total: 0 });
  });

  test('the index marks which issues are in the version', async () => {
    const { fake, client, settings } = await setup();
    const pay = fake.versions.find((v) => v.projectKey === 'PAY');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: pay.id });
    assert.equal(r.index['PAY-1'].inVersion, true);
    assert.equal(r.index['PLAT-1'].inVersion, false);
    assert.equal(r.siteUrl, fake.siteUrl);
  });

  test('an unknown version is a 404 JiraError', async () => {
    const { client, settings } = await setup();
    await assert.rejects(svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: '424242' }), (e) => e instanceof JiraError && e.status === 404);
  });

  test('a non-numeric version id is rejected before Jira is called', async () => {
    const { fake, client, settings } = await setup();
    await assert.rejects(svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: '1/../../admin' }), (e) => e.status === 400);
    assert.equal(fake.requests.length, 0);
  });
});

describe('getReleases', () => {
  test('a version that fails to evaluate carries its error instead of failing the list', async () => {
    const { fake, client, settings } = await setup();
    failRoute(fake, (m, p) => p.startsWith('/rest/api/3/version/'), 403);
    const r = await svc.getReleases({ client, settings, today: TODAY, projectKey: 'PAY' });
    assert.equal(r.versions.length, 1);
    assert.match(r.versions[0].error, /boom 403/);
  });

  test('only the first few versions are evaluated', async () => {
    const { client, settings } = await setup();
    const r = await svc.getReleases({ client, settings, today: TODAY, projectKey: 'PAY', evaluate: 0 });
    assert.equal(r.versions.length, 1);
    assert.equal(r.versions[0].verdict, undefined);
  });
});

describe('readinessSummary and rescueSummary', () => {
  test('a project with no unreleased versions is not found', async () => {
    const { client, settings } = await setup();
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'PLAT' });
    assert.deepEqual(r, { found: false, summary: 'PLAT has no unreleased versions.' });
  });

  test('an unknown version name lists the upcoming ones', async () => {
    const { client, settings } = await setup();
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'PAY', versionName: 'Checkout 9' });
    assert.equal(r.found, false);
    assert.match(r.summary, /no unreleased version called "Checkout 9"\. Upcoming: Checkout 3\.0\./);
  });

  test('version names match without case or surrounding spaces', async () => {
    const { client, settings } = await setup();
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'pay', versionName: '  CHECKOUT 3.0 ' });
    assert.equal(r.found, true);
    assert.equal(r.version.project, 'PAY');
  });

  test('without a version name the next release is used and failures are listed', async () => {
    const { client, settings } = await setup();
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'PAY' });
    assert.equal(r.verdict, 'notReady');
    assert.match(r.summary, /FAIL: Done means merged/);
    assert.match(r.summary, /PAY-5/);
    assert.ok(r.checks.every((c) => c.issues.length <= 6));
  });

  test('rescue: an on-time release does not need rescuing', async () => {
    const { client, settings } = await setup();
    const r = await svc.rescueSummary({ client, settings, today: TODAY, projectKey: 'PAY' });
    assert.equal(r.needed, false);
    assert.match(r.summary, /doesn't need rescuing/);
    assert.match(r.summary, /other risks/);
  });

  test('rescue: a late release lists numbered options', async () => {
    const { fake, client, settings } = await setup();
    slipPlat1(fake);
    const r = await svc.rescueSummary({ client, settings, today: TODAY, projectKey: 'APP' });
    assert.equal(r.needed, true);
    assert.ok(r.options.length > 0);
    assert.match(r.summary, /is forecast to land .* after its release date/);
    assert.match(r.summary, /\n1\. /);
  });

  test('rescue: not-found answers pass straight through', async () => {
    const { client, settings } = await setup();
    const r = await svc.rescueSummary({ client, settings, today: TODAY, projectKey: 'PLAT' });
    assert.equal(r.found, false);
  });
});

describe('getReleaseTrains', () => {
  test('evaluates trains of same-named versions and leaves singles aside', async () => {
    const { client, settings } = await setup();
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY });
    assert.equal(r.trains.length, 1);
    assert.equal(r.trains[0].reports.length, 2);
    assert.ok(r.trains[0].reports.every((x) => x.version.projectName));
    assert.deepEqual(r.solo, []);
  });

  test('maxTrains 0 checks nothing, but still lists the train so it can be opened', async () => {
    const { client, settings } = await setup();
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY, maxTrains: 0 });
    assert.equal(r.trains.length, 1);
    assert.equal(r.trains[0].checked, false);
    assert.deepEqual(r.trains[0].versions.map((v) => v.projectKey).sort(), ['APP', 'PAY']);
  });

  test('out of time: later trains are listed unchecked instead of timing out', async () => {
    const { client, settings } = await setup();
    let t = 0;
    const clock = () => (t += 10000); // every look at the clock is ten seconds later
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY, budgetMs: 5000, clock });
    assert.equal(r.trains[0].checked, false);
    assert.ok(!r.trains[0].reports);
  });

  test('a checked train says so', async () => {
    const { client, settings } = await setup();
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY });
    assert.equal(r.trains[0].checked, true);
  });

  test('getReleases out of time lists later versions unchecked', async () => {
    const { client, settings } = await setup();
    let t = 0;
    const r = await svc.getReleases({ client, settings, today: TODAY, projectKey: 'APP', budgetMs: 5000, clock: () => (t += 10000) });
    assert.ok(r.versions.length >= 1);
    assert.ok(r.versions.every((v) => !v.verdict));
  });

  test('a version with a unique name is listed as solo', async () => {
    const { fake, client, settings } = await setup();
    fake.versions.find((v) => v.projectKey === 'APP').name = 'Mobile 7.2';
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY });
    assert.deepEqual(r.trains, []);
    assert.deepEqual(r.solo.map((v) => v.name).sort(), ['Checkout 3.0', 'Mobile 7.2']);
  });
});

describe('saveDecision', () => {
  test('stores who decided, the note and a snapshot of every check', async () => {
    const { fake, client, settings, store } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const rec = await svc.saveDecision({ store, client, settings, today: TODAY, versionId: app.id, decision: 'goWithRisks', note: 'Ship it', user: { accountId: 'u1', displayName: 'Lee' } });
    assert.equal(rec.versionId, app.id);
    assert.equal(rec.projectKey, 'APP');
    assert.equal(rec.versionName, 'Checkout 3.0');
    assert.deepEqual(rec.user, { accountId: 'u1', displayName: 'Lee' });
    assert.ok(rec.snapshot.checks.length > 0);
    assert.ok(rec.snapshot.checks.every((c) => c.id && c.status && Array.isArray(c.issues) && c.issues.length <= 20));
    assert.equal((await listAllDecisions(store)).length, 1);
    assert.equal((await listDecisions(store, app.id))[0].decision, 'goWithRisks');
  });

  test('an unknown decision is refused and nothing is stored', async () => {
    const { fake, client, settings, store } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    await assert.rejects(svc.saveDecision({ store, client, settings, today: TODAY, versionId: app.id, decision: 'yolo' }), /Decision must be/);
    assert.equal(store.data.size, 0);
  });
});

test('services re-export jqlString for query builders', () => {
  assert.equal(svc.jqlString('a"b'), '"a\\"b"');
});

describe('releases list: least change to be on time', () => {
  test('a late release says which change would put it back on time', async () => {
    const { FakeJira: F } = await import('../src/demo/fakeJira.js');
    const { JiraClient: C } = await import('../src/jira/client.js');
    const { MemoryStore: M, getSettings: gs } = await import('../src/storage/store.js');
    const fake = new F({ today: '2027-01-04' });
    fake.update('PLAT-1', { dueDate: '2027-01-22' });
    const client = new C(fake.requester());
    const r = await svc.getReleases({ client, settings: await gs(new M()), today: '2027-01-04', projectKey: 'PAY' });
    assert.deepEqual(r.versions[0].quickestFix, { kind: 'pullIn', key: 'PLAT-1', gainDays: 3, keys: null, to: null, days: null });
  });

  test('an on-time release has no fix to suggest', async () => {
    const { FakeJira: F } = await import('../src/demo/fakeJira.js');
    const { JiraClient: C } = await import('../src/jira/client.js');
    const { MemoryStore: M, getSettings: gs } = await import('../src/storage/store.js');
    const client = new C(new F({ today: '2027-01-04' }).requester());
    const r = await svc.getReleases({ client, settings: await gs(new M()), today: '2027-01-04', projectKey: 'PAY' });
    assert.equal(r.versions[0].quickestFix, null);
  });
});
