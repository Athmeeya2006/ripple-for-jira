// Slip notices: the comment Ripple leaves on an issue whose owner should
// know that something it waits on has moved. Written for the person who
// reads it: what moved, what it does to their issue, and what to do.
// Comments use Atlassian Document Format (ADF).

const text = (t, marks) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const strong = (t) => text(t, [{ type: 'strong' }]);
const inlineCard = (url) => ({ type: 'inlineCard', attrs: { url } });
const mention = (accountId, name) => ({ type: 'mention', attrs: { id: accountId, text: `@${name}` } });
const para = (...content) => ({ type: 'paragraph', content });

/**
 * The date an affected issue now misses: its own due date when the slip pushes
 * it past that first, otherwise the date the work waiting on it needs it by.
 */
export function missedDate(a) {
  if (a?.pastDue && a.dueDate && (!a.needBy || a.dueDate < a.needBy)) return a.dueDate;
  return a?.needBy || null;
}

/** ", past its own due date 2026-12-30" / ", and it's needed by 2027-01-11" */
function deadlineWords(a) {
  if (a?.pastDue && a.dueDate && (!a.needBy || a.dueDate < a.needBy)) {
    // Mention the later need only when the issue misses that too.
    return `, past its own due date ${a.dueDate}${a.needBy && a.afterFinish > a.needBy ? ` (the work waiting on it needs it by ${a.needBy})` : ''}`;
  }
  return a?.needBy ? `, and it's needed by ${a.needBy}` : '';
}

export function issueUrl(siteUrl, key) {
  return siteUrl ? `${siteUrl.replace(/\/$/, '')}/browse/${key}` : null;
}

/** Why the source moved, in words, from a Jira changelog item. */
export function describeChange(change) {
  if (!change) return 'its forecast moved';
  if (change.kind === 'due') return change.from ? (change.to ? `its due date moved from ${change.from} to ${change.to}` : `its due date (${change.from}) was removed`) : `its due date was set to ${change.to}`;
  if (change.kind === 'sprint') {
    const movedTo = change.toIds ? change.toIds.length > 0 : Boolean(change.to);
    if (movedTo) return change.to ? `it moved to sprint "${change.to}"` : 'it moved to another sprint';
    return change.from ? `it was taken out of sprint "${change.from}"` : 'it was taken out of its sprint';
  }
  if (change.kind === 'link') return `it was linked as a new blocker`;
  if (change.kind === 'overdue') return `its due date (${change.from}) passed and it is not done`;
  if (change.kind === 'status') return change.reopened === false ? `it moved to "${change.to}"` : `it moved back to "${change.to}"`;
  if (change.kind === 'done') return 'it is done';
  return 'its forecast moved';
}

/**
 * Build the comment for one affected issue.
 * @param source   { key, summary, projectName }
 * @param affected one entry from diffDownstream
 * @param change   { kind, from, to }
 */
export function buildSlipComment({ source, affected, change, siteUrl, mentionAssignee = true }) {
  const lead = [];
  if (mentionAssignee && affected.assignee?.accountId) lead.push(mention(affected.assignee.accountId, affected.assignee.displayName || 'owner'), text(' '));
  const url = issueUrl(siteUrl, source.key);
  const sourceRef = url ? inlineCard(url) : strong(source.key);
  const idx = (affected.chain || []).indexOf(source.key);
  const between = idx > 0 ? affected.chain.slice(0, idx).reverse() : [];
  const viaChain = between.length ? ` (through ${between.join(' → ')})` : '';
  const outcome = affected.afterState === 'late'
    ? `This puts ${affected.key} at risk: it can't finish before ${affected.afterFinish}${deadlineWords(affected) || ', which is later than planned'}.`
    : `${affected.key} can now finish ${affected.afterFinish} at the earliest, ${affected.delayDays} ${affected.delayDays === 1 ? 'working day' : 'working days'} later than before${affected.needBy ? `. It still has ${affected.slack} working day${affected.slack === 1 ? '' : 's'} of slack before ${affected.needBy}` : ''}.`;
  const content = [
    para(...lead, text('Heads up: '), sourceRef, text(`, which this issue waits on${viaChain}, slipped because ${describeChange(change)}.`)),
    para(text(outcome)),
  ];
  if (affected.noticeDays > 0 && missedDate(affected)) {
    content.push(para(strong(`You're hearing this ${affected.noticeDays} working day${affected.noticeDays === 1 ? '' : 's'} before ${missedDate(affected)}`), text(', while there is still time to plan around it.')));
  }
  const ask = affected.afterState === 'late'
    ? 'You may want to agree a new date with the other team, re-plan this issue, or flag it for the release.'
    : 'No action needed yet. Ripple will tell you if it gets tighter.';
  content.push(para(text(ask, [{ type: 'em' }])));
  content.push(para(text('Sent by Ripple', [{ type: 'em' }]), text(' · it only comments when a dependency moves your dates.', [{ type: 'em' }])));
  return { version: 1, type: 'doc', content };
}

