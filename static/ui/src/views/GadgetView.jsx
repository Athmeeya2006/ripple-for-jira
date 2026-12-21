import React, { useState } from 'react';
import Button from '@atlaskit/button/new';
import Select from '@atlaskit/select';
import { view } from '@forge/bridge';
import { useResolver } from '../hooks';
import { Empty, ErrorState, IssueRef, Skeleton, StateLozenge, VerdictLozenge, Metric } from '../components/ui';
import { shortDate, plural, humanize } from '../format';

/** Dashboard gadget, edit mode: pick the project to watch. */
export function GadgetEdit({ context }) {
  const saved = context.extension?.gadgetConfiguration?.projectKey || null;
  const { loading, data, error, reload } = useResolver('projects', {}, 'projects');
  const [value, setValue] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const options = (data || []).map((p) => ({ value: p.key, label: `${p.name} (${p.key})` }));
  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await view.submit({ projectKey: value, refresh: 30 });
    } catch (e) {
      setSaveError({ message: `The gadget was not saved: ${e?.message || 'Jira refused the change.'}` });
    } finally {
      setSaving(false);
    }
  };
  if (error) return <div className="r-panel"><ErrorState error={error} onRetry={reload} /></div>;
  return (
    <div className="r-panel r-stack">
      <div className="r-field">
        <label className="r-label" htmlFor="gadget-project">Project to watch</label>
        <Select inputId="gadget-project" isLoading={loading} options={options} value={options.find((o) => o.value === value) || null} onChange={(o) => setValue(o?.value || null)} placeholder="Choose a project" />
        <span className="r-help">The gadget shows this project's issues that other teams' work makes late, and its next release.</span>
      </div>
      {saveError && <ErrorState error={saveError} onRetry={save} />}
      <div className="r-row">
        <Button appearance="primary" onClick={save} isDisabled={!value} isLoading={saving}>Save</Button>
        <Button appearance="subtle" onClick={() => view.close?.()}>Cancel</Button>
      </div>
    </div>
  );
}

/** Dashboard gadget, view mode: cross-team risk for one project, at a glance. */
export default function GadgetView({ context }) {
  const projectKey = context.extension?.gadgetConfiguration?.projectKey || null;
  const { loading, data, error, reload } = useResolver('gadget', { projectKey }, projectKey || 'none');
  if (!projectKey || data?.needsSetup) {
    return <div className="r-panel"><Empty compact title="Choose a project">Edit this gadget and pick the project to watch.</Empty></div>;
  }
  if (loading && !data) return <div className="r-panel"><Skeleton lines={4} /></div>;
  if (error) return <div className="r-panel"><ErrorState error={error} onRetry={reload} /></div>;
  const g = data;
  const r = g.nextRelease;
  return (
    <div className="r-panel r-stack">
      <div className="r-metrics r-metrics-compact">
        <Metric label="Late" value={g.counts.late} tone={g.counts.late ? 'late' : undefined} help="Will miss a date" />
        <Metric label="Tight" value={g.counts.tight} help="1 day of buffer or less" />
        <Metric label="Waiting on you" value={g.waitingOnUs} help="Issues other teams need" />
      </div>
      {r && (
        <div className="r-row r-between r-wrap">
          <span className="r-small"><span className="r-strong">{r.name}</span> <span className="r-subtlest">· {r.releaseDate ? shortDate(r.releaseDate, g.today) : 'No date'}</span></span>
          {r.verdict ? <VerdictLozenge verdict={r.verdict} /> : <span className="r-small r-subtlest">Not checked</span>}
        </div>
      )}
      {g.atRisk.length === 0
        ? <p className="r-small r-success">Nothing in {g.projectName} is late because of other teams' work.</p>
        : (
          <ul className="r-list compact" aria-label="Late because of other work">
            {g.atRisk.map((a) => (
              <li key={a.key} className="r-stack-tight">
                <div className="r-row">
                  <span className="r-grow r-ellipsis"><IssueRef issue={{ key: a.key, summary: a.summary }} showType={false} siteUrl={g.siteUrl} /></span>
                  <span className="r-none"><StateLozenge state={a.state} /></span>
                </div>
                {a.rootCause && <span className="r-small r-subtlest" style={{ paddingLeft: 4 }}>Held up by {a.externalCause || a.rootCause}{a.causeOwner ? ` (${a.causeOwner})` : ''}{a.externalCause && a.rootCause && a.rootCause !== a.externalCause ? `, which waits on ${a.rootCause}` : ''}{a.finish ? `. Lands ${shortDate(a.finish, g.today)}` : ''}</span>}
              </li>
            ))}
          </ul>
        )}
      {g.moreAtRisk > 0 && <p className="r-small r-subtlest">and {plural(g.moreAtRisk, 'more issue')}. Open the project's Ripple page for all of them.</p>}
      {r?.headline && r.verdict !== 'ready' && <p className="r-small r-muted">{humanize(r.headline, g.today)}</p>}
    </div>
  );
}
