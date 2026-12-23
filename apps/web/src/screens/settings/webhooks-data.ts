// What the Webhooks screen reads and writes (M12-15). Every read is a TanStack Query under a key that starts with
// `webhook-endpoints` and holds ids and a state word only (never a name or an address); every write goes through
// useWrite with that same first key, so a save reads the list, the health and the deliveries again.
//
// A signing secret exists in exactly one place: the answer to the one request that made it, which the form that sent it
// keeps in its own React state. No query holds it, no key names it, and no write result is stored here.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { useWrite, type WriteHeaders } from '@/records/write';
import { type Endpoint, ifMatchOf } from './webhooks-rules';
import { fieldWords, refusalWords } from './webhooks-words';

type S = components['schemas'];
export type KeyResult = S['WebhookEndpointKeyResult'];
export type ServiceClient = S['ServiceClient'];

export const ROOT = 'webhook-endpoints';
const PAGE = 50;
/** the health and the list of deliveries are read again this often while the page is open and visible */
const HEALTH_POLL_MS = 30_000;
const DELIVERY_POLL_MS = 15_000;

/** GET /v1/webhook-endpoints (`webhooks.manage`): every endpoint of the clinic, newest first. */
export function useEndpoints() {
  return useQuery({
    queryKey: [ROOT, 'list'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/webhook-endpoints'))).data,
  });
}

/** `enabled` false stops the reads while the webhook is being deleted (they would answer "not found"). */
export function useEndpoint(id: string, enabled = true) {
  return useQuery({
    queryKey: [ROOT, id],
    enabled,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/webhook-endpoints/{id}', { params: { path: { id } } })),
  });
}

export function useHealth(id: string, enabled = true) {
  return useQuery({
    queryKey: [ROOT, id, 'health'],
    enabled,
    retry: false,
    refetchInterval: HEALTH_POLL_MS,
    refetchIntervalInBackground: false,
    queryFn: async () =>
      unwrap(await api().GET('/v1/webhook-endpoints/{id}/health', { params: { path: { id } } })),
  });
}

/** The last 30 days of deliveries, newest first, in pages. `state` is a filter ('' for all). */
export function useDeliveries(id: string, state: string, enabled = true) {
  return useCursorList<S['WebhookDelivery']>({
    key: [ROOT, id, 'deliveries', state || 'all'],
    enabled,
    poll: DELIVERY_POLL_MS,
    fetcher: (cursor) =>
      api().GET('/v1/webhook-endpoints/{id}/deliveries', {
        params: {
          path: { id },
          query: {
            limit: PAGE,
            ...(state ? { state: state as S['WebhookDelivery']['state'] } : {}),
            ...(cursor ? { cursor } : {}),
          },
        },
      }),
  });
}

/** GET /v1/service-clients (`service_clients.manage`): the clients an endpoint can belong to, and the names to show. */
export function useServiceClients() {
  return useQuery({
    queryKey: ['service-clients', 'list'],
    retry: false,
    staleTime: 60_000,
    queryFn: async () => (await unwrap(await api().GET('/v1/service-clients'))).data,
  });
}

/* ---- writes: each is one request with the version of the endpoint it was made from ---- */

type Written = KeyResult | Endpoint | { id: string } | S['WebhookDelivery'];
type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;

const header = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export const create = (body: S['WebhookEndpointCreate'], h: WriteHeaders): Result<KeyResult> =>
  api().POST('/v1/webhook-endpoints', { params: { header: plain(h) }, body });

export const change = (e: Endpoint, body: S['WebhookEndpointChange'], h: WriteHeaders): Result<Endpoint> =>
  api().PATCH('/v1/webhook-endpoints/{id}', { params: { path: { id: e.id }, header: header(h) }, body });

export const rotate = (e: Endpoint, h: WriteHeaders): Result<KeyResult> =>
  api().POST('/v1/webhook-endpoints/{id}/rotate-key', { params: { path: { id: e.id }, header: header(h) } });

export const endOverlap = (e: Endpoint, h: WriteHeaders): Result<Endpoint> =>
  api().POST('/v1/webhook-endpoints/{id}/previous-key/revoke', {
    params: { path: { id: e.id }, header: header(h) },
  });

export const enable = (e: Endpoint, h: WriteHeaders): Result<Endpoint> =>
  api().POST('/v1/webhook-endpoints/{id}/enable', { params: { path: { id: e.id }, header: header(h) } });

export const remove = (e: Endpoint, h: WriteHeaders): Result<{ id: string }> =>
  api().DELETE('/v1/webhook-endpoints/{id}', { params: { path: { id: e.id }, header: header(h) } });

export const ping = (e: Endpoint, h: WriteHeaders): Result<S['WebhookDelivery']> =>
  api().POST('/v1/webhook-endpoints/{id}/ping', { params: { path: { id: e.id }, header: plain(h) } });

export const replay = (e: Endpoint, deliveryId: string, h: WriteHeaders): Result<S['WebhookDelivery']> =>
  api().POST('/v1/webhook-endpoints/{id}/deliveries/{delivery_id}/replay', {
    params: { path: { id: e.id, delivery_id: deliveryId }, header: plain(h) },
  });

/**
 * One write on an endpoint. `endpoint` is the one the screen shows: its version goes out as `If-Match`, and a 412
 * means somebody changed it first (the form offers Reload). A create has no endpoint. Reading the usage again after a
 * save keeps the plan's count on the page right.
 */
export function useEndpointWrite<B extends object, W extends Written>(opts: {
  endpoint?: Endpoint;
  /** an action that sends no If-Match (a test message, a replay, a create) */
  noMatch?: boolean;
  place?: (serverField: string) => string | null;
  send: (body: B, h: WriteHeaders) => Result<W>;
  /** a form in a sheet: a re-read after a 409 waits until the sheet closes, so its message stays */
  inSheet?: boolean;
  /** the refusal is the ten-minute second-factor step-up: the screen offers the way to verify */
  onStepUp?: (stepUp: boolean) => void;
  /** false where nothing was typed, so the step-up message does not say it is kept */
  typed?: boolean;
}) {
  return useWrite<B, W>({
    resource: ROOT,
    also: [['usage']],
    ...(opts.endpoint ? { recordId: opts.endpoint.id } : {}),
    ...(opts.endpoint && !opts.noMatch ? { etag: ifMatchOf(opts.endpoint) } : {}),
    ...(opts.noMatch ? { precondition: 'none' as const } : {}),
    ...(opts.inSheet ? { deferRefresh: true } : {}),
    place: opts.place ?? (() => null),
    send: opts.send,
    fieldWords,
    messageFor: (error) => {
      opts.onStepUp?.(error.status === 403 && error.code === 'second_factor_required');
      return refusalWords(error, opts.typed ?? true);
    },
  });
}
