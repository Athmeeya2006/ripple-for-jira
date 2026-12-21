// Entry points named in manifest.yml.

import resolverModule from '@forge/resolver';
import { appJira, forgeStore, userJira, userTeamworkGraph } from './forge.js';
import { actionDefs, dailySweepDef, onIssueUpdatedDef, onLinkCreatedDef, resolverDefs, safe, safeAction } from './handlers.js';

const deps = () => ({ userJira, appJira, userGraph: userTeamworkGraph, store: forgeStore, today: undefined });

// @forge/resolver is CommonJS with the class on `.default`. Imported from an ES
// module, the default import is the whole module object, and `new` on that
// throws at start-up ("is not a constructor"), so take the class out of it.
export const Resolver = resolverModule.default || resolverModule;
const resolver = new Resolver();
for (const [name, fn] of Object.entries(resolverDefs)) resolver.define(name, safe(fn, deps));
export const handler = resolver.getDefinitions();

// Rovo agent actions, also exposed as MCP tools.
export const slipImpact = safeAction(actionDefs.slipImpact, deps);
export const dependencyChain = safeAction(actionDefs.dependencyChain, deps);
export const releaseReadiness = safeAction(actionDefs.releaseReadiness, deps);
export const atRiskWork = safeAction(actionDefs.atRiskWork, deps);
export const rescuePlan = safeAction(actionDefs.rescuePlan, deps);
export const warnTeams = safeAction(actionDefs.warnTeams, deps);

// Jira issue updated: was it a slip, and who does it hurt?
export async function onIssueUpdated(event) {
  try {
    await onIssueUpdatedDef(event, deps());
  } catch (error) {
    console.error(`Ripple slip check failed: ${error?.message}`);
  }
}

// A new "blocks" link: warn now if the blocker can't finish in time.
export async function onLinkCreated(event) {
  try {
    await onLinkCreatedDef(event, deps());
  } catch (error) {
    console.error(`Ripple new-link check failed: ${error?.message}`);
  }
}

// Once a day: dates that quietly passed.
export async function dailySweep() {
  try {
    await dailySweepDef(deps());
  } catch (error) {
    console.error(`Ripple daily sweep failed: ${error?.message}`);
  }
}
