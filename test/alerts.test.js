// Slip alerts end to end: Jira events in, comments out. Runs the real
// services, loaders and client against the in-memory Jira.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { adfToText } from '../src/core/notify.js';
import { JiraClient } from '../src/jira/client.js';
import { FakeJira } from '../src/demo/fakeJira.js';
import { MemoryStore, getSettings, saveSettings, listActivity } from '../src/storage/store.js';
import * as svc from '../src/services.js';

const TODAY = '2027-01-04'; // a Monday
const BLOCKS = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const STATUS = { todo: ['1', 'To Do'], progress: ['3', 'In Progress'], done: ['10001', 'Done'] };

async function setup({ settings: input, ...opts } = {}) {
  const fake = new FakeJira({ today: TODAY, ...opts });
  const client = new JiraClient(fake.requester());
  const store = new MemoryStore();
  const settings = input ? await saveSettings(store, input) : await getSettings(store);
  return { fake, client, store, settings };
}

const dueEvent = (fake, key, newDue) => ({ issue: { key }, changelog: { items: fake.update(key, { dueDate: newDue }) } });
const statusEvent = (key, [fromId, fromName], [toId, toName]) => ({
  issue: { key },
  changelog: { items: [{ field: 'status', fieldId: 'status', from: fromId, fromString: fromName, to: toId, toString: toName }] },
});
const commentKeys = (fake) => fake.comments.map((c) => c.issueKey).sort();
const commentText = (fake, key) => fake.comments.filter((c) => c.issueKey === key).map((c) => adfToText(c.body)).join('\n---\n');
const alertKeys = (store) => [...store.data.keys()].filter((k) => k.startsWith('alert:')).sort();

function setStatus(node, category) {
  node.status = { name: { new: 'To Do', indeterminate: 'In Progress', done: 'Done' }[category], category };
}

function link(fake, blockerKey, blockedKey, type = BLOCKS) {
  fake.get(blockerKey).links.push({ type, direction: 'outward', key: blockedKey });
  fake.get(blockedKey).links.push({ type, direction: 'inward', key: blockerKey });
}

/** Jira's link events name issues by numeric id; let the in-memory Jira look them up by id too. */
function acceptIdsInBulkFetch(fake) {
  const original = fake.request.bind(fake);
  fake.request = async (method, path, body) => {
    if (method === 'POST' && path === '/rest/api/3/issue/bulkfetch') {
      const keys = body.issueIdsOrKeys.map((x) => fake.nodes.find((n) => n.id === String(x))?.key || x);
      return original(method, path, { ...body, issueIdsOrKeys: keys });
    }
    return original(method, path, body);
  };
}

/** A client whose bulk fetch passes ids through unchanged, to exercise the rest of the link flow. */
class IdTolerantClient extends JiraClient {
  async bulkFetch(idsOrKeys, fields) {
    const data = await this.post('/rest/api/3/issue/bulkfetch', { issueIdsOrKeys: idsOrKeys.map(String), fields });
    return data?.issues || [];
  }
}

function linkEvent(fake, sourceKey, destinationKey, type = { id: '10000', name: 'Blocks', outwardName: 'blocks', inwardName: 'is blocked by' }) {
  return { issueLink: { id: '9001', sourceIssueId: fake.get(sourceKey).id, destinationIssueId: fake.get(destinationKey).id, issueLinkType: type } };
}

// ------------------------------------------------------------------ slipChanges

