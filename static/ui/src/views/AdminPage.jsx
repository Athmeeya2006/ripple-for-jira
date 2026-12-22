import React, { useEffect, useState } from 'react';
import Tabs, { Tab, TabList, TabPanel } from '@atlaskit/tabs';
import Button from '@atlaskit/button/new';
import TextArea from '@atlaskit/textarea';
import Select from '@atlaskit/select';
import Toggle from '@atlaskit/toggle';
import Textfield from '@atlaskit/textfield';
import { RadioGroup } from '@atlaskit/radio';
import SectionMessage from '@atlaskit/section-message';
import Spinner from '@atlaskit/spinner';
import StatusSuccessIcon from '@atlaskit/icon/core/status-success';
import { classifyLinkType } from '@core/graph.js';
import { call } from '../api';
import { useResolver } from '../hooks';
import { parseHolidays } from '../format';
import { ErrorState, PageHeader, Skeleton, openIssue } from '../components/ui';

const DAYS = [['Mon', 1], ['Tue', 2], ['Wed', 3], ['Thu', 4], ['Fri', 5], ['Sat', 6], ['Sun', 0]];
const STEPS = [
  ['versions', 'Create the "Checkout 3.0" releases'],
  ['issues', 'Create the demo issues'],
  ['links', 'Link blockers across the three projects'],
  ['statuses', 'Move issues to In Progress and Done'],
];

function DemoData({ who }) {
  const { loading, data: projects, error, reload } = useResolver('projects', {}, 'projects');
  const [mapping, setMapping] = useState({ PLAT: null, PAY: null, APP: null });
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [failure, setFailure] = useState(null);

  if (!who?.isAdmin) {
    return <SectionMessage appearance="information" title="Ask a Jira admin"><p>Only Jira admins can load demo data.</p></SectionMessage>;
  }
  if (loading && !projects) return <Skeleton lines={3} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;

  const options = (projects || []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }));
  const chosen = Object.values(mapping).filter(Boolean);
  const ready = chosen.length === 3 && new Set(chosen).size === 3;

  const run = async () => {
    setFailure(null);
    setResult(null);
    let state = null;
    try {
      for (const [step] of STEPS) {
        setProgress(step);
        state = await call('seedStep', { step, mapping, state });
      }
      setResult(state);
    } catch (e) {
      setFailure(e);
    } finally {
      setProgress(null);
    }
  };

  const slipKey = result?.keys?.plat1;
  return (
    <div className="r-stack-loose" style={{ maxWidth: 720 }}>
      <div className="r-stack-tight">
        <h2 className="r-h3">Load demo data</h2>
        <p className="r-muted">See Ripple work in about a minute. Pick three software projects (new, empty ones are best). Ripple adds a small, realistic story: a mobile release that waits on a payments API, which waits on platform work. Everything it creates is labelled <span className="r-mono">ripple-demo</span>.</p>
      </div>
      <div className="r-stack">
        {[['PLAT', 'Platform team', 'Shared infrastructure, for example a gateway upgrade'], ['PAY', 'Payments team', 'Owns the token API'], ['APP', 'Mobile app team', 'Ships the saved-cards release']].map(([ref, label, help]) => (
          <div className="r-field" key={ref}>
            <label className="r-label" htmlFor={`proj-${ref}`}>{label}</label>
            <Select
              inputId={`proj-${ref}`}
              options={options}
              value={options.find((o) => o.value === mapping[ref]) || null}
              onChange={(o) => { setResult(null); setMapping((m) => ({ ...m, [ref]: o?.value || null })); }}
              placeholder="Choose a project"
              isDisabled={Boolean(progress)}
            />
            <span className="r-help">{help}</span>
          </div>
        ))}
      </div>
      {chosen.length === 3 && !ready && <p className="r-small r-danger">Pick three different projects.</p>}
      <div>
        {/* Once loaded, don't offer it again: a second run would add a second copy of the story. */}
        <Button appearance="primary" isDisabled={!ready || Boolean(progress) || Boolean(result)} onClick={run}>{result ? 'Demo data loaded' : 'Load demo data'}</Button>
      </div>
      {(progress || result) && (
        <ol className="r-steps" aria-live="polite">
          {STEPS.map(([step, label]) => {
            const idx = STEPS.findIndex(([s]) => s === step);
            const current = STEPS.findIndex(([s]) => s === progress);
            const done = result || (progress && idx < current);
            return (
              <li key={step}>
                {done ? <StatusSuccessIcon label="Done" color="var(--ds-icon-success, #22a06b)" /> : step === progress ? <Spinner size="small" label="Working" /> : <span style={{ width: 16, display: 'inline-block' }} />}
                <span className={done ? '' : 'r-muted'}>{label}</span>
              </li>
            );
          })}
        </ol>
      )}
      {failure && (
        <SectionMessage appearance="error" title="Demo data stopped partway">
          <p>{failure.message}</p>
          <p className="r-small">Check that each project has Story, Task and Bug issue types and lets you set due dates and fix versions, then try again.</p>
        </SectionMessage>
      )}
      {result && (
        <SectionMessage appearance="success" title="Demo data is ready">
          <div className="r-stack-tight">
            <p>Open <a href={`/browse/${slipKey}`} onClick={(e) => openIssue(slipKey, e)}>{slipKey}</a>. Ripple's panel on the right shows who waits on it. Try the "What if {slipKey} slips?" slider in that panel.</p>
            <p>Then change {slipKey}'s due date to two weeks later. Within a few seconds Ripple comments on every issue in the other teams that goes late (while slip alerts are on in Settings).</p>
            {result.unmoved?.length > 0 && <p className="r-small">Your workflow wouldn't let Ripple move {result.unmoved.join(', ')} to {result.unmoved.length === 1 ? 'its' : 'their'} demo status. The demo still works; move {result.unmoved.length === 1 ? 'it' : 'them'} by hand if you like.</p>}
            <p className="r-small r-subtlest">Find everything later with the search <span className="r-mono">{result.jql}</span></p>
          </div>
        </SectionMessage>
      )}
    </div>
  );
}

