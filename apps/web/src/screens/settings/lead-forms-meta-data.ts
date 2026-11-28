// What the Meta Pages half of the Lead forms settings reads and writes (M5-09). Every read is a TanStack Query under a key
// that starts with `lead-forms-meta` and holds ids only: never a Page name, a token or an answer. The cache is in memory
// and clearClientState() empties it with the rest (api/clear.ts).
//
// WRITE-ONLY TOKEN. A Page access token exists in the form's React state and in the one request body, and nowhere else:
// no query key, no result (the server never returns it), no storage, no log. The shared key keeper holds only a
// fingerprint of a body, never its text. An error is worded from its code and status only.
//
// Connect, reconnect, pause, resume and remove are asynchronous: the API answers 202 with a request, and the screen asks
// `GET .../requests/{id}` until it ends. The default Location is a plain PATCH that needs If-Match, which only the single
// Page read sends (the list has none), so changing it reads the one Page first.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { readRecord } from '@/records/read';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { isUuid, pollDelay } from './lead-forms-meta-rules';

type S = components['schemas'];
export type MetaPage = S['MetaPage'];
export type PageRequest = S['MetaPageRequest'];

export const META_ROOT = 'lead-forms-meta';
const RESOURCE = 'lead-ads/pages';

/** GET /v1/integrations/lead-ads/pages (`integrations.view`): the live Pages (active or paused), oldest first. */
export function useMetaPages() {
  return useQuery({
    queryKey: [META_ROOT, 'list'],
    queryFn: async () => (await unwrap(await api().GET('/v1/integrations/lead-ads/pages'))).data,
  });
}

/** One Page with the ETag the next PATCH sends back as If-Match. Key `[root, id]`, which `reload()` of a write reads again. */
export function useMetaPage(id: string, enabled: boolean) {
  return useQuery({
    queryKey: [META_ROOT, id],
    enabled,
    queryFn: () =>
      readRecord(RESOURCE, id, (pageId) =>
        api().GET('/v1/integrations/lead-ads/pages/{id}', { params: { path: { id: pageId } } }),
      ),
  });
}

/** One Page's current state by id, once, for the end of a remove (the list has already dropped it). */
export async function readPage(id: string): Promise<MetaPage | null> {
  if (!isUuid(id)) return null;
  try {
    return await unwrap(
      await api().GET('/v1/integrations/lead-ads/pages/{id}', { params: { path: { id } } }),
    );
  } catch {
    return null;
  }
}

/**
 * A request that was queued, asked about every few seconds until it ends or the wait is over. `sentAt` is when the screen
 * sent it (milliseconds, from the browser's clock: this is only how long to keep asking, never a business time).
 */
export function useMetaRequest(id: string, sentAt: number) {
  return useQuery({
    queryKey: [META_ROOT, 'request', id],
    enabled: isUuid(id),
    retry: 2,
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/lead-ads/pages/requests/{id}', { params: { path: { id } } })),
    refetchInterval: (query) => pollDelay(query.state.data?.status, Date.now() - sentAt),
  });
}

/** The words of a refusal the shared ones do not cover (null: the shared ones, for 403, 412, 428, 429). */
export function refusalWords(error: ApiError): string | null {
  if (error.status === 503) {
    return t(
      'leadForms.meta.error.unavailable',
      'Could not save this. Meta connections may not be set up on this server yet, or the service is busy. Try again; if it keeps happening, get in touch with support.',
    );
  }
  if (error.status === 404) {
    return t(
      'leadForms.meta.error.gone',
      'This Facebook Page connection could not be found. It may have been removed. The list now shows the latest state.',
    );
  }
  if (error.status === 409 && error.code !== 'request_in_progress') {
    return t(
      'leadForms.meta.error.conflict',
      'This changed while you were working. The page now shows the latest state; check it and try again.',
    );
  }
  if (error.status === 400 && error.fieldErrors.some((f) => f.code === 'idempotency_key_used')) {
    return t(
      'leadForms.meta.error.keyUsed',
      'This request was already sent once. Reload the page to see where it stands.',
    );
  }
  return null;
}

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

/** One write of the Meta Pages. `none`: no If-Match (the contract has none on the actions); one Idempotency-Key per submit. */
export function useMetaWrite<B extends object, W>(
  call: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>,
  place: (field: string) => string | null = () => null,
) {
  return useWrite<B, W>({
    resource: META_ROOT,
    precondition: 'none',
    place,
    messageFor: refusalWords,
    send: call,
  });
}

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export type ConnectBody = S['MetaPageConnectRequest'];
export const connectPage = (body: ConnectBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/lead-ads/pages', { params: { header: key(h) }, body });

export const reconnectPage = (id: string) => (body: S['MetaPageReconnectRequest'], h: WriteHeaders) =>
  api().POST('/v1/integrations/lead-ads/pages/{id}/reconnect', {
    params: { path: { id }, header: key(h) },
    body,
  });

export type ActionKind = 'pause' | 'resume' | 'remove';
export const actOnPage = (id: string, kind: ActionKind) => (_: Record<string, never>, h: WriteHeaders) => {
  const params = { path: { id }, header: key(h) };
  switch (kind) {
    case 'pause':
      return api().POST('/v1/integrations/lead-ads/pages/{id}/pause', { params });
    case 'resume':
      return api().POST('/v1/integrations/lead-ads/pages/{id}/resume', { params });
    case 'remove':
      return api().POST('/v1/integrations/lead-ads/pages/{id}/remove', { params });
  }
};

/** PATCH the default Location (JSON Merge Patch, If-Match from the one-Page read). `null` clears it. */
export const setDefaultLocation = (id: string) => (body: S['MetaPagePatch'], h: WriteHeaders) =>
  api().PATCH('/v1/integrations/lead-ads/pages/{id}', {
    params: { path: { id }, header: { 'If-Match': h.ifMatch ?? '', 'Idempotency-Key': h.idempotencyKey } },
    body,
  });
