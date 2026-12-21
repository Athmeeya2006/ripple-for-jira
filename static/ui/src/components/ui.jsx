import React from 'react';
import Lozenge from '@atlaskit/lozenge';
import Button from '@atlaskit/button/new';
import SectionMessage from '@atlaskit/section-message';
import Tooltip from '@atlaskit/tooltip';
import { router } from '@forge/bridge';
import { shortDate } from '../format';

export const STATE_LABEL = { late: 'Late', tight: 'Tight', onTrack: 'On track', noDeadline: 'No deadline', done: 'Done' };
const STATE_APPEARANCE = { late: 'removed', tight: 'moved', onTrack: 'success', noDeadline: 'default', done: 'default' };

export function StateLozenge({ state }) {
  if (!state) return null;
  return <Lozenge appearance={STATE_APPEARANCE[state] || 'default'}>{STATE_LABEL[state] || state}</Lozenge>;
}

export const VERDICT_LABEL = { notReady: 'Not ready', atRisk: 'Ship with risks', ready: 'Ready to ship' };
const VERDICT_APPEARANCE = { notReady: 'removed', atRisk: 'moved', ready: 'success' };

export function VerdictLozenge({ verdict }) {
  if (!verdict) return null;
  return <Lozenge appearance={VERDICT_APPEARANCE[verdict]}>{VERDICT_LABEL[verdict]}</Lozenge>;
}

export const DECISION_LABEL = { go: 'Go', goWithRisks: 'Go with risks', noGo: 'No-go' };
const DECISION_APPEARANCE = { go: 'success', goWithRisks: 'moved', noGo: 'removed' };
export function DecisionLozenge({ decision }) {
  return <Lozenge appearance={DECISION_APPEARANCE[decision] || 'default'}>{DECISION_LABEL[decision] || decision}</Lozenge>;
}

export function TypeIcon({ type }) {
  const name = (type?.name || type || '').toString();
  const [broken, setBroken] = React.useState(false);
  if (type?.iconUrl && !broken) return <img src={type.iconUrl} alt={name} width={16} height={16} style={{ flex: 'none' }} onError={() => setBroken(true)} />;
  const kind = /bug/i.test(name) ? 'bug' : /epic/i.test(name) ? 'epic' : /story/i.test(name) ? 'story' : /task/i.test(name) ? 'task' : 'other';
  const letter = { bug: '!', epic: '⚡', story: 'S', task: '✓', other: '•' }[kind];
  return <span className={`r-issue-type ${kind}`} role="img" aria-label={name || 'Issue'} title={name}>{letter}</span>;
}

export function openIssue(key, event) {
  if (event) event.preventDefault();
  router.navigate(`/browse/${key}`);
}

/** Issue key as a link that opens the issue in Jira, with optional summary. */
export function IssueRef({ issue, issueKey, showSummary = true, showType = true, siteUrl, className = '' }) {
  const key = issue?.key || issueKey;
  const done = issue?.statusCategory === 'done' || issue?.status?.category === 'done' || issue?.state === 'done';
  const href = siteUrl ? `${siteUrl.replace(/\/$/, '')}/browse/${key}` : `/browse/${key}`;
  return (
    <span className={`r-issue ${className}`}>
      {showType && issue && <TypeIcon type={issue.type ? issue.type : { name: issue.typeName }} />}
      <a href={href} onClick={(e) => openIssue(key, e)} className={`r-issue-key ${done ? 'done' : ''}`}>{key}</a>
      {showSummary && issue?.summary && <span className="r-ellipsis r-muted" title={issue.summary}>{issue.summary}</span>}
    </span>
  );
}

export function Chain({ keys, highlight, siteUrl, separator }) {
  if (!keys?.length) return null;
  return (
    <span className={separator ? 'r-chain r-chain-list' : 'r-chain'} aria-label={separator ? keys.join(', ') : `Dependency chain: ${keys.join(' then ')}`}>
      {keys.map((k, i) => (
        <React.Fragment key={k}>
          {i > 0 && (separator ? <span aria-hidden className="r-chain-comma">{separator.trim()}</span> : <span className="r-chain-sep" aria-hidden>→</span>)}
          <a href={siteUrl ? `${siteUrl}/browse/${k}` : `/browse/${k}`} onClick={(e) => openIssue(k, e)} className={k === highlight ? 'r-strong' : ''}>{k}</a>
        </React.Fragment>
      ))}
    </span>
  );
}

export function DateText({ day, today, label }) {
  if (!day) return <span className="r-subtlest">—</span>;
  return (
    <Tooltip content={label ? `${label}: ${day}` : day}>
      <span tabIndex={0} style={{ whiteSpace: 'nowrap' }}>{shortDate(day, today)}</span>
    </Tooltip>
  );
}

export function Skeleton({ lines = 3, height = 14, widths }) {
  return (
    <div className="r-stack-tight" aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }).map((_, i) => (
        <div key={i} className="r-skel" style={{ height, width: widths ? widths[i % widths.length] : `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}

export function ErrorState({ error, onRetry, title = "We couldn't load this" }) {
  return (
    <SectionMessage appearance="error" title={title} actions={onRetry ? [<Button key="retry" onClick={onRetry}>Try again</Button>] : []}>
      <p>{error?.message || 'Something went wrong.'}</p>
    </SectionMessage>
  );
}

export function Empty({ title, children, action, compact }) {
  return (
    <div style={{ textAlign: 'center', padding: compact ? '16px 8px' : '40px 16px', maxWidth: compact ? 304 : 464, margin: '0 auto' }} className="r-stack">
      <RippleMark size={compact ? 32 : 48} muted />
      <h3 className="r-h3">{title}</h3>
      <div className="r-muted">{children}</div>
      {action && <div>{action}</div>}
    </div>
  );
}

/** The Ripple mark: a dot and two arcs, drawn with theme tokens. */
export function RippleMark({ size = 24, muted = false }) {
  const stroke = muted ? 'var(--ds-icon-subtle, #8590a2)' : 'var(--ds-icon-brand, #0c66e4)';
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="4" fill={stroke} />
      <path d="M16 6.5a9.5 9.5 0 0 1 9.5 9.5" fill="none" stroke={stroke} strokeWidth="2.5" strokeLinecap="round" />
      <path d="M16 25.5A9.5 9.5 0 0 1 6.5 16" fill="none" stroke={stroke} strokeWidth="2.5" strokeLinecap="round" opacity="0.75" />
      <path d="M16 1.75A14.25 14.25 0 0 1 30.25 16" fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" opacity="0.45" />
      <path d="M16 30.25A14.25 14.25 0 0 1 1.75 16" fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" opacity="0.3" />
    </svg>
  );
}

export function Metric({ label, value, tone, help }) {
  return (
    <div className={`r-metric ${tone || ''}`}>
      <span className="r-eyebrow">{label}</span>
      <span className="r-metric-value">{value}</span>
      {help && <span className="r-small r-subtlest">{help}</span>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }) {
  return (
    <header className="r-header">
      <div className="r-stack-tight">
        <div className="r-brand">
          <RippleMark size={28} />
          <h1 className="r-h1">{title}</h1>
        </div>
        {subtitle && <p className="r-muted">{subtitle}</p>}
      </div>
      {actions && <div className="r-row">{actions}</div>}
    </header>
  );
}

export function Assignee({ person, size = 'small' }) {
  if (!person) return <span className="r-subtlest r-small">Unassigned</span>;
  return <span className={`r-small r-muted r-ellipsis`} title={person.displayName}>{person.displayName}</span>;
}