function LinkTypes({ settings, onChange, disabled }) {
  const { loading, data, error, reload } = useResolver('linkTypes', {}, 'linkTypes');
  if (loading && !data) return <Skeleton lines={3} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  const choices = [
    { label: 'Not a dependency', value: '' },
    { label: 'Outward side blocks', value: 'blocks' },
    { label: 'Outward side waits', value: 'dependsOn' },
  ];
  return (
    <table className="r-table">
      <thead><tr><th>Link type</th><th>Reads as</th><th style={{ width: 230 }}>Ripple treats it as</th></tr></thead>
      <tbody>
        {data.map((t) => {
          const auto = classifyLinkType(t, {});
          const current = Object.prototype.hasOwnProperty.call(settings.linkTypeOverrides, t.name) ? settings.linkTypeOverrides[t.name] || '' : auto || '';
          return (
            <tr key={t.id || t.name}>
              <td className="r-strong">{t.name}</td>
              <td className="r-small r-muted">"{t.outward}" / "{t.inward}"</td>
              <td>
                <Select
                  inputId={`lt-${t.name}`}
                  aria-label={`How Ripple treats ${t.name}`}
                  options={choices}
                  value={choices.find((c) => c.value === current)}
                  isDisabled={disabled}
                  onChange={(o) => {
                    // Back to what Ripple reads anyway: drop the override instead of storing a copy.
                    const { [t.name]: _gone, ...rest } = settings.linkTypeOverrides;
                    onChange({ ...settings, linkTypeOverrides: (o.value || '') === (auto || '') ? rest : { ...rest, [t.name]: o.value || null } });
                  }}
                  spacing="compact"
                />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Holidays({ value, onChange, disabled }) {
  const [text, setText] = useState((value || []).join('\n'));
  const { bad, days } = parseHolidays(text);
  return (
    <div className="r-field" style={{ maxWidth: 360 }}>
      <label className="r-label" htmlFor="holidays">Holidays (not working days)</label>
      <TextArea
        id="holidays"
        value={text}
        minimumRows={3}
        isDisabled={disabled}
        placeholder={'2026-12-25\n2027-01-01'}
        onChange={(e) => { setText(e.target.value); const parsed = parseHolidays(e.target.value); onChange(parsed.days, parsed.bad.length > 0); }}
      />
      <span className="r-help">{bad.length ? <span className="r-danger">Not a date: {bad.slice(0, 3).join(', ')}. Use YYYY-MM-DD.</span> : `One per line, as YYYY-MM-DD. ${days.length ? `${days.length} holiday${days.length === 1 ? '' : 's'}.` : 'Forecasts skip these days.'}`}</span>
    </div>
  );
}

// Limits the server enforces, checked here too so nothing is silently changed.
const LIMITS = { defaultEstimateDays: [1, 30], tightThresholdDays: [0, 10] };

function Settings({ who, draft, setDraft, savedCopy, setSavedCopy }) {
  const { loading, data, error, reload } = useResolver('getSettings', {}, 'settings');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(null);
  // The draft lives in the page, so switching tabs doesn't throw edits away.
  const [badHolidays, setBadHolidays] = useState(false);
  // Fresh settings from the server replace the draft unless it has unsaved edits
  // (someone else may have saved meanwhile); the saved copy always follows the server.
  useEffect(() => {
    if (!data) return;
    const clean = !draft || !savedCopy || JSON.stringify(draft) === JSON.stringify(savedCopy);
    if (clean) setDraft(data);
    setSavedCopy(data);
  }, [data]);

  if (loading && !draft) return <Skeleton lines={6} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!draft) return null;
  const set = (patch) => { setSaved(false); setDraft((d) => ({ ...d, ...patch })); };
  const setAlerts = (patch) => set({ alerts: { ...draft.alerts, ...patch } });
  const toggleDay = (n) => {
    if (draft.workdays.includes(n) && draft.workdays.length === 1) return; // a week needs a working day
    set({ workdays: draft.workdays.includes(n) ? draft.workdays.filter((d) => d !== n) : [...draft.workdays, n].sort() });
  };
  const disabled = !who?.isAdmin;
  const invalid = Object.entries(LIMITS).filter(([k, [lo, hi]]) => !(Number.isInteger(Number(draft[k])) && Number(draft[k]) >= lo && Number(draft[k]) <= hi) || draft[k] === '');
  const dirty = savedCopy && JSON.stringify(draft) !== JSON.stringify(savedCopy);
  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const clean = await call('saveSettings', { settings: draft });
      setDraft(clean);
      setSavedCopy(clean);
      setSaved(true);
    } catch (e) {
      setSaveError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="r-stack-loose" style={{ maxWidth: 760 }}>
      {disabled && <SectionMessage appearance="information" title="Read only"><p>Only Jira admins can change Ripple's settings.</p></SectionMessage>}

      <section className="r-stack">
        <h2 className="r-h3">Forecasting</h2>
        <div className="r-field">
          <span className="r-label" id="wd-label">Working days</span>
          <div className="r-daypick" role="group" aria-labelledby="wd-label">
            {DAYS.map(([label, n]) => <button key={n} type="button" aria-pressed={draft.workdays.includes(n)} onClick={() => toggleDay(n)} disabled={disabled || (draft.workdays.length === 1 && draft.workdays.includes(n))} title={draft.workdays.length === 1 && draft.workdays.includes(n) ? 'At least one working day' : undefined}>{label}</button>)}
          </div>
          <span className="r-help">Ripple counts slips and buffers in working days.</span>
        </div>
        <div className="r-row r-wrap" style={{ gap: 24, alignItems: 'flex-start' }}>
          <div className="r-field" style={{ width: 220 }}>
            <label className="r-label" htmlFor="est">Default effort (working days)</label>
            <Textfield id="est" type="number" min={1} max={30} value={draft.defaultEstimateDays} onChange={(e) => set({ defaultEstimateDays: e.target.value === '' ? '' : Number(e.target.value) })} isDisabled={disabled} isInvalid={invalid.some(([k]) => k === 'defaultEstimateDays')} />
            <span className={invalid.some(([k]) => k === 'defaultEstimateDays') ? 'r-help r-danger' : 'r-help'}>{invalid.some(([k]) => k === 'defaultEstimateDays') ? 'A whole number from 1 to 30.' : 'Used when an issue has no estimate or story points.'}</span>
          </div>
          <div className="r-field" style={{ width: 220 }}>
            <label className="r-label" htmlFor="tight">Tight when buffer is at most</label>
            <Textfield id="tight" type="number" min={0} max={10} value={draft.tightThresholdDays} onChange={(e) => set({ tightThresholdDays: e.target.value === '' ? '' : Number(e.target.value) })} isDisabled={disabled} isInvalid={invalid.some(([k]) => k === 'tightThresholdDays')} elemAfterInput={<span className="r-small r-subtlest" style={{ paddingRight: 8 }}>days</span>} />
            <span className={invalid.some(([k]) => k === 'tightThresholdDays') ? 'r-help r-danger' : 'r-help'}>{invalid.some(([k]) => k === 'tightThresholdDays') ? 'A whole number from 0 to 10.' : 'Issues with this many working days of buffer, or fewer, show as Tight.'}</span>
          </div>
        </div>
        <Holidays value={draft.holidays} onChange={(holidays, bad) => { setBadHolidays(bad); set({ holidays }); }} disabled={disabled} />
        <div className="r-row r-between">
          <div className="r-stack-tight"><label htmlFor="hierarchy" className="r-strong">Epics finish when their work finishes</label><span className="r-help">An epic waits on its open stories, and a blocker on an epic holds up every story in it.</span></div>
          <Toggle id="hierarchy" isChecked={draft.hierarchy !== false} onChange={() => set({ hierarchy: draft.hierarchy === false })} isDisabled={disabled} />
        </div>
      </section>

      <section className="r-stack">
        <h2 className="r-h3">Slip alerts</h2>
        <div className="r-row r-between">
          <div className="r-stack-tight"><label htmlFor="alerts-on" className="r-strong">Comment when a slip makes someone else's issue late</label><span className="r-help">Ripple comments once per slip, mentions the assignee, and never repeats itself.</span></div>
          <Toggle id="alerts-on" isChecked={draft.alerts.enabled} onChange={() => setAlerts({ enabled: !draft.alerts.enabled })} isDisabled={disabled} />
        </div>
        <div className="r-field">
          <span className="r-label" id="scope-label">Who hears about it</span>
          <RadioGroup
            aria-labelledby="scope-label"
            value={draft.alerts.scope}
            isDisabled={disabled || !draft.alerts.enabled}
            onChange={(e) => setAlerts({ scope: e.currentTarget.value })}
            options={[
              { name: 'scope', value: 'crossTeam', label: 'Other projects and teams only (recommended)' },
              { name: 'scope', value: 'everyone', label: 'Everyone downstream, including the same project' },
            ]}
          />
        </div>
        {[
          ['mentionAssignee', 'Mention the assignee', 'So they get a notification, not just a comment.'],
          ['notifyOnTight', 'Also tell them when they are down to their last day of buffer', 'Off by default, to keep comments rare and useful.'],
          ['dailySweep', 'Check every day for due dates that quietly passed', 'A blocker that is simply overdue is a slip too.'],
          ['newBlockers', 'Warn when a new blocker link makes an issue late', 'Someone links a late issue as a blocker: the team it now holds up hears about it straight away.'],
          ['recoveryNotes', 'Say so when a slipped issue is back on track', 'Only on issues Ripple warned before, so nobody keeps planning around an old delay.'],
        ].map(([k, label, help]) => (
          <div className="r-row r-between" key={k}>
            <div className="r-stack-tight"><label htmlFor={`a-${k}`}>{label}</label><span className="r-help">{help}</span></div>
            <Toggle id={`a-${k}`} isChecked={Boolean(draft.alerts[k])} onChange={() => setAlerts({ [k]: !draft.alerts[k] })} isDisabled={disabled || !draft.alerts.enabled} />
          </div>
        ))}
      </section>

      <section className="r-stack">
        <h2 className="r-h3">Dependency links</h2>
        <p className="r-small r-muted">Ripple reads the wording of each link type to tell which side waits. Change it here if your site uses its own link types.</p>
        <LinkTypes settings={draft} onChange={(d) => !disabled && setDraft(d)} disabled={disabled} />
      </section>

      {saveError && <SectionMessage appearance="error" title="We couldn't save"><p>{saveError.message}</p></SectionMessage>}
      <div className="r-row">
        <Button appearance="primary" onClick={save} isLoading={saving} isDisabled={disabled || invalid.length > 0 || badHolidays}>Save settings</Button>
        {saved && !dirty && <span className="r-small r-success" role="status">Saved</span>}
        {dirty && !disabled && <span className="r-small r-warning" role="status">Unsaved changes</span>}
      </div>
    </div>
  );
}

function HowItWorks() {
  return (
    <div className="r-stack" style={{ maxWidth: 720 }}>
      <details className="r-disclosure">
        <summary><h2 className="r-h3" style={{ display: 'inline' }}>How Ripple works</h2> <span className="r-small r-subtlest">(what it reads, how it forecasts, when it comments)</span></summary>
      <ol className="r-stack-tight" style={{ paddingLeft: 20, margin: 0 }}>
        <li><strong>Dependencies</strong> come from Jira links such as <em>blocks</em> and <em>is blocked by</em>, across any projects you can see.</li>
        <li><strong>Forecast:</strong> each open issue finishes on its due date or sprint end, or later if something it waits on finishes too late to leave room for its own work.</li>
        <li><strong>Needed by:</strong> the latest an issue can finish without making its release or the work waiting on it late.</li>
        <li><strong>Buffer</strong> is the working days between the two. Less than zero is late.</li>
        <li><strong>Epics:</strong> an epic finishes when its open stories do, and a blocker on an epic holds up the stories inside it.</li>
        <li><strong>Slip alerts:</strong> when a due date moves, a sprint changes, an issue is reopened, a new blocker is linked, or a due date quietly passes, Ripple works out whose issues go late and comments on them once. When the work is back on track, it says so.</li>
        <li><strong>Early warnings:</strong> before a slip happens, anyone can warn the teams it would hit, from the slider on an issue or by asking Rovo. They see who first, and Ripple posts at most once a day per pair of issues.</li>
        <li><strong>Rescue plan:</strong> for a late release, Ripple tries the options on the forecast (pull a blocker in, move work out, move the date) and shows the ones that work.</li>
        <li><strong>Release check:</strong> up to eleven go/no-go checks on a fix version, with the issues behind every answer, and a recorded decision.</li>
        <li><strong>Company goals:</strong> when work is linked to a goal in Atlassian Goals, Ripple says which goals a slip or a late release puts at risk (from the Teamwork Graph).</li>
        <li><strong>Dashboards:</strong> add the <em>Ripple cross-team risk</em> gadget to any Jira dashboard to watch one project.</li>
        <li><strong>Ask Rovo:</strong> the Ripple agent answers "what if PLAT-1 slips a week?" and "can we ship Checkout 3.0?". The same tools are available to MCP clients when an admin turns them on.</li>
      </ol>
      </details>
      <p className="r-small r-muted">Ripple reads Jira live, as you. It stores only its settings, the decisions you record and which alerts it has sent. No data leaves Atlassian.</p>
    </div>
  );
}

export default function AdminPage() {
  const { data: who, loading, error, reload } = useResolver('whoami', {}, 'whoami');
  const [settingsDraft, setSettingsDraft] = useState(null);
  const [settingsSaved, setSettingsSaved] = useState(null);
  if (loading || error) {
    return (
      <div className="r-page">
        <PageHeader title="Ripple settings" subtitle="Forecasting, slip alerts and demo data for your whole Jira site." />
        {error ? <ErrorState error={error} onRetry={reload} /> : <Skeleton lines={6} />}
      </div>
    );
  }
  return (
    <div className="r-page">
      <PageHeader title="Ripple settings" subtitle="Forecasting, slip alerts and demo data for your whole Jira site." />
      <Tabs id="ripple-admin-tabs">
        <TabList>
          <Tab>Get started</Tab>
          <Tab>Settings</Tab>
        </TabList>
        <TabPanel><div style={{ paddingTop: 24, width: '100%' }} className="r-stack-loose"><DemoData who={who} /><hr className="r-divider" /><HowItWorks /></div></TabPanel>
        <TabPanel><div style={{ paddingTop: 24, width: '100%' }}><Settings who={who} draft={settingsDraft} setDraft={setSettingsDraft} savedCopy={settingsSaved} setSavedCopy={setSettingsSaved} /></div></TabPanel>
      </Tabs>
    </div>
  );
}
