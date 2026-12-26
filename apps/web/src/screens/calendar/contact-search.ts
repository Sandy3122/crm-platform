// Contact search for the group-booking picker (M3-01): POST /v1/search with `entity_type: contact`.
//
// Privacy (PADR-053, PADR-070 §7): what is typed travels in the request BODY only. It is never in an address, a query
// key, a page title, browser storage or a log, so this does not use TanStack Query (whose key would hold the text): the
// answer lives in this hook's state and goes when the dialog closes.
//
// Behaviour: typing is debounced (250 ms); a newer text aborts the request still running for the older one, and an
// answer that arrives for an older text is dropped; the rows of an older text are never shown under a newer one.
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import type { Term, Typed } from './search-term';

export type Found = components['schemas']['SearchResult'];

export const DEBOUNCE_MS = 250;
/** Rows to a page (the API's own default and largest). */
export const PAGE = 50;

type State =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'error'; error: unknown }
  // `stale`: the text changed and the answer for it has not come; the rows are the older text's, shown dimmed and not offered
  | {
      phase: 'ready';
      rows: Found[];
      next: string | null;
      more: 'idle' | 'loading' | 'error';
      stale: boolean;
    };

type Action =
  | { type: 'idle' }
  | { type: 'typing' }
  | { type: 'loading' }
  | { type: 'failed'; error: unknown }
  | { type: 'page'; rows: Found[]; next: string | null; append: boolean }
  | { type: 'more' }
  | { type: 'moreFailed' };

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'idle':
      return { phase: 'idle' };
    // a new text, before its request is sent: the rows on screen stay (dimmed), nothing else flashes
    case 'typing':
      return state.phase === 'ready'
        ? { ...state, stale: true }
        : state.phase === 'loading'
          ? state
          : { phase: 'idle' };
    // its request is sent: a skeleton only when there are no older rows to keep
    case 'loading':
      return state.phase === 'ready' ? { ...state, stale: true } : { phase: 'loading' };
    case 'failed':
      return { phase: 'error', error: action.error };
    case 'page': {
      const before = action.append && state.phase === 'ready' ? state.rows : [];
      // a person is listed once, even if the API repeats one across pages
      const seen = new Set(before.map((r) => r.id));
      return {
        phase: 'ready',
        rows: [...before, ...action.rows.filter((r) => !seen.has(r.id))],
        next: action.next,
        more: 'idle',
        stale: false,
      };
    }
    case 'more':
      return state.phase === 'ready' ? { ...state, more: 'loading' } : state;
    case 'moreFailed':
      return state.phase === 'ready' ? { ...state, more: 'error' } : state;
  }
}

/** `held` is the audited search of held Contacts (M8-10): by name only, the same answer shape. */
async function ask(
  term: Term,
  cursor: string | null,
  signal: AbortSignal,
  limit: number,
  held: boolean,
  entity: SearchEntity,
) {
  const page = { limit, ...(cursor ? { cursor } : {}) };
  if (held) {
    // never a fallback to the ordinary search: that one cannot see held records, and a phone is not served here
    if (term.kind !== 'name') throw new Error('The held-records search takes a name only');
    return unwrap(
      await api().POST('/v1/search/held', {
        body: { entity_type: entity, name: term.value, ...page },
        signal,
      }),
    );
  }
  return unwrap(
    await api().POST('/v1/search', {
      body: { entity_type: entity, [term.kind]: term.value, ...page },
      signal,
    }),
  );
}

/** What is searched: people (the default) or Leads (by the name of their Contact; the Lead search takes a name only). */
export type SearchEntity = 'contact' | 'inquiry';

export function useContactSearch(
  typed: Typed,
  debounceMs = DEBOUNCE_MS,
  limit = PAGE,
  held = false,
  entity: SearchEntity = 'contact',
) {
  const [state, dispatch] = useReducer(reduce, { phase: 'idle' } as State);
  const [attempt, again] = useReducer((n: number) => n + 1, 0);
  /** the search that is current: its controller is aborted the moment the text changes or the dialog closes */
  const live = useRef<{ signal: AbortSignal; term: Term } | null>(null);
  /** Try again sends at once: there is no typing to wait out */
  const immediate = useRef(false);

  const term = typed.kind === 'term' ? typed.term : null;
  const kind = term?.kind;
  const value = term?.value;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only re-runs the search (Try again)
  useEffect(() => {
    if (!kind || value === undefined) {
      live.current = null;
      dispatch({ type: 'idle' });
      return;
    }
    const wanted: Term = { kind, value };
    const controller = new AbortController();
    const { signal } = controller;
    live.current = { signal, term: wanted };
    dispatch({ type: 'typing' });
    const wait = immediate.current ? 0 : debounceMs;
    immediate.current = false;
    const timer = setTimeout(() => {
      dispatch({ type: 'loading' });
      ask(wanted, null, signal, limit, held, entity).then(
        (page) => {
          if (!signal.aborted)
            dispatch({ type: 'page', rows: page.data, next: page.next_cursor, append: false });
        },
        (error: unknown) => {
          if (!signal.aborted) dispatch({ type: 'failed', error });
        },
      );
    }, wait);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (live.current?.signal === signal) live.current = null;
    };
  }, [kind, value, attempt, debounceMs, limit, held, entity]);

  const more = useCallback(() => {
    const current = live.current;
    if (!current || state.phase !== 'ready' || state.stale || !state.next || state.more === 'loading') return;
    const { signal, term: wanted } = current;
    dispatch({ type: 'more' });
    ask(wanted, state.next, signal, limit, held, entity).then(
      (page) => {
        if (!signal.aborted)
          dispatch({ type: 'page', rows: page.data, next: page.next_cursor, append: true });
      },
      () => {
        if (!signal.aborted) dispatch({ type: 'moreFailed' });
      },
    );
  }, [state, limit, held, entity]);

  const retry = useCallback(() => {
    immediate.current = true;
    again();
  }, []);

  return { state, more, retry };
}
