// What the Ads pages Websites and URL values read and write (M16-07). API: /v1/tracking/websites, /v1/tracking/url-values and
// /v1/tracking/names-seen (`tracking.manage`; reading the websites also `integrations.view`). Every read is a TanStack Query
// in memory (emptied with the rest of the client state, api/clear.ts), under a key that holds ids only: never a website key,
// a name or a value. Every write goes through useWrite: one Idempotency-Key per submit, If-Match on a change.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { changedFirstWords } from '@/records/conflict-words';
import { useWrite, type WriteHeaders } from '@/records/write';
import { etagOfVersion } from './rules';
import { valueFieldWords, valueRefusal, websiteFieldWords, websiteRefusal } from './words';

type S = components['schemas'];
export type Website = S['TrackingWebsite'];
export type UrlValue = S['TrackingUrlValue'];
export type NameSeen = S['TrackingNameSeen'];
export type Written = S['TrackingWritten'];
export type ValueWritten = S['TrackingUrlValueWritten'];

export const SITES = 'tracking-websites';
export const VALUES = 'tracking-values';

/** GET /v1/tracking/websites: every website, oldest first. */
export function useWebsites(enabled = true) {
  return useQuery({
    queryKey: [SITES, 'list'],
    enabled,
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/websites'))).data,
  });
}

/** One website with its version; `enabled` false while the page is being left. */
export function useWebsite(id: string, enabled = true) {
  return useQuery({
    queryKey: [SITES, id],
    enabled,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/tracking/websites/{id}', { params: { path: { id } } })),
  });
}

/** GET /v1/tracking/url-values (`tracking.manage`). */
export function useUrlValues() {
  return useQuery({
    queryKey: [VALUES, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/url-values'))).data,
  });
}

/** GET /v1/tracking/names-seen (`tracking.manage`): the latest 100 names no one has chosen yet. */
export function useNamesSeen() {
  return useQuery({
    queryKey: [VALUES, 'seen'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/tracking/names-seen'))).data,
  });
}

/**
 * Whether this person may change tracking settings. The browser has no list of a person's rights (nav/config.ts), and the
 * API has no route that answers it, so it asks the one read that needs `tracking.manage`: a 403 there means "may only look".
 * The list of URL values is read anyway by the URL values page, so the answer is shared and costs one small request.
 *   * `waiting`: the answer is not in yet. The pages draw their change buttons disabled in the meantime, so the header does
 *     not change size when the answer arrives.
 *   * `known` and `may`: the answer. `may` is false only for a 403.
 *   * Any other failure (a network error, a 500): `known` stays false and `may` is true, so nothing is hidden; the server
 *     decides every write.
 */
export function useMayChangeTracking(): { known: boolean; may: boolean; waiting: boolean } {
  const q = useUrlValues();
  if (q.status === 'success') return { known: true, may: true, waiting: false };
  if (q.status === 'error' && q.error instanceof ApiError && q.error.status === 403)
    return { known: true, may: false, waiting: false };
  return { known: false, may: q.status === 'error', waiting: q.status === 'pending' };
}

/* ---- writes: each is one request, with the version it was made from ---- */

type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const matched = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });

export const addWebsite = (body: S['TrackingWebsiteCreate'], h: WriteHeaders): Result<Written> =>
  api().POST('/v1/tracking/websites', { params: { header: plain(h) }, body });

export const changeWebsite =
  (id: string) =>
  (body: S['TrackingWebsitePatch'], h: WriteHeaders): Result<Written> =>
    api().PATCH('/v1/tracking/websites/{id}', { params: { path: { id }, header: matched(h) }, body });

export const addValue = (body: S['TrackingUrlValueCreate'], h: WriteHeaders): Result<ValueWritten> =>
  api().POST('/v1/tracking/url-values', { params: { header: plain(h) }, body });

export const changeValue =
  (name: string) =>
  (body: S['TrackingUrlValuePatch'], h: WriteHeaders): Result<ValueWritten> =>
    api().PATCH('/v1/tracking/url-values/{name}', { params: { path: { name }, header: matched(h) }, body });

const WEBSITE_FIELDS = ['name', 'allowed_origins', 'consent_mode'];
const VALUE_FIELDS = ['name', 'label', 'state'];

/** A website write. `version` set: a change, sent with If-Match (a 412 offers Reload). Unset: a create. */
export function useWebsiteWrite<B extends object>(opts: {
  id?: string;
  version?: number;
  send: (body: B, h: WriteHeaders) => Result<Written>;
  /** a form in a sheet: a re-read after a 409 waits until the sheet closes, so its message stays */
  inSheet?: boolean;
}) {
  return useWrite<B, Written>({
    resource: SITES,
    ...(opts.id !== undefined ? { recordId: opts.id } : {}),
    ...(opts.version !== undefined ? { etag: etagOfVersion(opts.version) } : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    place: (field) => (WEBSITE_FIELDS.includes(field) ? field : null),
    fieldWords: websiteFieldWords,
    send: opts.send,
    // in a sheet (with a Reload button) a 412 says what Reload does; a row action reads the list again and says so itself
    messageFor: (error) =>
      opts.inSheet && error.status === 412 ? changedFirstWords() : websiteRefusal(error),
  });
}

/** A URL value write. `version` set: a change of a name that exists. Unset: adding one. */
export function useValueWrite<B extends object>(opts: {
  name?: string;
  version?: number;
  send: (body: B, h: WriteHeaders) => Result<ValueWritten>;
  inSheet?: boolean;
}) {
  return useWrite<B, ValueWritten>({
    resource: VALUES,
    ...(opts.name !== undefined ? { recordId: opts.name } : {}),
    ...(opts.version !== undefined ? { etag: etagOfVersion(opts.version) } : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    place: (field) => (VALUE_FIELDS.includes(field) ? field : null),
    fieldWords: valueFieldWords,
    send: opts.send,
    messageFor: (error) => (opts.inSheet && error.status === 412 ? changedFirstWords() : valueRefusal(error)),
  });
}
