// The reads and writes of the service-client page (M12-25b, M12-25c). Registering is two calls: the client with its public key
// (POST /v1/service-clients), then its role (PUT /v1/service-clients/{id}/grants). If the second one fails the client exists
// and can do nothing; the screen shows that and the same call is made again. A new key and the two actions that remove access
// send the client's version as If-Match. Changing the roles replaces the complete set.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { t } from '@/records/t';
import { useWrite, type WriteHeaders } from '@/records/write';
import { type Client, type ClientAssignment, type Grant, quoted } from './clients-rules';
import { refusalWords } from './webhooks-words';

type S = components['schemas'];

export type { Grant };

export const CLIENTS = 'service-clients';
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });
const fenced = (h: WriteHeaders) => ({ ...plain(h), 'If-Match': h.ifMatch ?? '' });

/** GET /v1/service-clients/{id}/grants: the roles of one client. `roles.manage` or `roles.assign` is not needed to read. */
export const readGrants = async (id: string): Promise<Grant[]> =>
  (await unwrap(await api().GET('/v1/service-clients/{id}/grants', { params: { path: { id } } }))).data;

/**
 * The roles of one client. `fresh`: a sheet that changes them reads them again when it opens (not from the cache) and says
 * so with `isFetchedAfterMount`, because the change replaces the complete set and has no version to check.
 */
export function useGrants(id: string, fresh = false) {
  return useQuery({
    queryKey: [CLIENTS, id, 'grants'],
    retry: false,
    ...(fresh ? { staleTime: 0, refetchOnMount: 'always' as const } : {}),
    queryFn: () => readGrants(id),
  });
}

export const register = (body: S['ServiceClientCreate'], h: WriteHeaders) =>
  api().POST('/v1/service-clients', { params: { header: plain(h) }, body });

/** The complete set of a client's roles: what is not in it is taken away. */
export const replaceRoles = (id: string, role_assignments: ClientAssignment[], h: WriteHeaders) =>
  api().PUT('/v1/service-clients/{id}/grants', {
    params: { path: { id }, header: plain(h) },
    body: { role_assignments },
  });

export const newKey = (c: Client, body: S['ServiceClientKey'], h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/rotate-key', {
    params: { path: { id: c.id }, header: fenced(h) },
    body,
  });

export const endOverlap = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/previous-key/revoke', {
    params: { path: { id: c.id }, header: fenced(h) },
  });

export const disable = (c: Client, h: WriteHeaders) =>
  api().POST('/v1/service-clients/{id}/disable', { params: { path: { id: c.id }, header: fenced(h) } });

/** The screen's own words for a code, whether it comes alone or as a field error (the shared words would say "person"). */
function codeWords(code: string): string | null {
  switch (code) {
    case 'invalid_jwk':
      return t(
        'settings.clients.refusal.key',
        'This is not a usable public key. Paste the public key of the partner’s key pair, in JSON form.',
      );
    case 'same_key':
      return t(
        'settings.clients.refusal.sameKey',
        'This is the key the client already uses. Paste the partner’s new key.',
      );
    case 'admin_role':
      return t('settings.clients.refusal.admin', 'This role is for staff. A service client cannot hold it.');
    case 'client_disabled':
      return t(
        'settings.clients.refusal.disabled',
        'This client is disabled. A disabled client can only lose roles.',
      );
    default:
      return null;
  }
}

/** The words for what these routes refuse, in this screen's own terms. Null: the shared words. */
function refusal(error: ApiError, typed: boolean, roles: boolean): string | null {
  const own = [error.code, ...error.fieldErrors.map((f) => f.code)]
    .map((c) => (c ? codeWords(c) : null))
    .find(Boolean);
  if (own) return own;
  // a refusal for rights only fits a change of roles: elsewhere a 403 means the caller lacks the right to manage clients
  if (roles && error.status === 403 && error.code === 'forbidden')
    return t(
      'settings.clients.refusal.forbidden',
      'You cannot give rights that you do not hold yourself, nor take away rights that you do not hold. Ask an administrator who holds them.',
    );
  return refusalWords(error, typed);
}

/**
 * One write on a service client. `client` is the one on screen: its version goes out as `If-Match`, and an action on it reads
 * it again by itself. Without it (registering, changing roles) the sheet waits until it closes to read again.
 */
export function useClientWrite<B extends object, W>(opts: {
  client?: Client;
  send: (body: B, h: WriteHeaders) => Promise<{ data?: W; error?: unknown; response: Response }>;
  onStepUp?: (stepUp: boolean) => void;
  typed?: boolean;
  /** this write changes roles: a refusal for rights is then about the rights being given or taken away */
  roles?: boolean;
}) {
  return useWrite<B, W>({
    resource: CLIENTS,
    ...(opts.client
      ? { recordId: opts.client.id, etag: quoted(opts.client) }
      : { precondition: 'none' as const, deferRefresh: true }),
    place: (field) => (field === 'public_jwk' || field === 'name' || field === 'purpose' ? field : null),
    send: opts.send,
    fieldWords: (_field, code) => codeWords(code),
    messageFor: (error) => {
      opts.onStepUp?.(error.status === 403 && error.code === 'second_factor_required');
      return refusal(error, opts.typed ?? true, opts.roles ?? false);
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
