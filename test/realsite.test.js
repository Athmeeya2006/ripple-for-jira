// Behaviour that only shows on a real Jira site: the exact shape of Forge's
// events, Jira's habit of leaving sprint names out of the changelog, and
// rate limits. Each case follows Atlassian's documented contract.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { adfToText, describeChange } from '../src/core/notify.js';
import { JiraClient, JiraError } from '../src/jira/client.js';
import { FakeJira } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings } from '../src/storage/store.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };

async function setup() {
  const fake = new FakeJira({ today: TODAY });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  return { fake, client, store, settings: await getSettings(store) };
}

function link(fake, blockerKey, blockedKey) {
  fake.get(blockerKey).links.push({ type: BLOCKS, direction: 'outward', key: blockedKey });
  fake.get(blockedKey).links.push({ type: BLOCKS, direction: 'inward', key: blockerKey });
}

// The event exactly as Forge's Jira events reference lists it: fields at the top level.
const forgeLinkEvent = (fake, source, destination, issueLinkType = { id: '10000', name: 'Blocks' }) => ({
  eventType: 'avi:jira:created:issuelink',
  id: '20001',
  sourceIssueId: fake.get(source).id,
  destinationIssueId: fake.get(destination).id,
  sourceProjectId: '10001',
  destinationProjectId: '10002',
  issueLinkType,
  atlassianId: 'someone',
});

describe('link-created events, as Forge sends them', () => {
  test('linkEnds reads the top-level fields', () => {
    const ends = svc.linkEnds({ id: 7, sourceIssueId: 100, destinationIssueId: 200, issueLinkType: { id: 10000, name: 'Blocks', outwardName: 'blocks', inwardName: 'is blocked by' } });
    assert.deepEqual(ends, { id: '7', source: '100', destination: '200', type: { id: '10000', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' } });
  });

  test('linkEnds still reads the older nested shape', () => {
    const ends = svc.linkEnds({ issueLink: { id: '1', sourceIssueId: '1', destinationIssueId: '2', issueLinkType: { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' } } });
    assert.equal(ends.source, '1');
    assert.equal(ends.type.outward, 'blocks');
  });

  for (const event of [null, undefined, {}, { eventType: 'avi:jira:created:issuelink' }, { destinationIssueId: '2' }]) {
    test(`linkEnds gives nothing usable for ${JSON.stringify(event)}`, () => {
      const ends = svc.linkEnds(event);
      assert.equal(ends.source, null);
    });
  }

  test('a late new blocker is reported on the blocked issue, with the wording looked up from Jira', async () => {
    const { fake, client, store, settings } = await setup();
    link(fake, 'PAY-3', 'APP-4');
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: forgeLinkEvent(fake, 'PAY-3', 'APP-4') });
    assert.deepEqual(r.notified, ['APP-4']);
    assert.equal(r.delay, 7);
    assert.ok(fake.requests.some((x) => x.path === '/rest/api/3/issueLinkType/10000'));
    const text = adfToText(fake.comments.find((c) => c.issueKey === 'APP-4').body);
    assert.match(text, /PAY-3/);
    assert.match(text, /7 working days later/);
  });

  test('the same event twice comments once', async () => {
    const { fake, client, store, settings } = await setup();
    link(fake, 'PAY-3', 'APP-4');
    const event = forgeLinkEvent(fake, 'PAY-3', 'APP-4');
    await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    const again = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    assert.equal(again.skipped, 'already warned');
    assert.equal(fake.comments.length, 1);
  });

  test('a "relates to" link is not a dependency and stays quiet', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: forgeLinkEvent(fake, 'PAY-3', 'APP-4', { id: '10003', name: 'Relates' }) });
    assert.equal(r.skipped, 'not a dependency link');
    assert.equal(fake.comments.length, 0);
  });

  test('an unknown link type id with no wording is treated by its name only', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: forgeLinkEvent(fake, 'PAY-3', 'APP-4', { id: '99999', name: 'Mystery' }) });
    assert.equal(r.skipped, 'not a dependency link');
  });

  test('a link that fits inside the buffer stays quiet', async () => {
    const { fake, client, store, settings } = await setup();
    link(fake, 'PAY-5', 'APP-6'); // PAY-5 is already done
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: forgeLinkEvent(fake, 'PAY-5', 'APP-6') });
    assert.ok(r.skipped);
    assert.equal(fake.comments.length, 0);
  });
});