describe('slipChanges', () => {
  test('reads a due date change, keeping only the day', () => {
    const out = svc.slipChanges([{ field: 'duedate', fieldId: 'duedate', from: '2027-01-08', fromString: '2027-01-08 00:00:00.0', to: '2027-01-22', toString: '2027-01-22 00:00:00.0' }]);
    assert.deepEqual(out, [{ kind: 'due', from: '2027-01-08', to: '2027-01-22' }]);
  });

  test('falls back to the display strings when raw values are missing', () => {
    const out = svc.slipChanges([{ field: 'duedate', fromString: '2027-01-08 00:00:00.0', toString: '2027-01-09' }]);
    assert.deepEqual(out, [{ kind: 'due', from: '2027-01-08', to: '2027-01-09' }]);
  });

  test('a removed due date has a null "to"', () => {
    assert.deepEqual(svc.slipChanges([{ fieldId: 'duedate', from: '2027-01-08', to: null }]), [{ kind: 'due', from: '2027-01-08', to: null }]);
  });

  test('field names are matched without regard to case', () => {
    assert.equal(svc.slipChanges([{ field: 'DueDate', from: '2027-01-08', to: '2027-01-09' }])[0].kind, 'due');
    assert.equal(svc.slipChanges([{ field: 'SPRINT', from: '1', to: '2' }])[0].kind, 'sprint');
  });

  test('sprint changes keep every sprint id on each side', () => {
    const [c] = svc.slipChanges([{ field: 'Sprint', from: '5, 6', fromString: 'Sprint 5, Sprint 6', to: '7', toString: 'Sprint 7' }]);
    assert.deepEqual(c, { kind: 'sprint', from: 'Sprint 5, Sprint 6', to: 'Sprint 7', fromIds: ['5', '6'], toIds: ['7'] });
  });

  test('sprint added for the first time has no "from" ids', () => {
    const [c] = svc.slipChanges([{ field: 'Sprint', from: null, fromString: null, to: '7', toString: 'Sprint 7' }]);
    assert.deepEqual(c.fromIds, []);
    assert.equal(c.from, null);
  });

  test('status changes keep names and ids', () => {
    const [c] = svc.slipChanges([{ field: 'status', fieldId: 'status', from: '1', fromString: 'To Do', to: '3', toString: 'In Progress' }]);
    assert.deepEqual(c, { kind: 'status', from: 'To Do', to: 'In Progress', fromId: '1', toId: '3' });
  });

  test('unrelated fields are ignored', () => {
    assert.deepEqual(svc.slipChanges([{ field: 'summary', from: 'a', to: 'b' }, { field: 'assignee', from: 'x', to: 'y' }]), []);
  });

  test('missing or null changelogs give no changes', () => {
    assert.deepEqual(svc.slipChanges(), []);
    assert.deepEqual(svc.slipChanges(null), []);
    assert.deepEqual(svc.slipChanges([]), []);
  });

  test('several items in one changelog come out in order', () => {
    const out = svc.slipChanges([
      { field: 'summary', from: 'a', to: 'b' },
      { field: 'status', from: '1', to: '3' },
      { field: 'duedate', from: '2027-01-08', to: '2027-01-11' },
    ]);
    assert.deepEqual(out.map((c) => c.kind), ['status', 'due']);
  });
});

// -------------------------------------------------------------- issue updated

