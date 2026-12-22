import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient } from '../src/jira/client.js';
import { seedIssues, seedLinks, seedStatuses, seedVersions } from '../src/demo/seed.js';
import { DEMO_ISSUES } from '../src/demo/spec.js';

// A tiny Jira that accepts the writes the demo loader makes.
function writableJira({ reversedLinks = false, rejectExtras = false, withEpic = false, rejectParent = false, rejectLabels = false, linkTypes = null, stuckTransition = null } = {}) {
  const projects = { ALPHA: { id: '1', key: 'ALPHA', name: 'Alpha' }, BETA: { id: '2', key: 'BETA', name: 'Beta' }, GAMMA: { id: '3', key: 'GAMMA', name: 'Gamma' } };
  const versions = [];
  const issues = [];
  const links = [];
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const request = async (method, path, body) => {
    const p = new URL(path, 'https://x.invalid').pathname;
    let m;
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/project\/(\w+)$/))) return json(200, projects[m[1]] || Object.values(projects).find((x) => x.id === m[1]));
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/project\/(\w+)\/versions$/))) return json(200, versions.filter((v) => v.projectId === Number(projects[m[1]].id)));
    if (method === 'POST' && p === '/rest/api/3/version') { const v = { ...body, id: String(100 + versions.length) }; versions.push(v); return json(201, v); }
    if (method === 'PUT' && (m = p.match(/^\/rest\/api\/3\/version\/(\d+)$/))) { const v = versions.find((x) => x.id === m[1]); Object.assign(v, Object.fromEntries(Object.entries(body).filter(([, val]) => val !== undefined))); v.updates = (v.updates || 0) + 1; return json(200, v); }
    if (method === 'GET' && p === '/rest/api/3/myself') return json(200, { accountId: 'me' });
    if (method === 'GET' && p.match(/createmeta\/\w+\/issuetypes$/)) return json(200, { issueTypes: [{ id: '10', name: 'Story' }, { id: '11', name: 'Task' }, { id: '12', name: 'Bug' }, { id: '13', name: 'Sub-task', subtask: true }, ...(withEpic ? [{ id: '14', name: 'Epic' }] : [])] });
    if (method === 'GET' && p === '/rest/api/3/priority') return json(200, [{ name: 'Highest' }, { name: 'High' }, { name: 'Medium' }, { name: 'Low' }]);
    if (method === 'POST' && p === '/rest/api/3/issue/bulk') {
      if (rejectParent && body.issueUpdates.some((u) => u.fields.parent)) return json(201, { issues: [], errors: [{ status: 400, elementErrors: { errors: { parent: 'Parent not allowed' } } }] });
      if (rejectExtras && body.issueUpdates.some((u) => u.fields.timetracking)) return json(201, { issues: [], errors: [{ status: 400, elementErrors: { errors: { timetracking: 'Field not on screen' } } }] });
      if (rejectLabels && body.issueUpdates.some((u) => u.fields.labels)) return json(201, { issues: [], errors: [{ status: 400, elementErrors: { errors: { labels: 'Field not on screen' } } }] });
      const created = body.issueUpdates.map((u) => {
        const key = `${u.fields.project.key}-${issues.filter((i) => i.project === u.fields.project.key).length + 1}`;
        issues.push({ key, project: u.fields.project.key, fields: u.fields, status: 'new' });
        return { id: String(issues.length), key };
      });
      return json(201, { issues: created, errors: [] });
    }
    if (method === 'PUT' && (m = p.match(/^\/rest\/api\/3\/issue\/([\w-]+)$/))) {
      if (rejectParent && body.fields?.parent) return json(400, { errors: { parent: 'Parent not allowed' } });
      const issue = issues.find((i) => i.key === m[1]);
      Object.assign(issue.fields, body.fields || {});
      for (const op of body.update?.labels || []) if (op.add) issue.fields.labels = [...new Set([...(issue.fields.labels || []), op.add])];
      return json(204, null);
    }
    if (method === 'GET' && p === '/rest/api/3/search/jql') {
      const demo = issues.filter((i) => (i.fields.labels || []).includes('ripple-demo')).map((i) => ({ key: i.key, fields: { summary: i.fields.summary } }));
      return json(200, { issues: demo.slice(0, 1), isLast: true });
    }
    if (method === 'GET' && p === '/rest/api/3/issueLinkType' && linkTypes) return json(200, { issueLinkTypes: linkTypes });
    if (method === 'POST' && p === '/rest/api/3/issueLink') { links.push({ id: String(links.length + 1), type: body.type.name, blocker: body.inwardIssue.key, blocked: body.outwardIssue.key }); return json(201, null); }
    if (method === 'DELETE' && (m = p.match(/issueLink\/(\d+)$/))) { const i = links.findIndex((l) => l.id === m[1]); links.splice(i, 1); return json(204, null); }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/issue\/([\w-]+)$/))) {
      // Show links from this issue's point of view; optionally behave as if Jira read the request the other way round.
      const issuelinks = links.flatMap((l) => {
        const blocker = reversedLinks ? l.blocked : l.blocker;
        const blocked = reversedLinks ? l.blocker : l.blocked;
        if (blocker === m[1]) return [{ id: l.id, outwardIssue: { key: blocked } }];
        if (blocked === m[1]) return [{ id: l.id, inwardIssue: { key: blocker } }];
        return [];
      });
      return json(200, { key: m[1], fields: { issuelinks } });
    }
    if (method === 'GET' && (m = p.match(/^\/rest\/api\/3\/issue\/([\w-]+)\/transitions$/))) {
      const issue = issues.find((i) => i.key === m[1]);
      const all = [{ id: '21', to: { statusCategory: { key: 'indeterminate' } } }, { id: '31', to: { statusCategory: { key: 'done' } } }];
      // Done is only reachable from In Progress, like many real workflows.
      return json(200, { transitions: issue.status === 'new' ? all.slice(0, 1) : all });
    }
    if (method === 'POST' && (m = p.match(/^\/rest\/api\/3\/issue\/([\w-]+)\/transitions$/))) {
      if (stuckTransition && m[1] === stuckTransition) return json(400, { errorMessages: ['Resolution is required'] });
      const issue = issues.find((i) => i.key === m[1]);
      issue.status = body.transition.id === '21' ? 'indeterminate' : 'done';
      return json(204, null);
    }
    return json(404, { errorMessages: [`no route ${method} ${p}`] });
  };
  return { client: new JiraClient(request), versions, issues, links };
}

