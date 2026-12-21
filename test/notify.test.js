import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addWorkdays } from '../src/core/dates.js';
import { DependencyGraph } from '../src/core/graph.js';
import { simulateSlip } from '../src/core/impact.js';
import {
  issueUrl,
  describeChange,
  buildSlipComment,
  buildHeadsUpComment,
  missedDate,
  buildRecoveryComment,
  buildNewBlockerComment,
  adfToText,
  slipCommentText,
  alertKey,
} from '../src/core/notify.js';
import { demoNodes, DEMO_SLIP } from '../src/demo/spec.js';

const MONDAY = '2027-01-04';
const SITE = 'https://acme.atlassian.net';
const AISHA = { accountId: 'acc-1', displayName: 'Aisha' };

/** Checks the parts of ADF Ripple relies on: a doc of paragraphs holding inline nodes. */
function assertValidAdf(doc) {
  assert.equal(doc.type, 'doc');
  assert.equal(doc.version, 1);
  assert.ok(Array.isArray(doc.content) && doc.content.length > 0);
  for (const p of doc.content) {
    assert.equal(p.type, 'paragraph');
    assert.ok(Array.isArray(p.content) && p.content.length > 0);
    for (const n of p.content) {
      assert.ok(['text', 'mention', 'inlineCard'].includes(n.type), `unexpected node ${n.type}`);
      if (n.type === 'text') {
        assert.equal(typeof n.text, 'string');
        assert.ok(n.text.length > 0, 'ADF text nodes must not be empty');
        if (n.marks) for (const m of n.marks) assert.ok(['strong', 'em'].includes(m.type));
      }
      if (n.type === 'mention') assert.ok(n.attrs.id && n.attrs.text.startsWith('@'));
      if (n.type === 'inlineCard') assert.match(n.attrs.url, /^https:\/\//);
    }
  }
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(doc)));
}

const inlineNodes = (doc) => doc.content.flatMap((p) => p.content);
const mentions = (doc) => inlineNodes(doc).filter((n) => n.type === 'mention');
const cards = (doc) => inlineNodes(doc).filter((n) => n.type === 'inlineCard');

const lateAffected = (extra = {}) => ({
  key: 'APP-1', chain: ['PAY-3', 'PLAT-1'], afterState: 'late', afterFinish: '2027-01-21',
  needBy: '2027-01-19', delayDays: 5, slack: -2, assignee: AISHA, ...extra,
});
const slipArgs = (extra = {}) => ({ source: { key: 'PLAT-1' }, affected: lateAffected(), change: { kind: 'due', from: '2027-01-12', to: '2027-01-19' }, siteUrl: SITE, ...extra });

// ------------------------------------------------------------------ issueUrl

const urlCases = [
  ['plain site', SITE, 'K-1', 'https://acme.atlassian.net/browse/K-1'],
  ['site with a trailing slash', `${SITE}/`, 'K-1', 'https://acme.atlassian.net/browse/K-1'],
  ['no site', null, 'K-1', null],
  ['empty site', '', 'K-1', null],
];
for (const [name, site, key, expected] of urlCases) {
  test(`issueUrl: ${name}`, () => assert.equal(issueUrl(site, key), expected));
}

// ------------------------------------------------------------ describeChange

