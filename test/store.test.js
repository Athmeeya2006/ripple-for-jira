// Storage: settings cleaning, decisions, alert dedupe and the activity log.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStore, DEFAULT_SETTINGS, sanitizeSettings, getSettings, saveSettings,
  recordDecision, listDecisions, listAllDecisions, wasAlerted, markAlerted, logActivity, listActivity,
} from '../src/storage/store.js';

/** A store that records the options each write was made with. */
function spyStore() {
  const inner = new MemoryStore();
  const writes = [];
  return {
    writes,
    inner,
    get: (k) => inner.get(k),
    set: async (k, v, options) => { writes.push({ key: k, value: v, options }); return inner.set(k, v); },
    delete: (k) => inner.delete(k),
    list: (p, l) => inner.list(p, l),
  };
}

// --------------------------------------------------------------- MemoryStore

describe('MemoryStore', () => {
  test('get of a missing key is undefined', async () => {
    assert.equal(await new MemoryStore().get('nope'), undefined);
  });

  test('values are copied in and out, so callers cannot mutate stored data', async () => {
    const s = new MemoryStore();
    const v = { a: [1] };
    await s.set('k', v);
    v.a.push(2);
    const out = await s.get('k');
    assert.deepEqual(out, { a: [1] });
    out.a.push(3);
    assert.deepEqual(await s.get('k'), { a: [1] });
  });

  test('list filters by prefix, sorts by key and honours the limit', async () => {
    const s = new MemoryStore();
    for (const k of ['b:2', 'a:1', 'b:1', 'b:3', 'c:1']) await s.set(k, k);
    assert.deepEqual((await s.list('b:')).map((e) => e.key), ['b:1', 'b:2', 'b:3']);
    assert.deepEqual((await s.list('b:', 2)).map((e) => e.value), ['b:1', 'b:2']);
    assert.deepEqual(await s.list('z:'), []);
  });

  test('delete removes a key and ignores missing ones', async () => {
    const s = new MemoryStore();
    await s.set('k', 1);
    await s.delete('k');
    await s.delete('never');
    assert.equal(await s.get('k'), undefined);
  });

  test('falsy values are stored, not treated as missing', async () => {
    const s = new MemoryStore();
    await s.set('zero', 0);
    assert.equal(await s.get('zero'), 0);
  });
});

// ----------------------------------------------------------------- settings

