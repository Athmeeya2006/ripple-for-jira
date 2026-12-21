import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIssue, discoverFields, fieldsFor, addedToVersionAt, BASE_FIELDS } from '../src/core/normalize.js';

const FIELD_MAP = { sprint: 'customfield_10020', storyPoints: 'customfield_10016', team: 'customfield_10001', startDate: 'customfield_10015' };
const HOUR = 3600;

const raw = (fields = {}, extra = {}) => ({ id: '10001', key: 'PAY-1', fields, ...extra });
const norm = (fields, settings) => normalizeIssue(raw(fields), FIELD_MAP, settings);

/** A full issue as GET /rest/api/3/search returns it, trimmed to what Ripple reads. */
const FULL = raw({
  summary: 'Card tokenisation service',
  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  issuetype: { name: 'Story', iconUrl: 'https://example.test/story.svg', hierarchyLevel: 0 },
  priority: { name: 'High', iconUrl: 'https://example.test/high.svg' },
  assignee: { accountId: 'acc-1', displayName: 'Marco Silva', avatarUrls: { '24x24': 'https://example.test/m.png' } },
  project: { id: '30001', key: 'PAY', name: 'Payments', avatarUrls: { '24x24': 'https://example.test/pay.png' } },
  duedate: '2027-01-15',
  fixVersions: [{ id: '9', name: 'Checkout 3.0', released: false, releaseDate: '2027-01-29' }, { id: '8', name: '2.9', released: true }],
  resolutiondate: null,
  updated: '2027-01-04T09:00:00.000+0000',
  created: '2026-12-01T09:00:00.000+0000',
  timeoriginalestimate: 24 * HOUR,
  timeestimate: 12 * HOUR,
  parent: { key: 'PAY-9' },
  customfield_10001: { id: 'team-1', name: 'Payments squad' },
  customfield_10015: '2027-01-06',
  issuelinks: [
    { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'APP-1', fields: { summary: 'Save card', status: { name: 'To Do', statusCategory: { key: 'new' } } } } },
    { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'PLAT-1' } },
  ],
});

// ---------------------------------------------------------------- a full issue

test('normalize: identity, summary and project come straight across', () => {
  const n = normalizeIssue(FULL, FIELD_MAP);
  assert.equal(n.id, '10001');
  assert.equal(n.key, 'PAY-1');
  assert.equal(n.summary, 'Card tokenisation service');
  assert.deepEqual(n.project, { id: '30001', key: 'PAY', name: 'Payments', avatarUrl: 'https://example.test/pay.png' });
});

test('normalize: status, type, priority, assignee and team are reduced to small objects', () => {
  const n = normalizeIssue(FULL, FIELD_MAP);
  assert.deepEqual(n.status, { name: 'In Progress', category: 'indeterminate' });
  assert.deepEqual(n.type, { name: 'Story', iconUrl: 'https://example.test/story.svg', hierarchyLevel: 0 });
  assert.deepEqual(n.priority, { name: 'High', iconUrl: 'https://example.test/high.svg' });
  assert.deepEqual(n.assignee, { accountId: 'acc-1', displayName: 'Marco Silva', avatarUrl: 'https://example.test/m.png' });
  assert.deepEqual(n.team, { id: 'team-1', name: 'Payments squad' });
});

test('normalize: dates, parent and timestamps', () => {
  const n = normalizeIssue(FULL, FIELD_MAP);
  assert.equal(n.dueDate, '2027-01-15');
  assert.equal(n.startDate, '2027-01-06');
  assert.equal(n.resolutionDate, null);
  assert.equal(n.updated, '2027-01-04T09:00:00.000+0000');
  assert.equal(n.created, '2026-12-01T09:00:00.000+0000');
  assert.equal(n.parentKey, 'PAY-9');
});

