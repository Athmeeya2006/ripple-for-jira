import React, { useEffect, useRef, useState } from 'react';
import Button from '@atlaskit/button/new';
import TextArea from '@atlaskit/textarea';
import SectionMessage from '@atlaskit/section-message';
import { call } from '../api';
import { ErrorState, IssueRef } from './ui';
import { plural, shortDate, workdays } from '../format';

/**
 * "Warn the teams this would hit": the early warning from the what-if slider.
 * First a preview (nothing is posted), then the person confirms. Comments go
 * out in their name, with their Jira permissions, at most once a day per issue.
 */
export default function WarnTeams({ issueKey, slip, today, siteUrl }) {
  const [state, setState] = useState({ step: 'idle' });
  const [note, setNote] = useState('');
  // Each request is tagged; an answer that arrives after the slider moved is dropped,
  // so the list a person confirms is always the one that gets posted.
  const request = useRef(0);
  useEffect(() => {
    request.current += 1;
    setState({ step: 'idle' });
  }, [slip, issueKey]);

  const preview = async () => {
    const id = (request.current += 1);
    const asked = slip;
    setState({ step: 'loading' });
    try {
      const r = await call('warnTeams', { issueKey, slipDays: asked, dryRun: true });
      if (id === request.current) setState({ step: r.warned?.length ? 'confirm' : 'none', r, slip: asked });
    } catch (error) {
      if (id === request.current) setState({ step: 'error', error });
    }
  };
  const send = async () => {
    const id = request.current;
    const asked = state.slip;
    setState((s) => ({ ...s, step: 'sending' }));
    try {
      const r = await call('warnTeams', { issueKey, slipDays: asked, note });
      if (id === request.current) setState({ step: 'done', r });
    } catch (error) {
      if (id === request.current) setState({ step: 'error', error });
    }
  };

  if (state.step === 'idle' || state.step === 'loading') {
    return (
      <div className="r-stack-tight">
        <div><Button onClick={preview} isLoading={state.step === 'loading'}>Warn the teams this would hit…</Button></div>
        <span className="r-small r-subtlest">Posts an early warning on their issues, in your name. Nothing in Jira moves. You'll see who first.</span>
      </div>
    );
  }
  if (state.step === 'none') return <p className="r-small r-muted" role="status">{state.r.summary}</p>;
  if (state.step === 'error') return <ErrorState error={state.error} onRetry={() => setState({ step: 'idle' })} title="Ripple couldn't warn the teams" />;
  if (state.step === 'done') {
    const { warned = [], failed = [] } = state.r;
    return (
      <SectionMessage appearance={failed.length ? 'warning' : 'success'} title={warned.length ? `Warned ${plural(warned.length, 'issue')}` : 'Nobody new to warn'}>
        <p>{state.r.summary}</p>
      </SectionMessage>
    );
  }
  // confirm / sending
  const { warned, skipped = [] } = state.r;
  return (
    <div className="r-warn-box r-stack" role="group" aria-label="Confirm early warnings">
      <strong>Post an early warning on {plural(warned.length, 'issue')}?</strong>
      <ul className="r-list compact">
        {warned.map((w) => (
          <li key={w.key} className="r-row r-between">
            <span className="r-ellipsis"><IssueRef issue={{ key: w.key, summary: w.summary }} showType={false} siteUrl={siteUrl} /></span>
            <span className="r-small r-muted r-none">
              misses {shortDate(w.missedDate || w.needBy, today)}{w.noticeDays ? ` · ${workdays(w.noticeDays)} of notice` : ''}
            </span>
          </li>
        ))}
      </ul>
      {skipped.length > 0 && <span className="r-small r-subtlest">Already warned or over the limit: {skipped.map((s) => s.key).join(', ')}</span>}
      <div className="r-field">
        <label className="r-label" htmlFor={`warn-note-${issueKey}`}>Note (optional)</label>
        <TextArea id={`warn-note-${issueKey}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} minimumRows={2} placeholder="Why it's likely to slip, or when you'll know more." />
      </div>
      <div className="r-row">
        <Button appearance="primary" onClick={send} isLoading={state.step === 'sending'}>Post {plural(warned.length, 'warning')}</Button>
        <Button appearance="subtle" onClick={() => setState({ step: 'idle' })} isDisabled={state.step === 'sending'}>Cancel</Button>
      </div>
    </div>
  );
}