describe('sprint moves, where Jira leaves the names out', () => {
  function withSprints(fake, sprintOf) {
    fake.sprints = [
      { id: 5, name: 'Sprint 5', state: 'active', startDate: '2026-12-28T09:00:00.000Z', endDate: '2027-01-08T17:00:00.000Z' },
      { id: 6, name: 'Sprint 6', state: 'future', startDate: '2027-01-11T09:00:00.000Z', endDate: '2027-01-22T17:00:00.000Z' },
    ];
    const raw = fake.raw.bind(fake);
    fake.raw = (node) => {
      const r = raw(node);
      const id = sprintOf[node.key];
      if (id) r.fields.customfield_10020 = [fake.sprints.find((s) => s.id === id)];
      return r;
    };
  }
  // As Forge sends it: ids in from/to, and no fromString/toString for the Sprint field.
  const event = (key, from, to) => ({ issue: { key }, changelog: { items: [{ field: 'Sprint', fieldId: 'customfield_10020', from, fromString: null, to, toString: null }] } });

  test('a move to a later sprint is told to other projects without naming the sprint', async () => {
    const { fake, client, store, settings } = await setup();
    withSprints(fake, { 'PLAT-2': 6 });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: event('PLAT-2', '5', '6') });
    assert.ok(r.notified.length > 0);
    const text = fake.comments.map((c) => adfToText(c.body)).join('\n');
    assert.match(text, /moved to another sprint/);
    assert.doesNotMatch(text, /Sprint 6|null/);
  });

  test('describeChange never prints "null" for sprints', () => {
    assert.equal(describeChange({ kind: 'sprint', from: null, to: null, fromIds: ['5'], toIds: ['6'] }), 'it moved to another sprint');
    assert.equal(describeChange({ kind: 'sprint', from: null, to: null, fromIds: ['5'], toIds: [] }), 'it was taken out of its sprint');
    assert.equal(describeChange({ kind: 'sprint', from: 'Sprint 5', to: null, fromIds: ['5'], toIds: [] }), 'it was taken out of sprint "Sprint 5"');
    assert.equal(describeChange({ kind: 'sprint', from: 'Sprint 5', to: 'Sprint 6' }), 'it moved to sprint "Sprint 6"');
  });
});

