import React from 'react';
import Button from '@atlaskit/button/new';
import { Modal } from '@forge/bridge';
import { useResolver } from '../hooks';
import { Empty, ErrorState, IssueRef, Metric, Skeleton, StateLozenge, DateText, Assignee, Chain } from '../components/ui';
import { plural, listWords } from '../format';

function Slack({ item }) {
  if (item.slack === null || item.slack === undefined || item.state === 'done') return <span className="r-subtlest">—</span>;
  if (item.needBySource?.kind === 'due' && item.slack >= 0) return <span className="r-subtlest">Due date</span>;
  const n = Math.abs(item.slack);
  const text = item.slack < 0 ? `${n} working day${n === 1 ? '' : 's'} late` : item.slack === 0 ? 'None' : `${n} working day${n === 1 ? '' : 's'}`;
  return <span className={item.slack < 0 ? 'r-danger r-strong' : item.slack <= 1 ? 'r-warning' : ''} title="Working days between the forecast and the date it's needed">{text}</span>;
}

function Forecast({ item, today }) {
  return (
    <span className="r-row" style={{ justifyContent: 'flex-end' }}>
      {item.unplanned && <span className="r-tag" title="No due date or sprint. Ripple assumes work starts today.">No date</span>}
      <DateText day={item.finish} today={today} label="Forecast finish" />
    </span>
  );
}

export default function RadarView({ projectKey }) {
  const { loading, data, error, reload } = useResolver('projectRadar', { projectKey }, projectKey);
  // A Jira modal, not one drawn inside this frame: the project page frame
  // sizes to its content, so an in-frame modal can be clipped or off screen.
  const setMapKey = (issueKey) => new Modal({ resource: 'ui', size: 'max', context: { view: 'impact', issueKey, shiftDays: 5 } }).open().catch(() => {});

  if (loading && !data) return <div className="r-stack-loose"><Skeleton lines={2} height={56} widths={['100%']} /><Skeleton lines={6} /></div>;
  if (error) return <ErrorState error={error} onRetry={reload} />;

  const { counts, atRisk, waitingOnUs, loops, today, siteUrl } = data;
  const total = counts.late + counts.tight + counts.onTrack + counts.noDeadline;
  if (!total) {
    return (
      <Empty title="No cross-team dependencies yet">
        Ripple watches open issues in {projectKey} that are linked with <em>blocks</em> or <em>is blocked by</em>. Link work that waits on other teams and it will show up here with a forecast.
      </Empty>
    );
  }

  return (
    <div className="r-stack-loose">
      <div className="r-metrics" role="list" aria-label="Summary">
        <div role="listitem"><Metric label="Late" value={counts.late} tone="late" help="Will miss a date that matters" /></div>
        <div role="listitem"><Metric label="Tight" value={counts.tight} tone="tight" help="Little buffer left" /></div>
        <div role="listitem"><Metric label="On track" value={counts.onTrack} tone="ok" help="Room to spare" /></div>
        <div role="listitem"><Metric label="Others waiting on you" value={waitingOnUs.length} help={waitingOnUs.length ? `Issues other teams depend on` : 'No other team waits on this project'} /></div>
      </div>

      {loops.length > 0 && (
        <div className="r-verdict notReady" role="alert">
          <div className="r-stack-tight">
            <strong>{plural(loops.length, 'dependency loop')}</strong>
            <p className="r-small">These issues wait on each other, so none of them can finish: {loops.map((l) => l.join(' ↔ ')).join('; ')}. Remove one of the links.</p>
          </div>
        </div>
      )}

      <section>
        <div className="r-section-head">
          <h2 className="r-h3">At risk because of other work</h2>
          <span className="r-small r-subtlest">{plural(atRisk.length, 'issue')}</span>
        </div>
        {atRisk.length === 0 ? (
          <p className="r-muted">Nothing in {projectKey} is being pushed late by the work it waits on.</p>
        ) : (
          <div className="r-table-scroll"><table className="r-table">
            <thead>
              <tr>
                <th>Issue</th>
                <th>Status</th>
                <th className="num">Forecast</th>
                <th className="num">Needed by</th>
                <th className="num">Buffer</th>
                <th>Held up by</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {atRisk.map((r) => (
                <tr key={r.key}>
                  <td><div className="r-cell-issue"><IssueRef issue={r} siteUrl={siteUrl} /></div></td>
                  <td><StateLozenge state={r.state} /></td>
                  <td className="num"><Forecast item={r} today={today} /></td>
                  <td className="num"><DateText day={r.needBy} today={today} label="Needed by" /></td>
                  <td className="num"><Slack item={r} /></td>
                  <td>
                    <div className="r-stack-tight">
                      <div><Chain keys={[...r.chain].reverse()} highlight={r.rootCause} siteUrl={siteUrl} /></div>
                      {r.rootCause && <div className="r-small r-subtlest">Starts at {r.rootCause}{r.rootOwner ? ` (${r.rootOwner})` : ''}</div>}
                    </div>
                  </td>
                  <td className="num"><Button spacing="compact" onClick={() => setMapKey(r.rootCause || r.key)}>Impact</Button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>

      <section>
        <div className="r-section-head">
          <h2 className="r-h3">Others waiting on {projectKey}</h2>
          <span className="r-small r-subtlest">A slip here moves their dates</span>
        </div>
        {waitingOnUs.length === 0 ? (
          <p className="r-muted">No other project waits on open work in {projectKey}.</p>
        ) : (
          <div className="r-table-scroll"><table className="r-table">
            <thead>
              <tr>
                <th>Issue</th>
                <th>Status</th>
                <th className="num">Forecast</th>
                <th>Owner</th>
                <th>Waiting</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {waitingOnUs.map((w) => (
                <tr key={w.key}>
                  <td><div className="r-cell-issue"><IssueRef issue={w} siteUrl={siteUrl} /></div></td>
                  <td><StateLozenge state={w.state} /></td>
                  <td className="num"><Forecast item={w} today={today} /></td>
                  <td><Assignee person={w.assignee} /></td>
                  <td><span className="r-small">{plural(w.dependentCount, 'issue')} in {listWords(w.dependentTeams)}</span></td>
                  <td className="num"><Button spacing="compact" onClick={() => setMapKey(w.key)}>What if it slips?</Button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>

      {data.truncated && <p className="r-small r-subtlest">This project is big, so Ripple shows part of it: its 300 most recently updated open issues and the nearest 250 linked issues.</p>}

    </div>
  );
}
