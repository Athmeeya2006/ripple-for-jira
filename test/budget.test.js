// Time limits: Forge stops a screen at about 25 seconds and Rovo gives up on
// an action sooner. Ripple must answer with what it has instead of timing out.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient } from '../src/jira/client.js';
import { FakeJira, fakeTeamworkGraph } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings } from '../src/storage/store.js';
import { LIMITS } from '../src/jira/loaders.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';

async function setup() {
  const fake = new FakeJira({ today: TODAY });
  const client = new JiraClient(fake.requester());
  const settings = await getSettings(new MemoryStore());
  return { fake, client, settings };
}

describe('withTimeout', () => {
  test('passes a quick answer through', async () => {
    assert.equal(await svc.withTimeout(Promise.resolve(7), 1000, null), 7);
  });
  test('gives the fallback when the work is too slow', async () => {
    const slow = new Promise((r) => setTimeout(() => r('late'), 200));
    assert.equal(await svc.withTimeout(slow, 10, 'fallback'), 'fallback');
  });
  test('gives the fallback when the work fails', async () => {
    assert.equal(await svc.withTimeout(Promise.reject(new Error('x')), 1000, 'fb'), 'fb');
  });
  test('no time left means the fallback at once', async () => {
    assert.equal(await svc.withTimeout(new Promise(() => {}), 0, 'none'), 'none');
  });
});

describe('release check within the time limit', () => {
  test('skips the Teamwork Graph when the Jira reads used up the time', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    let calls = 0;
    const graph = fakeTeamworkGraph(fake);
    const requestGraph = async (...a) => { calls += 1; return graph(...a); };
    let t = 0;
    const clock = () => (t += 30000); // each look at the clock is 30 s later
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph, cloudId: 'c', clock });
    assert.equal(calls, 0);
    assert.equal(r.graphSkipped, true);
    assert.equal(r.graphAvailable, false);
    assert.equal(r.goals, null);
    assert.ok(r.verdict);
  });

  test('a Teamwork Graph that hangs does not hang the screen', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    let t = 0;
    // The first look sets the stop; the second leaves just over the minimum.
    const clock = () => { t += t === 0 ? 1 : svc.SCREEN_HARD_STOP_MS - svc.TWG_MIN_MS - 50; return t; };
    const started = Date.now();
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: () => new Promise(() => {}), cloudId: 'c', clock });
    assert.ok(Date.now() - started < svc.TWG_MIN_MS + 2000);
    assert.equal(r.graphAvailable, false);
    assert.equal(r.graphSkipped, true, 'timed out: say it was skipped, not that the graph is unavailable');
    assert.ok(r.verdict);
  });

  test('with time to spare, goals and the code trail both arrive', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id, requestGraph: fakeTeamworkGraph(fake), cloudId: 'c' });
    assert.equal(r.graphSkipped, false);
    assert.ok(r.codeTrail);
    assert.ok(Array.isArray(r.goals));
  });

  test('the Rovo answer skips goals when it is out of time, and still answers', async () => {
    const { fake, client, settings } = await setup();
    let calls = 0;
    const graph = fakeTeamworkGraph(fake);
    const requestGraph = async (...a) => { calls += 1; return graph(...a); };
    let t = 0;
    const clock = () => (t += 20000);
    const r = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'APP', requestGraph, cloudId: 'c', clock });
    assert.equal(r.found, true);
    assert.equal(calls, 0);
    assert.equal(r.goals, null);
  });
});

describe('partial pictures say so', () => {
  test('a release with more issues than Ripple reads is marked truncated', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const original = client.search.bind(client);
    client.search = async (jql, opts) => {
      const real = await original(jql, opts);
      if (!jql.startsWith('fixVersion =') || jql.includes('statusCategory')) return real;
      // Pretend Jira had a full page: pad with copies of real issues under new keys.
      const pad = Array.from({ length: LIMITS.versionIssues - real.length }, (_, i) => ({ ...real[0], key: `APP-${900 + i}`, id: String(90000 + i) }));
      return [...real, ...pad];
    };
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id });
    assert.equal(r.truncated, true);
    const s = await svc.readinessSummary({ client, settings, today: TODAY, projectKey: 'APP' });
    assert.match(s.summary, /checked part of it/);
  });

  test('a normal release is not marked truncated', async () => {
    const { fake, client, settings } = await setup();
    const app = fake.versions.find((v) => v.projectKey === 'APP');
    const r = await svc.getReleaseReadiness({ client, settings, today: TODAY, versionId: app.id });
    assert.equal(r.truncated, false);
  });
});

describe('release trains within the time limit', () => {
  test('a train whose time runs out partway is listed unchecked, not half-judged', async () => {
    const { client, settings } = await setup();
    let n = 0;
    // Start, the per-train check and the first version are in time; later looks are not.
    const clock = () => { n += 1; return n <= 3 ? 0 : 1e9; };
    const r = await svc.getReleaseTrains({ client, settings, today: TODAY, clock });
    assert.equal(r.trains.length, 1);
    assert.equal(r.trains[0].checked, false);
    assert.equal(r.trains[0].versions.length, 2);
  });
});

