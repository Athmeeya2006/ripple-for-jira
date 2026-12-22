import React, { useState } from 'react';
import Button from '@atlaskit/button/new';
import { useResolver } from '../hooks';
import { Empty, ErrorState, Skeleton, VerdictLozenge, VERDICT_LABEL } from '../components/ui';
import ReleaseDetail from './ReleaseDetail';
import { shortDate, plural, workdays } from '../format';

function Progress({ done, total }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="r-stack-tight">
      <div className="r-bar" role="img" aria-label={`${done} of ${total} done`}>
        <span className="done" style={{ width: `${pct}%` }} />
        <span className="open" style={{ width: `${100 - pct}%` }} />
      </div>
      <span className="r-small r-subtlest">{done} of {total} done</span>
    </div>
  );
}

export function ReleaseCard({ v, today, onOpen }) {
  const s = v.stats;
  return (
    <button type="button" className="r-release-card r-stack" onClick={() => onOpen(v)} aria-label={`${v.name}, ${v.verdict ? VERDICT_LABEL[v.verdict] || v.verdict : 'not checked yet'}. Open release check.`}>
      <div className="r-row r-between">
        <div className="r-stack-tight r-grow">
          <span className="r-h3 r-ellipsis">{v.name}</span>
          <span className="r-small r-muted">{v.releaseDate ? `Release ${shortDate(v.releaseDate, today)}` : 'No release date'}{v.projectKey ? ` · ${v.projectKey}` : ''}</span>
        </div>
        {v.verdict ? <VerdictLozenge verdict={v.verdict} /> : <span className="r-tag">Not checked yet</span>}
      </div>
      {s && <Progress done={s.done} total={s.total} />}
      {v.error && <p className="r-small r-danger">{v.error}</p>}
      {s && (
        <div className="r-small r-muted">
          {s.forecastFinish ? <>Last issue lands <strong>{shortDate(s.forecastFinish, today)}</strong></> : 'Everything is done'}
          {s.slack !== null && s.slack !== undefined && <> · <span className={s.slack < 0 ? 'r-danger r-strong' : ''}>{s.slack < 0 ? `${workdays(s.slack)} late` : `${workdays(s.slack)} to spare`}</span></>}
        </div>
      )}
      {v.failing?.length > 0 && <p className="r-small r-danger r-clamp2">Failing: {v.failing.join(', ')}</p>}
      {v.quickestFix && (
        <p className="r-small">
          <span className="r-strong">Least change to be on time: </span>
          {v.quickestFix.kind === 'pullIn' ? `pull ${v.quickestFix.key} in by ${workdays(v.quickestFix.gainDays)}`
            : v.quickestFix.kind === 'descope' ? `move ${v.quickestFix.keys.length} issue${v.quickestFix.keys.length === 1 ? '' : 's'} to a later release`
              : `move the date to ${shortDate(v.quickestFix.to, today)}`}
        </p>
      )}
      {v.counted > 0 && <span className="r-small r-subtlest" title="The list runs the quick checks. Open the release for the full check, including its code trail from the Teamwork Graph.">{v.passed} of {v.counted} quick checks pass</span>}
    </button>
  );
}

export default function ReleasesView({ projectKey }) {
  const { loading, data, error, reload } = useResolver('releases', { projectKey }, projectKey);
  const [open, setOpen] = useState(null);

  if (open) return <ReleaseDetail versionId={open.id} onBack={() => { setOpen(null); reload(); }} />;
  if (loading && !data) return <div className="r-grid-2"><Skeleton lines={5} /><Skeleton lines={5} /></div>;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data.versions.length) {
    return <Empty title="No upcoming releases">Create a version in {projectKey}'s Releases page and add issues to it with Fix versions. Ripple will check whether it's ready to ship.</Empty>;
  }
  return (
    <div className="r-stack">
      <div className="r-section-head">
        <h2 className="r-h3">Upcoming releases</h2>
        <Button appearance="subtle" onClick={reload} isLoading={loading}>Refresh</Button>
      </div>
      <p className="r-muted r-small">{plural(data.versions.length, 'upcoming release')}. Ripple checks the next three. Open any release for the full go/no-go check.</p>
      <div className="r-grid-2">
        {data.versions.map((v) => <ReleaseCard key={v.id} v={v} today={data.today} onOpen={setOpen} />)}
      </div>
    </div>
  );
}