const changeCases = [
  ['no change', null, 'its forecast moved'],
  ['due date moved', { kind: 'due', from: '2027-01-12', to: '2027-01-19' }, 'its due date moved from 2027-01-12 to 2027-01-19'],
  ['due date removed', { kind: 'due', from: '2027-01-12', to: null }, 'its due date (2027-01-12) was removed'],
  ['due date set for the first time', { kind: 'due', from: null, to: '2027-01-19' }, 'its due date was set to 2027-01-19'],
  ['moved to a sprint', { kind: 'sprint', from: 'Sprint 4', to: 'Sprint 5' }, 'it moved to sprint "Sprint 5"'],
  ['taken out of a sprint', { kind: 'sprint', from: 'Sprint 4', to: null }, 'it was taken out of sprint "Sprint 4"'],
  ['linked as a blocker', { kind: 'link' }, 'it was linked as a new blocker'],
  ['due date passed', { kind: 'overdue', from: '2027-01-01' }, 'its due date (2027-01-01) passed and it is not done'],
  ['reopened status', { kind: 'status', from: 'Done', to: 'In Progress', reopened: true }, 'it moved back to "In Progress"'],
  ['status with no reopened flag reads as moved back', { kind: 'status', from: 'Done', to: 'To Do' }, 'it moved back to "To Do"'],
  ['status explicitly not reopened', { kind: 'status', from: 'To Do', to: 'Blocked', reopened: false }, 'it moved to "Blocked"'],
  ['done', { kind: 'done', from: 'In Progress', to: 'Done' }, 'it is done'],
  ['unknown kind', { kind: 'priority', from: 'Low', to: 'High' }, 'its forecast moved'],
];
for (const [name, change, expected] of changeCases) {
  test(`describeChange: ${name}`, () => assert.equal(describeChange(change), expected));
}

// ----------------------------------------------------------- slip comment

test('slip comment: valid ADF with a mention, a link card and an italic sign-off', () => {
  const doc = buildSlipComment(slipArgs());
  assertValidAdf(doc);
  assert.equal(doc.content.length, 4);
  assert.deepEqual(mentions(doc).map((m) => m.attrs), [{ id: 'acc-1', text: '@Aisha' }]);
  assert.deepEqual(cards(doc).map((c) => c.attrs.url), ['https://acme.atlassian.net/browse/PLAT-1']);
  const last = doc.content.at(-1).content;
  assert.ok(last.every((n) => n.marks?.[0]?.type === 'em'));
});

test('slip comment: reads as plain text with the cause, the chain and the dates', () => {
  const text = adfToText(buildSlipComment(slipArgs()));
  const lines = text.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '@Aisha Heads up: https://acme.atlassian.net/browse/PLAT-1, which this issue waits on (through PAY-3), slipped because its due date moved from 2027-01-12 to 2027-01-19.');
  assert.equal(lines[1], "This puts APP-1 at risk: it can't finish before 2027-01-21, and it's needed by 2027-01-19.");
  assert.equal(lines[2], 'You may want to agree a new date with the other team, re-plan this issue, or flag it for the release.');
  assert.equal(lines[3], 'Sent by Ripple · it only comments when a dependency moves your dates.');
});

test('slip comment: no mention when mentions are turned off', () => {
  const doc = buildSlipComment(slipArgs({ mentionAssignee: false }));
  assert.equal(mentions(doc).length, 0);
  assert.match(adfToText(doc), /^Heads up: /);
});

test('slip comment: no mention when the assignee has no account id', () => {
  const doc = buildSlipComment(slipArgs({ affected: lateAffected({ assignee: { displayName: 'Ghost' } }) }));
  assert.equal(mentions(doc).length, 0);
});

test('slip comment: no mention for an unassigned issue', () => {
  assert.equal(mentions(buildSlipComment(slipArgs({ affected: lateAffected({ assignee: null }) }))).length, 0);
});

test('slip comment: a mention with no display name falls back to @owner', () => {
  const doc = buildSlipComment(slipArgs({ affected: lateAffected({ assignee: { accountId: 'acc-2' } }) }));
  assert.equal(mentions(doc)[0].attrs.text, '@owner');
});

test('slip comment: with no site URL the source key is bold instead of a card', () => {
  const doc = buildSlipComment(slipArgs({ siteUrl: null }));
  assertValidAdf(doc);
  assert.equal(cards(doc).length, 0);
  const bold = inlineNodes(doc).find((n) => n.marks?.[0]?.type === 'strong');
  assert.equal(bold.text, 'PLAT-1');
});

