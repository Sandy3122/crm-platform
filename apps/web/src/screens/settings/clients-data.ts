// The reads and writes of the service-client page (M12-25b): a client's roles, and the two actions that remove access.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { useWrite, type WriteHeaders } from '@/records/write';
import { type Client, quoted } from './clients-rules';
import { refusalWords } from './webhooks-words';

type S = components['schemas'];
export type Grant = S['ServiceClientGrant'];

export const CLIENTS = 'service-clients';
const fenced = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey, 'If-Match': h.ifMatch ?? '' });

/** GET /v1/service-clients/{id}/grants: the roles of one client. `roles.manage` or `roles.assign` is not needed to read. */
export function useGrants(id: string) {
  return useQuery({
    queryKey: [CLIENTS, id, 'grants'],
    retry: false,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/service-clients/{id}/grants', { params: { path: { id } } }))).data,
  });
}

export const endOverlap = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/previous-key/revoke', {
    params: { path: { id: c.id }, header: fenced(h) },
  });

export const disable = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/disable', { params: { path: { id: c.id }, header: fenced(h) } });

/** One write on a service client: its version goes out as `If-Match`. */
export function useClientWrite<B extends object, W>(opts: {
  client: Client;
  send: (body: B, h: WriteHeaders) => Promise<{ data?: W; error?: unknown; response: Response }>;
}) {
  return useWrite<B, W>({
    resource: CLIENTS,
    recordId: opts.client.id,
    etag: quoted(opts.client),
    place: () => null,
    send: opts.send,
    messageFor: (error) => refusalWords(error, false),
  });
}