test('normalize: fix versions keep their release state, day and project', () => {
  const n = normalizeIssue(FULL, FIELD_MAP);
  assert.deepEqual(n.fixVersions, [
    { id: '9', name: 'Checkout 3.0', released: false, releaseDate: '2027-01-29', projectKey: 'PAY' },
    { id: '8', name: '2.9', released: true, releaseDate: null, projectKey: 'PAY' },
  ]);
});

test('normalize: links keep their direction, the other key and a small reference', () => {
  const n = normalizeIssue(FULL, FIELD_MAP);
  assert.equal(n.links.length, 2);
  assert.deepEqual(n.links[0], {
    type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
    direction: 'outward',
    key: 'APP-1',
    ref: { key: 'APP-1', summary: 'Save card', status: { name: 'To Do', category: 'new' } },
  });
  // The inward issue came without fields: the reference has no summary or status.
  assert.equal(n.links[1].direction, 'inward');
  assert.deepEqual(n.links[1].ref, { key: 'PLAT-1', summary: undefined, status: null });
});

// ---------------------------------------------------------------- missing data

test('normalize: an issue with no fields at all still gives a usable node', () => {
  const n = normalizeIssue({ id: '1', key: 'X-1' });
  assert.equal(n.summary, '');
  assert.deepEqual(n.status, { name: 'Unknown', category: 'new' });
  for (const k of ['project', 'type', 'priority', 'assignee', 'team', 'dueDate', 'startDate', 'sprint', 'estimateDays', 'remainingDays', 'resolutionDate', 'updated', 'created', 'parentKey']) {
    assert.equal(n[k], null, `${k} should be null`);
  }
  assert.deepEqual(n.fixVersions, []);
  assert.deepEqual(n.links, []);
});

test('normalize: a status without a category counts as new', () => {
  assert.deepEqual(norm({ status: { name: 'Triage' } }).status, { name: 'Triage', category: 'new' });
});

test('normalize: without a field map, custom fields are not read', () => {
  const n = normalizeIssue(raw({ customfield_10016: 5, customfield_10015: '2027-01-06', customfield_10001: { id: 't' } }));
  assert.equal(n.estimateDays, null);
  assert.equal(n.startDate, null);
  assert.equal(n.team, null);
  assert.equal(n.sprint, null);
});

test('normalize: a link with no type still records the other issue', () => {
  const n = norm({ issuelinks: [{ outwardIssue: { key: 'B-1' } }] });
  assert.deepEqual(n.links[0].type, { name: undefined, inward: undefined, outward: undefined });
  assert.equal(n.links[0].key, 'B-1');
});

test('normalize: a team with only a title uses the title as its name', () => {
  assert.deepEqual(norm({ customfield_10001: { id: 't-2', title: 'Mobile' } }).team, { id: 't-2', name: 'Mobile' });
});

// ---------------------------------------------------------------- dates

const dueCases = [
  ['a plain due date', '2027-01-15', '2027-01-15'],
  ['a Jira timestamp with an offset keeps its written day', '2027-03-01T01:00:00.000+0530', '2027-03-01'],
  ['an impossible due date is dropped', '2027-02-30', null],
  ['an empty due date', null, null],
];
for (const [name, input, expected] of dueCases) {
  test(`normalize: due date - ${name}`, () => assert.equal(norm({ duedate: input }).dueDate, expected));
}

test('normalize: a resolution timestamp becomes its written day', () => {
  assert.equal(norm({ resolutiondate: '2027-01-08T23:30:00.000-0500' }).resolutionDate, '2027-01-08');
});

// ---------------------------------------------------------------- estimates