describe('handleIssueUpdated: what counts as news', () => {
  test('alerts switched off: nothing is read or posted', async () => {
    const { fake, client, store } = await setup({ settings: { alerts: { enabled: false } } });
    const settings = await getSettings(store);
    const event = dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10));
    const before = fake.requests.length;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'alerts off' });
    assert.equal(fake.requests.length, before);
    assert.equal(fake.comments.length, 0);
  });

  test('an event without an issue is skipped', async () => {
    const { client, store, settings } = await setup();
    assert.deepEqual(await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: {} }), { skipped: 'no issue' });
    assert.deepEqual(await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: undefined }), { skipped: 'no issue' });
  });

  test('a change to an unrelated field is skipped before Jira is called', async () => {
    const { fake, client, store, settings } = await setup();
    const event = { issue: { key: 'PLAT-1' }, changelog: { items: [{ field: 'summary', from: 'a', to: 'b' }] } };
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'nothing relevant changed' });
    assert.equal(fake.requests.length, 0);
  });

  test('an issue nothing depends on is skipped', async () => {
    const { fake, client, store, settings } = await setup();
    const event = dueEvent(fake, 'APP-4', addWorkdays(fake.get('APP-4').dueDate, 10));
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'nothing depends on this issue' });
    assert.equal(fake.comments.length, 0);
  });

  test('an issue the app cannot see is skipped', async () => {
    const { fake, client, store, settings } = await setup();
    const event = dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10));
    fake.hidden.add('PLAT-1');
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'nothing depends on this issue' });
  });

  test('a due date set for the first time is a plan, not a slip, even when it is far out', async () => {
    const { fake, client, store, settings } = await setup();
    assert.equal(fake.get('PLAT-2').dueDate, null);
    const event = dueEvent(fake, 'PLAT-2', addWorkdays(TODAY, 30));
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });

  test('a due date item whose from and to are the same is not a change', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    const event = { issue: { key: 'PLAT-1' }, changelog: { items: [{ field: 'duedate', from: due, to: `${due} 00:00:00.0` }] } };
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r, { skipped: 'no date change' });
  });

  test('To Do → In Progress is not a date change and never alerts', async () => {
    const { fake, client, store, settings } = await setup();
    setStatus(fake.get('PLAT-2'), 'indeterminate');
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-2', STATUS.todo, STATUS.progress) });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });

  test('In Progress → To Do is not a date change either', async () => {
    const { fake, client, store, settings } = await setup();
    setStatus(fake.get('PLAT-1'), 'new');
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', STATUS.progress, STATUS.todo) });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });

  test('a status whose category cannot be read is ignored', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', ['777', 'Weird'], STATUS.todo) });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });
});

describe('handleIssueUpdated: due date moves', () => {
  test('a slip warns every other team downstream with the old and new date', async () => {
    const { fake, client, store, settings } = await setup();
    const oldDue = fake.get('PLAT-1').dueDate;
    const newDue = addWorkdays(oldDue, 10);
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', newDue) });
    assert.deepEqual(r.notified.map((n) => n.key).sort(), ['APP-1', 'APP-2', 'APP-3', 'APP-7', 'PAY-1', 'PAY-3']);
    assert.ok(r.notified.every((n) => n.state === 'late' && n.delayDays > 0));
    assert.deepEqual(r.recovered, []);
    assert.match(commentText(fake, 'PAY-1'), new RegExp(`due date moved from ${oldDue} to ${newDue}`));
    assert.match(commentText(fake, 'PAY-1'), /@Marco Silva/);
    assert.match(commentText(fake, 'PAY-1'), /your-team\.atlassian\.net\/browse\/PLAT-1/);
  });

  test('the same slip seen twice posts once', async () => {
    const { fake, client, store, settings } = await setup();
    const event = dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10));
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    const again = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.equal(again.notified.length, 0);
    assert.equal(fake.comments.length, 6);
    assert.equal(alertKeys(store).length, 6);
  });

  test('a further slip to a new date warns again', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 15)) });
    assert.equal(r.notified.length, 6);
    assert.equal(fake.comments.length, 12);
  });

  test('alert keys record source, target and the new finish date', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    const pay1 = r.notified.find((n) => n.key === 'PAY-1');
    const value = await store.get(`alert:PAY-1:PLAT-1:${pay1.afterFinish}`);
    assert.equal(value.sourceKey, 'PLAT-1');
    assert.equal(value.afterState, 'late');
    assert.ok(value.at);
  });

  test('the slip is written to the activity log with the releases it hits', async () => {
    const { fake, client, store, settings } = await setup();
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    const [entry] = await listActivity(store);
    assert.equal(entry.kind, 'slip');
    assert.equal(entry.trigger, 'update');
    assert.equal(entry.sourceProject, 'PLAT');
    assert.equal(entry.change.kind, 'due');
    assert.ok(entry.sourceDelayDays > 0);
    assert.deepEqual(entry.releases.sort(), ['Checkout 3.0 (APP)', 'Checkout 3.0 (PAY)']);
  });

  test('a small slip absorbed by slack posts nothing and logs nothing', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 1)) });
    assert.equal(r.notified.length, 0);
    assert.equal(fake.comments.length, 0);
    assert.deepEqual(await listActivity(store), []);
  });

  test('a slip that only makes work tight is quiet by default', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PAY-1').dueDate = null; // its only deadline is what PAY-3 needs
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 2)) });
    assert.equal(r.notified.length, 0);
    assert.ok(r.quiet.includes('PAY-1'));
    assert.equal(fake.comments.length, 0);
  });

  test('notifyOnTight: the same slip warns about work that is now tight', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { notifyOnTight: true } } });
    fake.get('PAY-1').dueDate = null;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 2)) });
    assert.deepEqual(r.notified.map((n) => n.key), ['PAY-1']);
    assert.equal(r.notified[0].state, 'tight');
    assert.match(commentText(fake, 'PAY-1'), /No action needed yet/);
  });

  test('minDelayDays holds back warnings for smaller delays', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { minDelayDays: 20 } } });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    assert.equal(r.notified.length, 0);
    assert.equal(fake.comments.length, 0);
  });

  test('maxCommentsPerSlip caps how many issues one slip comments on', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { maxCommentsPerSlip: 2 } } });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    assert.equal(r.notified.length, 2);
    assert.equal(fake.comments.length, 2);
    assert.equal(alertKeys(store).length, 2);
  });

  test('mentionAssignee off: comments name no one', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { mentionAssignee: false } } });
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    assert.ok(fake.comments.length > 0);
    assert.ok(fake.comments.every((c) => !JSON.stringify(c.body).includes('"mention"')));
  });

  test('without a site URL the source is named in bold instead of linked', async () => {
    const { fake, client, store, settings } = await setup();
    fake.siteUrl = null;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(fake.get('PLAT-1').dueDate, 10)) });
    const body = JSON.stringify(fake.comments[0].body);
    assert.ok(!body.includes('inlineCard'));
    assert.ok(body.includes('"strong"'));
  });

  test('crossTeam scope: a slip inside one project only warns the other projects', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PAY-1', addWorkdays(fake.get('PAY-1').dueDate, 10)) });
    const keys = r.notified.map((n) => n.key);
    assert.ok(!keys.includes('PAY-3'), 'same-project issue is not warned');
    assert.ok(r.quiet.includes('PAY-3'));
    assert.ok(keys.includes('APP-1'));
    assert.ok(keys.every((k) => k.startsWith('APP-')));
  });

  test('everyone scope: same-project issues are warned too', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { scope: 'everyone' } } });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PAY-1', addWorkdays(fake.get('PAY-1').dueDate, 10)) });
    assert.ok(r.notified.some((n) => n.key === 'PAY-3'));
    assert.ok(r.notified.some((n) => n.key === 'APP-1'));
  });

  test('crossTeam scope: a different team inside the same project counts as another team', async () => {
    const { fake, client, store, settings } = await setup();
    const raw = fake.raw.bind(fake);
    const teams = { 'PAY-1': 'Tokens', 'PAY-3': 'Public API' };
    fake.raw = (node) => {
      const r = raw(node);
      if (teams[node.key]) r.fields.customfield_10001 = { id: node.key, name: teams[node.key] };
      return r;
    };
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PAY-1', addWorkdays(fake.get('PAY-1').dueDate, 10)) });
    assert.ok(r.notified.some((n) => n.key === 'PAY-3'));
  });

  test('a removed due date that makes the forecast later warns downstream', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').estimateDays = 20; // without a date, 10 working days of work remain
    const oldDue = fake.get('PLAT-1').dueDate;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', null) });
    assert.ok(r.notified.length > 0);
    assert.match(commentText(fake, r.notified[0].key), new RegExp(`due date \\(${oldDue}\\) was removed`));
  });

  test('a removed due date that makes the forecast earlier is not a warning', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', null) });
    assert.equal(r.notified.length, 0);
    assert.deepEqual(r.recovered, [], 'nobody was warned before, so there is no good news to send');
    assert.equal(fake.comments.length, 0);
  });
});

