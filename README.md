# Ripple for Jira

[![tests](https://github.com/Athmeeya2006/ripple-for-jira/actions/workflows/test.yml/badge.svg)](https://github.com/Athmeeya2006/ripple-for-jira/actions/workflows/test.yml)

**See who your slip hits, before it hits them.**

Built for [Atlassian Codegeist 2026](https://codegeist2026.devpost.com/) (Apps for Software Teams).

> **Try it in five minutes.** Install Ripple on a Jira site, create three empty software
> projects (for example `PLAT`, `PAY` and `APP`), open **Jira settings > Apps > Ripple**, pick
> them and press **Load demo data**. Then open the first Platform issue (`PLAT-1`) and drag the
> **What if PLAT-1 slips?** slider.
>
> The demo data is only a quick start. Ripple has no special cases for it: on any project it
> reads your real "blocks" links, due dates, sprints, estimates and fix versions live.

| A slip, before it happens | …and when it does |
|---|---|
| ![What-if slider on an issue](docs/images/01-what-if.png) | ![Slip log: how much warning each team got](docs/images/04-slip-log.png) |
| ![Impact map: the delay travelling across teams](docs/images/02-impact-map.png) | ![Release go/no-go with a tested rescue plan](docs/images/03-release-check.png) |

<sub>Screenshots use the demo data in a local preview of the app, which runs Ripple's real
server code against an in-memory Jira. Every screen has also been run on a Jira Cloud site.</sub>

**Run the tests:** `npm ci && npm test` (Node 22+). They also run on every push (badge above).

Ripple is an Atlassian Forge app for Jira. It reads the dependency links your teams already
create ("blocks" / "is blocked by"), forecasts every linked issue across projects, and:

- shows on each issue what it waits on, who waits on it, and what a slip would break;
- comments on the *waiting* team's issues the moment a blocker slips (and only then), saying
  how many working days of warning they are getting;
- lets anyone warn the affected teams *before* a slip happens, from the issue panel or Rovo ("PLAT-1 will slip a
  week, warn the teams it hits");
- runs a go/no-go check on any release, including what it waits on in other teams;
- when a release is going to be late, works out the cheapest way to get it back on time;
- names the company goals (Atlassian Goals, through the Teamwork Graph) a slip or a late
  release puts at risk;
- joins same-named releases across projects into one "release train";
- puts one project's cross-team risk on any Jira dashboard;
- answers "what if PLAT-12 slips a week?", "can we ship 3.0?" and "how do we get 3.0 back on
  time?" in Rovo, and through MCP.

Ripple runs entirely on Atlassian. Its code calls no outside services, and it stores only its
settings, the go/no-go decisions you record, and a 90-day log of the alerts it has sent.

---

## The problem

Jira already knows when work slips. It just doesn't tell the right people.

When a Platform task's due date moves, Jira notifies its assignee, reporter and watchers. The
Payments and Mobile teams whose work waits on it hear nothing, and usually find out in the
release meeting. Jira Plans and dependency apps can reschedule a plan, but only for whoever
opens it: nobody on the waiting team is told.
And "18 of 20 issues done" says how much is finished, not whether a release is safe.

Jira users have asked for this since 2005
([JRACLOUD-8514](https://jira.atlassian.com/browse/JRACLOUD-8514), still "Gathering Interest";
[JRACLOUD-10930](https://jira.atlassian.com/browse/JRACLOUD-10930);
[JRACLOUD-2698](https://jira.atlassian.com/browse/JRACLOUD-2698), 921 votes), and Atlassian's
[State of Teams 2026](https://www.atlassian.com/blog/state-of-teams-2026) finds 87% of knowledge
workers lack the time or capacity to coordinate.

## What Ripple does

### 1. Forecast on every issue (issue context panel)
- **Forecast date** and **needed-by date**, with the working days of buffer between them.
- **Why**: "Pushed 4 working days by PLAT-7 (Platform)" and the chain of blockers that sets the date.
- **Waiting on** and **waiting on this**, with each issue's own forecast and owner.
- **To be on time again**: on a late issue, the blocker that sets its date and the latest day
  that blocker must finish ("PLAT-1 has to finish by Jan 11, 9 working days sooner").
- **What if this slips?** A slider re-forecasts everything downstream instantly, in the browser.
- **Impact map**: a full-screen map of the chain, coloured by risk, showing how far each issue
  moves. Epic lines are drawn differently from blocker links.
- **Ask Ripple in Rovo** opens the Ripple agent with a question about this issue.
- The panel refreshes itself when someone edits the issue.

### 2. Slip alerts that reach the waiting team
- When a due date moves later, an issue leaves its sprint, or a done blocker is reopened,
  Ripple re-forecasts the chain and comments on each issue in **another team** that now goes
  late, mentioning its assignee: what moved, what it does to their issue (with dates), and the
  chain in between.
- **New blockers:** when someone links a blocker that can't finish in time, the blocked issue
  hears about it at planning time, not in the release meeting.
- **Back on track:** when the blocker moves back in, Ripple tells the teams it warned before,
  so nobody keeps planning around a delay that is gone.
- Once a day it also catches blockers whose due date **quietly passed**.
- Never twice for the same slip; never for slips absorbed by buffer; ordinary status changes
  (To Do to In Progress) are ignored; settings to tune scope.

### 3. Project radar
- **At risk because of other work**: your issues pushed late by someone else's, with the root cause.
- **Others waiting on you**: your open issues other teams depend on, and how many issues each slip would move.

### 4. Release go/no-go
Eleven checks on a fix version, each with the issues behind it:

| Check | Gate |
|---|---|
| Everything lands before the release date (forecast through cross-team blockers) | yes |
| Dependencies outside this release are on track | |
| Every blocker has a date | |
| Done means merged (no done issue with an open pull request) | yes |
| Shipped work has a code trail (Teamwork Graph) | |
| No serious bugs open | yes |
| Scope is stable (nothing added after the start or freeze) | |
| Every open issue has an owner | |
| Work in progress is moving | |
| No dependency loops | yes |
| The release date has not passed | yes |

When work will land late, **How to get back on time** shows the options Ripple has tested on
the forecast, least change first:

- **Pull a blocker in**: the root-cause issue, by the smallest number of working days that
  brings the whole release back on time, with its owner and team;
- **Move work to a later release**: the late issues and the work in the release that waits on them;
- **Move the release date** to when the work will really land.

Then **record the decision** (Go / Go with risks / No-go) with a note. Ripple stores a
snapshot of the evidence with it, so later anyone can see what was known when the call was made.

Each release card in the list also shows the least change that would bring it back on time.

**Company goals:** when the release's work (or the epic it sits in) is linked to a goal in
Atlassian Goals, the release check lists those goals and marks the ones at risk. The what-if
slider and the impact map say which goals a slip would put at risk too.

**Flagged blockers:** a blocker flagged in Jira (the red flag) is called out in the
dependencies check and on the issue panel.

### 5. Release trains (global page)
Jira versions belong to one project. Ripple groups unreleased versions with the same name
across projects, checks them together, and warns when their dates don't match.

### 6. Dashboard gadget
**Ripple cross-team risk**: pick a project and see, on any Jira dashboard, how many of its
issues are late because of other teams' work (and what holds each one up), how many issues
other teams are waiting on, and the verdict on its next release.

### 7. Rovo agent, skill and MCP tools
- **Ripple agent** with six actions: slip impact, dependency chain, release readiness,
  rescue plan, at-risk work, and **warn affected teams**. The last one acts: told "PLAT-1 will
  slip a week, warn the teams", it posts an early warning, in your name, on each other team's
  issue the slip would make late. Rovo asks you to confirm first, and it posts at most one
  warning per pair of issues per day.
- **Slip triage skill**: a reusable procedure that analyses a slip, finds the cheapest fix, and
  drafts a note to the affected teams.
- **MCP**: the five read-only actions are exposed as MCP tools (`rovo:mcp`), so any MCP client
  can ask Ripple questions about the user's Jira, with the user's own permissions. The one that
  writes stays in Rovo, where a person confirms it.

---

## How the forecast works

Ripple runs the critical path method on Jira's own data, in working days:

1. **Edges** come from issue links. The direction is read from each link type's wording
   ("blocks", "depends on", "is blocked by"...), so custom link types work too.
   **Epics:** an epic waits on its open stories, and whatever blocks an epic (or the
   initiative above it) holds up every story inside it.
2. **Forward pass (finish):** an open issue finishes on its due date, or its sprint's end if it
   has no due date, but never before what it waits on finishes plus its own remaining work,
   and never before its start date allows.
   Remaining work comes from the time estimate, story points, or a default.
3. **Backward pass (needed by):** the latest day an issue can finish without making its
   release or any dependent issue late.
4. **Buffer** = working days between the two. Below zero is **late**; 1 day or less is **tight**.
   Working days follow your week and your holidays. A deadline on a weekend or holiday means
   the working day before (a Saturday release needs the work done by Friday).
5. Issues with no date and no sprint are **unplanned**: Ripple assumes work starts today and
   marks every forecast that depends on them as less certain.
6. Dependency loops are found (Tarjan's algorithm) and reported instead of hanging.

The same engine (`src/core`) runs in the resolvers, the Rovo actions, the triggers and the
browser (for the instant what-if slider).

## Architecture

```
static/ui (React + Atlaskit, Custom UI) ──invoke──► src/index.js (resolvers)
          │ what-if runs locally with src/core                     │
Rovo agent / MCP client ──► actions (src/handlers.js) ─────────────┤
Jira events + daily schedule ──► triggers ─────────────────────────┤
                                                                    ▼
                                    src/services.js  (one function per question)
                                      │            │             │
                         src/jira (REST client,  src/core      src/twg (Teamwork Graph:
                         bounded loaders)        (engine)      code linked to issues)
                                      │
                                 src/storage (@forge/kvs: settings, decisions, alert log)
```

| Forge module | Used for |
|---|---|
| `jira:issueContext` | Forecast panel on every issue, opens the impact map in a modal |
| `jira:projectPage` | Radar, releases, slip log |
| `jira:globalPage` | Release trains, recent decisions |
| `jira:adminPage` | Settings and "Load demo data" |
| `jira:dashboardGadget` | Cross-team risk for one project, on any dashboard |
| `rovo:agent`, `action`, `rovo:skill` | Ripple agent, six actions (one that acts), slip triage skill |
| `rovo:mcp` | The five read-only actions as MCP tools |
| `trigger` (`avi:jira:updated:issue`) | Slip alerts and back-on-track notes |
| `trigger` (`avi:jira:created:issuelink`) | Warnings about new blockers that can't finish in time |
| `scheduledTrigger` (daily) | Due dates that quietly passed |

**Data access:** screens and Rovo read Jira **as the user** (`asUser`), so people only ever see
what they're allowed to see. Triggers run as the app and only post comments. Ripple's own
records (go/no-go decisions, the slip log) are filtered through Jira's project permissions
before they're shown, and settings and demo data are admin-only on the server, not just hidden
in the screen.
Teamwork Graph is queried with the curated `jiraWorkItemDevelopmentArtifacts` and
`jiraWorkItemGoals` queries.

**Accessible:** every screen passes an automated WCAG 2.1 AA audit (axe-core, run with
[`scripts/a11y-audit.mjs`](scripts/a11y-audit.mjs)) with no violations. The impact map works from the keyboard and tells screen readers each issue's state
and dates.

**Built for real sites:** reads that Jira answers with 429 or 503 are retried after the
`Retry-After` time (with jittered back-off and a time cap); writes are never retried, so a
comment is never posted twice. Searches on big sites stop widening in time to answer within
Forge's limits and say the picture is partial. If Jira refuses one comment, the others still go
out and the slip log says who was missed.

**Scopes:** `read:jira-work`, `write:jira-work` (comments, demo data), `read:jira-user`,
`manage:jira-project` (demo releases), `read:sprint:jira-software`, `storage:app`, and read-only
Teamwork Graph scopes for issues, linked development work and goals.

## Project layout

```
manifest.yml           Forge modules, scopes and functions
src/core/              forecasting engine (pure JavaScript, no Forge imports)
src/jira/              REST client and bounded graph loaders
src/twg/               Teamwork Graph queries (code and goals linked to issues)
src/storage/           settings, decisions, alert log
src/services.js        one function per question
src/handlers.js        resolvers, Rovo actions and triggers (thin shells)
src/index.js           Forge entry points
src/demo/              demo story, demo data loader, in-memory Jira for tests and preview
prompts/agent.md       Rovo agent prompt
skills/slip-triage/    Rovo skill
static/ui/             Custom UI (React 18, Atlaskit, design tokens, light and dark)
test/                  node:test suites: engine, random-plan property tests, alerts,
                       services, handlers, Jira client, loaders, storage, screen logic
```

## Develop

Needs Node 22 or newer.

```bash
npm install
npm test                          # 1,170 tests, a few seconds
npm run coverage                  # the same, with a coverage report (98% of lines)
npm run validate                  # checks manifest.yml offline with Atlassian's validator
cd static/ui && npm install
npm run build                     # builds the Custom UI into static/ui/build
npx vite build --mode preview     # a browser preview that runs the real backend code
                                  # against an in-memory Jira (open preview-build/index.html
                                  # through any static server, e.g. ?surface=project&project=APP)
```

Deploy with the Forge CLI: `forge register` (gives your copy its own app id), `forge deploy`,
`forge install`. If `forge deploy` times out on a slow connection, run it again with `--verbose`.

**MCP:** once a site admin turns on the app's tools (admin.atlassian.com > Apps > Sites > your
site > Connected apps > Ripple for Jira), MCP clients connect to
`https://mcp.atlassian.com/forge/31049123-d344-4e15-a492-fc364e452236` and sign in as
themselves. The five read-only actions appear as tools.

## Privacy

- No data leaves Atlassian: no external fetch, no remote back end.
- Forecasts are computed from Jira read live; issue data isn't cached.
- Stored: settings; recorded decisions with an evidence snapshot (until uninstall); a slip log
  of alerts sent, with issue keys and the slipping issue's title (and, for early warnings, the
  warned issues' titles) (90 days); repeat-alert
  markers (90 days, early warnings 2 days). Full detail in [PRIVACY.md](PRIVACY.md).

## License

MIT
