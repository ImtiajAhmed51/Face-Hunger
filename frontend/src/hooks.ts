import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiKey, fetchApi, queryClient } from './queryClient';
import { reconcileList } from './animatedList';
import type { AnimatedEntry } from './animatedList';
export type { AnimPhase, AnimatedEntry } from './animatedList';

export function refreshData(options?: { removedPrefix?: string }): void {
  const removed = (path: unknown) => typeof path === 'string' && !!options?.removedPrefix &&
    (path.split('?')[0] === options.removedPrefix || path.startsWith(`${options.removedPrefix}/`));
  if (options?.removedPrefix) {
    void queryClient.cancelQueries({ predicate: query => removed(query.queryKey[1]) });
    void queryClient.invalidateQueries({ predicate: query => removed(query.queryKey[1]), refetchType: 'none' });
  }
  void queryClient.invalidateQueries({ predicate: query => !query.meta?.noGlobalRefresh && !removed(query.queryKey[1]) });
  window.dispatchEvent(new Event('lfs:refresh'));
}

/**
 * GET an API path through TanStack Query. The return shape predates the query
 * library and is kept so every page works unchanged: `loading` is the first load
 * of this path, `refreshing` a background refetch with data already on screen.
 */
export function useResource<T>(path: string | null, options?: { globalRefresh?: boolean }) {
  const query = useQuery({
    queryKey: apiKey(path ?? ''),
    queryFn: ({ signal }) => fetchApi<T>(path as string, signal),
    enabled: path !== null,
    meta: { noGlobalRefresh: options?.globalRefresh === false },
  });
  const { refetch } = query;
  const reload = useCallback(() => { void refetch({ cancelRefetch: false }); }, [refetch]);
  return {
    data: path === null ? undefined : query.data,
    loading: path !== null && query.isPending,
    refreshing: path !== null && query.isFetching && !query.isPending,
    error: path !== null && query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : '',
    reload,
  };
}

export function useDebounced<T>(value: T, delay = 250): T {
  const [result, setResult] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setResult(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return result;
}

export function useSelection(key: string) {
  const [state, setState] = useState<{ key: string; selected: Set<number> }>(() => ({ key, selected: new Set() }));
  const selected = state.key === key ? state.selected : new Set<number>();
  const update = useCallback((change: (current: Set<number>) => Set<number>) => {
    setState(current => ({ key, selected: change(current.key === key ? current.selected : new Set()) }));
  }, [key]);
  const toggle = useCallback((id: number) => update(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), [update]);
  const all = useCallback((ids: number[]) => update(current => {
    const next = new Set(current);
    const remove = ids.length > 0 && ids.every(id => next.has(id));
    for (const id of ids) { if (remove) next.delete(id); else next.add(id); }
    return next;
  }), [update]);
  const addRange = useCallback((ids: number[]) => update(current => {
    if (ids.every(id => current.has(id))) return current;
    return new Set([...current, ...ids]);
  }), [update]);
  const remove = useCallback((ids: number[]) => update(current => {
    const next = new Set(current);
    for (const id of ids) next.delete(id);
    return next;
  }), [update]);
  const clear = useCallback(() => update(() => new Set()), [update]);
  return { selected, toggle, all, addRange, remove, clear };
}

export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

export function useAnimatedList<T>(items: T[], getKey: (item: T) => string | number, exitMs = 340): AnimatedEntry<T>[] {
  const [rendered, setRendered] = useState<AnimatedEntry<T>[]>(() => items.map(item => ({ key: getKey(item), item, phase: 'shown' })));
  const previous = useRef(items);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => {
    if (previous.current.length === items.length && previous.current.every((item, index) => item === items[index])) return;
    previous.current = items;
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setRendered(current => reconcileList(current, items, getKey, animate));
  });
  useEffect(() => {
    if (!rendered.some(entry => entry.phase !== 'shown')) return;
    timer.current = setTimeout(() => {
      setRendered(current => current.filter(entry => entry.phase !== 'exit').map(entry => entry.phase === 'enter' ? { ...entry, phase: 'shown' } : entry));
    }, exitMs);
    return () => clearTimeout(timer.current);
  }, [rendered, exitMs]);
  return rendered;
}