describe('handleIssueUpdated: recoveries', () => {
  test('moving the date back sends good news to every warned issue and forgets the warnings', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', due) });
    assert.equal(r.notified.length, 0);
    assert.deepEqual(r.recovered.map((x) => x.key).sort(), ['APP-1', 'APP-2', 'APP-3', 'APP-7', 'PAY-1', 'PAY-3']);
    assert.deepEqual(alertKeys(store), []);
    assert.match(commentText(fake, 'PAY-1'), /Good news/);
    assert.match(commentText(fake, 'PAY-1'), /back on track/);
    const [latest] = await listActivity(store);
    assert.equal(latest.kind, 'recovery');
  });

  test('good news goes only to issues that were warned before', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { maxCommentsPerSlip: 2 } } });
    const due = fake.get('PLAT-1').dueDate;
    const slip = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const warned = slip.notified.map((n) => n.key).sort();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', due) });
    assert.deepEqual(r.recovered.map((x) => x.key).sort(), warned);
    assert.equal(fake.comments.length, 4);
  });

  test('after a recovery, the same slip warns again', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', due) });
    const again = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    assert.equal(again.notified.length, 6);
    assert.equal(fake.comments.length, 18);
  });

  test('a partial recovery says the issue is still late', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 8)) });
    assert.ok(r.recovered.length > 0);
    assert.ok(r.recovered.some((x) => x.state === 'late'));
    const stillLate = r.recovered.find((x) => x.state === 'late');
    assert.match(commentText(fake, stillLate.key), /still late/);
  });

  test('warnings from a different source are left alone by a recovery', async () => {
    const { fake, client, store, settings } = await setup();
    await store.set('alert:PAY-1:PLAT-9:2027-02-01', { sourceKey: 'PLAT-9' });
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', due) });
    assert.deepEqual(alertKeys(store), ['alert:PAY-1:PLAT-9:2027-02-01']);
  });

  test('recoveryNotes off: no good news is posted and warnings are kept', async () => {
    const { fake, client, store, settings } = await setup({ settings: { alerts: { recoveryNotes: false } } });
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', due) });
    assert.deepEqual(r.recovered, []);
    assert.equal(fake.comments.length, 6);
    assert.equal(alertKeys(store).length, 6);
  });
});