describe('sanitizeSettings', () => {
  test('nothing in, defaults out', () => {
    assert.deepEqual(sanitizeSettings(), DEFAULT_SETTINGS);
    assert.deepEqual(sanitizeSettings({}), DEFAULT_SETTINGS);
  });

  test('changing a cleaned result leaves the defaults alone', () => {
    const s = sanitizeSettings();
    s.alerts.enabled = false;
    s.readiness.disabledChecks.push('bugs');
    s.linkTypeOverrides.X = 'blocks';
    assert.equal(DEFAULT_SETTINGS.alerts.enabled, true);
    assert.deepEqual(DEFAULT_SETTINGS.readiness.disabledChecks, []);
    assert.deepEqual(DEFAULT_SETTINGS.linkTypeOverrides, {});
  });

  test('default workdays and holidays are copies, not the shared default arrays', () => {
    const s = sanitizeSettings();
    assert.notEqual(s.workdays, DEFAULT_SETTINGS.workdays);
    assert.notEqual(s.holidays, DEFAULT_SETTINGS.holidays);
  });

  test('unknown keys are dropped at every level', () => {
    const s = sanitizeSettings({ evil: 1, __proto__: { polluted: true }, alerts: { webhook: 'http://x' }, readiness: { sql: 'drop' } });
    assert.equal(s.evil, undefined);
    assert.equal(s.polluted, undefined);
    assert.equal(s.alerts.webhook, undefined);
    assert.equal(s.readiness.sql, undefined);
    assert.equal({}.polluted, undefined);
  });

  test('workdays outside 0..6, fractions and junk are dropped; duplicates removed; sorted', () => {
    assert.deepEqual(sanitizeSettings({ workdays: [5, 7, -1, 1.5, '3', 'mon', null, 5, 0] }).workdays, [0, 3, 5]);
  });

  test('an empty or all-invalid workday list falls back to Monday to Friday', () => {
    assert.deepEqual(sanitizeSettings({ workdays: [] }).workdays, [1, 2, 3, 4, 5]);
    assert.deepEqual(sanitizeSettings({ workdays: [8, 9] }).workdays, [1, 2, 3, 4, 5]);
    assert.deepEqual(sanitizeSettings({ workdays: 'weekdays' }).workdays, [1, 2, 3, 4, 5]);
  });

  test('impossible holiday dates are dropped', () => {
    const s = sanitizeSettings({ holidays: ['2027-02-30', '2027-13-01', '2027-04-31', '2026-02-29', '2028-02-29', '2027-00-10'] });
    assert.deepEqual(s.holidays, ['2028-02-29']);
  });

  test('holidays must be plain YYYY-MM-DD; timestamps and other formats are dropped', () => {
    const s = sanitizeSettings({ holidays: ['2027-12-25T00:00:00Z', '25/12/2027', '2027-1-1', 20271225, '', null, 'christmas'] });
    assert.deepEqual(s.holidays, []);
  });

  test('holidays may be objects with a date, are trimmed, de-duplicated and sorted', () => {
    const s = sanitizeSettings({ holidays: [{ date: '2027-12-25', name: 'Christmas' }, ' 2027-01-01 ', '2027-12-25', { name: 'no date' }] });
    assert.deepEqual(s.holidays, ['2027-01-01', '2027-12-25']);
  });

  test('at most 366 holidays are kept', () => {
    const many = Array.from({ length: 400 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10));
    assert.equal(sanitizeSettings({ holidays: many }).holidays.length, 366);
  });

  test('a holidays value that is not a list gives no holidays', () => {
    assert.deepEqual(sanitizeSettings({ holidays: '2027-12-25' }).holidays, []);
  });

  test('numbers are clamped to their ranges and rounded', () => {
    const s = sanitizeSettings({ defaultEstimateDays: 0, tightThresholdDays: 99, hoursPerDay: 7.6, pointsPerDay: -3 });
    assert.equal(s.defaultEstimateDays, 1);
    assert.equal(s.tightThresholdDays, 10);
    assert.equal(s.hoursPerDay, 8);
    assert.equal(s.pointsPerDay, 1);
  });

  test('non-numbers fall back to defaults, numeric strings are accepted', () => {
    const s = sanitizeSettings({ defaultEstimateDays: 'lots', tightThresholdDays: '3', hoursPerDay: Infinity, pointsPerDay: NaN });
    assert.equal(s.defaultEstimateDays, 2);
    assert.equal(s.tightThresholdDays, 3);
    assert.equal(s.hoursPerDay, 8);
    assert.equal(s.pointsPerDay, 1);
  });

  test('tightThresholdDays may be zero', () => {
    assert.equal(sanitizeSettings({ tightThresholdDays: 0 }).tightThresholdDays, 0);
  });

  test('link type overrides keep only known meanings and short names', () => {
    const long = 'x'.repeat(61);
    const s = sanitizeSettings({ linkTypeOverrides: { Relates: 'blocks', Needs: 'dependsOn', Blocks: null, Clones: '', Bad: 'explode', [long]: 'blocks' } });
    assert.deepEqual(s.linkTypeOverrides, { Relates: 'blocks', Needs: 'dependsOn', Blocks: null, Clones: null });
  });

  test('alert options: scope must be known, booleans are coerced, counts clamped', () => {
    const s = sanitizeSettings({ alerts: { enabled: 0, scope: 'all', notifyOnTight: 'yes', minDelayDays: 100, maxCommentsPerSlip: 0, recoveryNotes: false, newBlockers: null, dailySweep: false } });
    assert.equal(s.alerts.enabled, false);
    assert.equal(s.alerts.scope, 'crossTeam');
    assert.equal(s.alerts.notifyOnTight, true);
    assert.equal(s.alerts.minDelayDays, 20);
    assert.equal(s.alerts.maxCommentsPerSlip, 1);
    assert.equal(s.alerts.recoveryNotes, false);
    assert.equal(s.alerts.newBlockers, false);
    assert.equal(s.alerts.dailySweep, false);
    assert.equal(s.alerts.mentionAssignee, true);
  });

  test('scope everyone is kept', () => {
    assert.equal(sanitizeSettings({ alerts: { scope: 'everyone' } }).alerts.scope, 'everyone');
  });

  test('maxCommentsPerSlip is capped at 25', () => {
    assert.equal(sanitizeSettings({ alerts: { maxCommentsPerSlip: 1000 } }).alerts.maxCommentsPerSlip, 25);
  });

  test('readiness: only known checks can be disabled, numbers clamped', () => {
    const s = sanitizeSettings({ readiness: { staleDays: 0, freezeDays: 99, disabledChecks: ['bugs', 'nonsense', 'stale', 7] } });
    assert.equal(s.readiness.staleDays, 1);
    assert.equal(s.readiness.freezeDays, 30);
    assert.deepEqual(s.readiness.disabledChecks, ['bugs', 'stale']);
  });

  test('a disabledChecks value that is not a list disables nothing', () => {
    assert.deepEqual(sanitizeSettings({ readiness: { disabledChecks: 'bugs' } }).readiness.disabledChecks, []);
  });

  test('hierarchy can be switched off', () => {
    assert.equal(sanitizeSettings({ hierarchy: false }).hierarchy, false);
    assert.equal(sanitizeSettings({ hierarchy: undefined }).hierarchy, true);
  });

  test('cleaning is idempotent', () => {
    const once = sanitizeSettings({ workdays: [1, 3], holidays: ['2027-12-25'], alerts: { scope: 'everyone', maxCommentsPerSlip: 3 }, readiness: { disabledChecks: ['bugs'] } });
    assert.deepEqual(sanitizeSettings(once), once);
  });
});

