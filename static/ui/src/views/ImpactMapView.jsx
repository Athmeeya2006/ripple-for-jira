import React, { useMemo, useState } from 'react';
import Button from '@atlaskit/button/new';
import { view } from '@forge/bridge';
import { useGoals, useModel, useResolver, useWhatIf } from '../hooks';
import ImpactGraph from '../components/ImpactGraph';
import { SlipSlider } from '../components/WhatIf';
import { Empty, ErrorState, IssueRef, Skeleton, StateLozenge, RippleMark } from '../components/ui';
import { shortDate, plural, listWords } from '../format';

/** The big picture for one issue: the map, the slider and the fallout. */
export default function ImpactMapView({ issueKey: initialKey, initialShift = 5, onClose, embedded = false }) {
  const [focus, setFocus] = useState(initialKey);
  const { loading, data, error, reload } = useResolver('issueView', { issueKey: initialKey }, initialKey);
  const model = useModel(data);
  const [slip, setSlip] = useState(initialShift);
  const result = useWhatIf(model, focus, slip);

  const groups = useMemo(() => {
    if (!result) return [];
    const byTeam = new Map();
    for (const a of result.affected.filter((x) => !x.isSource)) {
      const team = a.projectName || a.projectKey;
      if (!byTeam.has(team)) byTeam.set(team, []);
      byTeam.get(team).push(a);
    }
    return [...byTeam.entries()];
  }, [result]);

  const lateKeys = result ? result.affected.filter((a) => !a.isSource && a.afterState === 'late').map((a) => a.key) : [];
  const goals = useGoals(lateKeys);

  const close = () => (onClose ? onClose() : view.close());

  if (loading && !data) return <div className="r-modal"><Skeleton lines={8} /></div>;
  if (error) return <div className="r-modal"><ErrorState error={error} onRetry={reload} /></div>;
  if (!model?.graph.get(focus)) return <div className="r-modal"><Empty title="Nothing to map">Ripple can't see {focus}, or it has no dependencies.</Empty></div>;

  const { graph, baseline } = model;
  const forecast = result ? result.after : baseline;
  const node = graph.get(focus);
  const today = data.today;
  const lateCount = result ? result.affected.filter((a) => !a.isSource && a.afterState === 'late').length : 0;

  return (
    <div className={embedded ? 'r-stack-loose' : 'r-modal r-stack-loose'}>
      {!embedded && (
        <header className="r-row r-between">
          <div className="r-brand"><RippleMark size={24} /><h1 className="r-h2">Impact map</h1></div>
          <Button appearance="subtle" onClick={close}>Close</Button>
        </header>
      )}
      <div className="r-row r-wrap" style={{ gap: 12 }}>
        <IssueRef issue={{ ...node, statusCategory: node.status?.category }} siteUrl={data.siteUrl} />
        <StateLozenge state={forecast.get(focus)?.state} />
        {focus !== initialKey && <Button appearance="subtle" spacing="compact" onClick={() => setFocus(initialKey)}>Back to {initialKey}</Button>}
      </div>

      <div className="r-impact-top">
        <div className="r-whatif r-stack">
          <SlipSlider value={slip} onChange={setSlip} issueKey={focus} />
        </div>
        <div className="r-stack-tight" role="status" aria-live="polite">
          {!result && <p className="r-muted">Move the slider to see what a slip of {focus} would do downstream.</p>}
          {result && (
            <>
              <p className={`r-h3 ${lateCount ? 'r-danger' : 'r-success'}`}>
                {lateCount ? `${plural(lateCount, 'issue')} would go late` : groups.length ? 'Everything still fits its dates' : 'Nothing downstream moves'}
              </p>
              {groups.length > 0 && <p className="r-small r-muted">Across {listWords(groups.map(([t]) => t))}{result.releases.length ? `, and ${plural(result.releases.length, 'release')} would miss ${result.releases.length === 1 ? 'its date' : 'their dates'}` : ''}.</p>}
              {(result.releases.length > 0 || goals.length > 0) && (
                <div className="r-row r-wrap" style={{ gap: 8 }}>
                  {result.releases.map((r) => (
                    <span key={r.id} className="r-release-pill">
                      <strong>{r.name}</strong>&nbsp;({r.projectKey}) lands {shortDate(r.afterLatest, today)}, due {shortDate(r.releaseDate, today)}
                    </span>
                  ))}
                  {goals.map((g) => (
                    <span key={g.id} className="r-release-pill r-goal-pill" title={`Linked work: ${g.issues.join(', ')}`}>
                      Goal at risk:&nbsp;<strong>{g.name}</strong>
                    </span>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="r-stack">
        <ImpactGraph
          graph={graph}
          forecast={forecast}
          before={result ? baseline : null}
          focusKey={initialKey}
          sourceKey={focus}
          today={today}
          workdays={data.settings?.workdays}
          onSelect={(k) => setFocus(k)}
          label={result ? result.summary : undefined}
        />
        <div className="r-graph-legend r-small r-muted" aria-hidden>
          <span className="r-row"><span className="r-dot late" />Late</span>
          <span className="r-row"><span className="r-dot tight" />Tight</span>
          <span className="r-row"><span className="r-dot onTrack" />On track</span>
          <span className="r-row"><span className="r-dot done" />Done or no deadline</span>
          <span>Arrows run from a blocker to the work waiting on it. Select any issue to slip it instead.</span>
        </div>
      </div>

      {groups.length > 0 && (
        <section className="r-stack" aria-label="What moves">
          <h2 className="r-h3">What moves</h2>
          <div className="r-impact-groups">
            {groups.map(([team, items]) => (
              <div key={team} className="r-outline" style={{ padding: 12 }}>
                <h3 className="r-eyebrow" style={{ marginBottom: 4 }}>{team}</h3>
                <ul className="r-list compact">
                  {items.map((a) => (
                    <li key={a.key}>
                      <div className="r-row">
                        <span className={`r-dot ${a.afterState}`} aria-hidden />
                        <span className="r-grow r-ellipsis"><IssueRef issue={{ key: a.key, summary: a.summary }} showType={false} siteUrl={data.siteUrl} /></span>
                      </div>
                      <div className="r-small r-muted" style={{ paddingLeft: 16 }}>
                        {shortDate(a.beforeFinish, today)} → <span className={a.afterState === 'late' ? 'r-danger r-strong' : ''}>{shortDate(a.afterFinish, today)}</span>
                        {a.needBy && <> · needed {shortDate(a.needBy, today)}</>}
                        {a.assignee && <> · {a.assignee.displayName}</>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="r-small r-subtlest">If this slip happens for real (and slip alerts are on), Ripple comments on the late issues in {listWords(groups.map(([t]) => t))} so their owners hear it first.</p>
        </section>
      )}
    </div>
  );
}
