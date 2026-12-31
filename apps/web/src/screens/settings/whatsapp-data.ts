// What the WhatsApp settings read and write (M4-10). Every read is a TanStack Query under a key that starts with
// `whatsapp` and holds ids only: never a number, a name or a key. The cache is in memory and clearClientState()
// empties it with the rest (api/clear.ts), so nothing new needs registering. The admin writes (connect, pause, resume,
// rotate, remove) answer 202 with a request that is polled by id until it is done or failed.
//
// The credential is write-only: it lives in the connect form's React state and in the one request body (see
// whatsapp-forms.tsx). No result here carries it and no key holds it.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';

type S = components['schemas'];
export type Connection = S['WhatsAppConnection'];
export type ConnectionDetail = S['WhatsAppConnectionDetail'];
export type ConnectionRequest = S['WhatsAppConnectionRequest'];
export type Template = S['WhatsAppTemplate'];
export type ChecklistEntry = S['WhatsAppChecklistEntry'];
export type ContactTime = S['WhatsAppContactTime'];
export type ContactTimePreference = S['ContactTimePreference'];

export const ROOT = 'whatsapp';
/** a request is read again this often (ms) while it is pending, and this many times at most before the page says it is slow */
export const POLL_MS = 1500;
export const POLL_CAP = 40;

/** `quiet`: the overview card reads it without retrying, because a failed read only means "state not available" there. */
export function useConnections(opts: { quiet?: boolean } = {}) {
  return useQuery({
    queryKey: [ROOT, 'connections'],
    ...(opts.quiet ? { retry: false } : {}),
    queryFn: async () => (await unwrap(await api().GET('/v1/integrations/whatsapp/connections'))).data,
  });
}

export function useConnection(id: string | null) {
  return useQuery({
    queryKey: [ROOT, 'connection', id ?? ''],
    enabled: id !== null,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/integrations/whatsapp/connections/{id}', { params: { path: { id: id ?? '' } } }),
      ),
  });
}

export function useTemplates(id: string | null) {
  return useQuery({
    queryKey: [ROOT, 'templates', id ?? ''],
    enabled: id !== null,
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/integrations/whatsapp/connections/{id}/templates', {
            params: { path: { id: id ?? '' } },
          }),
        )
      ).data,
  });
}

export function useLocationLinks() {
  return useQuery({
    queryKey: [ROOT, 'locations'],
    queryFn: async () => (await unwrap(await api().GET('/v1/integrations/whatsapp/locations'))).data,
  });
}

export function useContactTime() {
  return useQuery({
    queryKey: [ROOT, 'contact-time'],
    queryFn: async () => unwrap(await api().GET('/v1/integrations/whatsapp/contact-time')),
  });
}

/** The newest requests, read once when the page opens so a connect started before a reload is found again. */
export function useRecentRequests() {
  return useQuery({
    queryKey: [ROOT, 'requests'],
    queryFn: async () =>
      (
        await unwrap(
          await api().GET('/v1/integrations/whatsapp/requests', { params: { query: { limit: 10 } } }),
        )
      ).data,
  });
}

/**
 * One request, read again while it is pending: GET /requests/{id} every POLL_MS, at most POLL_CAP times (`round` starts
 * the count again after "Check again"). It stops by itself when the request is done or failed, and when the page goes.
 */
export function useRequest(id: string, round: number) {
  const queryKey = [ROOT, 'request', id, round];
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: async () =>
      unwrap(await api().GET('/v1/integrations/whatsapp/requests/{id}', { params: { path: { id } } })),
    refetchIntervalInBackground: false,
    refetchInterval: (q) => {
      if (q.state.data && q.state.data.status !== 'pending') return false;
      return q.state.dataUpdateCount + q.state.errorUpdateCount >= POLL_CAP ? false : POLL_MS;
    },
  });
  const state = queryClient.getQueryState(queryKey);
  const polls = (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0);
  return {
    request: query.data,
    polls,
    capped: polls >= POLL_CAP && query.data?.status !== 'done' && query.data?.status !== 'failed',
  };
}

/* ---- writes ---- */

/** The words of a refusal the shared ones do not cover (null: the shared words, for 403, 429 and the rest). */
export function refusalWords(error: ApiError): string | null {
  if (error.code === 'whatsapp_no_webhook') {
    return t(
      'whatsapp.error.noWebhook',
      'This number has no webhook registered yet, so there is nothing to register again.',
    );
  }
  if (error.code === 'whatsapp_not_awaiting_category') {
    return t(
      'whatsapp.error.notAwaiting',
      'This template is not waiting for a category any more. The page now shows the latest state.',
    );
  }
  if (error.status === 503) {
    return t(
      'whatsapp.error.noSecretStore',
      'Could not save this. Secret storage or the public address may not be set up yet, or the service is busy. Try again; if it keeps happening, ask your administrator.',
    );
  }
  if (error.status === 404) {
    return t(
      'whatsapp.error.gone',
      'This connection or Location could not be found. It may have been removed. The page now shows the latest state.',
    );
  }
  if (error.status === 409 || error.status === 422) {
    return t(
      'whatsapp.error.conflict',
      'This changed while you were working, or it cannot be done in its current state. The page now shows the latest state; check it and try again.',
    );
  }
  return null;
}

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

