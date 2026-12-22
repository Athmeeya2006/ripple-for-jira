import React, { useEffect, useMemo, useRef, useState } from 'react';
import Button from '@atlaskit/button/new';
import { Modal, events, rovo } from '@forge/bridge';
import { criticalChain } from '@core/forecast.js';
import { issueRescue } from '@core/rescue.js';
import { useModel, useResolver, useWhatIf } from '../hooks';
import { Empty, ErrorState, IssueRef, Skeleton, StateLozenge, Chain, Assignee } from '../components/ui';
import { SlipSlider, SlipResult } from '../components/WhatIf';
import WarnTeams from '../components/WarnTeams';
import { shortDate, workdays, plural, listWords } from '../format';

function reasonLine(key, fc, graph, today) {
  if (!fc) return null;
  if (fc.state === 'done') return 'Done. Nothing downstream waits on it any more.';
  const parts = [];
  if (fc.overdue) parts.push(`Its due date (${shortDate(fc.commitment, today)}) has passed.`);
  if (fc.drivenBy) {
    const by = graph.get(fc.drivenBy);
    parts.push(`Pushed ${workdays(fc.pushedDays)} by ${fc.drivenBy}${by?.project?.name ? ` (${by.project.name})` : ''}.`);
  }
  const buffer = fc.slack === null || fc.slack === undefined ? '' : fc.slack < 0 ? `${workdays(fc.slack)} late: ` : fc.slack === 0 ? 'No buffer: ' : `${workdays(fc.slack)} of buffer: `;
  if (fc.needBySource?.kind === 'downstream') parts.push(`${buffer}${fc.needBySource.key} needs it by ${shortDate(fc.needBy, today)}.`);
  else if (fc.needBySource?.kind === 'release') parts.push(`${buffer}release ${fc.needBySource.version} needs it by ${shortDate(fc.needBy, today)}.`);
  if (fc.unplanned) parts.push('It has no due date or sprint, so this forecast assumes work starts today.');
  else if (fc.lowConfidence) parts.push('Something upstream has no date, so this forecast is a best guess.');
  return parts.join(' ');
}

function RecoveryLine({ rescue, graph, today, siteUrl }) {
  if (!rescue) return null;
  const root = graph.get(rescue.root);
  if (!rescue.possible) {
    return (
      <div className="r-recovery r-small" role="note">
        <span>
          {rescue.rootIsSelf || rescue.root === undefined
            ? 'Even finishing it today would be too late for what needs it. Ask for a later need-by date, or move the work that waits on it.'
            : <>Pulling in <Chain keys={[rescue.root]} siteUrl={siteUrl} /> alone can't make this on time. Ask for a later need-by date, or move the work that waits on it.</>}
        </span>
      </div>
    );
  }
  return (
    <div className="r-recovery r-small" role="note">
      <span>
        <span className="r-strong">To be on time again: </span>
        {rescue.rootIsSelf
          ? <>this issue has to finish by {shortDate(rescue.target, today)}, {workdays(rescue.gainDays)} sooner than forecast.</>
          : <><Chain keys={[rescue.root]} siteUrl={siteUrl} />{root?.project?.name ? ` (${root.project.name}${root.assignee ? `, ${root.assignee.displayName}` : ''})` : ''} has to finish by {shortDate(rescue.target, today)}, {workdays(rescue.gainDays)} sooner.</>}
      </span>
    </div>
  );
}

/**
 * Reload when someone edits the issue, so the panel never shows stale dates.
 * Jira's change event doesn't fire in every issue view, so the panel also
 * refreshes when the person comes back to the tab after a minute away.
 */
function useIssueChanges(reload) {
  const timer = useRef(null);
  useEffect(() => {
    let sub;
    let live = true;
    let loadedAt = Date.now();
    const onBack = () => {
      if (document.visibilityState === 'visible' && Date.now() - loadedAt > 60000) {
        loadedAt = Date.now();
        reload();
      }
    };
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    events.on('JIRA_ISSUE_CHANGED', (payload) => {
      if (payload?.changes && !payload.changes.some((c) => c.changeType === 'updated')) return;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => reload(), 600);
    }).then((s) => { if (live) sub = s; else s?.unsubscribe?.(); }).catch(() => {});
    return () => {
      live = false;
      clearTimeout(timer.current);
      sub?.unsubscribe?.();
      document.removeEventListener('visibilitychange', onBack);
      window.removeEventListener('focus', onBack);
    };
  }, [reload]);
}

