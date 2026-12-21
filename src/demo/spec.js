// The demo story, used three ways: the in-app "Load demo data" button
// creates it in a real Jira site, the tests run the engine on it, and the
// local UI preview renders it. Dates are working days from today.
//
// The story: the "Checkout 3.0" release ships in both the Payments and the
// Mobile app projects. Both wait on Payments' token API, which waits on two
// Platform tasks. One of them has no date at all. If the gateway upgrade
// slips two weeks, issues across two teams and both releases go late,
// and nobody on those teams is watching the Platform ticket. The token API
// blocks the Mobile team's "Saved cards" epic, so the delay reaches the iOS
// and Android stories through the epic, as it would in real planning.

export const DEMO_PROJECTS = [
  { ref: 'PLAT', name: 'Platform', description: 'Shared infrastructure: gateway, certificates, rate limits.' },
  { ref: 'PAY', name: 'Payments', description: 'Payment and tokenisation services.' },
  { ref: 'APP', name: 'Mobile App', description: 'iOS and Android apps.' },
];

export const DEMO_VERSIONS = [
  { ref: 'pay-c3', project: 'PAY', name: 'Checkout 3.0', startIn: -10, releaseIn: 15, description: 'Saved cards and one-tap checkout.' },
  { ref: 'app-c3', project: 'APP', name: 'Checkout 3.0', startIn: -10, releaseIn: 18, description: 'Saved cards and one-tap checkout.' },
];

export const DEMO_ISSUES = [
  // Platform
  { ref: 'plat1', project: 'PLAT', type: 'Story', summary: 'Upgrade API gateway to support mutual TLS', status: 'indeterminate', dueIn: 4, estimateDays: 4, priority: 'High', blocks: ['pay1'] },
  { ref: 'plat2', project: 'PLAT', type: 'Task', summary: 'Rotate service certificates for the payments cluster', status: 'new', dueIn: null, estimateDays: 2, priority: 'Medium', blocks: ['pay2'], unassigned: true },
  { ref: 'plat3', project: 'PLAT', type: 'Task', summary: 'Rate-limit rules for the token endpoints', status: 'done', dueIn: -3, priority: 'Medium', blocks: ['pay3'] },
  // Payments
  { ref: 'pay1', project: 'PAY', type: 'Story', summary: 'Card tokenisation service', status: 'indeterminate', dueIn: 7, estimateDays: 3, priority: 'High', versions: ['pay-c3'], blocks: ['pay3'] },
  { ref: 'pay2', project: 'PAY', type: 'Story', summary: 'Token vault: encrypt at rest with rotated keys', status: 'new', dueIn: 7, estimateDays: 2, priority: 'High', versions: ['pay-c3'], blocks: ['pay3'] },
  { ref: 'pay3', project: 'PAY', type: 'Story', summary: 'Public /v2/tokens API for saved cards', status: 'new', dueIn: 11, estimateDays: 2, priority: 'High', versions: ['pay-c3'], blocks: ['app7'], fallbackBlocks: ['app1', 'app2'] },
  { ref: 'pay4', project: 'PAY', type: 'Bug', summary: 'Refund webhook retries forever on 409', status: 'new', dueIn: null, priority: 'High', versions: ['pay-c3'], unassigned: true },
  { ref: 'pay5', project: 'PAY', type: 'Story', summary: 'Fraud rules for saved-card payments', status: 'done', dueIn: -2, priority: 'Medium', versions: ['pay-c3'], openPr: true },
  // Mobile app
  { ref: 'app1', project: 'APP', type: 'Story', summary: 'Save card at checkout (iOS)', status: 'new', dueIn: 15, estimateDays: 2, priority: 'High', versions: ['app-c3'], blocks: ['app3'], parent: 'app7' },
  { ref: 'app2', project: 'APP', type: 'Story', summary: 'Save card at checkout (Android)', status: 'new', dueIn: 15, estimateDays: 2, priority: 'High', versions: ['app-c3'], parent: 'app7' },
  { ref: 'app3', project: 'APP', type: 'Story', summary: 'One-tap reorder from order history', status: 'new', dueIn: 16, estimateDays: 1, priority: 'Medium', versions: ['app-c3'], addedLate: true },
  { ref: 'app4', project: 'APP', type: 'Bug', summary: 'Payment sheet crashes when a saved card has expired', status: 'indeterminate', dueIn: 5, estimateDays: 1, priority: 'Highest', versions: ['app-c3'] },
  { ref: 'app5', project: 'APP', type: 'Story', summary: 'New checkout onboarding screens', status: 'done', dueIn: -4, priority: 'Medium', versions: ['app-c3'] },
  { ref: 'app6', project: 'APP', type: 'Story', summary: 'Dark mode for receipts', status: 'indeterminate', dueIn: 7, estimateDays: 1, priority: 'Low', versions: ['app-c3'], stale: true },
  { ref: 'app7', project: 'APP', type: 'Epic', summary: 'Saved cards at checkout', status: 'indeterminate', dueIn: 15, priority: 'High' },
];

