import React, { useState } from 'react';
import Button from '@atlaskit/button/new';
import Lozenge from '@atlaskit/lozenge';
import TextArea from '@atlaskit/textarea';
import { RadioGroup } from '@atlaskit/radio';
import SectionMessage from '@atlaskit/section-message';
import StatusErrorIcon from '@atlaskit/icon/core/status-error';
import StatusWarningIcon from '@atlaskit/icon/core/status-warning';
import StatusSuccessIcon from '@atlaskit/icon/core/status-success';
import InformationCircleIcon from '@atlaskit/icon/core/information-circle';
import ChevronDownIcon from '@atlaskit/icon/core/chevron-down';
import ChevronRightIcon from '@atlaskit/icon/core/chevron-right';
import { router } from '@forge/bridge';
import { call } from '../api';
import { useResolver } from '../hooks';
import { Chain, DecisionLozenge, ErrorState, IssueRef, Metric, Skeleton, VerdictLozenge, VERDICT_LABEL, DECISION_LABEL } from '../components/ui';
import { shortDate, longDate, timeAgo, workdays, plural, listWords, humanize } from '../format';

const STATUS_ICON = {
  fail: <StatusErrorIcon label="Failing" color="var(--ds-icon-danger, #c9372c)" />,
  warn: <StatusWarningIcon label="Risk" color="var(--ds-icon-warning, #e56910)" />,
  pass: <StatusSuccessIcon label="Passing" color="var(--ds-icon-success, #22a06b)" />,
  skipped: <InformationCircleIcon label="Not checked" color="var(--ds-icon-subtle, #626f86)" />,
};