const estimateCases = [
  ['an original estimate of 16 hours is 2 days', { timeoriginalestimate: 16 * HOUR }, {}, 2, null],
  ['hours per day can be changed', { timeoriginalestimate: 12 * HOUR }, { hoursPerDay: 6 }, 2, null],
  ['remaining time becomes remaining days', { timeestimate: 4 * HOUR }, {}, null, 0.5],
  ['a zero estimate is treated as no estimate', { timeoriginalestimate: 0, timeestimate: 0 }, {}, null, null],
  ['story points stand in when there is no time estimate', { customfield_10016: 3 }, {}, 3, null],
  ['points per day can be changed', { customfield_10016: 8 }, { pointsPerDay: 2 }, 4, null],
  ['a time estimate wins over story points', { timeoriginalestimate: 8 * HOUR, customfield_10016: 13 }, {}, 1, null],
  ['zero story points are ignored', { customfield_10016: 0 }, {}, null, null],
  ['story points that are not a number are ignored', { customfield_10016: '5' }, {}, null, null],
  ['story points with only remaining time still set the estimate', { customfield_10016: 5, timeestimate: 8 * HOUR }, {}, 5, 1],
];
for (const [name, fields, settings, estimate, remaining] of estimateCases) {
  test(`normalize: estimates - ${name}`, () => {
    const n = norm(fields, settings);
    assert.equal(n.estimateDays, estimate);
    assert.equal(n.remainingDays, remaining);
  });
}

// ---------------------------------------------------------------- sprints

const sprint = (id, state, startDate, endDate) => ({ id, name: `Sprint ${id}`, state, startDate, endDate });

test('normalize: the active sprint is chosen over closed and future ones', () => {
  const s = norm({ customfield_10020: [sprint(1, 'closed', '2026-12-01', '2026-12-14'), sprint(2, 'active', '2026-12-28T09:00:00.000Z', '2027-01-08T17:00:00.000Z'), sprint(3, 'future', '2027-01-11', '2027-01-22')] }).sprint;
  assert.deepEqual(s, { id: 2, name: 'Sprint 2', state: 'active', startDate: '2026-12-28', endDate: '2027-01-08' });
});

test('normalize: with no active sprint, the earliest future sprint is chosen', () => {
  const s = norm({ customfield_10020: [sprint(5, 'future', '2027-02-01', '2027-02-12'), sprint(4, 'future', '2027-01-18', '2027-01-29'), sprint(1, 'closed', '2026-12-01', '2026-12-14')] }).sprint;
  assert.equal(s.id, 4);
});

test('normalize: with only closed sprints, the last one listed is chosen', () => {
  const s = norm({ customfield_10020: [sprint(1, 'closed', '2026-11-01', '2026-11-14'), sprint(2, 'closed', '2026-12-01', '2026-12-14')] }).sprint;
  assert.equal(s.id, 2);
  assert.equal(s.endDate, '2026-12-14');
});

test('normalize: an empty sprint list gives no sprint', () => {
  assert.equal(norm({ customfield_10020: [] }).sprint, null);
  assert.equal(norm({ customfield_10020: null }).sprint, null);
});

// ---------------------------------------------------------------- issue types

const typeCases = [
  ['a hierarchy level given by Jira is kept', { name: 'Initiative', hierarchyLevel: 2 }, 2],
  ['an Epic without a level is level 1', { name: 'Epic' }, 1],
  ['a lower-case epic without a level is level 1', { name: 'epic' }, 1],
  ['any other type without a level is level 0', { name: 'Bug' }, 0],
  ['a sub-task level of -1 is kept', { name: 'Sub-task', hierarchyLevel: -1 }, -1],
];
for (const [name, issuetype, level] of typeCases) {
  test(`normalize: type - ${name}`, () => assert.equal(norm({ issuetype }).type.hierarchyLevel, level));
}

// ---------------------------------------------------------------- field discovery