/** "Good news": the blocker that made this issue late has recovered. */
export function buildRecoveryComment({ source, improved, change, siteUrl, mentionAssignee = true }) {
  const lead = [];
  if (mentionAssignee && improved.assignee?.accountId) lead.push(mention(improved.assignee.accountId, improved.assignee.displayName || 'owner'), text(' '));
  const url = issueUrl(siteUrl, source.key);
  const sourceRef = url ? inlineCard(url) : strong(source.key);
  const outcome = improved.afterState === 'late'
    ? `${improved.key} can now finish ${improved.afterFinish}, ${improved.gainDays} working day${improved.gainDays === 1 ? '' : 's'} sooner, but it's still late${improved.needBy ? ` for ${improved.needBy}` : ''}.`
    : `${improved.key} is back on track: it can finish ${improved.afterFinish}${improved.needBy ? `, needed by ${improved.needBy}` : ''}.`;
  return {
    version: 1,
    type: 'doc',
    content: [
      para(...lead, text('Good news: '), sourceRef, text(` has recovered, because ${describeChange(change)}.`)),
      para(text(outcome)),
      para(text('Sent by Ripple', [{ type: 'em' }]), text(' · following up on its earlier warning.', [{ type: 'em' }])),
    ],
  };
}

/** Planning-time warning: a blocker was just linked that this issue can't absorb. */
export function buildNewBlockerComment({ blocker, target, others = [], siteUrl, mentionAssignee = true }) {
  const lead = [];
  if (mentionAssignee && target.assignee?.accountId) lead.push(mention(target.assignee.accountId, target.assignee.displayName || 'owner'), text(' '));
  const url = issueUrl(siteUrl, blocker.key);
  const ref = url ? inlineCard(url) : strong(blocker.key);
  const content = [
    para(...lead, text('Heads up: '), ref, text(` was just linked as a blocker of this issue. It is forecast to finish ${blocker.finish}${blocker.unplanned ? ' (it has no due date, so that is a guess)' : ''}.`)),
    para(text(`So ${target.key} can't finish before ${target.afterFinish}${deadlineWords(target)}: ${target.delayDays} working day${target.delayDays === 1 ? '' : 's'} later than before.`)),
  ];
  if (target.noticeDays > 0 && missedDate(target)) content.push(para(strong(`You're hearing this ${target.noticeDays} working day${target.noticeDays === 1 ? '' : 's'} before ${missedDate(target)}`), text(', at planning time.')));
  if (others.length) content.push(para(text(`This also moves ${others.length === 1 ? '1 issue that waits' : `${others.length} issues that wait`} on ${target.key}: ${others.slice(0, 6).join(', ')}${others.length > 6 ? ' and more' : ''}.`)));
  content.push(para(text('You may want to agree a date with the other team now, while there is still time to plan around it.', [{ type: 'em' }])));
  content.push(para(text('Sent by Ripple', [{ type: 'em' }])));
  return { version: 1, type: 'doc', content };
}

/**
 * A heads-up someone sends through Rovo before a slip happens: "PLAT-1 is
 * likely to slip a week; here is what that does to your issue". The date in
 * Jira has not moved yet, so the comment says so.
 */
export function buildHeadsUpComment({ source, affected, how, sender, note, siteUrl, mentionAssignee = true, trigger = 'rovo' }) {
  const lead = [];
  if (mentionAssignee && affected.assignee?.accountId) lead.push(mention(affected.assignee.accountId, affected.assignee.displayName || 'owner'), text(' '));
  const url = issueUrl(siteUrl, source.key);
  const sourceRef = url ? inlineCard(url) : strong(source.key);
  const from = sender?.displayName ? `${sender.displayName} expects ` : 'The team expects ';
  const content = [
    para(...lead, text('Early warning: '), text(from), sourceRef, text(`, which this issue waits on, to ${how}. Its date in Jira hasn't changed yet.`)),
    para(text(affected.afterState === 'late'
      ? `If it does, ${affected.key} can't finish before ${affected.afterFinish}${deadlineWords(affected)}.`
      : `If it does, ${affected.key} can finish ${affected.afterFinish} at the earliest, ${affected.delayDays} working day${affected.delayDays === 1 ? '' : 's'} later than now.`)),
  ];
  if (note) content.push(para(text(`Note from ${sender?.displayName || 'the sender'}: `, [{ type: 'em' }]), text(String(note).slice(0, 500))));
  if (affected.noticeDays > 0 && missedDate(affected)) {
    content.push(para(strong(`You're hearing this ${affected.noticeDays} working day${affected.noticeDays === 1 ? '' : 's'} before ${missedDate(affected)}`), text(', before anything has moved.')));
  }
  content.push(para(text(trigger === 'panel' ? 'Sent with Ripple from the issue panel' : 'Sent with Ripple from Rovo', [{ type: 'em' }]), text(' · Ripple will comment again if the date really moves.', [{ type: 'em' }])));
  return { version: 1, type: 'doc', content };
}

export function adfToText(doc) {
  const walk = (node) => {
    if (node.type === 'text') return node.text;
    if (node.type === 'mention') return node.attrs.text;
    if (node.type === 'inlineCard') return node.attrs.url;
    return (node.content || []).map(walk).join(node.type === 'doc' ? '\n' : '');
  };
  return walk(doc);
}

/** Plain-text version, for logs, tests and the Rovo agent. */
export function slipCommentText(args) {
  const walk = (node) => {
    if (node.type === 'text') return node.text;
    if (node.type === 'mention') return node.attrs.text;
    if (node.type === 'inlineCard') return node.attrs.url;
    return (node.content || []).map(walk).join(node.type === 'doc' ? '\n' : '');
  };
  return walk(buildSlipComment(args));
}

/** Key used to make sure the same slip never produces the same comment twice. */
export function alertKey(sourceKey, affectedKey, afterFinish) {
  return `alert:${affectedKey}:${sourceKey}:${afterFinish}`;
}