describe('handleIssueUpdated: status moves', () => {
  test('reopening a done blocker warns the teams it now holds up', async () => {
    const { fake, client, store, settings } = await setup();
    const plat3 = fake.get('PLAT-3');
    setStatus(plat3, 'new');
    plat3.resolutionDate = null;
    plat3.dueDate = addWorkdays(TODAY, 12);
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-3', STATUS.done, STATUS.todo) });
    assert.ok(r.notified.some((n) => n.key === 'PAY-3'));
    assert.match(commentText(fake, 'PAY-3'), /moved back to "To Do"/);
    const [entry] = await listActivity(store);
    assert.equal(entry.change.reopened, true);
  });

  test('a reopen event for an issue that is done again by now changes nothing', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-3', STATUS.done, STATUS.todo) });
    assert.ok(r.skipped);
    assert.equal(fake.comments.length, 0);
  });

  test('finishing a blocker early sends good news to issues warned about it', async () => {
    const { fake, client, store, settings } = await setup();
    const due = fake.get('PLAT-1').dueDate;
    await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: dueEvent(fake, 'PLAT-1', addWorkdays(due, 10)) });
    const plat1 = fake.get('PLAT-1');
    setStatus(plat1, 'done');
    plat1.resolutionDate = TODAY;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', STATUS.progress, STATUS.done) });
    assert.equal(r.notified.length, 0);
    assert.ok(r.recovered.length > 0);
    assert.match(commentText(fake, r.recovered[0].key), /because it is done/);
  });

  test('finishing a blocker no one was warned about is quiet', async () => {
    const { fake, client, store, settings } = await setup();
    const plat1 = fake.get('PLAT-1');
    setStatus(plat1, 'done');
    plat1.resolutionDate = TODAY;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', STATUS.progress, STATUS.done) });
    assert.deepEqual(r.notified, []);
    assert.deepEqual(r.recovered, []);
    assert.equal(fake.comments.length, 0);
  });
});

describe('handleIssueUpdated: sprint moves', () => {
  function withSprints(fake, sprintOf) {
    fake.sprints = [
      { id: 5, name: 'Sprint 5', state: 'active', startDate: '2026-12-28T09:00:00.000Z', endDate: '2027-01-08T17:00:00.000Z' },
      { id: 6, name: 'Sprint 6', state: 'future', startDate: '2027-01-11T09:00:00.000Z', endDate: '2027-01-22T17:00:00.000Z' },
      { id: 4, name: 'Sprint 4', state: 'closed', startDate: '2026-12-14T09:00:00.000Z', endDate: '2026-12-25T17:00:00.000Z' },
    ];
    const raw = fake.raw.bind(fake);
    fake.raw = (node) => {
      const r = raw(node);
      const id = sprintOf[node.key];
      if (id) r.fields.customfield_10020 = [fake.sprints.find((s) => s.id === id)];
      return r;
    };
  }
  const sprintEvent = (key, from, to) => ({
    issue: { key },
    changelog: { items: [{ field: 'Sprint', from: from ? String(from.id) : null, fromString: from?.name || null, to: to ? String(to.id) : null, toString: to?.name || null }] },
  });

  test('moving an undated blocker to a later sprint warns downstream', async () => {
    const { fake, client, store, settings } = await setup();
    withSprints(fake, { 'PLAT-2': 6 });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: sprintEvent('PLAT-2', { id: 5, name: 'Sprint 5' }, { id: 6, name: 'Sprint 6' }) });
    assert.ok(r.notified.some((n) => n.key === 'PAY-2'));
    // PAY-2 is another project's issue: it hears the move, not the sprint's name.
    assert.match(commentText(fake, 'PAY-2'), /moved to another sprint/);
    assert.doesNotMatch(commentText(fake, 'PAY-2'), /Sprint 6/);
  });

  test('a move out of a closed sprint is not a slip', async () => {
    const { fake, client, store, settings } = await setup();
    withSprints(fake, { 'PLAT-2': 6 });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: sprintEvent('PLAT-2', { id: 4, name: 'Sprint 4' }, { id: 6, name: 'Sprint 6' }) });
    assert.deepEqual(r, { skipped: 'no date change' });
  });

  test('an old sprint that cannot be read is skipped quietly', async () => {
    const { fake, client, store, settings } = await setup();
    withSprints(fake, { 'PLAT-2': 6 });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: sprintEvent('PLAT-2', { id: 99, name: 'Gone' }, { id: 6, name: 'Sprint 6' }) });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });

  test('a sprint item with no ids on either side is ignored', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: sprintEvent('PLAT-2', null, null) });
    assert.deepEqual(r, { skipped: 'no date change' });
    assert.equal(fake.comments.length, 0);
  });

  test('a sprint change on a dated issue does not move its forecast', async () => {
    const { fake, client, store, settings } = await setup();
    withSprints(fake, { 'PLAT-1': 6 });
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: sprintEvent('PLAT-1', { id: 5, name: 'Sprint 5' }, { id: 6, name: 'Sprint 6' }) });
    assert.equal(r.notified.length, 0);
    assert.equal(fake.comments.length, 0);
  });
});

// ------------------------------------------------------------- link created