describe('getSettings / saveSettings', () => {
  test('a fresh store gives the defaults', async () => {
    assert.deepEqual(await getSettings(new MemoryStore()), DEFAULT_SETTINGS);
  });

  test('saving stores the cleaned version and returns it', async () => {
    const store = new MemoryStore();
    const saved = await saveSettings(store, { tightThresholdDays: 4, junk: true });
    assert.equal(saved.tightThresholdDays, 4);
    assert.equal(saved.junk, undefined);
    assert.deepEqual(await getSettings(store), saved);
    assert.deepEqual([...store.data.keys()], ['settings:v1']);
  });

  test('garbage written straight into storage is cleaned when read', async () => {
    const store = new MemoryStore();
    await store.set('settings:v1', { workdays: [42], holidays: ['2027-02-30'], alerts: { scope: 'x' } });
    const s = await getSettings(store);
    assert.deepEqual(s.workdays, [1, 2, 3, 4, 5]);
    assert.deepEqual(s.holidays, []);
    assert.equal(s.alerts.scope, 'crossTeam');
  });
});

// ---------------------------------------------------------------- decisions

describe('decisions', () => {
  const base = { versionId: '10000', versionName: 'Checkout 3.0', projectKey: 'PAY', snapshot: { verdict: 'atRisk' } };

  test('only go, goWithRisks and noGo are accepted', async () => {
    const store = new MemoryStore();
    for (const decision of ['go', 'goWithRisks', 'noGo']) await recordDecision(store, { ...base, decision, now: Date.UTC(2027, 0, 4) + decision.length });
    for (const decision of ['GO', 'yes', '', undefined]) await assert.rejects(recordDecision(store, { ...base, decision }), /Decision must be/);
  });

  test('a record keeps a trimmed note, a minimal user and an ISO time', async () => {
    const store = new MemoryStore();
    const now = Date.UTC(2027, 0, 4, 10, 30);
    const r = await recordDecision(store, { ...base, decision: 'go', note: 'n'.repeat(3000), user: { accountId: 'u1', displayName: 'Lee', email: 'secret@example.com' }, now });
    assert.equal(r.note.length, 2000);
    assert.deepEqual(r.user, { accountId: 'u1', displayName: 'Lee' });
    assert.equal(r.at, '2027-01-04T10:30:00.000Z');
    assert.equal(r.versionId, '10000');
  });

  test('no note and no user are stored as empty', async () => {
    const r = await recordDecision(new MemoryStore(), { ...base, decision: 'noGo', now: 1 });
    assert.equal(r.note, '');
    assert.equal(r.user, null);
  });

  test('a user without a display name keeps null for it', async () => {
    const r = await recordDecision(new MemoryStore(), { ...base, decision: 'noGo', user: { accountId: 'u2' }, now: 1 });
    assert.deepEqual(r.user, { accountId: 'u2', displayName: null });
  });

  test('a version\'s decisions list newest first', async () => {
    const store = new MemoryStore();
    const t = Date.UTC(2027, 0, 4);
    await recordDecision(store, { ...base, decision: 'noGo', note: 'first', now: t });
    await recordDecision(store, { ...base, decision: 'goWithRisks', note: 'second', now: t + 60_000 });
    await recordDecision(store, { ...base, decision: 'go', note: 'third', now: t + 120_000 });
    assert.deepEqual((await listDecisions(store, '10000')).map((d) => d.note), ['third', 'second', 'first']);
  });

  test('the limit keeps the newest', async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 5; i += 1) await recordDecision(store, { ...base, decision: 'go', note: String(i), now: 1000 + i });
    assert.deepEqual((await listDecisions(store, '10000', 2)).map((d) => d.note), ['4', '3']);
  });

  test('versions do not see each other\'s decisions, but the log sees all', async () => {
    const store = new MemoryStore();
    await recordDecision(store, { ...base, decision: 'go', now: 1000 });
    await recordDecision(store, { ...base, versionId: '10001', projectKey: 'APP', decision: 'noGo', now: 2000 });
    assert.equal((await listDecisions(store, '10000')).length, 1);
    assert.equal((await listDecisions(store, '10001')).length, 1);
    const all = await listAllDecisions(store);
    assert.deepEqual(all.map((d) => d.projectKey), ['APP', 'PAY']);
    assert.equal(all[0].snapshot, undefined, 'the log keeps a summary, not the full evidence');
  });

  test('version id prefixes do not leak: 1000 does not list 10000', async () => {
    const store = new MemoryStore();
    await recordDecision(store, { ...base, versionId: '10000', decision: 'go', now: 1 });
    assert.deepEqual(await listDecisions(store, '1000'), []);
  });

  test('two decisions recorded in the same millisecond are both kept', async () => {
    const store = new MemoryStore();
    await recordDecision(store, { ...base, decision: 'go', now: 5000 });
    await recordDecision(store, { ...base, versionId: '10001', decision: 'noGo', now: 5000 });
    assert.equal((await listAllDecisions(store)).length, 2);
  });
});

