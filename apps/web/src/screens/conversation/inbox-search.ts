// The inbox search (M15-IX-5, PADR-109 point 5): POST /v1/conversations/search with the words in the request BODY.
//
// Privacy (PADR-053, PADR-070 §7): the words live in React state only. They are never in the address, a query key, a page title,
// browser storage or a log, so this does not use TanStack Query (whose key would hold them): the answer lives in this hook's
// state and goes with the inbox screen, which is emptied when the session ends (a tenant switch, a lock or a logout).
//
// Behaviour: typing is debounced (300 ms); a newer text aborts the request still running for the older one, and an answer for
// an older text is dropped. The server holds the live minimum length (the ops console's setting): a text shorter than the usual
// 3 is not sent, and a refusal `too_short` (the minimum was raised) shows the same "too short" state.
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';

export type SearchHit = components['schemas']['ConversationSearchHit'];

export const DEBOUNCE_MS = 300;
/** the usual minimum (PADR-109); the server's live setting decides */
export const MIN_CHARS = 3;
export const SEARCH_MAX = 200;
/** a page of hits (the API's own largest) */
export const PAGE = 50;

export type SearchState =
  | { phase: 'idle' }
  | { phase: 'short' }
  | { phase: 'loading' }
  | { phase: 'error'; error: unknown }
  | { phase: 'ready'; hits: SearchHit[]; next: string | null; more: 'idle' | 'loading' | 'error' };

type Action =
  | { type: 'idle' }
  | { type: 'short' }
  | { type: 'loading' }
  | { type: 'failed'; error: unknown }
  | { type: 'page'; hits: SearchHit[]; next: string | null; append: boolean }
  | { type: 'more' }
  | { type: 'moreFailed' };

function reduce(state: SearchState, a: Action): SearchState {
  switch (a.type) {
    case 'idle':
      return { phase: 'idle' };
    case 'short':
      return { phase: 'short' };
    case 'loading':
      return { phase: 'loading' };
    case 'failed':
      return { phase: 'error', error: a.error };
    case 'page': {
      const before = a.append && state.phase === 'ready' ? state.hits : [];
      const seen = new Set(before.map((h) => h.conversation.id));
      return {
        phase: 'ready',
        hits: [...before, ...a.hits.filter((h) => !seen.has(h.conversation.id))],
        next: a.next,
        more: 'idle',
      };
    }
    case 'more':
      return state.phase === 'ready' ? { ...state, more: 'loading' } : state;
    case 'moreFailed':
      return state.phase === 'ready' ? { ...state, more: 'error' } : state;
  }
}

/** The words as sent: one space between words, no space at the ends. */
export const searchWords = (typed: string): string => typed.replace(/\s+/g, ' ').trim();

const isTooShort = (e: unknown) =>
  e instanceof ApiError && e.status === 400 && e.fieldErrors.some((f) => f.code === 'too_short');

async function ask(text: string, cursor: string | null, signal: AbortSignal) {
  return unwrap(
    await api().POST('/v1/conversations/search', {
      body: { text, limit: PAGE, ...(cursor ? { cursor } : {}) },
      signal,
    }),
  );
}

export function useInboxSearch(typed: string) {
  const [state, dispatch] = useReducer(reduce, { phase: 'idle' } as SearchState);
  const [attempt, again] = useReducer((n: number) => n + 1, 0);
  const live = useRef<{ signal: AbortSignal; text: string } | null>(null);
  const text = searchWords(typed);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only re-runs the search (Try again)
  useEffect(() => {
    live.current = null;
    if (text.length === 0) {
      dispatch({ type: 'idle' });
      return;
    }
    if ([...text].length < MIN_CHARS) {
      dispatch({ type: 'short' });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    live.current = { signal, text };
    const timer = setTimeout(() => {
      dispatch({ type: 'loading' });
      ask(text, null, signal).then(
        (page) => {
          if (!signal.aborted)
            dispatch({ type: 'page', hits: page.data, next: page.next_cursor, append: false });
        },
        (error: unknown) => {
          if (!signal.aborted) dispatch(isTooShort(error) ? { type: 'short' } : { type: 'failed', error });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, attempt]);

  const more = useCallback(() => {
    const current = live.current;
    if (!current || state.phase !== 'ready' || !state.next || state.more === 'loading') return;
    const { signal, text: wanted } = current;
    dispatch({ type: 'more' });
    ask(wanted, state.next, signal).then(
      (page) => {
        if (!signal.aborted)
          dispatch({ type: 'page', hits: page.data, next: page.next_cursor, append: true });
      },
      () => {
        if (!signal.aborted) dispatch({ type: 'moreFailed' });
      },
    );
  }, [state]);

  return { state, more, retry: again, active: text.length > 0 };
}
