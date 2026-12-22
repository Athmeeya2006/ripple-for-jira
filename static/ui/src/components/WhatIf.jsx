import React from 'react';
import Range from '@atlaskit/range';
import Button from '@atlaskit/button/new';
import { workdays, shortDate, listWords, plural } from '../format';
import { IssueRef } from './ui';
import { useGoals } from '../hooks';

/** The slider: "if this slips N working days". */
export function SlipSlider({ value, onChange, max = 20, issueKey }) {
  const id = `slip-${issueKey}`;
  return (
    <div className="r-stack-tight">
      <div className="r-row r-between r-wrap">
        <label htmlFor={id} className="r-h4">What if {issueKey} slips?</label>
        <span className="r-whatif-value" aria-hidden>{value === 0 ? 'No slip' : `+${workdays(value)}`}</span>
      </div>
      <Range
        id={id}
        min={0}
        max={max}
        step={1}
        value={value}
        onChange={(v) => onChange(Number(v))}
        aria-valuetext={value === 0 ? 'No slip' : workdays(value)}
      />
      <div className="r-scale r-small r-subtlest" aria-hidden>
        {[0, 5, 10, 15, 20].filter((d) => d <= max).map((d) => (
          <span key={d} className={d === 0 || d === max ? 'end' : 'mid'} style={{ left: `${(d / max) * 100}%` }}>{d === 0 ? 'Now' : `${d / 5} wk`}</span>
        ))}
      </div>
    </div>
  );
}

/** One plain sentence about what the slip does, then the issues it moves. */
export function SlipResult({ result, today, limit = 6, siteUrl, onMore }) {
  const others = result ? result.affected.filter((a) => !a.isSource) : [];
  const late = others.filter((a) => a.afterState === 'late');
  const goals = useGoals(late.map((a) => a.key));
  if (!result) return null;
  const teams = [...new Set(late.map((a) => a.projectName || a.projectKey))];
  const { releases } = result;
  if (!others.length) {
    return (
      <div className="r-result-line ok" role="status" aria-live="polite">
        Nothing downstream moves. Everything waiting on {result.key} still has room.
      </div>
    );
  }
  return (
    <div className="r-stack" role="status" aria-live="polite">
      <div className={`r-result-line ${late.length ? 'bad' : 'ok'}`}>
        {late.length
          ? <><strong>{plural(late.length, 'issue')}</strong> in {listWords(teams)} would go late.</>
          : others.length === 1 ? <>1 issue moves later, but it still fits its date.</> : <>{plural(others.length, 'issue')} move later, but all still fit their dates.</>}
        {releases.length > 0 && <> {releases.length === 1 ? 'Release' : 'Releases'} {listWords(releases.map((r) => `${r.name} (${r.projectKey})`))} would miss {releases.length === 1 ? 'its date' : 'their dates'}.</>}
        {goals.length > 0 && <> It puts {goals.length === 1 ? 'the goal' : 'the goals'} {listWords(goals.map((g) => `"${g.name}"`))} at risk.</>}
      </div>
      <ul className="r-list compact">
        {others.slice(0, limit).map((a) => (
          <li key={a.key} className="r-row">
            <span className={`r-dot ${a.afterState}`} aria-hidden />
            <span className="r-grow r-ellipsis"><IssueRef issue={{ key: a.key, summary: a.summary }} showType={false} siteUrl={siteUrl} /></span>
            <span className={`r-small r-none ${a.afterState === 'late' ? 'r-danger r-strong' : 'r-muted'}`}>
              {shortDate(a.afterFinish, today)} <span className="r-subtlest">(+{a.delayDays}d)</span>
            </span>
          </li>
        ))}
      </ul>
      {others.length > limit && (onMore
        ? <div><Button appearance="subtle" spacing="compact" onClick={onMore}>and {plural(others.length - limit, 'more issue')}: open the impact map</Button></div>
        : <p className="r-small r-subtlest">and {plural(others.length - limit, 'more issue')}</p>)}
    </div>
  );
}