test('slip comment: a trailing slash on the site URL is not doubled', () => {
  const doc = buildSlipComment(slipArgs({ siteUrl: `${SITE}/` }));
  assert.equal(cards(doc)[0].attrs.url, 'https://acme.atlassian.net/browse/PLAT-1');
});

const viaCases = [
  ['a direct blocker has no "through"', ['PLAT-1'], ''],
  ['one issue in between', ['PAY-3', 'PLAT-1'], ' (through PAY-3)'],
  ['two issues in between read from the source outwards', ['PAY-3', 'PAY-1', 'PLAT-1'], ' (through PAY-1 → PAY-3)'],
  ['source not in the chain', ['PAY-3'], ''],
  ['no chain at all', [], ''],
];
for (const [name, chain, via] of viaCases) {
  test(`slip comment: ${name}`, () => {
    const first = adfToText(buildSlipComment(slipArgs({ affected: lateAffected({ chain }), mentionAssignee: false }))).split('\n')[0];
    assert.equal(first, `Heads up: https://acme.atlassian.net/browse/PLAT-1, which this issue waits on${via}, slipped because its due date moved from 2027-01-12 to 2027-01-19.`);
  });
}

test('slip comment: a late issue with no need-by date says it is later than planned', () => {
  const text = adfToText(buildSlipComment(slipArgs({ affected: lateAffected({ needBy: null }) })));
  assert.match(text, /can't finish before 2027-01-21, which is later than planned\./);
});

test('slip comment: an issue that moved but is not late gets a calm note', () => {
  const affected = lateAffected({ afterState: 'tight', delayDays: 2, slack: 1, needBy: '2027-01-22' });
  const lines = adfToText(buildSlipComment(slipArgs({ affected }))).split('\n');
  assert.equal(lines[1], 'APP-1 can now finish 2027-01-21 at the earliest, 2 working days later than before. It still has 1 working day of slack before 2027-01-22.');
  assert.equal(lines[2], 'No action needed yet. Ripple will tell you if it gets tighter.');
});

test('slip comment: singular delay and plural slack wording', () => {
  const affected = lateAffected({ afterState: 'onTrack', delayDays: 1, slack: 4, needBy: '2027-01-27' });
  const line = adfToText(buildSlipComment(slipArgs({ affected }))).split('\n')[1];
  assert.equal(line, 'APP-1 can now finish 2027-01-21 at the earliest, 1 working day later than before. It still has 4 working days of slack before 2027-01-27.');
});

test('slip comment: not late and no need-by date ends after the delay', () => {
  const affected = lateAffected({ afterState: 'noDeadline', delayDays: 3, slack: null, needBy: null });
  const line = adfToText(buildSlipComment(slipArgs({ affected }))).split('\n')[1];
  assert.equal(line, 'APP-1 can now finish 2027-01-21 at the earliest, 3 working days later than before.');
});

test('slip comment: every change kind produces valid ADF', () => {
  for (const [, change] of changeCases) assertValidAdf(buildSlipComment(slipArgs({ change })));
});

test('slipCommentText: the same text as adfToText of the comment', () => {
  const args = slipArgs();
  assert.equal(slipCommentText(args), adfToText(buildSlipComment(args)));
});

test('slip comment: built from a real simulated slip on the demo story', () => {
  const nodes = demoNodes({ today: MONDAY, addWorkdays });
  const graph = new DependencyGraph(nodes);
  const source = nodes.find((n) => n.ref === DEMO_SLIP.ref);
  const sim = simulateSlip(graph, source.key, { shiftDays: DEMO_SLIP.shiftDays }, { today: MONDAY });
  for (const affected of sim.affected.filter((a) => !a.isSource)) {
    const doc = buildSlipComment({ source: { key: source.key }, affected, change: { kind: 'due', from: 'a', to: 'b' }, siteUrl: SITE });
    assertValidAdf(doc);
    const text = adfToText(doc);
    assert.ok(text.includes(affected.key), text);
    assert.ok(!/undefined|null|NaN/.test(text), text);
  }
});

// -------------------------------------------------------- recovery comment

const improved = (extra = {}) => ({ key: 'APP-1', afterState: 'tight', afterFinish: '2027-01-15', gainDays: 4, needBy: '2027-01-19', assignee: AISHA, ...extra });

test('recovery comment: valid ADF, back on track', () => {
  const doc = buildRecoveryComment({ source: { key: 'PLAT-1' }, improved: improved(), change: { kind: 'done' }, siteUrl: SITE });
  assertValidAdf(doc);
  assert.equal(doc.content.length, 3);
  const lines = adfToText(doc).split('\n');
  assert.equal(lines[0], '@Aisha Good news: https://acme.atlassian.net/browse/PLAT-1 has recovered, because it is done.');
  assert.equal(lines[1], 'APP-1 is back on track: it can finish 2027-01-15, needed by 2027-01-19.');
  assert.equal(lines[2], 'Sent by Ripple · following up on its earlier warning.');
});

test('recovery comment: better but still late', () => {
  const text = adfToText(buildRecoveryComment({ source: { key: 'PLAT-1' }, improved: improved({ afterState: 'late', gainDays: 1 }), change: null, siteUrl: SITE }));
  assert.match(text, /APP-1 can now finish 2027-01-15, 1 working day sooner, but it's still late for 2027-01-19\./);
  assert.match(text, /because its forecast moved\./);
});

test('recovery comment: no need-by and no site', () => {
  const doc = buildRecoveryComment({ source: { key: 'PLAT-1' }, improved: improved({ needBy: null }), change: { kind: 'due', from: '2027-01-19', to: '2027-01-12' }, siteUrl: null, mentionAssignee: false });
  assertValidAdf(doc);
  assert.equal(mentions(doc).length, 0);
  assert.equal(cards(doc).length, 0);
  assert.equal(adfToText(doc).split('\n')[1], 'APP-1 is back on track: it can finish 2027-01-15.');
});

// ------------------------------------------------------ new blocker comment

const blockerArgs = (extra = {}) => ({
  blocker: { key: 'PLAT-2', finish: '2027-01-14', unplanned: false },
  target: { key: 'PAY-2', afterFinish: '2027-01-18', needBy: '2027-01-15', delayDays: 3, assignee: { accountId: 'acc-3', displayName: 'Marco' } },
  siteUrl: SITE,
  ...extra,
});

test('new blocker comment: valid ADF that says when the blocker lands and what it costs', () => {
  const doc = buildNewBlockerComment(blockerArgs());
  assertValidAdf(doc);
  const lines = adfToText(doc).split('\n');
  assert.equal(lines[0], '@Marco Heads up: https://acme.atlassian.net/browse/PLAT-2 was just linked as a blocker of this issue. It is forecast to finish 2027-01-14.');
  assert.equal(lines[1], "So PAY-2 can't finish before 2027-01-18, and it's needed by 2027-01-15: 3 working days later than before.");
  assert.equal(lines.length, 4, 'no line about other issues when none move');
});

test('new blocker comment: an unplanned blocker is flagged as a guess', () => {
  const text = adfToText(buildNewBlockerComment(blockerArgs({ blocker: { key: 'PLAT-2', finish: '2027-01-06', unplanned: true } })));
  assert.match(text, /forecast to finish 2027-01-06 \(it has no due date, so that is a guess\)\./);
});

test('new blocker comment: one delay day and no need-by', () => {
  const target = { key: 'PAY-2', afterFinish: '2027-01-18', needBy: null, delayDays: 1 };
  const line = adfToText(buildNewBlockerComment(blockerArgs({ target }))).split('\n')[1];
  assert.equal(line, "So PAY-2 can't finish before 2027-01-18: 1 working day later than before.");
});

const othersCases = [
  ['six other issues', ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6'], 'This also moves 6 issues that wait on PAY-2: A-1, A-2, A-3, A-4, A-5, A-6.'],
  ['seven other issues are cut', ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'], 'This also moves 7 issues that wait on PAY-2: A-1, A-2, A-3, A-4, A-5, A-6 and more.'],
];
for (const [name, others, expected] of othersCases) {
  test(`new blocker comment: ${name}`, () => {
    const doc = buildNewBlockerComment(blockerArgs({ others }));
    assertValidAdf(doc);
    assert.equal(adfToText(doc).split('\n')[2], expected);
  });
}

test('new blocker comment: one other issue uses the singular verb', () => {
  const doc = buildNewBlockerComment(blockerArgs({ others: ['PAY-3'] }));
  assertValidAdf(doc);
  assert.equal(adfToText(doc).split('\n')[2], 'This also moves 1 issue that waits on PAY-2: PAY-3.');
});

test('new blocker comment: no mention when turned off, bold key with no site', () => {
  const doc = buildNewBlockerComment(blockerArgs({ mentionAssignee: false, siteUrl: null }));
  assert.equal(mentions(doc).length, 0);
  assert.equal(inlineNodes(doc).find((n) => n.marks?.[0]?.type === 'strong').text, 'PLAT-2');
});

// ---------------------------------------------------------------- adfToText

test('adfToText: paragraphs become lines, inline nodes join without spaces', () => {
  const doc = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'x', text: '@Kim' } }, { type: 'text', text: ' see ' }, { type: 'inlineCard', attrs: { url: 'https://s/browse/K-1' } }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Bye', marks: [{ type: 'em' }] }] },
    ],
  };
  assert.equal(adfToText(doc), '@Kim see https://s/browse/K-1\nBye');
});

