import React, { useMemo } from 'react';
import { workdaysBetween } from '@core/dates.js';
import { shortDate } from '../format';
import { STATE_LABEL } from './ui';
import { layoutGraph, truncate, W, H } from './layout.js';

export default function ImpactGraph({ graph, forecast, before, focusKey, sourceKey, today, maxDepth = 4, onSelect, workdays, label }) {
  const layout = useMemo(() => layoutGraph(graph, { focusKey, maxDepth }), [graph, focusKey, maxDepth]);
  if (!layout.nodes.length) return null;
  const delta = (k) => {
    if (!before) return 0;
    const a = forecast.get(k)?.finish;
    const b = before.get(k)?.finish;
    return a && b ? workdaysBetween(b, a, workdays) : 0;
  };
  const changed = new Set(layout.nodes.filter((n) => delta(n.key) > 0).map((n) => n.key));
  const ariaSummary = label || `Dependency map with ${layout.nodes.length} issues. ${changed.size ? `${changed.size} issue${changed.size === 1 ? ' moves' : 's move'} later.` : ''}`;

  return (
    <div className="r-graph" role="group" aria-label={ariaSummary}>
      <svg width="100%" viewBox={`0 0 ${layout.width} ${layout.height}`} style={{ maxWidth: layout.width, minWidth: Math.min(layout.width, 640) }}>
        <defs>
          <marker id="r-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="r-edge-head" />
          </marker>
          <marker id="r-arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="r-edge-head hot" />
          </marker>
        </defs>
        {layout.edges.map(({ from, to, kind }) => {
          const a = layout.at.get(from);
          const b = layout.at.get(to);
          const x1 = a.x + W;
          const y1 = a.y + H / 2;
          const x2 = b.x - 2;
          const y2 = b.y + H / 2;
          const mid = (x1 + x2) / 2;
          const hot = changed.has(to) && (changed.has(from) || from === sourceKey) && forecast.get(to)?.drivenBy === from;
          return <path key={`${from}>${to}`} d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} className={`r-edge ${hot ? 'hot' : ''} ${kind && kind !== 'link' ? kind : ''}`} markerEnd={`url(#${hot ? 'r-arrow-hot' : 'r-arrow'})`} />;
        })}
        {layout.nodes.map(({ key, x, y }) => {
          const node = graph.get(key);
          const fc = forecast.get(key) || {};
          const d = delta(key);
          const isFocus = key === focusKey;
          const state = fc.state || 'noDeadline';
          const meta = fc.state === 'done'
            ? 'Done'
            : `${fc.finish ? shortDate(fc.finish, today) : '—'}${fc.needBy && fc.needBySource?.kind !== 'due' ? ` · need ${shortDate(fc.needBy, today)}` : fc.needBy ? ` · due ${shortDate(fc.needBy, today)}` : ''}`;
          // The card's name is its own text; the full summary and dates are its description.
          const aria = `${node.summary}. ${node.project?.name ? `${node.project.name}. ` : ''}${STATE_LABEL[state] || state}. Forecast ${fc.finish || 'unknown'}${fc.needBy ? `, needed by ${fc.needBy}` : ''}${d > 0 ? `. Moves ${d} working day${d === 1 ? '' : 's'} later` : ''}.`;
          return (
            <g
              key={key}
              transform={`translate(${x},${y})`}
              className={`r-node ${state} ${isFocus ? 'focus' : ''} ${d > 0 && fc.state === 'late' ? 'changed' : ''}`}
              tabIndex={0}
              role="button"
              aria-describedby={`r-desc-${key}`}
              onClick={() => onSelect && onSelect(key)}
              onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && onSelect) { e.preventDefault(); onSelect(key); } }}
            >
              <desc id={`r-desc-${key}`}>{aria}</desc>
              <rect className="r-node-box" width={W} height={H} rx="6" />
              <rect className="r-node-accent" width="4" height={H - 12} x="6" y="6" rx="2" />
              <text className="key" x="18" y="20">{key}</text>
              <text className="meta" x={W - 10} y="20" textAnchor="end">{node.project?.name ? truncate(node.project.name, 14) : ''}</text>
              <text x="18" y="38">{truncate(node.summary, 24)}<title>{node.summary}</title></text>
              <text className={`meta ${state === 'late' ? 'late' : ''}`} x="18" y="56">{meta}</text>
              {d > 0 && <text className="delta" x={W - 10} y="56" textAnchor="end">{`+${d}d`}</text>}
            </g>
          );
        })}
      </svg>
      {layout.edges.some((e) => e.kind && e.kind !== 'link') && (
        <div className="r-row r-wrap r-small r-subtlest" style={{ gap: 16, marginTop: 4 }}>
          <span className="r-edge-legend"><svg width="28" height="8" aria-hidden><line x1="0" y1="4" x2="28" y2="4" className="r-edge" /></svg>Blocks</span>
          <span className="r-edge-legend"><svg width="28" height="8" aria-hidden><line x1="0" y1="4" x2="28" y2="4" className="r-edge rollup" /></svg>Part of an epic</span>
          <span className="r-edge-legend"><svg width="28" height="8" aria-hidden><line x1="0" y1="4" x2="28" y2="4" className="r-edge inherited" /></svg>Blocks the epic it is in</span>
        </div>
      )}
    </div>
  );
}
