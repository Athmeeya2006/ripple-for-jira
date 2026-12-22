// Turn Jira REST issue JSON into the small, stable shape the engine uses.
// Custom field ids (sprint, story points, team, start date) differ per
// site, so they are discovered once and passed in as `fieldMap`.

import { toDay } from './dates.js';

export const BASE_FIELDS = [
  'summary', 'status', 'issuetype', 'priority', 'assignee', 'duedate', 'fixVersions',
  'issuelinks', 'project', 'resolutiondate', 'updated', 'created',
  'timeoriginalestimate', 'timeestimate', 'parent',
];

export function fieldsFor(fieldMap = {}) {
  return [...BASE_FIELDS, ...Object.values(fieldMap).filter(Boolean)];
}

/** Pick out custom field ids from GET /rest/api/3/field. */
export function discoverFields(fields = []) {
  const map = { sprint: null, storyPoints: null, team: null, startDate: null, flagged: null };
  for (const f of fields) {
    const custom = f.schema?.custom || '';
    const name = (f.name || '').toLowerCase();
    if (!map.sprint && custom === 'com.pyxis.greenhopper.jira:gh-sprint') map.sprint = f.id;
    if (!map.team && custom === 'com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team') map.team = f.id;
    if (!map.storyPoints && (custom === 'com.pyxis.greenhopper.jira:jsw-story-points' || name === 'story point estimate')) map.storyPoints = f.id;
    if (!map.startDate && (custom === 'com.atlassian.jpo:jpo-custom-field-baseline-start' || name === 'start date')) map.startDate = f.id;
    // Jira's "Flagged" field (shown as a red flag, value "Impediment").
    if (!map.flagged && name === 'flagged' && f.custom !== false) map.flagged = f.id;
  }
  if (!map.storyPoints) map.storyPoints = fields.find((f) => (f.name || '').toLowerCase() === 'story points')?.id || null;
  return map;
}

function pickSprint(value) {
  if (!Array.isArray(value) || !value.length) return null;
  // Prefer the active sprint, then the next future one, then the last closed one.
  const by = (state) => value.filter((s) => s.state === state);
  const s = by('active')[0] || by('future').sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''))[0] || value[value.length - 1];
  return { id: s.id, name: s.name, state: s.state, startDate: toDay(s.startDate), endDate: toDay(s.endDate) };
}

function isFlagged(value) {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && (value.value || value === true));
}

function linkedRef(issue) {
  if (!issue) return null;
  return {
    key: issue.key,
    summary: issue.fields?.summary,
    status: issue.fields?.status ? { name: issue.fields.status.name, category: issue.fields.status.statusCategory?.key } : null,
  };
}

export function normalizeIssue(raw, fieldMap = {}, settings = {}) {
  const f = raw.fields || {};
  const hoursPerDay = settings.hoursPerDay || 8;
  const pointsPerDay = settings.pointsPerDay || 1;
  let estimateDays = null;
  let remainingDays = null;
  if (Number.isFinite(f.timeoriginalestimate) && f.timeoriginalestimate > 0) estimateDays = f.timeoriginalestimate / 3600 / hoursPerDay;
  if (Number.isFinite(f.timeestimate) && f.timeestimate > 0) remainingDays = f.timeestimate / 3600 / hoursPerDay;
  // Jira sets the remaining estimate to 0 once the logged time reaches the estimate:
  // that means "nearly done", not "unknown".
  else if (f.timeestimate === 0 && estimateDays !== null) remainingDays = 0;
  const points = fieldMap.storyPoints ? f[fieldMap.storyPoints] : null;
  if (estimateDays === null && Number.isFinite(points) && points > 0) estimateDays = points / pointsPerDay;
  const team = fieldMap.team ? f[fieldMap.team] : null;
  const links = [];
  for (const link of f.issuelinks || []) {
    const type = { name: link.type?.name, inward: link.type?.inward, outward: link.type?.outward };
    if (link.outwardIssue) links.push({ type, direction: 'outward', key: link.outwardIssue.key, ref: linkedRef(link.outwardIssue) });
    if (link.inwardIssue) links.push({ type, direction: 'inward', key: link.inwardIssue.key, ref: linkedRef(link.inwardIssue) });
  }
  return {
    id: raw.id,
    key: raw.key,
    summary: f.summary || '',
    project: f.project ? { id: f.project.id, key: f.project.key, name: f.project.name, avatarUrl: f.project.avatarUrls?.['24x24'] || null } : null,
    type: f.issuetype ? { name: f.issuetype.name, iconUrl: f.issuetype.iconUrl || null, hierarchyLevel: Number.isFinite(f.issuetype.hierarchyLevel) ? f.issuetype.hierarchyLevel : (/^epic$/i.test(f.issuetype.name || '') ? 1 : 0) } : null,
    status: f.status ? { name: f.status.name, category: f.status.statusCategory?.key || 'new' } : { name: 'Unknown', category: 'new' },
    priority: f.priority ? { name: f.priority.name, iconUrl: f.priority.iconUrl || null } : null,
    assignee: f.assignee ? { accountId: f.assignee.accountId, displayName: f.assignee.displayName, avatarUrl: f.assignee.avatarUrls?.['24x24'] || null } : null,
    team: team ? { id: team.id, name: team.name || team.title || null } : null,
    dueDate: toDay(f.duedate),
    startDate: fieldMap.startDate ? toDay(f[fieldMap.startDate]) : null,
    sprint: fieldMap.sprint ? pickSprint(f[fieldMap.sprint]) : null,
    flagged: fieldMap.flagged ? isFlagged(f[fieldMap.flagged]) : false,
    fixVersions: (f.fixVersions || []).map((v) => ({ id: v.id, name: v.name, released: Boolean(v.released), releaseDate: toDay(v.releaseDate), projectKey: f.project?.key })),
    estimateDays,
    remainingDays,
    resolutionDate: toDay(f.resolutiondate),
    updated: f.updated || null,
    created: f.created || null,
    parentKey: f.parent?.key || null,
    links,
  };
}

/** Day the issue was added to a fix version, from an expanded changelog. */
export function addedToVersionAt(raw, versionName) {
  const histories = raw.changelog?.histories || [];
  let added = null;
  for (const h of histories) {
    for (const item of h.items || []) {
      if (item.field === 'Fix Version' && item.toString === versionName) {
        const day = toDay(h.created);
        if (!added || day > added) added = day;
      }
    }
  }
  return added;
}
