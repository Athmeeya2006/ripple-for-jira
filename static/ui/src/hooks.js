import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { call } from './api';
import { DependencyGraph } from '@core/graph.js';
import { computeForecast } from '@core/forecast.js';
import { simulateSlip } from '@core/impact.js';

/** Load a resolver once (and again on retry or when `key` changes). */
export function useResolver(name, payload, key = '') {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const counter = useRef(0);
  const load = useCallback(async () => {
    const id = (counter.current += 1);
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await call(name, payload);
      if (id === counter.current) setState({ loading: false, data, error: null });
    } catch (error) {
      if (id === counter.current) setState({ loading: false, data: null, error });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, key]);
  useEffect(() => { load(); }, [load]);
  return { ...state, reload: load };
}

/** Build the graph and baseline forecast in the browser from resolver nodes. */
export function useModel(data) {
  return useMemo(() => {
    if (!data?.nodes) return null;
    const graph = new DependencyGraph(data.nodes, data.settings || {});
    const options = { settings: data.settings, today: data.today };
    const baseline = computeForecast(graph, options);
    return { graph, baseline, options };
  }, [data]);
}

/** Live what-if: recompute as the slider moves. Cheap: the graph is small. */
export function useWhatIf(model, key, shiftDays) {
  return useMemo(() => {
    if (!model || !key || !model.graph.get(key) || !shiftDays) return null;
    return simulateSlip(model.graph, key, { shiftDays }, { ...model.options, baseline: model.baseline });
  }, [model, key, shiftDays]);
}

/**
 * Company goals (Teamwork Graph) linked to some issues, looked up a moment
 * after the keys stop changing (the slider moves fast). Empty when the graph
 * isn't available on the site.
 */
export function useGoals(keys) {
  const id = (keys || []).slice().sort().join(',');
  const [goals, setGoals] = useState([]);
  const cache = useRef(new Map());
  useEffect(() => {
    if (!id) { setGoals([]); return undefined; }
    if (cache.current.has(id)) { setGoals(cache.current.get(id)); return undefined; }
    let live = true;
    const t = setTimeout(async () => {
      try {
        const data = await call('goals', { keys: id.split(',') });
        const list = data?.goals || [];
        cache.current.set(id, list);
        if (live) setGoals(list);
      } catch {
        if (live) setGoals([]);
      }
    }, 450);
    return () => { live = false; clearTimeout(t); };
  }, [id]);
  return goals;
}
