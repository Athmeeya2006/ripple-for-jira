// "Load demo data": creates the demo story in three existing projects the
// admin picks, so anyone (including a judge) can see Ripple work in a
// couple of minutes. It runs in small steps so each call stays short.
// Everything it creates is labelled `ripple-demo`.

import { addWorkdays, todayUtc } from '../core/dates.js';
import { DEMO_ISSUES, DEMO_PROJECTS, DEMO_SLIP, DEMO_VERSIONS } from './spec.js';
import { JiraError, assertProjectKey, jqlString } from '../jira/client.js';
import { classifyLinkType } from '../core/graph.js';

export const DEMO_LABEL = 'ripple-demo';

function pickType(types, wanted) {
  const usable = types.filter((t) => !t.subtask);
  return usable.find((t) => t.name.toLowerCase() === wanted.toLowerCase())
    || usable.find((t) => t.name.toLowerCase() === 'task')
    || usable[0];
}

function adfText(text) {
  return { version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

/** Step 1: check the chosen projects and create the two releases. */
export async function seedVersions(client, mapping, today = todayUtc()) {
  const projects = {};
  for (const ref of DEMO_PROJECTS.map((p) => p.ref)) {
    const key = assertProjectKey(mapping[ref]);
    const p = await client.project(key);
    projects[ref] = { key: p.key, id: String(p.id), name: p.name };
  }
  if (new Set(Object.values(projects).map((p) => p.key)).size !== 3) throw new Error('Pick three different projects.');
  // Loading twice would add a second copy of the story: refuse if it's already there.
  const keys = Object.values(projects).map((p) => p.key);
  let already = 0;
  try {
    already = (await client.search(`labels = ${jqlString(DEMO_LABEL)} AND project in (${keys.map(jqlString).join(', ')})`, { fields: ['summary'], max: 1 })).length;
  } catch {
    already = 0; // can't tell: carry on, as before
  }
  if (already) {
    throw new JiraError(409, `These projects already have Ripple's demo data. To load it again, first delete the issues found by the search labels = ${DEMO_LABEL}, or pick three other projects.`, null, { friendly: true });
  }
  const versions = {};
  for (const v of DEMO_VERSIONS) {
    const project = projects[v.project];
    const existing = (await client.projectVersions(project.key)).find((x) => x.name === v.name);
    const body = { name: v.name, projectId: Number(project.id), description: v.description, startDate: addWorkdays(today, v.startIn), releaseDate: addWorkdays(today, v.releaseIn) };
    if (existing) {
      versions[v.ref] = String((await client.put(`/rest/api/3/version/${existing.id}`, { ...body, projectId: undefined })).id || existing.id);
    } else {
      versions[v.ref] = String((await client.createVersion(body)).id);
    }
  }
  return { projects, versions };
}

/** Step 2: create the issues: parents (epics) first, then the work inside them. */
export async function seedIssues(client, state, today = todayUtc()) {
  // Read what's needed side by side: this step runs as one call, and Forge
  // stops a call at about 25 seconds.
  const refs = Object.keys(state.projects);
  const [me, types, priorities] = await Promise.all([
    client.myself(),
    Promise.all(refs.map((ref) => client.issueTypes(state.projects[ref].key))),
    client.priorities().then((list) => list.map((p) => p.name), () => []),
  ]);
  const typesByProject = Object.fromEntries(refs.map((ref, i) => [ref, types[i].issueTypes || types[i].values || []]));
  const hasType = (spec) => typesByProject[spec.project].some((t) => !t.subtask && t.name.toLowerCase() === spec.type.toLowerCase());
  // Epics only if the project has an Epic type; otherwise the story falls back to direct links.
  const specs = DEMO_ISSUES.filter((spec) => spec.type !== 'Epic' || hasType(spec));
  const epicsMade = new Set(specs.filter((x) => x.type === 'Epic').map((x) => x.ref));
  const keys = {};
  // extras: 2 = label, priority and estimate; 1 = label only; 0 = none (a project
  // whose create screen lacks a field rejects the whole batch, so step down).
  const build = (spec, extras, withParent) => {
    const fields = {
      project: { key: state.projects[spec.project].key },
      summary: spec.summary,
      issuetype: { id: pickType(typesByProject[spec.project], spec.type).id },
      description: adfText('Demo data created by Ripple. Safe to delete.'),
    };
    if (spec.dueIn !== null && spec.dueIn !== undefined) fields.duedate = addWorkdays(today, spec.dueIn);
    if (spec.versions) fields.fixVersions = spec.versions.map((v) => ({ id: state.versions[v] }));
    if (!spec.unassigned) fields.assignee = { accountId: me.accountId };
    if (withParent && spec.parent && keys[spec.parent]) fields.parent = { key: keys[spec.parent] };
    if (extras >= 1) fields.labels = [DEMO_LABEL];
    if (extras >= 2) {
      if (priorities.includes(spec.priority)) fields.priority = { name: spec.priority };
      if (spec.estimateDays) fields.timetracking = { originalEstimate: `${spec.estimateDays}d` };
    }
    return { fields };
  };
  let unlabelled = false;
  const createBatch = async (batch, withParent) => {
    if (!batch.length) return;
    const go = (extras, parent) => client.post('/rest/api/3/issue/bulk', { issueUpdates: batch.map((x) => build(x, extras, parent)) });
    let level = 2;
    let result = await go(level, withParent);
    while (result.errors?.length && !result.issues?.length && level > 0) { level -= 1; result = await go(level, withParent); } // a field not on the create screen
    if (withParent && result.errors?.length && !result.issues?.length) result = await go(0, false); // parent not allowed here
    unlabelled = !result.issues?.length || level === 0;
    if (!result.issues || result.issues.length !== batch.length) {
      const reason = result.errors?.[0]?.elementErrors?.errors ? Object.values(result.errors[0].elementErrors.errors).join(' ') : 'Jira did not create every issue.';
      throw new Error(`Could not create the demo issues: ${reason}`);
    }
    batch.forEach((spec, i) => { keys[spec.ref] = result.issues[i].key; });
    if (unlabelled) {
      // Labels weren't accepted at create: add them after, so the clean-up search finds everything.
      for (const issue of result.issues) {
        try {
          await client.put(`/rest/api/3/issue/${encodeURIComponent(issue.key)}`, { update: { labels: [{ add: DEMO_LABEL }] } });
        } catch {
          // a project without labels: the issues are still named in the success message
        }
      }
    }
  };
  // One batch, in the story's order, so the keys come out as the demo story,
  // the docs and the judges' steps say (PLAT-1, PAY-3, APP-7 ...). Stories go
  // into their epic afterwards: the epic doesn't exist until the batch is made.
  await createBatch(specs, false);
  const orphans = [];
  for (const spec of specs.filter((x) => x.parent && epicsMade.has(x.parent))) {
    try {
      await client.put(`/rest/api/3/issue/${encodeURIComponent(keys[spec.ref])}`, { fields: { parent: { key: keys[spec.parent] } } });
    } catch {
      orphans.push(spec.ref); // the project doesn't allow it: links stand in (step 3)
    }
  }
  return { ...state, keys, epics: [...epicsMade], orphans };
}

/** Step 3: link blockers, and make sure the direction came out right. */
export async function seedLinks(client, state) {
  const made = new Set(Object.keys(state.keys));
  // Stories that couldn't go into their epic need the epic's links themselves.
  const orphaned = (state.orphans || []).length > 0;
  const pairs = [];
  for (const spec of DEMO_ISSUES) {
    if (!made.has(spec.ref)) continue;
    let targets = (spec.blocks || []).every((t) => made.has(t)) ? (spec.blocks || []) : (spec.fallbackBlocks || spec.blocks || []).filter((t) => made.has(t));
    if (orphaned && spec.fallbackBlocks) targets = [...new Set([...targets, ...spec.fallbackBlocks.filter((t) => made.has(t))])];
    for (const t of targets) pairs.push([state.keys[spec.ref], state.keys[t]]);
  }
  // The site's "blocks" link type: usually called Blocks, but sites rename them.
  let linkType = 'Blocks';
  try {
    const types = (await client.linkTypes())?.issueLinkTypes || [];
    const found = types.find((t) => /^blocks$/i.test(t.name)) || types.find((t) => classifyLinkType(t) === 'blocks');
    if (found) linkType = found.name;
    else if (types.length) throw new JiraError(400, 'This site has no link type that means "blocks". Add one (Jira settings > Issues > Issue linking), then load the demo again.', null, { friendly: true });
  } catch (e) {
    if (e instanceof JiraError && e.friendly) throw e;
  }
  let swap = false;
  for (let i = 0; i < pairs.length; i += 1) {
    const [blocker, blocked] = pairs[i];
    if (swap) await client.createLink(linkType, blocked, blocker);
    else await client.createLink(linkType, blocker, blocked);
    if (i === 0) {
      // Read it back: the blocker should show "blocks <blocked>".
      const raw = await client.issue(blocker, ['issuelinks']);
      const link = (raw.fields.issuelinks || []).find((l) => (l.outwardIssue || l.inwardIssue)?.key === blocked);
      if (link && !link.outwardIssue) {
        await client.deleteLink(link.id);
        await client.createLink(linkType, blocked, blocker);
        swap = true;
      }
    }
  }
  return { ...state, links: pairs.length };
}

/** Step 4: move issues to In Progress or Done. */
export async function seedStatuses(client, state) {
  const moved = [];
  const unmoved = [];
  for (const spec of DEMO_ISSUES.filter((x) => x.status !== 'new' && state.keys[x.ref])) {
    const key = state.keys[spec.ref];
    try {
      const { transitions = [] } = await client.transitions(key);
      let t = transitions.find((x) => x.to?.statusCategory?.key === spec.status);
      if (!t && spec.status === 'done') {
        // Some workflows need In Progress first.
        const step = transitions.find((x) => x.to?.statusCategory?.key === 'indeterminate');
        if (step) {
          await client.transition(key, step.id);
          t = ((await client.transitions(key)).transitions || []).find((x) => x.to?.statusCategory?.key === 'done');
        }
      }
      if (t) {
        await client.transition(key, t.id);
        moved.push(key);
      } else unmoved.push(key);
    } catch {
      // A transition that needs a screen (a resolution, say): leave this one, move the rest.
      unmoved.push(key);
    }
  }
  const slipKey = state.keys[DEMO_SLIP.ref];
  return {
    ...state,
    moved,
    unmoved,
    done: true,
    next: `Open ${slipKey} and move its due date two weeks later. Ripple will comment on every issue in the other teams that goes late.`,
    jql: `labels = ${jqlString(DEMO_LABEL)} ORDER BY key`,
  };
}
