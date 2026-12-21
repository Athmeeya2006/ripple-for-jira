// The dashboard gadget's answer: one project's cross-team risk at a glance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJira } from '../src/demo/fakeJira.js';
import { JiraClient } from '../src/jira/client.js';
import { MemoryStore, getSettings } from '../src/storage/store.js';
import * as svc from '../src/services.js';
import { resolverDefs } from '../src/handlers.js';

const TODAY = '2027-01-04';
async function setup({ slip = false } = {}) {
  const fake = new FakeJira({ today: TODAY });
  if (slip) fake.update('PLAT-1', { dueDate: '2027-01-22' });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  return { fake, client, store, settings: await getSettings(store) };
}

test('gadget: before any slip, Mobile App has nothing late because of others', async () => {
  const { client, settings } = await setup();
  const g = await svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'APP' });
  assert.equal(g.projectName, 'Mobile App');
  assert.equal(g.counts.late, 0);
  assert.deepEqual(g.atRisk, []);
  assert.equal(g.nextRelease.name, 'Checkout 3.0');
  assert.ok(g.nextRelease.verdict);
});

test('gadget: after the slip, the late issues come with what holds them up', async () => {
  const { client, settings } = await setup({ slip: true });
  const g = await svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'APP' });
  assert.ok(g.counts.late >= 4);
  assert.ok(g.atRisk.length >= 4);
  for (const a of g.atRisk) {
    assert.equal(a.state, 'late');
    assert.equal(a.rootCause, 'PLAT-1');
    assert.equal(a.externalCause, 'PAY-3');
  }
  assert.equal(g.nextRelease.verdict, 'notReady');
});

test('gadget: shows at most the top few, and counts the rest', async () => {
  const { client, settings } = await setup({ slip: true });
  const g = await svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'APP', top: 2 });
  assert.equal(g.atRisk.length, 2);
  assert.ok(g.moreAtRisk >= 2);
});

test('gadget: Payments shows the work other teams are waiting on', async () => {
  const { client, settings } = await setup();
  const g = await svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'PAY' });
  assert.ok(g.waitingOnUs >= 2);
});

test('gadget: a project with no releases still answers', async () => {
  const { client, settings } = await setup();
  const g = await svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'PLAT' });
  assert.equal(g.nextRelease, null);
  assert.ok(g.waitingOnUs >= 1);
});

test('gadget: a bad project key is refused before it reaches Jira', async () => {
  const { client, settings } = await setup();
  await assert.rejects(() => svc.getGadgetSummary({ client, settings, today: TODAY, projectKey: 'app; DROP' }));
});

test('gadget resolver: no project chosen yet asks for setup', async () => {
  const { client, store } = await setup();
  const deps = { userJira: () => client, store, today: TODAY };
  assert.deepEqual(await resolverDefs.gadget({ payload: {}, context: { extension: { gadgetConfiguration: {} } } }, deps), { needsSetup: true });
});

test('gadget resolver: reads the project from the saved gadget settings', async () => {
  const { client, store } = await setup();
  const deps = { userJira: () => client, store, today: TODAY };
  const g = await resolverDefs.gadget({ payload: {}, context: { extension: { gadgetConfiguration: { projectKey: 'PAY' } } } }, deps);
  assert.equal(g.projectKey, 'PAY');
});
