// Rovo "warn the teams": early warnings before a slip happens.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { adfToText, buildHeadsUpComment } from '../src/core/notify.js';
import { JiraClient } from '../src/jira/client.js';
import { FakeJira } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings, saveSettings, listActivity } from '../src/storage/store.js';
import { actionDefs, safeAction } from '../src/handlers.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04';

async function setup(input) {
  const fake = new FakeJira({ today: TODAY });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const settings = input ? await saveSettings(store, input) : await getSettings(store);
  return { fake, client, store, settings };
}
const texts = (fake, key) => fake.comments.filter((c) => c.issueKey === key).map((c) => adfToText(c.body));
const sender = { accountId: 'u-1', displayName: 'Priya' };

describe('warnAffectedTeams', () => {
  test('warns each other team whose work would go late, in the sender\'s name', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, note: 'Vendor delay' });
    assert.equal(r.found, true);
    assert.ok(r.warned.length > 0);
    for (const w of r.warned) {
      assert.notEqual(w.projectKey, 'PLAT');
      const [t] = texts(fake, w.key);
      assert.match(t, /Early warning: Priya expects/);
      assert.match(t, /hasn't changed yet/);
      assert.match(t, /Note from Priya: Vendor delay/);
    }
    assert.ok(fake.comments.every((c) => !c.issueKey.startsWith('PLAT-')));
    assert.match(r.summary, /^Warned \d+ issue/);
    const [entry] = await listActivity(store, 1);
    assert.equal(entry.kind, 'headsUp');
    assert.equal(entry.by.displayName, 'Priya');
    assert.deepEqual(entry.change, { kind: 'shift', days: 10 });
    assert.equal(entry.notified.length, r.warned.length);
  });

  test('never warns twice for the same forecast', async () => {
    const { fake, client, store, settings } = await setup();
    await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    const count = fake.comments.length;
    const again = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    assert.equal(fake.comments.length, count);
    assert.equal(again.warned.length, 0);
    assert.ok(again.skipped.every((s) => s.reason === 'already warned today'));
  });

  test('a dry run says who would be warned and posts nothing', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, dryRun: true });
    assert.ok(r.warned.length > 0);
    assert.equal(fake.comments.length, 0);
    assert.equal((await listActivity(store, 5)).length, 0);
    assert.match(r.summary, /^Would warn/);
  });

  test('respects the comment limit', async () => {
    const { fake, client, store, settings } = await setup({ alerts: { maxCommentsPerSlip: 1 } });
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    assert.equal(r.warned.length, 1);
    assert.equal(fake.comments.length, 1);
    assert.ok(r.skipped.some((s) => s.reason === 'limit'));
  });

  test('a new date works as well as a number of days', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    const later = new Date(Date.parse(due) + 21 * 864e5).toISOString().slice(0, 10);
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', newDate: later, sender });
    assert.ok(r.warned.length > 0);
    assert.match(texts(fake, r.warned[0].key)[0], new RegExp(`to finish on ${later}`));
  });

  test('a bad date is a kind answer, not an error', async () => {
    const { client, store, settings } = await setup();
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', newDate: 'next week', sender });
    assert.equal(r.found, false);
    assert.match(r.summary, /not a date/);
  });

  test('nobody to warn when no other team would go late', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 1, sender });
    if (r.warned.length === 0) {
      assert.match(r.summary, /nobody to warn/);
      assert.equal(fake.comments.length, 0);
    } else {
      assert.ok(r.warned.every((w) => w.state === 'late'));
    }
  });

  test('an issue the person cannot see is a kind answer', async () => {
    const { client, store, settings } = await setup();
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'NOPE-404', shiftDays: 5, sender });
    assert.equal(r.found, false);
  });

  test('a refused comment is reported, and the rest still go out', async () => {
    const { fake, client, store, settings } = await setup();
    const dry = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, dryRun: true });
    const blocked = dry.warned[0].key;
    const original = fake.request.bind(fake);
    fake.request = async (method, path, body) => (method === 'POST' && path.includes(`/issue/${blocked}/comment`)
      ? { ok: false, status: 403, json: async () => ({ errorMessages: ['no'] }), text: async () => '' }
      : original(method, path, body));
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    assert.deepEqual(r.failed.map((f) => f.key), [blocked]);
    assert.equal(r.warned.length, dry.warned.length - 1);
    assert.match(r.summary, /Couldn't comment on/);
  });
});