const mapping = { PLAT: 'ALPHA', PAY: 'BETA', APP: 'GAMMA' };
const epicRefs = DEMO_ISSUES.filter((i) => i.type === 'Epic').map((i) => i.ref);

// The links the loader should make for the issues that exist.
function expectedPairs(keys) {
  const made = new Set(Object.keys(keys));
  const pairs = [];
  for (const spec of DEMO_ISSUES.filter((x) => made.has(x.ref))) {
    const targets = (spec.blocks || []).every((t) => made.has(t)) ? (spec.blocks || []) : (spec.fallbackBlocks || []).filter((t) => made.has(t));
    for (const t of targets) pairs.push(`${keys[spec.ref]}>${keys[t]}`);
  }
  return pairs.sort();
}

async function seedAll(j) {
  let state = await seedVersions(j.client, mapping, '2027-01-04');
  state = await seedIssues(j.client, state, '2027-01-04');
  state = await seedLinks(j.client, state);
  state = await seedStatuses(j.client, state);
  return state;
}

test('demo loader: without an Epic type, skips the epic and links the stories directly', async () => {
  const j = writableJira();
  let state = await seedVersions(j.client, mapping, '2027-01-04');
  assert.equal(j.versions.length, 2);
  state = await seedIssues(j.client, state, '2027-01-04');
  assert.equal(j.issues.length, DEMO_ISSUES.length - epicRefs.length);
  assert.deepEqual(state.epics, []);
  assert.ok(j.issues.every((i) => i.fields.labels?.includes('ripple-demo')));
  assert.ok(j.issues.every((i) => !i.fields.parent));
  state = await seedLinks(j.client, state);
  assert.deepEqual(j.links.map((l) => `${l.blocker}>${l.blocked}`).sort(), expectedPairs(state.keys));
  assert.equal(state.links, j.links.length);
  assert.equal(j.links[0].blocker, state.keys.plat1);
  state = await seedStatuses(j.client, state);
  assert.equal(j.issues.find((i) => i.key === state.keys.plat3).status, 'done');
  assert.equal(j.issues.find((i) => i.key === state.keys.plat1).status, 'indeterminate');
  assert.match(state.next, new RegExp(state.keys.plat1));
  assert.match(state.jql, /ripple-demo/);
});

test('demo loader: with an Epic type, keys follow the story order and stories go into their epic', async () => {
  const j = writableJira({ withEpic: true });
  const state = await seedAll(j);
  assert.equal(j.issues.length, DEMO_ISSUES.length);
  assert.deepEqual(state.epics, epicRefs);
  for (const spec of DEMO_ISSUES.filter((x) => x.parent)) {
    assert.equal(j.issues.find((i) => i.key === state.keys[spec.ref]).fields.parent?.key, state.keys[spec.parent], spec.ref);
  }
  // Keys come out in the story's order within each project, as the docs and screenshots use them.
  for (const project of ['PLAT', 'PAY', 'APP']) {
    const refs = DEMO_ISSUES.filter((x) => x.project === project).map((x) => x.ref);
    refs.forEach((ref, i) => assert.equal(state.keys[ref], `${mapping[project]}-${i + 1}`, ref));
  }
  assert.deepEqual(j.links.map((l) => `${l.blocker}>${l.blocked}`).sort(), expectedPairs(state.keys));
  // The epic blocks other work itself, rather than its stories doing it.
  const epicSpec = DEMO_ISSUES.find((x) => x.type === 'Epic');
  if (epicSpec) assert.ok(j.links.some((l) => l.blocked === state.keys[epicSpec.ref] || l.blocker === state.keys[epicSpec.ref]));
});