test('adfToText: an empty doc is an empty string', () => {
  assert.equal(adfToText({ type: 'doc', version: 1, content: [] }), '');
});

test('adfToText: nodes with no content are skipped', () => {
  assert.equal(adfToText({ type: 'doc', version: 1, content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }), '\nx');
});

// ------------------------------------------------------------------ alertKey

test('alertKey: has a fixed, readable shape', () => {
  assert.equal(alertKey('PLAT-1', 'APP-1', '2027-01-21'), 'alert:APP-1:PLAT-1:2027-01-21');
});

test('alertKey: the same slip gives the same key every time', () => {
  assert.equal(alertKey('PLAT-1', 'APP-1', '2027-01-21'), alertKey('PLAT-1', 'APP-1', '2027-01-21'));
});

test('alertKey: any difference gives a different key', () => {
  const keys = [
    alertKey('PLAT-1', 'APP-1', '2027-01-21'),
    alertKey('PLAT-1', 'APP-1', '2027-01-22'), // moved again
    alertKey('PLAT-2', 'APP-1', '2027-01-21'), // other source
    alertKey('PLAT-1', 'APP-2', '2027-01-21'), // other target
    alertKey('APP-1', 'PLAT-1', '2027-01-21'), // swapped
    alertKey('PLAT-12', 'APP-1', '2027-01-21'),
  ];
  assert.equal(new Set(keys).size, keys.length);
});

