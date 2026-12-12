// Fixtures for the M10-05 tests (PADR-092, service-client admin and the token endpoint). Keys, assertions and the contract
// the tests assume are in service-client-keys.ts (read its header first). Synthetic data only.
//
// ---- THE ADMIN CONTRACT THESE TESTS ASSUME (the plan fixes the seven paths and their rules; the field names are the
// ---- test-writer's reading of PADR-092 Decision 9 and members.ts) ----
//   POST /v1/service-clients                          { name, purpose, owner_membership_id, public_jwk }  -> 201 detail + ETag
//   GET  /v1/service-clients                          -> 200 { data: [detail] }
//   GET  /v1/service-clients/{id}                     -> 200 detail + ETag
//   POST /v1/service-clients/{id}/rotate-key          If-Match, { public_jwk } -> 200 detail + new ETag
//   POST /v1/service-clients/{id}/previous-key/revoke -> 200 or 204 (the overlap ends at once)
//   POST /v1/service-clients/{id}/disable             -> 200 or 204
//   GET  /v1/service-clients/{id}/grants              -> 200 { data: [{ role_name, ... }] }
//   detail = { id, client_id, name, purpose, owner_membership_id, status, auth_method, public_key_thumbprint,
//              previous_key_thumbprint, previous_key_expires_at, key_rotated_at, created_at, disabled_at } and NO key
//              coordinates (thumbprints only). The ETag header is a quoted string; If-Match sends it back unchanged.
//   Step-up refusal: 403 `second_factor_required`. Permission refusal (also for a service-client caller): 403 `forbidden`.
//   Audit: action service_client.created | .key_rotated | .overlap_ended | .disabled, entity_id = the client's id.
import type { JsonWebKey } from 'node:crypto';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { grantPermissions, makeSession } from './api.ts';
import type { makeTenant } from './db.ts';
import { type Api, makeCookieSecondFactorFresh } from './second-factor.ts';
import {
  ASSERTION_TYPE,
  type AssertionOptions,
  makeAssertion,
  makeKey,
  newClientId,
  rememberClientKey,
  type TestKey,
} from './service-client-keys.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
export type Json = any;

export const MANAGE = 'service_clients.manage';
export const BASE = '/v1/service-clients';
export const TOKEN = '/v1/oauth/token';
export const NEVER = '0194c1de-0000-7000-8000-000000000000';

export interface Client {
  id: string;
  clientId: string;
  key: TestKey;
}

/**
 * A service client with a registered key, inserted directly (so a token-endpoint test fails for the token endpoint's own
 * reasons, not the admin route's). The harness remembers the key, so api.token() adds the matching thumbprint claim.
 */
export async function registerClient(
  db: Database,
  tenant: Tenant,
  o: { permissions?: string[]; key?: TestKey; name?: string; purpose?: string } = {},
): Promise<Client> {
  const id = uuidv7();
  const clientId = newClientId(tenant.tenantId);
  const key = o.key ?? makeKey('ES256');
  rememberClientKey(clientId, key);
  await db.withTenant(tenant.tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('iam.service_client')
      .values({
        id,
        client_id: clientId,
        name: o.name ?? `Test client ${id.slice(-6)}`,
        purpose: o.purpose ?? 'Synthetic integration for tests',
        owner_membership_id: tenant.adminMembershipId,
        auth_method: 'private_key_jwt',
        public_jwk: key.publicJwk,
        public_key_thumbprint: key.thumbprint,
      } as never)
      .execute();
  });
  if (o.permissions?.length)
    await grantPermissions(db, tenant.tenantId, { kind: 'service_client', id }, o.permissions);
  return { id, clientId, key };
}

/** A row from before this task: no key, no name (the migration only expands). It must never get a token. */
export async function registerLegacyClient(db: Database, tenant: Tenant): Promise<Client> {
  const id = uuidv7();
  const clientId = newClientId(tenant.tenantId);
  await db.withTenant(tenant.tenantId, async ({ db: tx }) => {
    await tx.insertInto('iam.service_client').values({ id, client_id: clientId }).execute();
  });
  return { id, clientId, key: makeKey('ES256') };
}

export const disableDirectly = (db: Database, tenant: Tenant, id: string, at: Date) =>
  db.withTenant(tenant.tenantId, ({ db: tx }) =>
    tx
      .updateTable('iam.service_client')
      .set({ status: 'disabled', disabled_at: at })
      .where('id', '=', id)
      .execute(),
  );

/** a signed-in admin of the tenant: the cookie, holding service_clients.manage plus what is asked for */
export const adminCookie = (
  db: Database,
  tenant: Tenant,
  clock: TestClock,
  perms: string[] = [MANAGE, 'locations.view'],
) => makeSession(db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), perms);

export { makeCookieSecondFactorFresh };

/** the form body of a token request */
export function tokenForm(
  client: { clientId: string; key: Pick<TestKey, 'alg' | 'privateKey'> },
  now: Date,
  o: Partial<AssertionOptions> & { fields?: Record<string, string | undefined> } = {},
): Record<string, string> {
  const { fields, ...assertionOptions } = o;
  const form: Record<string, string | undefined> = {
    grant_type: 'client_credentials',
    client_id: client.clientId,
    client_assertion_type: ASSERTION_TYPE,
    client_assertion: makeAssertion(client.key, { clientId: client.clientId, now, ...assertionOptions }),
    ...fields,
  };
  return Object.fromEntries(Object.entries(form).filter(([, v]) => v !== undefined)) as Record<
    string,
    string
  >;
}

export const postToken = (
  api: Pick<Api, 'base'>,
  form: Record<string, string>,
  o: { query?: string; headers?: Record<string, string> } = {},
) =>
  fetch(`${api.base}${TOKEN}${o.query ?? ''}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...o.headers },
    body: new URLSearchParams(form).toString(),
  });

/** the whole response as comparable data (volatile headers dropped) */
export async function whole(res: Response) {
  const volatile = new Set(['date', 'x-correlation-id']);
  return {
    status: res.status,
    headers: [...res.headers.entries()].filter(([k]) => !volatile.has(k)),
    body: await res.text(),
  };
}

/** a request with a bearer token (writes carry an Idempotency-Key, as the pipeline demands) */
export const bearerCall = (
  api: Pick<Api, 'base'>,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID(), 'if-match': '"x"' }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export const publicJwkOf = (k: TestKey): JsonWebKey => ({ ...k.publicJwk });