function useRovo() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.resolve(rovo?.isEnabled?.()).then((v) => { if (live) setEnabled(Boolean(v)); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return enabled;
}

function MiniRow({ k, graph, forecast, today, siteUrl }) {
  const node = graph.get(k);
  const fc = forecast.get(k) || {};
  return (
    <li>
      <div className="r-row">
        <span className="r-grow r-ellipsis"><IssueRef issue={{ ...node, statusCategory: node.status?.category }} siteUrl={siteUrl} /></span>
        {node.flagged && <span className="r-none r-tag r-tag-danger" title="Flagged as blocked in Jira">Flagged</span>}
        <span className="r-none"><StateLozenge state={fc.state} /></span>
      </div>
      <div className="r-row r-small r-subtlest" style={{ marginTop: 2, paddingLeft: 22 }}>
        <span className="r-ellipsis">{node.project?.name}</span>
        <span aria-hidden>·</span>
        <Assignee person={node.assignee} />
        {fc.state !== 'done' && fc.finish && <><span aria-hidden>·</span><span style={{ whiteSpace: 'nowrap' }}>{shortDate(fc.finish, today)}</span></>}
      </div>
    </li>
  );
}

export default function IssueContextView({ context }) {
  const issueKey = context.extension?.issue?.key;
  const { loading, data, error, reload } = useResolver('issueView', { issueKey }, issueKey);
  const model = useModel(data);
  const [slip, setSlip] = useState(0);
  const result = useWhatIf(model, issueKey, slip);
  useIssueChanges(reload);
  const rovoOn = useRovo();

  const view = useMemo(() => {
    if (!model) return null;
    const { graph, baseline } = model;
    const node = graph.get(issueKey);
    if (!node) return { missing: true };
    const blockers = [...graph.blockers.get(issueKey)].sort();
    const dependents = [...graph.dependents.get(issueKey)].sort();
    const downstream = [...graph.downstream(issueKey).keys()];
    const teams = [...new Set(downstream.map((k) => graph.get(k)?.project?.name).filter(Boolean))];
    const releases = new Map();
    for (const k of [issueKey, ...downstream]) {
      for (const v of graph.get(k)?.fixVersions || []) if (!v.released) releases.set(`${v.projectKey}:${v.name}`, v);
    }
    const fc = baseline.get(issueKey);
    const rescue = fc?.state === 'late' ? issueRescue(graph, baseline, issueKey, model.options) : null;
    return { node, fc, blockers, dependents, downstream, teams, releases: [...releases.values()], chain: criticalChain(baseline, issueKey), rescue };
  }, [model, issueKey]);

  if (loading && !data) return <div className="r-panel"><Skeleton lines={5} /></div>;
  if (error) return <div className="r-panel"><ErrorState error={error} onRetry={reload} /></div>;
  if (!view || view.missing) return <div className="r-panel"><Empty compact title="Can't see this issue">Ripple could not read this issue. You may not have permission to see it.</Empty></div>;

  const { graph, baseline } = model;
  const { node, fc, blockers, dependents, downstream, teams, releases, chain, rescue } = view;
  const today = data.today;

  if (!blockers.length && !dependents.length) {
    return (
      <div className="r-panel">
        <Empty compact title="No dependencies yet">
          Ripple follows links like <em>blocks</em> and <em>is blocked by</em>. Link this issue to the work it waits on, or the work that waits on it, and Ripple will forecast both.
        </Empty>
      </div>
    );
  }

  const askRovo = () => rovo.open({
    type: 'forge',
    agentKey: 'ripple-agent',
    agentName: 'Ripple',
    prompt: fc.state === 'late' ? `${issueKey} is late. What is holding it up, and what is the quickest way to get it back on time?` : `What happens if ${issueKey} slips by a week? Which teams and releases would be hit?`,
  }).catch(() => {});
  const openMap = () => new Modal({ resource: 'ui', size: 'max', context: { view: 'impact', issueKey, shiftDays: slip } }).open();

  return (
    <div className="r-panel r-stack-loose">
      <section className="r-stack-tight" aria-label="Forecast">
        <div className="r-row r-wrap">
          <StateLozenge state={fc.state} />
          {fc.state !== 'done' && (
            <span className="r-small r-muted">
              Forecast <strong>{shortDate(fc.finish, today)}</strong>
              {fc.needBy && <> · needed by <strong>{shortDate(fc.needBy, today)}</strong></>}
            </span>
          )}
        </div>
        <p className="r-small r-muted">{reasonLine(issueKey, fc, graph, today)}</p>
        {chain.length > 1 && <p className="r-small"><span className="r-subtlest">Set by </span><Chain keys={[...chain].reverse()} siteUrl={data.siteUrl} /></p>}
        <RecoveryLine rescue={rescue} graph={graph} today={today} siteUrl={data.siteUrl} />
      </section>

      {blockers.length > 0 && (
        <section aria-labelledby="r-waiting-on">
          <h2 id="r-waiting-on" className="r-eyebrow" style={{ marginBottom: 4 }}>Waiting on {blockers.length > 1 ? `(${blockers.length})` : ''}</h2>
          <ul className="r-list compact">{blockers.slice(0, 5).map((k) => <MiniRow key={k} k={k} graph={graph} forecast={baseline} today={today} siteUrl={data.siteUrl} />)}</ul>
          {blockers.length > 5 && <Button appearance="subtle" spacing="compact" onClick={openMap}>and {plural(blockers.length - 5, 'more', 'more')}: open the impact map</Button>}
        </section>
      )}

      {dependents.length > 0 && (
        <section aria-labelledby="r-waits-on-this">
          <h2 id="r-waits-on-this" className="r-eyebrow" style={{ marginBottom: 4 }}>Waiting on this {dependents.length > 1 ? `(${dependents.length})` : ''}</h2>
          <p className="r-small r-muted" style={{ marginBottom: 4 }}>
            {plural(downstream.length, 'issue')} downstream{teams.length ? `, in ${listWords(teams)}` : ''}.
          </p>
          <ul className="r-list compact">{dependents.slice(0, 4).map((k) => <MiniRow key={k} k={k} graph={graph} forecast={baseline} today={today} siteUrl={data.siteUrl} />)}</ul>
          {dependents.length > 4 && <Button appearance="subtle" spacing="compact" onClick={openMap}>and {plural(dependents.length - 4, 'more', 'more')}: open the impact map</Button>}
        </section>
      )}

      {releases.length > 0 && (
        <section aria-labelledby="r-releases">
          <h2 id="r-releases" className="r-eyebrow" style={{ marginBottom: 4 }}>Releases that depend on this</h2>
          <ul className="r-list compact">
            {releases.map((v) => (
              <li key={`${v.projectKey}:${v.name}`} className="r-row r-between">
                <span className="r-ellipsis">{v.name} <span className="r-subtlest">({v.projectKey})</span></span>
                <span className="r-small r-muted r-none">{v.releaseDate ? shortDate(v.releaseDate, today) : 'No date'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {downstream.length > 0 && fc.state !== 'done' && (
        <section className="r-whatif r-stack" aria-label="What if this slips">
          <SlipSlider value={slip} onChange={setSlip} issueKey={issueKey} />
          {slip > 0 && <SlipResult result={result} today={today} limit={4} siteUrl={data.siteUrl} onMore={openMap} />}
          {slip > 0 && result?.affected.some((a) => !a.isSource && a.afterState === 'late') && (
            <WarnTeams issueKey={issueKey} slip={slip} today={today} siteUrl={data.siteUrl} />
          )}
        </section>
      )}

      <div className="r-row r-wrap">
        <Button onClick={openMap}>Open impact map</Button>
        {rovoOn && <Button appearance="subtle" onClick={askRovo}>Ask Ripple in Rovo</Button>}
        <Button appearance="subtle" onClick={reload} isLoading={loading}>Refresh</Button>
        {data.truncated && <span className="r-small r-subtlest">Showing the nearest 250 issues.</span>}
      </div>
    </div>
  );
}