describe('handleLinkCreated', () => {
  function lateBlockerFixture(fake) {
    fake.get('PAY-4').dueDate = '2027-01-27'; // blocks nothing yet
    link(fake, 'PAY-4', 'APP-1');
  }

  test('a new blocker that makes an issue late comments once on the blocked issue', async () => {
    const { fake, client, store, settings } = await setup();
    acceptIdsInBulkFetch(fake);
    lateBlockerFixture(fake);
    const event = linkEvent(fake, 'PAY-4', 'APP-1');
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r.notified, ['APP-1']);
    const again = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    assert.equal(again.skipped, 'already warned');
    assert.deepEqual(commentKeys(fake), ['APP-1']);
  });

  test('a comment Jira refuses is recorded in the slip log, and can be tried again', async () => {
    const { fake, client, store, settings } = await setup();
    acceptIdsInBulkFetch(fake);
    lateBlockerFixture(fake);
    const orig = fake.request.bind(fake);
    fake.request = async (m, p, b) => (m === 'POST' && p.endsWith('/APP-1/comment') ? { ok: false, status: 403, json: async () => ({ errorMessages: ['no'] }), text: async () => '' } : orig(m, p, b));
    const event = linkEvent(fake, 'PAY-4', 'APP-1');
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(r.notified, []);
    assert.equal(r.failed[0].key, 'APP-1');
    const [entry] = await listActivity(store, 1);
    assert.equal(entry.failed[0].reason, 'Ripple may not comment on this issue.');
    fake.request = orig;
    const again = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
    assert.deepEqual(again.notified, ['APP-1']);
  });

  test('alerts off or new-blocker alerts off: skipped', async () => {
    const off = await setup({ settings: { alerts: { enabled: false } } });
    assert.deepEqual(await svc.handleLinkCreated({ ...off, today: TODAY, event: linkEvent(off.fake, 'PAY-4', 'APP-1') }), { skipped: 'alerts off' });
    const noNew = await setup({ settings: { alerts: { newBlockers: false } } });
    assert.deepEqual(await svc.handleLinkCreated({ ...noNew, today: TODAY, event: linkEvent(noNew.fake, 'PAY-4', 'APP-1') }), { skipped: 'alerts off' });
  });

  test('an event without both ends and a type is not a link event', async () => {
    const { client, store, settings } = await setup();
    for (const event of [{}, { issueLink: { sourceIssueId: '1' } }, { issueLink: { sourceIssueId: '1', destinationIssueId: '2' } }]) {
      assert.deepEqual(await svc.handleLinkCreated({ client, store, settings, today: TODAY, event }), { skipped: 'not a link event' });
    }
  });

  test('non-blocking link types are ignored without calling Jira', async () => {
    const { fake, client, store, settings } = await setup();
    const relates = { id: '10003', name: 'Relates', outwardName: 'relates to', inwardName: 'relates to' };
    const dup = { id: '10002', name: 'Duplicate', outwardName: 'duplicates', inwardName: 'is duplicated by' };
    for (const type of [relates, dup]) {
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PAY-4', 'APP-1', type) });
      assert.deepEqual(r, { skipped: 'not a dependency link' });
    }
    assert.equal(fake.requests.length, 0);
  });

  test('a link type override can make a custom type count as blocking', async () => {
    const { fake, store } = await setup({ settings: { linkTypeOverrides: { Relates: 'blocks' } } });
    const settings = await getSettings(store);
    const client = new IdTolerantClient(fake.requester());
    acceptIdsInBulkFetch(fake);
    const relates = { name: 'Relates', inward: 'relates to', outward: 'relates to' };
    fake.get('PAY-4').dueDate = '2027-01-27';
    link(fake, 'PAY-4', 'APP-1', relates);
    const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PAY-4', 'APP-1', { name: 'Relates', outwardName: 'relates to', inwardName: 'relates to' }) });
    assert.deepEqual(r.notified, ['APP-1']);
  });

  describe('with ids resolved', () => {
    test('a late-making blocker comments on the blocked issue and lists who else moves', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      lateBlockerFixture(fake);
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PAY-4', 'APP-1') });
      assert.deepEqual(r.notified, ['APP-1']);
      assert.ok(r.delay > 0);
      assert.ok(r.others.includes('APP-3'));
      assert.deepEqual(commentKeys(fake), ['APP-1']);
      const text = commentText(fake, 'APP-1');
      assert.match(text, /was just linked as a blocker/);
      assert.match(text, /APP-3/);
      const [entry] = await listActivity(store);
      assert.equal(entry.kind, 'newBlocker');
      assert.equal(entry.sourceKey, 'PAY-4');
    });

    test('the same link event twice comments once', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      lateBlockerFixture(fake);
      const event = linkEvent(fake, 'PAY-4', 'APP-1');
      await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
      const again = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event });
      assert.deepEqual(again, { skipped: 'already warned' });
      assert.equal(fake.comments.length, 1);
    });

    test('a "depends on" link reads the other way round', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      const dependency = { name: 'Dependency', inward: 'is depended on by', outward: 'depends on' };
      fake.get('PAY-4').dueDate = '2027-01-27';
      // "APP-1 depends on PAY-4": APP-1 holds the outward side.
      fake.get('APP-1').links.push({ type: dependency, direction: 'outward', key: 'PAY-4' });
      fake.get('PAY-4').links.push({ type: dependency, direction: 'inward', key: 'APP-1' });
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'APP-1', 'PAY-4', { name: 'Dependency', outwardName: 'depends on', inwardName: 'is depended on by' }) });
      assert.deepEqual(r.notified, ['APP-1']);
    });

    test('a new link that changes nothing is quiet', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      link(fake, 'PLAT-1', 'APP-4');
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PLAT-1', 'APP-4') });
      assert.equal(r.skipped, 'fits');
      assert.equal(fake.comments.length, 0);
    });

    test('a link inside one team is left to that team', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      link(fake, 'APP-3', 'APP-4');
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'APP-3', 'APP-4') });
      assert.deepEqual(r, { skipped: 'same team' });
      assert.equal(fake.comments.length, 0);
    });

    test('everyone scope: a late-making link inside one team is reported', async () => {
      const { fake, store, settings } = await setup({ settings: { alerts: { scope: 'everyone' } } });
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      link(fake, 'APP-3', 'APP-4');
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'APP-3', 'APP-4') });
      assert.deepEqual(r.notified, ['APP-4']);
    });

    test('a link to or from done work is skipped', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      link(fake, 'PLAT-3', 'APP-4');
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PLAT-3', 'APP-4') });
      assert.deepEqual(r, { skipped: 'done' });
    });

    test('a link Jira does not show on the issues (already deleted) is skipped', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PLAT-2', 'APP-4') });
      assert.deepEqual(r, { skipped: 'link not in graph' });
    });

    test('an issue the app cannot see is skipped', async () => {
      const { fake, store, settings } = await setup();
      const client = new IdTolerantClient(fake.requester());
      acceptIdsInBulkFetch(fake);
    acceptIdsInBulkFetch(fake);
      lateBlockerFixture(fake);
      fake.hidden.add('PAY-4');
      const r = await svc.handleLinkCreated({ client, store, settings, today: TODAY, event: linkEvent(fake, 'PAY-4', 'APP-1') });
      assert.deepEqual(r, { skipped: 'issues not visible' });
    });
  });
});

