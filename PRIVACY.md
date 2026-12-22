# Ripple for Jira: privacy

Ripple runs entirely on Atlassian Forge. It does not send data to any outside service.

**What Ripple reads.** Jira issues, links, versions, sprints and projects, live, through
Atlassian's APIs, with the permissions of the person using it. Scheduled checks and slip
alerts read as the app. If Teamwork Graph is available, Ripple reads which pull requests,
commits, branches, builds and deployments are linked to issues in a release, and which
Atlassian Goals the work is linked to.

**What Ripple writes to Jira.** Comments, posted by the app, on issues a dependency slip makes
late, on issues a newly linked blocker makes late, and a follow-up when that work is back on
track (an admin can turn all of these off; turning off Ripple's comments also stops early
warnings). Early warnings, posted **in the name of the person
who asks** for them (from an issue's what-if slider or the Rovo agent), after they confirm.
And, only when an admin presses "Load demo data", a small set of demo issues, releases and
links labelled `ripple-demo`.

**What Ripple stores.** In Forge storage, inside Atlassian:
- its settings;
- go/no-go decisions people record: the release name, project, decision, note, who recorded
  it, and a snapshot of the release check (check results and issue keys), kept until the app
  is uninstalled;
- a slip log of the alerts and warnings it has sent: the issue that slipped (key and title),
  the keys and dates of the issues it warned (and, for early warnings, their titles), the releases at risk, and who sent an early
  warning, kept for 90 days;
- small markers so it never repeats an alert (90 days) or an early warning on the same day
  (2 days).

A decision or slip-log entry is shown only to people who can open its project in Jira.

**What Ripple never does.** It never copies issue data out of Atlassian, never uses it to
train models, and has no analytics or tracking.

Questions: open an issue at https://github.com/Athmeeya2006/ripple-for-jira/issues.
