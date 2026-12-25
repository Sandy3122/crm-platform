// What the Incoming webhooks page reads and writes (M16-07, A4). API: /v1/integrations/lead-sources and
// /v1/integrations/lead-attention (`integrations.view` to read, `integrations.manage` to change). Every read is a TanStack
// Query in memory (emptied with the rest of the client state, api/clear.ts) under a key that holds ids only: never a secret,
// a path or a value. A secret is not read here at all: it is in the answer of the write that made it, and the page keeps it
// in its own state until the person has copied it. A test's values live in a query that is dropped as soon as the page leaves
// it (gcTime 0). Every write goes through useWrite: one Idempotency-Key per submit, If-Match on a change.
import { keepPreviousData, type QueryClient, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useWrite, type WriteHeaders } from '@/records/write';
import { etagOf, MAX_SOURCES, POLL_STOP_MS, pollDelay } from './incoming-rules';
import { removedWords, sourceFieldWords, sourceRefusal } from './incoming-words';

type S = components['schemas'];
export type Source = S['LeadSource'];
export type SourceWithSecret = S['LeadSourceWithSecret'];
export type SourceTest = S['LeadSourceTest'];
export type SourceMap = S['LeadSourceFieldMap'];
export type MapSet = S['LeadSourceFieldMapSet'];
export type WebhookEntry = S['WebhookLeadAttention'];
export type WebhookEntryDetail = S['WebhookLeadDetail'];
export type MetaEntry = S['LeadAttention'];

export const ROOT = 'lead-sources';