/** The issue whose slip the demo shows, and by how much. */
// Company goals (Atlassian Goals) the work is linked to. Ripple reads these
// through the Teamwork Graph; the demo loader can't create goals, so on a
// real site link APP-7 to a goal by hand to see them (see the deploy guide).
export const DEMO_GOALS = [
  { id: 'ari:cloud:townsquare::goal/demo-1', key: 'CHK-1', name: 'Launch saved cards at checkout', dueIn: 18, linked: ['app7', 'pay3'] },
  { id: 'ari:cloud:townsquare::goal/demo-2', key: 'REL-4', name: 'Cut failed payments by 20%', dueIn: 40, linked: ['pay4'] },
];

export const DEMO_SLIP = { ref: 'plat1', shiftDays: 10 };

const PEOPLE = {
  PLAT: { accountId: 'demo-priya', displayName: 'Priya Raman' },
  PAY: { accountId: 'demo-marco', displayName: 'Marco Silva' },
  APP: { accountId: 'demo-aisha', displayName: 'Aisha Bello' },
};

const STATUS_NAME = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };

/**
 * Build engine nodes straight from the spec, with keys like PAY-3.
 * Used by tests and the UI preview (no Jira needed).
 */
export function demoNodes({ today, addWorkdays, keyFor } = {}) {
  const key = keyFor || ((issue) => `${issue.project}-${DEMO_ISSUES.filter((i) => i.project === issue.project).indexOf(issue) + 1}`);
  const byRef = new Map(DEMO_ISSUES.map((i) => [i.ref, key(i)]));
  const versionById = new Map(DEMO_VERSIONS.map((v, i) => [v.ref, {
    id: String(10000 + i),
    name: v.name,
    released: false,
    releaseDate: addWorkdays(today, v.releaseIn),
    startDate: addWorkdays(today, v.startIn),
    projectKey: v.project,
  }]));
  return DEMO_ISSUES.map((spec, index) => {
    const project = DEMO_PROJECTS.find((p) => p.ref === spec.project);
    const links = [];
    for (const target of spec.blocks || []) {
      links.push({ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, direction: 'outward', key: byRef.get(target) });
    }
    for (const other of DEMO_ISSUES) {
      if ((other.blocks || []).includes(spec.ref)) links.push({ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, direction: 'inward', key: byRef.get(other.ref) });
    }
    const due = spec.dueIn === null || spec.dueIn === undefined ? null : addWorkdays(today, spec.dueIn);
    return {
      id: String(20000 + index),
      key: byRef.get(spec.ref),
      ref: spec.ref,
      summary: spec.summary,
      project: { id: String(30000 + DEMO_PROJECTS.indexOf(project)), key: project.ref, name: project.name },
      type: { name: spec.type, hierarchyLevel: spec.type === 'Epic' ? 1 : 0 },
      parentKey: spec.parent ? byRef.get(spec.parent) : null,
      status: { name: STATUS_NAME[spec.status], category: spec.status },
      priority: { name: spec.priority },
      assignee: spec.unassigned ? null : PEOPLE[spec.project],
      team: null,
      dueDate: due,
      sprint: null,
      fixVersions: (spec.versions || []).map((ref) => versionById.get(ref)),
      estimateDays: spec.estimateDays || null,
      remainingDays: null,
      resolutionDate: spec.status === 'done' ? due : null,
      updated: spec.stale ? `${addWorkdays(today, -9)}T09:00:00.000+0000` : `${today}T09:00:00.000+0000`,
      created: `${addWorkdays(today, spec.addedLate ? -2 : -20)}T09:00:00.000+0000`,
      links,
    };
  });
}

export function demoVersions({ today, addWorkdays }) {
  return DEMO_VERSIONS.map((v, i) => ({
    id: String(10000 + i),
    name: v.name,
    description: v.description,
    projectKey: v.project,
    released: false,
    archived: false,
    releaseDate: addWorkdays(today, v.releaseIn),
    startDate: addWorkdays(today, v.startIn),
  }));
}