// --------------------------------------------------------------- daily sweep

describe('dailySweep', () => {
  test('switched off by either setting', async () => {
    for (const alerts of [{ enabled: false }, { dailySweep: false }]) {
      const { fake, client, store, settings } = await setup({ settings: { alerts } });
      assert.deepEqual(await svc.dailySweep({ client, store, settings, today: TODAY }), { skipped: 'sweep off' });
      assert.equal(fake.requests.length, 0);
    }
  });

  test('nothing overdue: nothing checked', async () => {
    const { fake, client, store, settings } = await setup();
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 0);
    assert.deepEqual(r.results, []);
    assert.equal(fake.comments.length, 0);
  });

  test('searches only open issues due since the last working day', async () => {
    const { fake, client, store, settings } = await setup();
    await svc.dailySweep({ client, store, settings, today: TODAY });
    const search = fake.requests.find((r) => r.path.startsWith('/rest/api/3/search/jql'));
    const jql = new URL(search.path, 'https://x.invalid').searchParams.get('jql');
    assert.equal(jql, 'duedate < 2027-01-04 AND duedate >= 2027-01-01 AND statusCategory != Done ORDER BY duedate ASC');
  });

  test('a quietly passed due date warns downstream once, across repeated sweeps', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').dueDate = addWorkdays(TODAY, -1);
    fake.get('PAY-1').dueDate = TODAY;
    const first = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(first.checked, 1);
    assert.equal(first.results[0].key, 'PLAT-1');
    const count = fake.comments.length;
    assert.ok(count > 0);
    const second = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(second.results[0].notified.length, 0);
    assert.equal(fake.comments.length, count);
    const [entry] = await listActivity(store);
    assert.equal(entry.trigger, 'sweep');
    assert.equal(entry.change.kind, 'overdue');
  });

  test('an overdue issue that blocks nothing is counted but not checked further', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('APP-4').dueDate = addWorkdays(TODAY, -1);
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 1);
    assert.deepEqual(r.results, []);
  });

  test('dates that passed before the last working day are not picked up again', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').dueDate = addWorkdays(TODAY, -2);
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 0);
  });

  test('done issues are not swept', async () => {
    const { fake, client, store, settings } = await setup();
    const plat1 = fake.get('PLAT-1');
    plat1.dueDate = addWorkdays(TODAY, -1);
    setStatus(plat1, 'done');
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 0);
  });

  test('on a Monday the weekend counts as part of the last working day', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').dueDate = '2027-01-02'; // Saturday
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 1);
  });
});

