import React, { useState } from 'react';
import Button from '@atlaskit/button/new';
import SectionMessage from '@atlaskit/section-message';
import { useResolver } from '../hooks';
import { Empty, ErrorState, PageHeader, Skeleton, VerdictLozenge } from '../components/ui';
import ReleaseDetail from './ReleaseDetail';
import { ActivityFeed, DecisionLog } from './ActivityView';
import { shortDate, plural, humanize } from '../format';

function UncheckedTrain({ train, today, onOpen }) {
  return (
    <section className="r-card r-stack" aria-label={`Release train ${train.name}`}>
      <div className="r-stack-tight">
        <h2 className="r-h3">{train.name}</h2>
        <span className="r-small r-muted">{plural(train.versions.length, 'project')} · not checked yet, to keep this page fast. Open a release to check it.</span>
      </div>
      <ul className="r-list">
        {train.versions.map((v) => (
          <li key={v.id} className="r-row r-between">
            <span>{v.projectName || v.projectKey} <span className="r-subtlest">· {v.releaseDate ? shortDate(v.releaseDate, today) : 'No date'}</span></span>
            <Button spacing="compact" appearance="subtle" onClick={() => onOpen(v.id)} aria-label={`Check ${v.projectKey} ${v.name}`}>Check</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Train({ train, today, onOpen }) {
  if (train.checked === false) return <UncheckedTrain train={train} today={today} onOpen={onOpen} />;
  const lateCount = train.reports.filter((r) => r.stats.slack !== null && r.stats.slack < 0).length;
  return (
    <section className="r-card r-stack" aria-label={`Release train ${train.name}`}>
      <div className="r-row r-between r-wrap">
        <div className="r-stack-tight">
          <h2 className="r-h3">{train.name}</h2>
          <span className="r-small r-muted">{plural(train.projects.length, 'project')} · {train.stats.done} of {train.stats.total} issues done</span>
        </div>
        <VerdictLozenge verdict={train.verdict} />
      </div>
      {train.misaligned && (
        <SectionMessage appearance="warning" title="Release dates don't match">
          <p>{train.reports.map((r) => `${r.version.projectKey} ships ${shortDate(r.version.releaseDate, today)}`).join(', ')}. If these must go out together, agree one date.</p>
        </SectionMessage>
      )}
      <div role="table" aria-label={`Projects in ${train.name}`}>
        {train.reports.map((r) => (
          <div key={r.version.id} className="r-train-row" role="row">
            <span role="cell" className="r-stack-tight">
              <span className="r-strong r-ellipsis">{r.version.projectName || r.version.projectKey}</span>
              <span className="r-small r-subtlest">{r.version.releaseDate ? shortDate(r.version.releaseDate, today) : 'No date'}</span>
            </span>
            <span role="cell" className="r-small r-muted r-clamp2">{humanize(r.headline, today)}</span>
            <span role="cell" className="r-row" style={{ justifyContent: 'flex-end' }}>
              <VerdictLozenge verdict={r.verdict} />
              <Button spacing="compact" appearance="subtle" onClick={() => onOpen(r.version.id)} aria-label={`Open ${r.version.projectKey} ${r.version.name}`}>Open</Button>
            </span>
          </div>
        ))}
      </div>
      {lateCount > 0 && <p className="r-small r-danger">{plural(lateCount, 'project')} in this train will finish after {lateCount === 1 ? 'its' : 'their'} release date.</p>}
    </section>
  );
}

export default function GlobalPage() {
  const { loading, data, error, reload } = useResolver('trains', {}, 'trains');
  const [open, setOpen] = useState(null);

  if (open) return <div className="r-page"><ReleaseDetail versionId={open} onBack={() => setOpen(null)} /></div>;

  return (
    <div className="r-page">
      <PageHeader title="Release trains" subtitle="Jira releases are per project. Ripple joins releases with the same name across projects, so you can see if they can really ship together." actions={<Button onClick={reload} isLoading={loading}>Refresh</Button>} />
      <div className="r-two-col">
        <div className="r-stack-loose">
          {loading && !data && <Skeleton lines={6} height={18} />}
          {error && <ErrorState error={error} onRetry={reload} />}
          {data && data.trains.length === 0 && (
            <Empty title="No release trains yet">
              Give the same version name to releases in two or more projects (for example "Checkout 3.0" in Payments and Mobile App) and Ripple will check them as one.
            </Empty>
          )}
          {data?.trains.map((t) => <Train key={t.name} train={t} today={data.today} onOpen={setOpen} />)}
          {data?.solo?.length > 0 && (
            <section className="r-stack">
              <h2 className="r-h3">Other upcoming releases</h2>
              <ul className="r-list">
                {data.solo.map((v) => (
                  <li key={v.id} className="r-row r-between">
                    <span>{v.name} <span className="r-subtlest">({v.projectKey})</span></span>
                    <span className="r-row"><span className="r-small r-muted">{v.releaseDate ? shortDate(v.releaseDate, data.today) : 'No date'}</span><Button spacing="compact" appearance="subtle" onClick={() => setOpen(v.id)} aria-label={`Check ${v.projectKey} ${v.name}`}>Check</Button></span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <aside className="r-stack-loose">
          <section className="r-card r-stack">
            <h2 className="r-h3">Recent go/no-go calls</h2>
            <DecisionLog />
          </section>
          <section className="r-card r-stack">
            <h2 className="r-h3">Slip log</h2>
            <ActivityFeed limit={6} compact />
          </section>
        </aside>
      </div>
    </div>
  );
}