describe('rate limits', () => {
  const reply = (status, body = {}, headers = {}) => ({ ok: status < 300, status, headers: { get: (h) => headers[h] ?? null }, json: async () => body, text: async () => JSON.stringify(body) });
  function scripted(responses) {
    const calls = [];
    const request = async (method, path) => { calls.push({ method, path }); return responses.shift() || reply(200, { ok: true }); };
    return { calls, request };
  }
  const noSleep = (log) => async (ms) => { log.push(ms); };

  test('a read that gets 429 with Retry-After waits about that long and tries again', async () => {
    const s = scripted([reply(429, {}, { 'Retry-After': '2' }), reply(200, { accountId: 'a' })]);
    const waits = [];
    const c = new JiraClient(s.request, { sleep: noSleep(waits), random: () => 0.5 });
    assert.deepEqual(await c.myself(), { accountId: 'a' });
    assert.equal(s.calls.length, 2);
    assert.deepEqual(waits, [2000]);
  });

  test('without Retry-After it backs off 2s, 4s, 8s with jitter', async () => {
    const s = scripted([reply(503), reply(503), reply(503), reply(200, {})]);
    const waits = [];
    const c = new JiraClient(s.request, { sleep: noSleep(waits), random: () => 0, retryBudgetMs: 60000 });
    await c.myself();
    assert.deepEqual(waits, [1400, 2800, 5600]);
  });

  test('it gives up after the retry budget and reports a friendly busy error', async () => {
    const s = scripted([reply(429, {}, { 'Retry-After': '5' }), reply(429, {}, { 'Retry-After': '5' }), reply(429, {}, { 'Retry-After': '5' })]);
    const c = new JiraClient(s.request, { sleep: noSleep([]), random: () => 0.5, retryBudgetMs: 8000 });
    await assert.rejects(() => c.myself(), (e) => e instanceof JiraError && e.status === 429);
    assert.equal(s.calls.length, 2);
  });

  test('writes are never retried, so a comment is never posted twice', async () => {
    const s = scripted([reply(429, {}, { 'Retry-After': '1' }), reply(201, {})]);
    const c = new JiraClient(s.request, { sleep: noSleep([]) });
    await assert.rejects(() => c.addComment('PAY-1', { type: 'doc', version: 1, content: [] }), (e) => e.status === 429);
    assert.equal(s.calls.length, 1);
  });

  test('bulk fetch is a read sent as POST, so it is retried', async () => {
    const s = scripted([reply(429, {}, { 'Retry-After': '0' }), reply(200, { issues: [{ key: 'PAY-1' }] })]);
    const c = new JiraClient(s.request, { sleep: noSleep([]) });
    assert.deepEqual(await c.bulkFetch(['PAY-1'], ['summary']), [{ key: 'PAY-1' }]);
    assert.equal(s.calls.length, 2);
  });

  test('other errors are not retried', async () => {
    for (const status of [400, 401, 403, 404, 500]) {
      const s = scripted([reply(status, { errorMessages: ['no'] })]);
      const c = new JiraClient(s.request, { sleep: noSleep([]) });
      await assert.rejects(() => c.myself(), (e) => e.status === status);
      assert.equal(s.calls.length, 1, String(status));
    }
  });

  test('responses without a headers object still work', async () => {
    const s = scripted([{ ok: false, status: 429, json: async () => ({}), text: async () => '' }, reply(200, { accountId: 'b' })]);
    const c = new JiraClient(s.request, { sleep: noSleep([]), random: () => 0.5 });
    assert.deepEqual(await c.myself(), { accountId: 'b' });
  });
});

describe('when Jira refuses a comment', () => {
  test('one refused comment does not stop the others, and the slip log says who was missed', async () => {
    const { fake, client, store, settings } = await setup();
    const original = fake.request.bind(fake);
    fake.request = async (method, path, body) => {
      if (method === 'POST' && path === '/rest/api/3/issue/PAY-1/comment') return { ok: false, status: 403, json: async () => ({ errorMessages: ['No permission'] }), text: async () => '' };
      return original(method, path, body);
    };
    const items = fake.update('PLAT-1', { dueDate: '2027-01-22' });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: { issue: { key: 'PLAT-1' }, changelog: { items } } });
    assert.ok(!r.notified.includes('PAY-1'));
    assert.ok(r.notified.length >= 4);
    assert.deepEqual(r.failed.map((f) => f.key), ['PAY-1']);
    assert.match(r.failed[0].reason, /may not comment/);
    const { listActivity } = await import('../src/storage/store.js');
    const [entry] = await listActivity(store);
    assert.deepEqual(entry.failed.map((f) => f.key), ['PAY-1']);
    // PAY-1 was not marked as warned, so a later run can still reach it.
    assert.ok(![...store.data.keys()].some((k) => k.startsWith('alert:PAY-1:')));
  });

  test('if every comment is refused, the slip is still logged', async () => {
    const { fake, client, store, settings } = await setup();
    const original = fake.request.bind(fake);
    fake.request = async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/comment')) return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
      return original(method, path, body);
    };
    const items = fake.update('PLAT-1', { dueDate: '2027-01-22' });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: { issue: { key: 'PLAT-1' }, changelog: { items } } });
    assert.deepEqual(r.notified, []);
    assert.ok(r.failed.length >= 5);
    const { listActivity } = await import('../src/storage/store.js');
    const [entry] = await listActivity(store);
    assert.equal(entry.kind, 'slip');
    assert.ok(entry.releases.length > 0);
  });
});
