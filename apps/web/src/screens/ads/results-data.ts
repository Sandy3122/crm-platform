// What the ad-result screens (Connections, What is sent, Log) read and write (M16-12b). API: /v1/ad-results/* (`ad_results.view` to
// read, `ad_results.manage` to change; Connect, Swap, Disconnect, Go live and switching a hashed phone or e-mail on also need a
// second factor verified in the last 10 minutes, and a signed-in person). Every read is a TanStack Query in memory (emptied with
// the rest of the client state, api/clear.ts) under a key that holds codes only: never a token, an id of a person or a name.
// Every write goes through useWrite: one Idempotency-Key per submit, If-Match on a change. A token is in the request body only.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { changedFirstWords } from '@/records/conflict-words';
import { useCursorList } from '@/records/hooks';
import { useWrite, type WriteHeaders } from '@/records/write';
import {
  canChangeOf,
  etagOf,
  type LogFilter,
  logQuery,
  type PlatformKey,
  type Purpose,
} from './results-rules';
import { fieldWords, isStepUp, refusalWords } from './results-words';

type S = components['schemas'];
export const ROOT = 'ad-results';

/**
 * The platforms with what the person may do: the `Allow` header of this answer says `PATCH` only with `ad_results.manage`.
 * `canChange` is null when the header is missing (an older server): the controls then show, as before, and a refusal is told.
 */
export const usePlatforms = () =>
  useQuery({
    queryKey: [ROOT, 'platforms'],
    retry: false,
    queryFn: async () => {
      const answer = await api().GET('/v1/ad-results/platforms');
      const rows = (await unwrap(answer)).data;
      return {
        rows,
        canChange: canChangeOf(answer.response.headers.get('allow')),
        // "Choose from a list" is offered only where the server says Google approved it (a header, absent otherwise)
        lists: answer.response.headers.get('ad-result-lists') === 'google',
      };
    },
  });

export const useRules = (enabled = true) =>
  useQuery({
    queryKey: [ROOT, 'rules'],
    enabled,
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/ad-results/rules'))).data,
  });

/** The log, newest first, 50 at a time. The key holds the three filter codes and nothing else. */
export function useResultLog(filter: LogFilter) {
  const query = logQuery(filter);
  return useCursorList<S['AdResult']>({
    key: [ROOT, 'log', filter.platform, filter.state, filter.reason],
    fetcher: (cursor) =>
      api().GET('/v1/ad-results', {
        params: { query: { ...query, limit: 50, ...(cursor ? { cursor } : {}) } },
      }),
  });
}

/* ---- writes: each is one request, with the version it was made from ---- */

type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const matched = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });
const optional = (h: WriteHeaders) => ({
  'Idempotency-Key': h.idempotencyKey,
  ...(h.ifMatch ? { 'If-Match': h.ifMatch } : {}),
});

export const changePlatform =
  (platform: PlatformKey) =>
  (body: S['AdResultPlatformChange'], h: WriteHeaders): Result<S['AdResultPlatform']> =>
    api().PATCH('/v1/ad-results/platforms/{platform}', {
      params: { path: { platform }, header: matched(h) },
      body,
    });

export const goLive =
  (platform: PlatformKey) =>
  (_body: object, h: WriteHeaders): Result<S['AdResultPlatform']> =>
    api().POST('/v1/ad-results/platforms/{platform}/go-live', {
      params: { path: { platform }, header: matched(h) },
      body: { confirmed: true },
    });

export const addRule = (body: S['AdResultRuleCreate'], h: WriteHeaders): Result<S['AdResultRule']> =>
  api().POST('/v1/ad-results/rules', { params: { header: plain(h) }, body });

export const changeRule =
  (id: string) =>
  (body: S['AdResultRuleChange'], h: WriteHeaders): Result<S['AdResultRule']> =>
    api().PATCH('/v1/ad-results/rules/{id}', { params: { path: { id }, header: matched(h) }, body });

export const removeRule =
  (id: string) =>
  (_body: object, h: WriteHeaders): Result<{ id: string }> =>
    api().DELETE('/v1/ad-results/rules/{id}', { params: { path: { id }, header: matched(h) } });

export interface ConnectBody {
  account_id: string;
  wa_account_id?: string | null;
  token: string;
}

/** The first Connect sends no If-Match; a Swap sends the version of the connection it replaces. */
export const connectMeta =
  (purpose: Purpose) =>
  (body: ConnectBody, h: WriteHeaders): Result<S['AdResultConnectionMade']> =>
    api().PUT('/v1/ad-results/connections/meta/{purpose}', {
      params: { path: { purpose }, header: optional(h) },
      body,
    });

/**
 * Start a Google sign-in: the answer is Google's address, which the browser opens. No Idempotency-Key is needed (the server
 * takes none: nothing lasting is made); the shared write helper sends one and it is ignored. A Swap sends the version.
 */
export interface GoogleStart {
  account_id: string;
  login_account_id?: string | null;
}
export const startGoogleSignIn = (body: GoogleStart, h: WriteHeaders): Result<{ address: string }> =>
  api().POST('/v1/ad-results/connections/google/sign-in', { params: { header: optional(h) }, body });

export interface Disconnected {
  removed: boolean;
  results_ended: number;
  mode: 'off' | 'test' | 'live';
}

export const disconnect =
  (id: string) =>
  (_body: object, h: WriteHeaders): Result<Disconnected> =>
    api().DELETE('/v1/ad-results/connections/{id}', { params: { path: { id }, header: matched(h) } });

export const sendAgain =
  (id: string) =>
  (
    _body: object,
    h: WriteHeaders,
  ): Result<{ id: string; state: S['AdResult']['state']; can_send_again: boolean }> =>
    api().POST('/v1/ad-results/{id}/send-again', { params: { path: { id }, header: plain(h) } });

/**
 * One write of the ad-result screens. `version` and `recordId` set: a change that carries If-Match. `row`: a control with no form
 * (a switch, a mode, Send again): after a 412 the screen is read again and says so. `onStepUp` hears every refusal that asks for a
 * second factor, so the screen can offer the way to verify (the same pattern as the webhooks).
 */
export function useAdWrite<B extends object, W>(opts: {
  recordId?: string;
  version?: number;
  send: (body: B, h: WriteHeaders) => Result<W>;
  place?: (serverField: string) => string | null;
  inSheet?: boolean;
  row?: boolean;
  /** a 404 means somebody removed it first: the form turns read-only and the page is read again */
  gone?: boolean;
  /** what was typed is kept after a step-up refusal: the words say so */
  typed?: 'kept' | 'ask' | 'token';
  /** the screen's own words for a field error (Send again names the platform in the `state` sentences) */
  words?: (serverField: string, code: string) => string | null;
  onStepUp?: (stepUp: boolean) => void;
}) {
  return useWrite<B, W>({
    resource: ROOT,
    ...(opts.recordId !== undefined ? { recordId: opts.recordId } : {}),
    ...(opts.version !== undefined ? { etag: etagOf(opts.version) } : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    ...(opts.row ? { refreshOnConflict: true } : {}),
    ...(opts.gone ? { goneOn404: true } : {}),
    place: opts.place ?? (() => null),
    fieldWords: opts.words ?? fieldWords,
    send: opts.send,
    messageFor: (error) => {
      opts.onStepUp?.(isStepUp(error));
      if (opts.inSheet && (error.status === 412 || error.status === 428)) return changedFirstWords();
      return refusalWords(error, { typed: opts.typed ?? 'ask', conflict: opts.row ? 'row' : 'sheet' });
    },
  });
}