test('alertKey: keys for one target and source share a prefix that excludes look-alike sources', () => {
  const prefix = 'alert:APP-1:PLAT-1:';
  assert.ok(alertKey('PLAT-1', 'APP-1', '2027-01-21').startsWith(prefix));
  assert.ok(!alertKey('PLAT-12', 'APP-1', '2027-01-21').startsWith(prefix));
});

// ---------------------------------------------------------- warning lead time

test('slip comment: says how much warning the team is getting', () => {
  const args = slipArgs();
  const doc = buildSlipComment({ ...args, affected: { ...args.affected, needBy: '2027-01-22', noticeDays: 9 } });
  assertValidAdf(doc);
  assert.match(adfToText(doc), /You're hearing this 9 working days before 2027-01-22/);
});

test('slip comment: one working day of warning is singular', () => {
  const args = slipArgs();
  const text = adfToText(buildSlipComment({ ...args, affected: { ...args.affected, needBy: '2027-01-05', noticeDays: 1 } }));
  assert.match(text, /1 working day before/);
});

test('slip comment: no lead-time line without a date or with no time left', () => {
  const args = slipArgs();
  for (const extra of [{ noticeDays: null }, { noticeDays: 0 }, { noticeDays: 4, needBy: null }]) {
    const text = adfToText(buildSlipComment({ ...args, affected: { ...args.affected, ...extra } }));
    assert.doesNotMatch(text, /You're hearing this/);
  }
});

test('new-blocker comment: says how much warning the team is getting', () => {
  const doc = buildNewBlockerComment({ blocker: { key: 'PLAT-1', finish: '2027-01-13' }, target: { key: 'PAY-4', afterFinish: '2027-01-15', needBy: '2027-01-11', delayDays: 3, noticeDays: 14 }, siteUrl: null, mentionAssignee: false });
  assert.match(adfToText(doc), /You're hearing this 14 working days before 2027-01-11, at planning time\./);
  const none = buildNewBlockerComment({ blocker: { key: 'PLAT-1', finish: '2027-01-13' }, target: { key: 'PAY-4', afterFinish: '2027-01-15', needBy: '2027-01-11', delayDays: 3, noticeDays: null }, siteUrl: null });
  assert.doesNotMatch(adfToText(none), /You're hearing this/);
});

// ------------------------------------------------- which date the issue misses

test('missedDate: its own due date when the slip pushes it past that first', () => {
  assert.equal(missedDate({ pastDue: true, dueDate: '2026-12-30', needBy: '2027-01-01' }), '2026-12-30');
  assert.equal(missedDate({ pastDue: false, dueDate: '2026-12-30', needBy: '2027-01-01' }), '2027-01-01');
  assert.equal(missedDate({ pastDue: true, dueDate: '2027-01-05', needBy: '2027-01-01' }), '2027-01-01');
  assert.equal(missedDate({ pastDue: true, dueDate: '2026-12-30', needBy: null }), '2026-12-30');
  assert.equal(missedDate({}), null);
});

test('slip comment: past its own due date reads as that, not "needed by" a later day', () => {
  const args = slipArgs();
  const a = { ...args.affected, afterState: 'late', afterFinish: '2027-01-01', needBy: '2027-01-01', dueDate: '2026-12-30', pastDue: true, noticeDays: 7 };
  const t = adfToText(buildSlipComment({ ...args, affected: a }));
  assert.match(t, /can't finish before 2027-01-01, past its own due date 2026-12-30\./);
  assert.doesNotMatch(t, /needed by 2027-01-01\./);
  assert.match(t, /7 working days before 2026-12-30/);
});

test('slip comment: past due with a later need says both', () => {
  const args = slipArgs();
  const a = { ...args.affected, afterState: 'late', afterFinish: '2027-01-12', needBy: '2027-01-11', dueDate: '2026-12-30', pastDue: true };
  assert.match(adfToText(buildSlipComment({ ...args, affected: a })), /past its own due date 2026-12-30 \(the work waiting on it needs it by 2027-01-11\)/);
});

test('heads-up comment: past its own due date', () => {
  const t = adfToText(buildHeadsUpComment({ source: { key: 'PLT-2' }, affected: { key: 'PAY-2', afterState: 'late', afterFinish: '2027-01-01', needBy: '2027-01-01', dueDate: '2026-12-30', pastDue: true, noticeDays: 6 }, how: 'slip 5 working days', mentionAssignee: false }));
  assert.match(t, /PAY-2 can't finish before 2027-01-01, past its own due date 2026-12-30\./);
  assert.match(t, /6 working days before 2026-12-30/);
});
