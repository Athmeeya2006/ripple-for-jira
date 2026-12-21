# Ripple for Jira: privacy

Ripple runs entirely on Atlassian Forge. It does not send data to any outside service.

**What Ripple reads.** Jira issues, links, versions, sprints and projects, live, through
Atlassian's APIs, with the permissions of the person using it. Scheduled checks and slip
alerts read as the app. If Teamwork Graph is available, Ripple reads which pull requests and
commits are linked to issues in a release.

**What Ripple writes to Jira.** Comments on issues when a dependency slip makes them late
(an admin can turn this off), and, only when an admin presses "Load demo data", a small set
of demo issues, releases and links labelled `ripple-demo`.

**What Ripple stores.** In Forge storage, inside Atlassian: its settings; go/no-go decisions
people record, with a snapshot of the release check at that moment; and a record of which
alerts it has sent, kept for 90 days.

**What Ripple never does.** It never copies issue data out of Atlassian, never uses it to
train models, and has no analytics or tracking.

Questions: open an issue on the project's repository.