// ---------------------------------------------------------- warning lead time

describe('warning lead time', () => {
  test('noticeBefore counts working days to the date needed', () => {
    assert.equal(svc.noticeBefore('2027-01-04', '2027-01-11'), 5);
    assert.equal(svc.noticeBefore('2027-01-04', '2027-01-04'), null);
    assert.equal(svc.noticeBefore('2027-01-04', '2026-12-31'), null);
    assert.equal(svc.noticeBefore('2027-01-04', null), null);
  });

  test('noticeBefore skips holidays from settings', () => {
    assert.equal(svc.noticeBefore('2027-01-04', '2027-01-11', { holidays: ['2027-01-06'] }), 4);
  });

  test('a real slip records the notice in the log and says it in the comment', async () => {
    const { fake, client, store, settings } = await setup();
    const plat1 = fake.get('PLAT-1');
    const r = await svc.handleIssueUpdated({ client, store, settings, event: dueEvent(fake, 'PLAT-1', addWorkdays(plat1.dueDate, 10)), today: TODAY });
    assert.ok(r.notified.length > 0);
    const log = await listActivity(store, 5);
    const withNotice = log[0].notified.filter((n) => n.noticeDays > 0);
    assert.ok(withNotice.length > 0, 'at least one warned issue has a date it is needed by');
    for (const n of withNotice) {
      assert.equal(n.noticeDays, svc.noticeBefore(TODAY, n.missedDate, settings));
      assert.match(commentText(fake, n.key), new RegExp(`You're hearing this ${n.noticeDays} working day`));
    }
  });
});

// ------------------------------------------------- cheap on busy sites

describe('issue updates that cannot move a date', () => {
  const graphReads = (fake) => fake.requests.filter((r) => /search\/jql|bulkfetch/.test(r.path)).length;

  test('To Do -> In Progress reads two statuses and nothing else', async () => {
    const { fake, client, store, settings } = await setup();
    const before = fake.requests.length;
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', ['1', 'To Do'], ['3', 'In Progress']) });
    assert.equal(r.skipped, 'no date change');
    assert.equal(graphReads(fake), 0);
    assert.ok(fake.requests.slice(before).every((q) => q.path.includes('/status/')));
  });

  test('a due date set for the first time reads nothing', async () => {
    const { fake, client, store, settings } = await setup();
    const before = fake.requests.length;
    const event = { issue: { key: 'PLAT-1' }, changelog: { items: [{ field: 'duedate', fieldId: 'duedate', from: null, to: '2027-02-01' }] } };
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event });
    assert.equal(r.skipped, 'no date change');
    assert.equal(fake.requests.length, before);
  });

  test('a status change into Done still re-forecasts', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').status = { name: 'Done', category: 'done' };
    const r = await svc.handleIssueUpdated({ client, store, settings, today: TODAY, event: statusEvent('PLAT-1', ['3', 'In Progress'], ['10001', 'Done']) });
    assert.notEqual(r.skipped, 'no date change');
    assert.ok(graphReads(fake) > 0);
  });
});

describe('dailySweep on a busy site', () => {
  test('an overdue issue with no links and no parent is skipped without reading its neighbours', async () => {
    const { fake, client, store, settings } = await setup();
    const n = fake.get('PLAT-1');
    n.dueDate = addWorkdays(TODAY, -1);
    for (const other of fake.nodes) other.links = other.links.filter((l) => l.key !== 'PLAT-1');
    n.links = [];
    n.parentKey = null;
    const r = await svc.dailySweep({ client, store, settings, today: TODAY });
    assert.equal(r.checked, 1);
    assert.deepEqual(r.results, []);
    assert.equal(fake.requests.filter((q) => q.path.includes('bulkfetch')).length, 0);
  });

  test('out of time: the rest are counted, not started', async () => {
    const { fake, client, store, settings } = await setup();
    fake.get('PLAT-1').dueDate = addWorkdays(TODAY, -1);
    let t = 0;
    const r = await svc.dailySweep({ client, store, settings, today: TODAY, budgetMs: 10, clock: () => (t += 100) });
    assert.equal(r.unchecked, 1);
    assert.deepEqual(r.results, []);
    assert.equal(fake.comments.length, 0);
  });
});
