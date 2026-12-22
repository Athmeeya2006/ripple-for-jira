---
name: slip-triage
description: Triage a Jira issue that is slipping or might slip. Works out who downstream is affected, which releases move, and drafts a short, factual note the owner can send to the teams that wait on the work.
---

# Slip triage

Use this skill when someone says an issue is late, might be late, is blocked, or has moved,
or asks "who does this affect?" or "what should I tell the other teams?".

## Steps

1. Call `ripple-dependency-chain` with the issue key. Read:
   - `issue.state`, `issue.finish` and `issue.needBy` (is it already late, and by how much?);
   - `criticalChain` (what sets its date: if the cause is upstream, say so);
   - `downstreamCount` (how many issues wait on it).
2. If the person gave a slip ("a week", "until the 20th"), call `ripple-slip-impact` with
   `issueKey` and `slipDays` (working days; a week is 5) or `newDate` (YYYY-MM-DD).
   If they did not, call it with `slipDays` 5 to show what a one-week slip would do.
   Read `affected` (each with `before`, `after`, `delayDays`, `nowLate`, `needBy`)
   and `releasesAtRisk`.
3. If a release is at risk (`releasesAtRisk` is not empty), call `ripple-rescue-plan` with
   `projectKey` set to that release's `project` and `versionName` set to its `name`. It returns tested options, best first: which
   blocker to pull in and by how many working days, what to move to a later release, or the
   realistic new date. Offer the first option that `fixes` the release.
4. Answer in this order:
   - one sentence: what moves and how far;
   - the issues that become late, grouped by project or team, with the owner's name;
   - the releases at risk, with their dates;
   - one suggestion: the cheapest way to protect the release, from `ripple-rescue-plan` when
     you called it (for example, pull the blocker in by 3 working days).
5. If they want the affected teams told, offer `ripple-warn-teams`: it posts the warning on
   each late issue in their name, after they confirm. If they'd rather write it themselves,
   draft a short note: what moved, what it does to their work (with dates), and what you are
   doing about it. No blame.

## Rules

- Use working days, as the tools do. Say "working days".
- Never guess dates. Only use dates the tools return.
- If an issue is not found, say you can't see it (it may not exist, or the person may not
  have access) and ask for the key again.
