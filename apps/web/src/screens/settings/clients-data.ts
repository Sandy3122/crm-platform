// The reads and writes of registering a service client (M12-25b). Registering is two calls: the client with its public key
// (POST /v1/service-clients), then its role (PUT /v1/service-clients/{id}/grants). If the second one fails the client exists
// and can do nothing; the screen shows that and the same call is made again.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { type Client, quoted } from './clients-rules';
import { refusalWords } from './webhooks-words';

type S = components['schemas'];
export type Grant = S['ServiceClientGrant'];
export type Place =
  | { role_id: string; scope_type: 'tenant' }
  | { role_id: string; scope_type: 'location'; location_id: string };

export const CLIENTS = 'service-clients';
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const fenced = (h: WriteHeaders) => ({ ...plain(h), 'If-Match': h.ifMatch ?? '' });

/** GET /v1/service-clients/{id}/grants: the roles of one client. `roles.manage` or `roles.assign` is not needed to read. */
export function useGrants(id: string) {
  return useQuery({
    queryKey: [CLIENTS, id, 'grants'],
    retry: false,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/service-clients/{id}/grants', { params: { path: { id } } }))).data,
  });
}

export const register = (body: S['ServiceClientCreate'], h: WriteHeaders) =>
  api().POST('/v1/service-clients', { params: { header: plain(h) }, body });

export const giveRole = (id: string, place: Place, h: WriteHeaders) =>
  api().PUT('/v1/service-clients/{id}/grants', {
    params: { path: { id }, header: plain(h) },
    body: { role_assignments: [place] },
  });

export const endOverlap = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/previous-key/revoke', {
    params: { path: { id: c.id }, header: fenced(h) },
  });

export const disable = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/disable', { params: { path: { id: c.id }, header: fenced(h) } });

/** The words for what these routes refuse, in this screen's own terms. Null: the shared words. */
function refusal(error: ApiError, typed: boolean): string | null {
  if (error.code === 'invalid_jwk' || error.fieldErrors.some((f) => f.code === 'invalid_jwk'))
    return t(
      'settings.clients.refusal.key',
      'This is not a usable public key. Paste the public key of the partner’s key pair, in JSON form.',
    );
  if (error.code === 'admin_role' || error.fieldErrors.some((f) => f.code === 'admin_role'))
    return t('settings.clients.refusal.admin', 'This role is for staff. A service client cannot hold it.');
  if (error.status === 403 && error.code === 'forbidden')
    return t(
      'settings.clients.refusal.forbidden',
      'You cannot give rights that you do not hold yourself, so this role cannot be given by you.',
    );
  return refusalWords(error, typed);
}

/** One write on a service client. `client` is the one on screen: its version goes out as `If-Match` on the two actions. */
export function useClientWrite<B extends object, W>(opts: {
  client?: Client;
  send: (body: B, h: WriteHeaders) => Promise<{ data?: W; error?: unknown; response: Response }>;
  onStepUp?: (stepUp: boolean) => void;
  typed?: boolean;
}) {
  return useWrite<B, W>({
    resource: CLIENTS,
    // an action on a client (a dialog) reads again by itself; the sheet that makes one waits until it closes
    ...(opts.client
      ? { recordId: opts.client.id, etag: quoted(opts.client) }
      : { precondition: 'none' as const, deferRefresh: true }),
    place: (field) => (field === 'public_jwk' || field === 'name' || field === 'purpose' ? field : null),
    send: opts.send,
    messageFor: (error) => {
      opts.onStepUp?.(error.status === 403 && error.code === 'second_factor_required');
      return refusal(error, opts.typed ?? true);
    },
  });
}

/** The caller's own Membership: the owner of a client registered here (an id only; `GET /v1/members` needs another right). */
export function useOwner() {
  return useQuery({
    queryKey: [CLIENTS, 'owner'],
    staleTime: 5 * 60_000,
    queryFn: async () => (await unwrap(await api().GET('/v1/auth/session'))).membership_id ?? null,
  });
}
