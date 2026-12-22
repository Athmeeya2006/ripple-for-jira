// Storage. Ripple keeps only its own small records: settings, go/no-go
// decisions (with a snapshot of the check), a 90-day slip log of what it sent
// (issue keys, the slipping issue's title, dates), and markers that stop
// repeat alerts. Forecasts are always computed from Jira, read live.
//
// `store` is { get, set, delete, list(prefix, limit) }. In Forge it wraps
// @forge/kvs (see forge.js); in tests it is MemoryStore.

import { toDay } from '../core/dates.js';

export class MemoryStore {
  constructor() {
    this.data = new Map();
  }
  async get(key) {
    return this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
  }
  async set(key, value) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key) {
    this.data.delete(key);
  }
  async list(prefix, limit = 100) {
    return [...this.data.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, limit)
      .map(([key, value]) => ({ key, value: structuredClone(value) }));
  }
}

export const DEFAULT_SETTINGS = {
  workdays: [1, 2, 3, 4, 5],
  holidays: [], // 'YYYY-MM-DD' dates nobody works
  hierarchy: true, // epics wait for their children; an epic's blockers block its children
  defaultEstimateDays: 2,
  tightThresholdDays: 1,
  hoursPerDay: 8,
  pointsPerDay: 1,
  linkTypeOverrides: {},
  alerts: {
    enabled: true,
    scope: 'crossTeam', // 'crossTeam' | 'everyone'
    mentionAssignee: true,
    notifyOnTight: false,
    minDelayDays: 1,
    dailySweep: true,
    recoveryNotes: true,
    newBlockers: true,
    maxCommentsPerSlip: 10,
  },
  readiness: {
    staleDays: 5,
    freezeDays: 5,
    disabledChecks: [],
  },
};

const SETTINGS_KEY = 'settings:v1';

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Merge user input over the defaults, keeping only known keys and sane values. */
export function sanitizeSettings(input = {}) {
  const d = DEFAULT_SETTINGS;
  const alerts = input.alerts || {};
  const readiness = input.readiness || {};
  const workdays = Array.isArray(input.workdays)
    ? [...new Set(input.workdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort()
    : [...d.workdays];
  const overrides = {};
  for (const [name, meaning] of Object.entries(input.linkTypeOverrides || {})) {
    if (typeof name === 'string' && name.length <= 60 && ['blocks', 'dependsOn', null, ''].includes(meaning)) overrides[name] = meaning || null;
  }
  const knownChecks = ['forecast', 'external', 'unplanned', 'unmerged', 'codeTrail', 'bugs', 'scope', 'owners', 'stale', 'loops', 'date'];
  const holidays = Array.isArray(input.holidays)
    ? [...new Set(input.holidays.map((h) => String(typeof h === 'object' && h ? h.date : h).trim()).filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h) && toDay(h) === h))].sort().slice(0, 366)
    : [...d.holidays];
  const bool = (v, fallback) => (v === undefined ? fallback : Boolean(v));
  return {
    workdays: workdays.length ? workdays : [...d.workdays],
    holidays,
    hierarchy: bool(input.hierarchy, d.hierarchy),
    defaultEstimateDays: clampInt(input.defaultEstimateDays, 1, 30, d.defaultEstimateDays),
    tightThresholdDays: clampInt(input.tightThresholdDays, 0, 10, d.tightThresholdDays),
    hoursPerDay: clampInt(input.hoursPerDay, 1, 24, d.hoursPerDay),
    pointsPerDay: clampInt(input.pointsPerDay, 1, 20, d.pointsPerDay),
    linkTypeOverrides: overrides,
    alerts: {
      enabled: alerts.enabled === undefined ? d.alerts.enabled : Boolean(alerts.enabled),
      scope: ['crossTeam', 'everyone'].includes(alerts.scope) ? alerts.scope : d.alerts.scope,
      mentionAssignee: alerts.mentionAssignee === undefined ? d.alerts.mentionAssignee : Boolean(alerts.mentionAssignee),
      notifyOnTight: Boolean(alerts.notifyOnTight),
      minDelayDays: clampInt(alerts.minDelayDays, 1, 20, d.alerts.minDelayDays),
      dailySweep: alerts.dailySweep === undefined ? d.alerts.dailySweep : Boolean(alerts.dailySweep),
      recoveryNotes: bool(alerts.recoveryNotes, d.alerts.recoveryNotes),
      newBlockers: bool(alerts.newBlockers, d.alerts.newBlockers),
      maxCommentsPerSlip: clampInt(alerts.maxCommentsPerSlip, 1, 25, d.alerts.maxCommentsPerSlip),
    },
    readiness: {
      staleDays: clampInt(readiness.staleDays, 1, 30, d.readiness.staleDays),
      freezeDays: clampInt(readiness.freezeDays, 0, 30, d.readiness.freezeDays),
      disabledChecks: Array.isArray(readiness.disabledChecks) ? readiness.disabledChecks.filter((c) => knownChecks.includes(c)) : [],
    },
  };
}

export async function getSettings(store) {
  return sanitizeSettings((await store.get(SETTINGS_KEY)) || {});
}

export async function saveSettings(store, input) {
  const clean = sanitizeSettings(input);
  await store.set(SETTINGS_KEY, clean);
  return clean;
}

// Keys sort by time: an inverted timestamp puts the newest first.
const invTs = (ms) => String(9999999999999 - ms).padStart(13, '0');
// Newest first, and unique even for two writes in the same millisecond
// (the later write sorts first).
let seq = 0;
const newestFirstKey = (ms) => {
  seq = (seq + 1) % 1000000;
  return `${invTs(ms)}-${String(999999 - seq).padStart(6, '0')}`;
};

export async function recordDecision(store, { versionId, versionName, projectKey, decision, note, user, snapshot, now = Date.now() }) {
  if (!['go', 'goWithRisks', 'noGo'].includes(decision)) throw new Error('Decision must be go, goWithRisks or noGo.');
  const record = {
    versionId: String(versionId),
    versionName,
    projectKey,
    decision,
    note: String(note || '').slice(0, 2000),
    user: user ? { accountId: user.accountId, displayName: user.displayName || null } : null,
    at: new Date(now).toISOString(),
    snapshot,
  };
  const stamp = newestFirstKey(now);
  await store.set(`decision:${versionId}:${stamp}`, record);
  await store.set(`decisionlog:${stamp}`, { versionId: String(versionId), versionName, projectKey, decision, at: record.at, user: record.user });
  return record;
}

export async function listDecisions(store, versionId, limit = 20) {
  return (await store.list(`decision:${versionId}:`, limit)).map((e) => e.value);
}

export async function listAllDecisions(store, limit = 50) {
  return (await store.list('decisionlog:', limit)).map((e) => e.value);
}

export async function wasAlerted(store, key) {
  return Boolean(await store.get(key));
}

const KEEP = { ttl: { value: 90, unit: 'DAYS' } };

export async function markAlerted(store, key, value) {
  await store.set(key, { at: new Date().toISOString(), ...value }, KEEP);
}

export async function logActivity(store, entry, now = Date.now()) {
  await store.set(`activity:${newestFirstKey(now)}`, { at: new Date(now).toISOString(), ...entry }, KEEP);
}

export async function listActivity(store, limit = 50) {
  return (await store.list('activity:', limit)).map((e) => e.value);
}