describe('the Rovo action', () => {
  test('uses the person asking as the sender, and the issue in context', async () => {
    const { fake, client, store } = await setup();
    const deps = () => ({ userJira: () => client, appJira: () => client, store, today: TODAY });
    const r = await safeAction(actionDefs.warnTeams, deps)({ slipDays: 10, context: { jira: { issueKey: 'PLAT-1' } } });
    assert.equal(r.found, true);
    assert.ok(r.warned.length > 0);
    assert.match(texts(fake, r.warned[0].key)[0], /Early warning: You expects|Early warning: .* expects/);
  });

  test('a failure comes back as a sentence', async () => {
    const { client, store } = await setup();
    const deps = () => ({ userJira: () => client, appJira: () => client, store, today: TODAY });
    const r = await safeAction(actionDefs.warnTeams, deps)({});
    assert.equal(r.found, false);
    assert.match(r.summary, /Which issue\?/);
  });
});

describe('buildHeadsUpComment', () => {
  const affected = { key: 'APP-1', afterState: 'late', afterFinish: '2027-01-20', needBy: '2027-01-15', delayDays: 4, noticeDays: 9, assignee: { accountId: 'a-1', displayName: 'Lee' } };
  test('mentions the owner and says the date has not moved', () => {
    const doc = buildHeadsUpComment({ source: { key: 'PLAT-1' }, affected, how: 'slip 5 working days', sender, siteUrl: 'https://x.atlassian.net' });
    const t = adfToText(doc);
    assert.match(t, /^@Lee Early warning: Priya expects https:\/\/x\.atlassian\.net\/browse\/PLAT-1/);
    assert.match(t, /can't finish before 2027-01-20, and it's needed by 2027-01-15/);
    assert.match(t, /9 working days before 2027-01-15/);
  });
  test('a long note is cut, and no sender reads naturally', () => {
    const t = adfToText(buildHeadsUpComment({ source: { key: 'PLAT-1' }, affected: { ...affected, afterState: 'tight', noticeDays: null }, how: 'slip 1 working day', note: 'x'.repeat(900), mentionAssignee: false }));
    assert.match(t, /^Early warning: The team expects/);
    assert.ok(t.includes('x'.repeat(500)) && !t.includes('x'.repeat(501)));
    assert.match(t, /4 working days later than now/);
  });
});