test('discoverFields: finds sprint, team, story points and start date by schema', () => {
  const map = discoverFields([
    { id: 'customfield_1', name: 'Sprint', schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } },
    { id: 'customfield_2', name: 'Team', schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team' } },
    { id: 'customfield_3', name: 'Story Points', schema: { custom: 'com.pyxis.greenhopper.jira:jsw-story-points' } },
    { id: 'customfield_4', name: 'Target start', schema: { custom: 'com.atlassian.jpo:jpo-custom-field-baseline-start' } },
  ]);
  assert.deepEqual(map, { sprint: 'customfield_1', team: 'customfield_2', storyPoints: 'customfield_3', startDate: 'customfield_4', flagged: null });
});

test('discoverFields: falls back to field names for story points and start date', () => {
  assert.deepEqual(discoverFields([{ id: 'cf_a', name: 'Story point estimate' }, { id: 'cf_b', name: 'Start date' }]), { sprint: null, team: null, storyPoints: 'cf_a', startDate: 'cf_b', flagged: null });
  assert.equal(discoverFields([{ id: 'cf_c', name: 'Story Points' }]).storyPoints, 'cf_c');
});

test('discoverFields: the first matching field wins', () => {
  const sprintSchema = { custom: 'com.pyxis.greenhopper.jira:gh-sprint' };
  assert.equal(discoverFields([{ id: 'first', schema: sprintSchema }, { id: 'second', schema: sprintSchema }]).sprint, 'first');
});

test('discoverFields: nothing found gives an all-null map', () => {
  assert.deepEqual(discoverFields(), { sprint: null, storyPoints: null, team: null, startDate: null, flagged: null });
});

test('fieldsFor: asks for the base fields plus every discovered custom field', () => {
  const fields = fieldsFor({ sprint: 'customfield_1', storyPoints: null, team: 'customfield_2', startDate: undefined });
  assert.deepEqual(fields, [...BASE_FIELDS, 'customfield_1', 'customfield_2']);
  assert.deepEqual(fieldsFor(), BASE_FIELDS);
});

// ---------------------------------------------------------------- changelog

const history = (created, items) => ({ created, items });

test('addedToVersionAt: the latest day the issue was added to the named version', () => {
  const r = raw({}, { changelog: { histories: [
    history('2027-01-02T10:00:00.000+0000', [{ field: 'Fix Version', toString: 'Checkout 3.0' }]),
    history('2027-01-03T10:00:00.000+0000', [{ field: 'Fix Version', fromString: 'Checkout 3.0', toString: null }]),
    history('2027-01-06T01:00:00.000+0530', [{ field: 'Fix Version', toString: 'Checkout 3.0' }]),
    history('2027-01-09T10:00:00.000+0000', [{ field: 'Fix Version', toString: '2.9' }]),
    history('2027-01-10T10:00:00.000+0000', [{ field: 'status', toString: 'Checkout 3.0' }]),
  ] } });
  assert.equal(addedToVersionAt(r, 'Checkout 3.0'), '2027-01-06');
});

test('addedToVersionAt: no changelog means no date', () => {
  assert.equal(addedToVersionAt(raw(), 'Checkout 3.0'), null);
});

test('discoverFields: finds Jira\'s Flagged field by name', () => {
  assert.equal(discoverFields([{ id: 'customfield_10021', name: 'Flagged', custom: true, schema: { type: 'array', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes' } }]).flagged, 'customfield_10021');
});

for (const [label, value, want] of [
  ['an Impediment value', [{ value: 'Impediment', id: '10019' }], true],
  ['an empty list', [], false],
  ['nothing', null, false],
  ['a single option object', { value: 'Impediment' }, true],
]) {
  test(`normalizeIssue: Flagged field with ${label} reads as ${want ? 'flagged' : 'not flagged'}`, () => {
    const raw = { id: '1', key: 'A-1', fields: { summary: 's', customfield_10021: value } };
    assert.equal(normalizeIssue(raw, { flagged: 'customfield_10021' }).flagged, want);
  });
}

test('normalizeIssue: without a Flagged field, nothing is flagged', () => {
  assert.equal(normalizeIssue({ id: '1', key: 'A-1', fields: {} }, {}).flagged, false);
});