export function useSources() {
  return useQuery({
    queryKey: [ROOT, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/integrations/lead-sources'))).data,
  });
}

/**
 * One source. While it waits for its first test the page asks again every 5 seconds, for 30 minutes; TanStack Query does
 * not ask while the tab is hidden (`refetchIntervalInBackground` stays off), so a hidden tab sends nothing. After the 30
 * minutes `stopped` is true and "Check again" (`checkAgain`) starts another 30.
 */
export function useSource(id: string) {
  const [since, setSince] = useState(() => Date.now());
  const [stopped, setStopped] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `since` restarts the 30 minutes (Check again)
  useEffect(() => {
    setStopped(false);
    const timer = window.setTimeout(() => setStopped(true), POLL_STOP_MS);
    return () => window.clearTimeout(timer);
  }, [since]);
  const query = useQuery({
    queryKey: [ROOT, id],
    retry: false,
    refetchInterval: (q) => {
      // a webhook somebody removed answers 404: asking again every 5 seconds would only repeat it
      if (q.state.error instanceof ApiError && q.state.error.status === 404) return false;
      const s = q.state.data;
      return pollDelay(Boolean(s && s.status === 'testing' && s.tests_received === 0), Date.now() - since);
    },
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/lead-sources/{id}', { params: { path: { id } } })),
  });
  return { query, stopped, checkAgain: () => setSince(Date.now()) };
}

/** The fields of the last test. The values are only in memory and only while the person is on this page. */
export function useLastTest(id: string, stamp: string) {
  return useQuery({
    // a new test (its count and time are in the key) is a new read; the old fields stay until the new ones come
    queryKey: [ROOT, id, 'test', stamp],
    retry: false,
    gcTime: 0,
    placeholderData: keepPreviousData,
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/lead-sources/{id}/last-test', { params: { path: { id } } })),
  });
}

export function useSourceMap(id: string, stamp: string) {
  return useQuery({
    queryKey: [ROOT, id, 'map', stamp],
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/lead-sources/{id}/field-map', { params: { path: { id } } })),
  });
}

/** The newest field map this page has read for a source (the key holds a test stamp that moves on, so the newest is taken). */
export function latestMap(client: QueryClient, id: string): SourceMap | undefined {
  const reads = client
    .getQueryCache()
    .findAll({ queryKey: [ROOT, id, 'map'] })
    .filter((q) => q.state.data !== undefined)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  return reads[0]?.state.data as SourceMap | undefined;
}

/** Webhook leads that did not become a lead. Ids, codes and times only; at most 100, `total` counts all of them. */
export function useWebhookEntries() {
  return useQuery({
    queryKey: [ROOT, 'stuck', 'webhook'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/integrations/lead-attention/webhook-leads')),
  });
}

/** The other list: Meta leads and website forms (read only here; they are handled on the Lead forms page). */
export function useMetaEntries() {
  return useQuery({
    queryKey: [ROOT, 'stuck', 'meta'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/integrations/lead-attention')),
  });
}

export function useEntryDetail(id: string | null) {
  return useQuery({
    queryKey: [ROOT, 'stuck', 'detail', id],
    enabled: id !== null,
    retry: false,
    gcTime: 0,
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/lead-attention/{id}', { params: { path: { id: id ?? '' } } })),
  });
}

/* ---- writes: each is one request, with the version it was made from ---- */

type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const matched = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });

export const createSource = (body: S['LeadSourceCreate'], h: WriteHeaders): Result<SourceWithSecret> =>
  api().POST('/v1/integrations/lead-sources', { params: { header: plain(h) }, body });

export const changeSource =
  (id: string) =>
  (body: S['LeadSourceChange'], h: WriteHeaders): Result<Source> =>
    api().PATCH('/v1/integrations/lead-sources/{id}', { params: { path: { id }, header: matched(h) }, body });

export const removeSource =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<unknown> =>
    api().DELETE('/v1/integrations/lead-sources/{id}', { params: { path: { id }, header: matched(h) } });

export const rotateSecret =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<SourceWithSecret> =>
    api().POST('/v1/integrations/lead-sources/{id}/rotate-secret', {
      params: { path: { id }, header: matched(h) },
    });

export const endOldSecret =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<Source> =>
    api().POST('/v1/integrations/lead-sources/{id}/previous-secret/revoke', {
      params: { path: { id }, header: matched(h) },
    });

export const saveMap =
  (id: string) =>
  (body: S['LeadSourceFieldMapSet'], h: WriteHeaders): Result<SourceMap> =>
    api().PUT('/v1/integrations/lead-sources/{id}/field-map', {
      params: { path: { id }, header: matched(h) },
      body,
    });

export const retryAll =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<S['LeadSourceRetried']> =>
    api().POST('/v1/integrations/lead-sources/{id}/retry-failed', {
      params: { path: { id }, header: plain(h) },
    });

export const retryEntry =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<S['WebhookLeadAction']> =>
    api().POST('/v1/integrations/lead-attention/{id}/retry', { params: { path: { id }, header: plain(h) } });

export const dismissEntry =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<S['WebhookLeadAction']> =>
    api().POST('/v1/integrations/lead-attention/{id}/dismiss', {
      params: { path: { id }, header: plain(h) },
    });

const SOURCE_FIELDS = ['name', 'location_id', 'source_category', 'id_path', 'rate_limit_per_minute'];
const PLACES: Record<string, string> = {
  name: 'name',
  location_id: 'location',
  source_category: 'category',
  id_path: 'id_path',
  rate_limit_per_minute: 'rate',
};

/**
 * A write on a source. `version` set: a change, sent with If-Match (a 412 offers Reload). Unset: a create, or an action
 * that carries no version (retry, dismiss). `inSheet`: a re-read after a 409 waits until the sheet closes.
 */
export function useSourceWrite<B extends object, W>(opts: {
  id?: string;
  version?: number;
  send: (body: B, h: WriteHeaders) => Result<W>;
  inSheet?: boolean;
  /** the screen's own words for a field refusal (null: the shared ones) */
  fieldWords?: (field: string, code: string) => string | null;
}) {
  return useWrite<B, W>({
    resource: ROOT,
    ...(opts.id !== undefined ? { recordId: opts.id } : {}),
    ...(opts.version !== undefined ? { etag: etagOf(opts.version) } : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    place: (field) => (SOURCE_FIELDS.includes(field) ? (PLACES[field] ?? null) : null),
    fieldWords: (field, code) => opts.fieldWords?.(field, code) ?? sourceFieldWords(field, code),
    send: opts.send,
    // a source that somebody removed answers 404 to a write on it: read-only, with words that say so
    ...(opts.id !== undefined ? { goneOn404: true } : {}),
    messageFor: (error) =>
      error.status === 404 && opts.id !== undefined ? removedWords() : sourceRefusal(error),
  });
}

export const atLimit = (count: number): boolean => count >= MAX_SOURCES;