describe('the issue panel resolver', () => {
  const deps = (client, store) => ({ userJira: () => client, appJira: () => client, store, today: TODAY });
  const callResolver = async (d, payload, context = {}) => {
    const { resolverDefs, safe } = await import('../src/handlers.js');
    return safe(resolverDefs.warnTeams, () => d)({ payload, context });
  };

  test('previews first and posts nothing, then posts on confirm', async () => {
    const { fake, client, store } = await setup();
    const d = deps(client, store);
    const preview = await callResolver(d, { issueKey: 'PLAT-1', slipDays: 10, dryRun: true });
    assert.equal(preview.ok, true);
    assert.ok(preview.data.warned.length > 0);
    assert.ok(preview.data.warned.every((w) => typeof w.summary === 'string' && w.summary));
    assert.equal(fake.comments.length, 0);
    const sent = await callResolver(d, { issueKey: 'PLAT-1', slipDays: 10, note: '  Vendor delay  ' });
    assert.equal(sent.data.warned.length, preview.data.warned.length);
    assert.equal(fake.comments.length, preview.data.warned.length);
    assert.match(texts(fake, sent.data.warned[0].key)[0], /Note from You: Vendor delay/);
  });

  test('takes the issue from the panel context, and cuts a long note', async () => {
    const { fake, client, store } = await setup();
    const r = await callResolver(deps(client, store), { slipDays: 10, note: 'y'.repeat(900) }, { extension: { issue: { key: 'PLAT-1' } } });
    assert.equal(r.ok, true);
    const t = texts(fake, r.data.warned[0].key)[0];
    assert.ok(t.includes('y'.repeat(500)) && !t.includes('y'.repeat(501)));
  });

  test('a blank note is left out', async () => {
    const { fake, client, store } = await setup();
    const r = await callResolver(deps(client, store), { issueKey: 'PLAT-1', slipDays: 10, note: '   ' });
    assert.doesNotMatch(texts(fake, r.data.warned[0].key)[0], /Note from/);
  });

  test('a bad issue key is a kind error', async () => {
    const { client, store } = await setup();
    const r = await callResolver(deps(client, store), { issueKey: 'not a key', slipDays: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.error.status, 400);
  });
});

describe('warnAffectedTeams within the time limit', () => {
  test('stops posting when time runs out and says who is left', async () => {
    const { fake, client, store, settings } = await setup();
    const dry = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, dryRun: true });
    let t = 0;
    let posts = 0;
    const original = fake.request.bind(fake);
    fake.request = async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/comment')) { posts += 1; t = 20000; } // each comment "takes" 20 s
      return original(method, path, body);
    };
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, clock: () => t });
    assert.equal(posts, 1);
    assert.equal(r.warned.length, 1);
    assert.equal(r.skipped.length, dry.warned.length - 1);
    assert.ok(r.skipped.every((s) => /out of time/.test(s.reason)));
    assert.match(r.summary, /out of time/);
    const [entry] = await listActivity(store, 1);
    assert.equal(entry.notified.length, 1, 'what was posted is logged');
  });
});

describe('early warnings cannot be used to spam', () => {
  test('a different slip on the same day does not warn the same issues again', async () => {
    const { fake, client, store, settings } = await setup();
    await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    const count = fake.comments.length;
    for (const days of [11, 12, 15]) {
      const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: days, sender });
      assert.ok(r.warned.every((w) => !fake.comments.slice(0, count).some((c) => c.issueKey === w.key)), `slip ${days}: no repeat`);
    }
    const perIssue = {};
    for (const c of fake.comments) perIssue[c.issueKey] = (perIssue[c.issueKey] || 0) + 1;
    assert.ok(Object.values(perIssue).every((n) => n === 1), JSON.stringify(perIssue));
  });

  test('the next day, the same pair can be warned again', async () => {
    const { fake, client, store, settings } = await setup();
    const day1 = Date.parse('2027-01-04T10:00:00Z');
    await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, clock: () => day1 });
    const count = fake.comments.length;
    const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, clock: () => day1 + 864e5 });
    assert.ok(r.warned.length > 0);
    assert.ok(fake.comments.length > count);
  });

  test('the daily marker expires on its own', async () => {
    const { client, settings } = await setup();
    const writes = [];
    const store = new MemoryStore();
    const set = store.set.bind(store);
    store.set = async (k, v, opts) => { writes.push({ k, opts }); return set(k, v); };
    await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender });
    const markers = writes.filter((w) => w.k.startsWith('headsup:'));
    assert.ok(markers.length > 0);
    assert.ok(markers.every((w) => w.opts?.ttl?.unit === 'DAYS' && w.opts.ttl.value === 2));
  });
});

test('the once-a-day rule is one shared (UTC) day, whatever each sender\'s own date', async () => {
  const { fake, client, store, settings } = await setup();
  const now = Date.parse('2027-01-04T20:00:00Z');
  // A sender whose own calendar already says the 5th, then one who says the 4th.
  await svc.warnAffectedTeams({ client, store, settings, today: '2027-01-05', issueKey: 'PLAT-1', shiftDays: 10, sender, clock: () => now });
  const count = fake.comments.length;
  const r = await svc.warnAffectedTeams({ client, store, settings, today: TODAY, issueKey: 'PLAT-1', shiftDays: 10, sender, clock: () => now + 60000 });
  assert.equal(fake.comments.length, count);
  assert.equal(r.warned.length, 0);
});
