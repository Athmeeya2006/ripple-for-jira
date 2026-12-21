import React from 'react';
import Button from '@atlaskit/button/new';
import WarningIcon from '@atlaskit/icon/core/status-warning';
import SuccessIcon from '@atlaskit/icon/core/status-success';
import LinkIcon from '@atlaskit/icon/core/link';
import { useResolver } from '../hooks';
import { Empty, ErrorState, Skeleton, DecisionLozenge, openIssue } from '../components/ui';
import { describeChange } from '@core/notify.js';
import { timeAgo, plural, listWords, shortDate, humanize } from '../format';

function KeyLinks({ items }) {
  return items.map((n, i) => (
    <React.Fragment key={n.key}>
      {i > 0 && ', '}
      <a href={`/browse/${n.key}`} onClick={(e) => openIssue(n.key, e)}>{n.key}</a>
    </React.Fragment>
  ));
}

const KIND_ICON = {
  slip: <WarningIcon label="" color="var(--ds-icon-danger, #c9372c)" />,
  newBlocker: <LinkIcon label="" color="var(--ds-icon-warning, #e56910)" />,
  recovery: <SuccessIcon label="" color="var(--ds-icon-success, #22a06b)" />,
  headsUp: <WarningIcon label="" color="var(--ds-icon-warning, #e56910)" />,
};

const howOf = (change) => (change?.kind === 'shift' ? `slip ${plural(change.days, 'working day')}` : change?.to ? `finish on ${shortDate(change.to)}` : 'slip');

function headlineOf(a) {
  if (a.kind === 'newBlocker') return <><strong>{a.sourceKey}</strong> was added as a blocker <span className="r-muted">and pushes {a.notified[0]?.key} later</span></>;
  if (a.kind === 'headsUp') return <><strong>{a.sourceKey}</strong> may {howOf(a.change)} <span className="r-muted">{a.by?.displayName ? `${a.by.displayName} warned the teams early, from Rovo` : 'teams warned early, from Rovo'}</span></>;
  if (a.kind === 'recovery') return <><strong>{a.sourceKey}</strong> moved back in <span className="r-muted">because {humanize(describeChange(a.change))}</span></>;
  return <><strong>{a.sourceKey}</strong> slipped <span className="r-muted">because {humanize(describeChange(a.change))}</span></>;
}

export function activityMatches(a, projectKey) {
  if (!projectKey) return true;
  return a.sourceProject === projectKey || (a.notified || []).some((n) => n.projectKey === projectKey) || (a.recovered || []).some((n) => n.projectKey === projectKey);
}

const maxNotice = (list) => Math.max(0, ...list.map((n) => n.noticeDays || 0));

/** The headline: how much warning Ripple gave, across the slips shown. */
export function warningLead(items) {
  const warned = items.filter((a) => (a.kind || 'slip') !== 'recovery' && (a.notified || []).length);
  const days = warned.flatMap((a) => a.notified.map((n) => n.noticeDays)).filter((d) => Number.isFinite(d) && d > 0);
  if (!days.length) return null;
  const teams = new Set(warned.flatMap((a) => a.notified.map((n) => n.projectKey).filter(Boolean)));
  return { slips: warned.length, teams: Math.max(1, teams.size), avgDays: Math.round(days.reduce((x, y) => x + y, 0) / days.length) };
}

export function ActivityFeed({ projectKey, limit = 30, compact = false }) {
  const { loading, data, error, reload } = useResolver('activity', {}, 'activity');
  if (loading && !data) return <Skeleton lines={4} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const items = (data || []).filter((a) => activityMatches(a, projectKey)).slice(0, limit);
  const lead = warningLead(items);
  if (!items.length) {
    return (
      <Empty compact={compact} title="No slips yet">
        When an issue that other teams wait on moves later, Ripple comments on their issues and records it here. Nothing has slipped so far.
      </Empty>
    );
  }
  return (
    <div>
      {lead && !compact && (
        <p className="r-lead-stat">
          Ripple warned <strong>{plural(lead.teams, 'team')}</strong> about <strong>{plural(lead.slips, 'slip')}</strong>,
          on average <strong>{plural(lead.avgDays, 'working day')}</strong> before the work was needed.
        </p>
      )}
      {items.map((a) => {
        const kind = a.kind || 'slip';
        const notified = a.notified || [];
        const recovered = a.recovered || [];
        const teams = [...new Set(notified.map((n) => n.projectKey))];
        return (
          <article key={`${a.at}-${a.sourceKey}`} className="r-feed-item">
            <span className="r-feed-icon" aria-hidden>{KIND_ICON[kind] || KIND_ICON.slip}</span>
            <div className="r-stack-tight">
              <div className="r-row r-between r-wrap">
                <span>{headlineOf({ ...a, notified })}</span>
                <span className="r-small r-subtlest" title={a.at}>{timeAgo(a.at)}</span>
              </div>
              <span className="r-small r-muted r-ellipsis">{a.sourceSummary}</span>
              {notified.length > 0 && kind !== 'newBlocker' && (
                <span className="r-small">Ripple told the owners of {plural(notified.length, 'issue')} in {listWords(teams)}: <KeyLinks items={notified} />{maxNotice(notified) ? <span className="r-subtlest"> · up to {plural(maxNotice(notified), 'working day')} of warning</span> : null}</span>
              )}
              {kind === 'newBlocker' && notified[0] && (
                <span className="r-small">Ripple told the owner of <KeyLinks items={notified} />: it now lands {shortDate(notified[0].afterFinish)}{notified[0].delayDays ? `, ${plural(notified[0].delayDays, 'working day')} later` : ''}.</span>
              )}
              {(a.failed || []).length > 0 && (
                <span className="r-small r-danger">Couldn't comment on {a.failed.map((f) => f.key).join(', ')}: {a.failed[0].reason} Tell {a.failed.length === 1 ? 'its owner' : 'their owners'} directly.</span>
              )}
              {recovered.length > 0 && (
                <span className="r-small">Ripple told {plural(recovered.length, 'team')} they are back on track: <KeyLinks items={recovered} /></span>
              )}
              {a.releases?.length > 0 && <span className="r-small r-danger">Releases now at risk: {listWords(a.releases)}</span>}
              {a.trigger === 'sweep' && <span className="r-tag" style={{ width: 'fit-content' }}>Found by the daily check</span>}
            </div>
          </article>
        );
      })}
      <div style={{ marginTop: 8 }}><Button appearance="subtle" onClick={reload}>Refresh</Button></div>
    </div>
  );
}

export function DecisionLog({ limit = 10 }) {
  const { loading, data, error, reload } = useResolver('decisions', {}, 'decisions');
  if (loading && !data) return <Skeleton lines={3} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data?.length) return <p className="r-muted r-small">No go/no-go decisions recorded yet. Record one from any release check.</p>;
  return (
    <ul className="r-list">
      {data.slice(0, limit).map((d) => (
        <li key={d.at} className="r-row r-between">
          <span className="r-stack-tight r-grow">
            <span><strong>{d.versionName}</strong> <span className="r-subtlest">({d.projectKey})</span></span>
            <span className="r-small r-subtlest">{d.user?.displayName || 'Someone'}, {timeAgo(d.at)}</span>
          </span>
          <DecisionLozenge decision={d.decision} />
        </li>
      ))}
    </ul>
  );
}

export { shortDate };