// ------------------------------------------------------------ alert dedupe

describe('alert dedupe', () => {
  test('a key is unknown until it is marked', async () => {
    const store = new MemoryStore();
    assert.equal(await wasAlerted(store, 'alert:A-1:B-1:2027-01-10'), false);
    await markAlerted(store, 'alert:A-1:B-1:2027-01-10', { sourceKey: 'B-1' });
    assert.equal(await wasAlerted(store, 'alert:A-1:B-1:2027-01-10'), true);
    assert.equal(await wasAlerted(store, 'alert:A-1:B-1:2027-01-11'), false);
  });

  test('the stored value records when, plus what was passed', async () => {
    const store = new MemoryStore();
    const before = Date.now();
    await markAlerted(store, 'k', { sourceKey: 'B-1', delayDays: 3 });
    const v = await store.get('k');
    assert.equal(v.sourceKey, 'B-1');
    assert.equal(v.delayDays, 3);
    assert.ok(Date.parse(v.at) >= before - 1000);
  });

  test('alert keys are written with a 90-day expiry so old warnings age out', async () => {
    const store = spyStore();
    await markAlerted(store, 'alert:x', {});
    assert.deepEqual(store.writes[0].options, { ttl: { value: 90, unit: 'DAYS' } });
  });

  test('once the store has expired a key, the same alert can be sent again', async () => {
    const store = new MemoryStore();
    await markAlerted(store, 'alert:x', {});
    await store.delete('alert:x'); // what the platform does when the TTL runs out
    assert.equal(await wasAlerted(store, 'alert:x'), false);
  });
});

// ------------------------------------------------------------ activity log

describe('activity log', () => {
  test('entries list newest first with their time', async () => {
    const store = new MemoryStore();
    await logActivity(store, { kind: 'slip', n: 1 }, Date.UTC(2027, 0, 4, 9));
    await logActivity(store, { kind: 'recovery', n: 2 }, Date.UTC(2027, 0, 4, 10));
    const list = await listActivity(store);
    assert.deepEqual(list.map((e) => e.n), [2, 1]);
    assert.equal(list[0].at, '2027-01-04T10:00:00.000Z');
  });

  test('the list is capped by its limit, keeping the newest', async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 60; i += 1) await logActivity(store, { n: i }, 10_000 + i);
    const list = await listActivity(store);
    assert.equal(list.length, 50);
    assert.equal(list[0].n, 59);
    assert.equal(list[49].n, 10);
    assert.equal((await listActivity(store, 5)).length, 5);
  });

  test('activity entries expire like alert keys', async () => {
    const store = spyStore();
    await logActivity(store, { kind: 'slip' }, 1);
    assert.deepEqual(store.writes[0].options, { ttl: { value: 90, unit: 'DAYS' } });
  });

  test('the entry\'s own fields cannot be shadowed by the time stamp', async () => {
    const store = new MemoryStore();
    await logActivity(store, { at: 'custom' }, 1);
    assert.equal((await listActivity(store))[0].at, 'custom');
  });

  test('an empty log is an empty list', async () => {
    assert.deepEqual(await listActivity(new MemoryStore()), []);
  });

  test('two entries logged in the same millisecond are both kept', async () => {
    const store = new MemoryStore();
    await logActivity(store, { n: 1 }, 7000);
    await logActivity(store, { n: 2 }, 7000);
    assert.equal((await listActivity(store)).length, 2);
  });
});