/**
 * Two refusals that arrive as a field error of a code the shared words do not know are lifted to a code of this
 * screen's own, worded by `refusalWords` above (the same idea as the Unite page). Nothing else is read from the body.
 */
const LIFT: Record<string, string> = {
  no_webhook: 'whatsapp_no_webhook',
  not_awaiting_category: 'whatsapp_not_awaiting_category',
};
function lift(body: unknown): unknown {
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return body;
  for (const e of errors) {
    const code = typeof e?.code === 'string' ? LIFT[e.code] : undefined;
    if (code) return { ...(body as object), code, errors: [] };
  }
  return body;
}

/** One write of these settings: no If-Match (the contract has none here), one Idempotency-Key per submit. */
export function useWhatsAppWrite<B extends object, W>(
  call: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>,
  place: (field: string) => string | null = () => null,
  also?: readonly (readonly unknown[])[],
) {
  return useWrite<B, W>({
    resource: ROOT,
    precondition: 'none',
    ...(also ? { also } : {}),
    place,
    messageFor: refusalWords,
    send: async (body, headers) => {
      const result = await call(body, headers);
      return result.response.ok ? result : { ...result, error: lift(result.error) };
    },
  });
}

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
type ConnectBody = S['WhatsAppConnectRequest'];

export const connectNumber = (body: ConnectBody, h: WriteHeaders) =>
  api().POST('/v1/integrations/whatsapp/connections', { params: { header: key(h) }, body });

/** M15-S8: the Gallabox region of a connection; answers 200 with the connection (no request to poll). */
export const setConnectionRegion = (id: string) => (body: S['WhatsAppConnectionPatch'], h: WriteHeaders) =>
  api().PATCH('/v1/integrations/whatsapp/connections/{id}', {
    params: { path: { id }, header: key(h) },
    body,
  });

type Action = 'pause' | 'resume' | 'rotate-token' | 'remove';
export const connectionAction = (id: string, action: Action) => (_: Record<string, never>, h: WriteHeaders) =>
  api().POST(`/v1/integrations/whatsapp/connections/{id}/${action}`, {
    params: { path: { id }, header: key(h) },
  });

export const setChecklistItem =
  (id: string, item: string) => (body: { confirmed: boolean }, h: WriteHeaders) =>
    api().PUT('/v1/integrations/whatsapp/connections/{id}/checklist/{item}', {
      params: { path: { id, item }, header: key(h) },
      body,
    });

export const setTemplateCategory =
  (id: string) => (body: { platform_category: 'transactional' | 'marketing' }, h: WriteHeaders) =>
    api().POST('/v1/integrations/whatsapp/templates/{id}/platform-category', {
      params: { path: { id }, header: key(h) },
      body,
    });

/** One Location's sending number: a connection id sets it, null unsets it. */
export const setLocationConnection =
  (locationId: string) => (body: { connection_id: string | null }, h: WriteHeaders) =>
    body.connection_id === null
      ? api().DELETE('/v1/integrations/whatsapp/locations/{locationId}', {
          params: { path: { locationId }, header: key(h) },
        })
      : api().PUT('/v1/integrations/whatsapp/locations/{locationId}', {
          params: { path: { locationId }, header: key(h) },
          body: { connection_id: body.connection_id },
        });

export const setContactTimeDefault = (
  body: { preference: S['WhatsAppContactTimeDefaultSet']['preference'] },
  h: WriteHeaders,
) => api().PUT('/v1/integrations/whatsapp/contact-time/default', { params: { header: key(h) }, body });

export const setContactTimeWindows =
  (locationId: string) => (body: S['WhatsAppContactTimeWindowsSet'], h: WriteHeaders) =>
    api().PUT('/v1/integrations/whatsapp/contact-time/locations/{locationId}', {
      params: { path: { locationId }, header: key(h) },
      body,
    });

/** A Contact's own preference. Key under `contacts` and the Contact's id only. */
export function useContactPreference(contactId: string) {
  return useQuery({
    queryKey: ['contacts', contactId, 'contact-time'],
    retry: false,
    queryFn: async () =>
      unwrap(await api().GET('/v1/contacts/{id}/contact-time', { params: { path: { id: contactId } } })),
  });
}

export const setContactPreference =
  (contactId: string) =>
  (body: { preference: Exclude<ContactTimePreference['preference'], undefined> }, h: WriteHeaders) =>
    api().PUT('/v1/contacts/{id}/contact-time', {
      params: { path: { id: contactId }, header: key(h) },
      body,
    });