test('demo loader: a project that refuses parents still gets the stories, linked instead', async () => {
  const j = writableJira({ withEpic: true, rejectParent: true });
  const state = await seedAll(j);
  assert.equal(j.issues.length, DEMO_ISSUES.length);
  assert.ok(j.issues.every((i) => !i.fields.parent));
  assert.ok(state.orphans.length > 0);
  // The work that blocks the epic also blocks the stories directly.
  for (const spec of DEMO_ISSUES.filter((x) => x.fallbackBlocks)) {
    for (const t of spec.fallbackBlocks) assert.ok(j.links.some((l) => l.blocker === state.keys[spec.ref] && l.blocked === state.keys[t]), `${spec.ref} blocks ${t}`);
  }
});

test('demo loader: fixes link direction if Jira reads it the other way', async () => {
  const j = writableJira({ reversedLinks: true });
  let state = await seedVersions(j.client, mapping, '2027-01-04');
  state = await seedIssues(j.client, state, '2027-01-04');
  await seedLinks(j.client, state);
  // Every stored link is swapped, so that Jira (reading it reversed) shows the right direction.
  assert.deepEqual(j.links.map((l) => `${l.blocked}>${l.blocker}`).sort(), expectedPairs(state.keys));
});

test('demo loader: retries without optional fields, and refuses duplicate projects', async () => {
  const j = writableJira({ rejectExtras: true });
  let state = await seedVersions(j.client, mapping, '2027-01-04');
  state = await seedIssues(j.client, state, '2027-01-04');
  assert.equal(j.issues.length, DEMO_ISSUES.length - epicRefs.length);
  assert.ok(j.issues.every((i) => !i.fields.timetracking));
  await assert.rejects(() => seedVersions(writableJira().client, { PLAT: 'ALPHA', PAY: 'ALPHA', APP: 'GAMMA' }), /three different projects/);
});

test('demo loader: rejects a project key that is not a key', async () => {
  await assert.rejects(() => seedVersions(writableJira().client, { PLAT: 'alpha; drop', PAY: 'BETA', APP: 'GAMMA' }));
});

test('demo loader: running it twice updates the releases instead of making copies', async () => {
  const j = writableJira();
  const first = await seedVersions(j.client, mapping, '2027-01-04');
  const second = await seedVersions(j.client, mapping, '2027-01-11');
  assert.equal(j.versions.length, 2);
  assert.deepEqual(second.versions, first.versions);
  assert.ok(j.versions.every((v) => v.updates === 1));
  assert.ok(j.versions.every((v) => v.releaseDate > '2027-01-11'));
});

test('demo loader: release dates are working days from today', async () => {
  const j = writableJira();
  await seedVersions(j.client, mapping, '2027-01-04');
  for (const v of j.versions) {
    const d = new Date(`${v.releaseDate}T00:00:00Z`).getUTCDay();
    assert.ok(d !== 0 && d !== 6, `${v.name} lands on a weekend`);
    assert.ok(v.startDate < v.releaseDate);
  }
});

test('demo loader: refuses to load a second copy into projects that already have it', async () => {
  const j = writableJira({ withEpic: true });
  await seedAll(j);
  const count = j.issues.length;
  await assert.rejects(() => seedVersions(j.client, mapping, '2027-01-04'), /already have Ripple's demo data/);
  assert.equal(j.issues.length, count);
});

test('demo loader: a renamed "blocks" link type is found by its wording', async () => {
  const j = writableJira({ linkTypes: [{ id: '1', name: 'Relates', outward: 'relates to', inward: 'relates to' }, { id: '2', name: 'Dependency', outward: 'blocks', inward: 'is blocked by' }] });
  await seedAll(j);
  assert.ok(j.links.length > 0);
  assert.ok(j.links.every((l) => l.type === 'Dependency'));
});

test('demo loader: no "blocks" link type at all is a clear message', async () => {
  const j = writableJira({ linkTypes: [{ id: '1', name: 'Relates', outward: 'relates to', inward: 'relates to' }] });
  let state = await seedVersions(j.client, mapping, '2027-01-04');
  state = await seedIssues(j.client, state, '2027-01-04');
  await assert.rejects(() => seedLinks(j.client, state), /no link type that means "blocks"/);
});

test('demo loader: a project that rejects labels at create still gets them, so clean-up finds everything', async () => {
  const j = writableJira({ rejectLabels: true });
  await seedAll(j);
  assert.ok(j.issues.length > 0);
  assert.ok(j.issues.every((i) => (i.fields.labels || []).includes('ripple-demo')));
});

test('demo loader: a transition that needs a screen leaves that issue, moves the rest', async () => {
  const probe = writableJira();
  const probeState = await seedAll(probe);
  const stuck = probeState.moved[0];
  const j = writableJira({ stuckTransition: stuck });
  const state = await seedAll(j);
  assert.ok(state.unmoved.includes(stuck));
  assert.ok(state.moved.length >= probeState.moved.length - 1);
  assert.equal(state.done, true);
});