function CheckRow({ check, report }) {
  const hasItems = check.items?.length > 0;
  const [open, setOpen] = useState(check.status === 'fail');
  const id = `check-${check.id}`;
  return (
    <div className="r-check">
      <button type="button" className="r-check-head" onClick={() => setOpen((o) => !o)} disabled={!hasItems} aria-expanded={hasItems ? open : undefined} aria-controls={hasItems ? id : undefined}>
        <span className="r-none" style={{ paddingTop: 2 }}>{STATUS_ICON[check.status]}</span>
        <span className="r-grow r-stack-tight">
          <span className="r-row r-wrap" style={{ gap: 6 }}>
            <span className="r-strong">{check.title}</span>
            {check.gate && check.status !== 'skipped' && <span className="r-tag" title="If this fails, the release is not ready">Gate</span>}
          </span>
          <span className="r-small r-muted">{humanize(check.summary, report.today)}</span>
        </span>
        {hasItems && <span className="r-none r-subtlest" aria-hidden>{open ? <ChevronDownIcon label="" /> : <ChevronRightIcon label="" />}</span>}
      </button>
      {hasItems && open && (
        <div className="r-check-body" id={id}>
          <ul className="r-list compact">
            {check.items.map((i) => (
              <li key={`${check.id}-${i.key}-${i.blockerKey || ''}`} className="r-stack-tight">
                <IssueRef issue={{ ...report.index[i.key], ...i }} siteUrl={report.siteUrl} />
                <span className="r-small r-muted" style={{ paddingLeft: 22 }}>{humanize(i.reason, report.today)}</span>
                {i.chain?.length > 0 && (
                  <span className="r-small" style={{ paddingLeft: 22 }}><span className="r-subtlest">Chain </span><Chain keys={[...i.chain].reverse().concat(i.key)} siteUrl={report.siteUrl} /></span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const RESCUE_TITLE = { pullIn: 'Pull a blocker in', descope: 'Move work to a later release', moveDate: 'Move the release date' };

function RescueOption({ option: o, report, best }) {
  const site = report.siteUrl;
  const today = report.today;
  let body;
  if (o.kind === 'pullIn') {
    body = (
      <>
        <span className="r-row r-wrap" style={{ gap: 6 }}>
          <IssueRef issue={{ key: o.key, summary: o.summary, ...report.index?.[o.key] }} siteUrl={site} />
        </span>
        <span className="r-small">
          {o.unplanned
            ? <>It has no date yet. If {o.projectName || 'its team'} can finish it by <strong>{shortDate(o.target, today)}</strong>, </>
            : <>Finish it <strong>{workdays(o.gainDays)} sooner</strong>, by {shortDate(o.target, today)} instead of {shortDate(o.currentFinish, today)}. Then </>}
          {o.fixes ? 'the whole release is back on time.' : `${plural(o.stillLate.length, 'issue')} would still be late.`}
        </span>
        <span className="r-small r-subtlest">{o.owner ? `Owner: ${o.owner}` : 'Nobody owns it yet'}{o.projectName ? ` · ${o.projectName}` : ''} · unblocks <Chain keys={o.unblocks} siteUrl={site} separator=", " /></span>
      </>
    );
  } else if (o.kind === 'descope') {
    body = (
      <>
        <span className="r-small">Move <Chain keys={o.keys} siteUrl={site} separator=", " /> out of this release.</span>
        <span className="r-small r-muted">{o.fixes ? (o.newFinish ? `Everything else lands by ${shortDate(o.newFinish, today)}${o.spareDays ? `, ${workdays(o.spareDays)} early` : ''}.` : 'Everything left is already done.') : `The rest still lands ${shortDate(o.newFinish, today)}, after the release date.`}</span>
      </>
    );
  } else {
    body = <span className="r-small">Release on <strong>{longDate(o.to)}</strong>, {workdays(o.days)} later, when the last issue is forecast to land. Tell the teams who plan around the old date.</span>;
  }
  return (
    <li className={`r-rescue-option${best ? ' best' : ''}`}>
      <span className="r-row r-wrap" style={{ gap: 6 }}>
        <span className="r-strong">{RESCUE_TITLE[o.kind]}</span>
        {best && <span className="r-tag r-tag-success">Least change</span>}
        {!o.fixes && <span className="r-tag">Not enough alone</span>}
      </span>
      {body}
    </li>
  );
}

export function RescueCard({ report }) {
  const rescue = report.rescue;
  if (!rescue?.needed) return null;
  const firstFix = rescue.options.findIndex((o) => o.fixes);
  return (
    <section className="r-card r-stack" aria-labelledby="r-rescue">
      <div className="r-stack-tight">
        <h2 id="r-rescue" className="r-h3">How to get back on time</h2>
        <p className="r-small r-muted">
          {plural(rescue.lateCount, 'issue')} {rescue.lateCount === 1 ? 'lands' : 'land'} after the release date; the last on {shortDate(rescue.lastFinish, report.today)}.
          {' '}Ripple tried each option on the forecast. Pick one and agree it with the owner.
        </p>
      </div>
      <ol className="r-rescue-list">
        {rescue.options.map((o, i) => <RescueOption key={`${o.kind}-${o.key || i}`} option={o} report={report} best={i === firstFix} />)}
      </ol>
    </section>
  );
}

export function GoalsCard({ report }) {
  const goals = report.goals;
  if (!goals?.length) return null;
  const today = report.today;
  const open = (e, url) => {
    e.preventDefault();
    Promise.resolve(router.open(url)).catch(() => {});
  };
  return (
    <section className="r-card r-stack" aria-labelledby="r-goals">
      <div className="r-stack-tight">
        <h2 id="r-goals" className="r-h3">Company goals</h2>
        <p className="r-small r-muted">Goals linked to this release's work, from the Teamwork Graph.</p>
      </div>
      <ul className="r-list">
        {goals.map((g) => (
          <li key={g.id} className="r-stack-tight">
            <div className="r-row r-between">
              <span className="r-strong r-ellipsis">{g.url ? <a href={g.url} onClick={(e) => open(e, g.url)}>{g.name}</a> : g.name}</span>
              <span className="r-none"><Lozenge appearance={g.atRisk ? 'removed' : 'success'}>{g.atRisk ? 'At risk' : 'On track'}</Lozenge></span>
            </div>
            <span className="r-small r-muted">
              {g.atRisk
                ? <>{listWords(g.lateKeys)} {g.lateKeys.length === 1 ? 'is' : 'are'} late{g.pastGoalDate ? `; the work lands ${shortDate(g.lastFinish, today)}, after the goal's date (${shortDate(g.due, today)})` : ''}.</>
                : <>Linked work lands by {g.lastFinish ? shortDate(g.lastFinish, today) : 'now'}{g.due ? `, goal date ${shortDate(g.due, today)}` : ''}.</>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function rescueLine(o) {
  if (o.kind === 'pullIn') return o.unplanned ? `Give ${o.key} a date: done by ${o.target}.${o.fixes ? ' That brings the release back on time.' : ''}` : `Pull ${o.key} in by ${o.gainDays} working day(s), to ${o.target}.${o.fixes ? ' That brings the release back on time.' : ''}`;
  if (o.kind === 'descope') return `Move ${o.keys.join(', ')} to a later release.${o.newFinish ? ` The rest lands ${o.newFinish}.` : ''}`;
  return `Move the release to ${o.to} (${o.days} working day(s) later).`;
}

function summaryText(r) {
  const lines = [`${r.version.name} (${r.version.projectKey}), release ${r.stats.releaseDate || 'not set'}: ${VERDICT_LABEL[r.verdict]}.`, r.headline, ''];
  for (const c of r.checks) {
    if (c.status === 'skipped') continue;
    lines.push(`${c.status === 'pass' ? '[ok]' : c.status === 'fail' ? '[FAIL]' : '[risk]'} ${c.title}: ${c.summary}`);
    for (const i of c.items.slice(0, 5)) lines.push(`    ${i.key} ${i.summary || ''}: ${i.reason}`);
  }
  if (r.rescue?.needed) {
    lines.push('', 'Ways to get back on time:');
    r.rescue.options.forEach((o, i) => lines.push(`  ${i + 1}. ${rescueLine(o)}`));
  }
  if (r.goals?.length) {
    lines.push('', 'Company goals:');
    for (const g of r.goals) lines.push(`  - ${g.name}: ${g.atRisk ? `at risk (${g.lateKeys.join(', ')} late)` : 'on track'}`);
  }
  lines.push('', 'Checked with Ripple for Jira.');
  return lines.join('\n');
}

function DecisionPanel({ report, onSaved }) {
  const suggested = report.verdict === 'ready' ? 'go' : report.verdict === 'atRisk' ? 'goWithRisks' : 'noGo';
  const [decision, setDecision] = useState(suggested);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await call('recordDecision', { versionId: report.version.id, decision, note });
      setNote('');
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="r-card r-stack" aria-labelledby="r-decision">
      <h2 id="r-decision" className="r-h3">Go/no-go decision</h2>
      <p className="r-small r-muted">Record the call with the evidence as it stands now. Anyone can see later what was known when you decided.</p>
      <RadioGroup
        name="decision"
        value={decision}
        onChange={(e) => setDecision(e.currentTarget.value)}
        options={[
          { name: 'decision', value: 'go', label: 'Go' },
          { name: 'decision', value: 'goWithRisks', label: 'Go with risks' },
          { name: 'decision', value: 'noGo', label: 'No-go' },
        ]}
        aria-labelledby="r-decision"
      />
      <div className="r-field">
        <label className="r-label" htmlFor="r-note">Note</label>
        <TextArea id="r-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What did you agree? For example: ship without one-tap reorder, Payments confirms the token API by Monday." minimumRows={3} maxLength={2000} />
      </div>
      {error && <SectionMessage appearance="error" title="We couldn't save the decision"><p>{error.message}</p></SectionMessage>}
      <div className="r-row">
        <Button appearance="primary" onClick={save} isLoading={saving}>Record decision</Button>
      </div>
      {report.decisions?.length > 0 && (
        <div className="r-stack-tight">
          <hr className="r-divider" />
          <h3 className="r-eyebrow">History</h3>
          <ul className="r-list">
            {report.decisions.map((d) => (
              <li key={d.at} className="r-stack-tight">
                <div className="r-row r-between">
                  <DecisionLozenge decision={d.decision} />
                  <span className="r-small r-subtlest" title={d.at}>{timeAgo(d.at)}</span>
                </div>
                <span className="r-small r-muted">{d.user?.displayName || 'Someone'} decided {DECISION_LABEL[d.decision]?.toLowerCase()} when Ripple said <em>{VERDICT_LABEL[d.snapshot?.verdict]?.toLowerCase()}</em>.</span>
                {d.note && <p className="r-small">{d.note}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export default function ReleaseDetail({ versionId, onBack }) {
  const { loading, data: r, error, reload } = useResolver('releaseReadiness', { versionId }, versionId);
  const [copied, setCopied] = useState(false);

  if (loading && !r) return <div className="r-stack-loose"><Skeleton lines={1} height={28} widths={['40%']} /><Skeleton lines={2} height={64} widths={['100%']} /><Skeleton lines={8} /></div>;
  if (error) return <div className="r-stack">{onBack && <div><Button appearance="subtle" onClick={onBack}>Back to releases</Button></div>}<ErrorState error={error} onRetry={reload} /></div>;

  const s = r.stats;
  const fails = r.checks.filter((c) => c.status === 'fail');
  const order = { fail: 0, warn: 1, pass: 2, skipped: 3 };
  const checks = [...r.checks].sort((a, b) => order[a.status] - order[b.status] || Number(b.gate) - Number(a.gate));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(summaryText(r));
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Some browsers block the clipboard inside Jira's frame: say so.
      setCopied('failed');
      setTimeout(() => setCopied(false), 3500);
    }
  };

  return (
    <div className="r-stack-loose">
      <div className="r-row r-between r-wrap">
        <div className="r-stack-tight">
          {onBack && <div><Button appearance="subtle" spacing="compact" onClick={onBack}>← All releases</Button></div>}
          <h2 className="r-h1">{r.version.name}</h2>
          <span className="r-muted">{r.version.projectKey} · {s.releaseDate ? `Release ${longDate(s.releaseDate)}` : 'No release date'}</span>
        </div>
        <div className="r-row">
          <Button onClick={copy}>{copied === 'failed' ? "Couldn't copy: your browser blocked it" : copied ? 'Copied' : 'Copy summary'}</Button>
          <Button appearance="subtle" onClick={reload} isLoading={loading}>Check again</Button>
        </div>
      </div>

      <div className={`r-verdict ${r.verdict}`} role="status">
        <div className="r-none" style={{ paddingTop: 2 }}>{STATUS_ICON[r.verdict === 'ready' ? 'pass' : r.verdict === 'atRisk' ? 'warn' : 'fail']}</div>
        <div className="r-stack-tight r-grow">
          <div className="r-row r-wrap"><VerdictLozenge verdict={r.verdict} /><span className="r-small r-muted">{r.passed} of {r.counted} checks pass</span></div>
          <p className="r-h3" style={{ fontWeight: 500 }}>{humanize(r.headline, r.today)}</p>
          {fails.length > 0 && r.verdict === 'notReady' && <p className="r-small">Fix the failing gates, or record a decision to ship anyway.</p>}
        </div>
      </div>

      <div className="r-metrics">
        <Metric label="Done" value={`${s.done}/${s.total}`} help={`${s.percentDone}% of issues`} />
        <Metric label="Last issue lands" value={s.forecastFinish ? shortDate(s.forecastFinish, r.today) : '—'} tone={s.slack !== null && s.slack < 0 ? 'late' : undefined} help={!s.forecastFinish ? 'Nothing open' : !s.releaseDate ? 'No release date to compare' : s.slack === null ? '' : s.slack < 0 ? `${workdays(s.slack)} after the release` : s.slack === 0 ? 'On the release date' : `${workdays(s.slack)} before the release`} />
        <Metric label="Depends on" value={s.externalProjects.length || 0} help={s.externalProjects.length ? listWords(s.externalProjects) : 'No other teams'} />
        <Metric label="Code trail" value={r.graphAvailable ? 'Linked' : '—'} help={r.graphAvailable ? 'From Teamwork Graph' : r.graphSkipped ? 'Skipped to answer in time. Reload to try again.' : 'Teamwork Graph not available'} />
      </div>

      <div className="r-two-col">
        <section className="r-card" aria-labelledby="r-checks" style={{ padding: 8 }}>
          <h2 id="r-checks" className="r-h3" style={{ padding: '8px 8px 4px' }}>Checks</h2>
          {checks.map((c) => <CheckRow key={c.id} check={c} report={r} />)}
        </section>
        <div className="r-stack-loose">
          <RescueCard report={r} />
          <GoalsCard report={r} />
          <DecisionPanel report={r} onSaved={reload} />
        </div>
      </div>
      {r.truncated && <p className="r-small r-subtlest">This release is big, so Ripple checked part of it: up to 300 of its issues and the nearest 250 linked issues.</p>}
      <p className="r-small r-subtlest">{plural(s.total, 'issue')} in this release. Dates are forecast in working days from each issue's due date or sprint, pushed by anything it waits on.</p>
    </div>
  );
}
