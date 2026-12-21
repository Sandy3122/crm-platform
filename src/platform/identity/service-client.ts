// Service clients (M10-05, PADR-044 as refined by PADR-092): machine identities of one tenant that call the API with a
// 15-minute access token. A client registers only a PUBLIC key; it proves itself at the token endpoint with a JWT signed
// by its private key (RFC 7523), and the platform answers with a token signed by the platform key.
//
// Rules held here:
//  - Create and rotate need a fresh second factor on the calling session (PADR-071 Decision 4, PADR-091 point 5);
//    ending an overlap and disabling do not (removing access must be quick).
//  - A rotation moves the current key to previous_* for 24 hours (a platform constant). While a previous key is still
//    valid another rotation is refused (409 key_overlap_active); a stale If-Match is a separate refusal (412). The update
//    is conditional on the row version and on there being no live overlap, under the row lock, so of two rotations at the
//    same moment exactly one wins.
//  - Disable is one way. Every admin write adds one to row_version (the ETag).
//  - The token endpoint (`mintAccessToken`) answers every failure the same way (InvalidClientError): an unknown or
//    malformed client id, another tenant's client, a disabled client, a client with no key, a bad assertion. It writes
//    no audit row (it is rate-limited instead, so mint volume cannot flood the audit log).
//  - Audit rows carry ids only: never a key, a thumbprint or a token.
import { createHash, randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  checkClientKey,
  InvalidJwkError,
  type PlatformSigner,
  signAccessToken,
  verifyClientAssertion,
} from '../security/jwt.ts';
import { identityOfMembership, requireFreshSecondFactor } from './second-factor.ts';

/** PADR-092 Decision 4: how long the replaced key keeps working after a rotation (a platform constant). */
export const KEY_OVERLAP_MS = 24 * 3_600_000;
/** PADR-044: the life of an access token. */
export const ACCESS_TOKEN_SECONDS = 900;
/** the list answers at most this many clients (a tenant has a handful) */
const LIST_LIMIT = 500;

/** `sc1.<tenant uuid>.<random>`: the tenant is read from it, the same way as from the session cookie. */
const CLIENT_ID = /^sc1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{16,128})$/;

export function newClientId(tenantId: string): string {
  return `sc1.${tenantId}.${randomBytes(24).toString('base64url')}`;
}

/** The tenant a client id names, or null when it is not of the sc1 shape. */
export function tenantOfClientId(clientId: string): string | null {
  if (clientId.length > 200) return null;
  const m = CLIENT_ID.exec(clientId);
  return m?.[1] && isUuid(m[1]) ? m[1] : null;
}

/** Any refusal at the token endpoint. Deliberately carries no reason: every case answers the same. */
export class InvalidClientError extends Error {
  constructor() {
    super('invalid client');
  }
}

export interface ServiceClientView {
  id: string;
  client_id: string;
  name: string | null;
  purpose: string | null;
  owner_membership_id: string | null;
  status: 'active' | 'disabled';
  auth_method: string;
  public_key_thumbprint: string | null;
  previous_key_thumbprint: string | null;
  previous_key_expires_at: string | null;
  key_rotated_at: string | null;
  created_at: string;
  disabled_at: string | null;
  /** the ETag value (unquoted) */
  etag: string;
}

const COLUMNS = [
  'id',
  'client_id',
  'name',
  'purpose',
  'owner_membership_id',
  'status',
  'auth_method',
  'public_key_thumbprint',
  'previous_key_thumbprint',
  'previous_key_expires_at',
  'key_rotated_at',
  'created_at',
  'disabled_at',
  'row_version',
  // read for a rotation (it becomes the previous key); never part of an answer
  'public_jwk',
] as const;

interface Row {
  id: string;
  client_id: string;
  name: string | null;
  purpose: string | null;
  owner_membership_id: string | null;
  status: 'active' | 'disabled';
  auth_method: string;
  public_key_thumbprint: string | null;
  previous_key_thumbprint: string | null;
  previous_key_expires_at: Date | null;
  key_rotated_at: Date | null;
  created_at: Date;
  disabled_at: Date | null;
  row_version: number;
  public_jwk: Record<string, unknown> | null;
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** The ETag of a client: its id and row version, hashed (opaque to the caller). */
export function serviceClientEtag(id: string, rowVersion: number): string {
  return createHash('sha256')
    .update(`service_client|${id}|${rowVersion}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

/** What the admin API shows: thumbprints only, never a key's coordinates. */
function view(r: Row): ServiceClientView {
  return {
    id: r.id,
    client_id: r.client_id,
    name: r.name,
    purpose: r.purpose,
    owner_membership_id: r.owner_membership_id,
    status: r.status,
    auth_method: r.auth_method,
    public_key_thumbprint: r.public_key_thumbprint,
    previous_key_thumbprint: r.previous_key_thumbprint,
    previous_key_expires_at: iso(r.previous_key_expires_at),
    key_rotated_at: iso(r.key_rotated_at),
    created_at: new Date(r.created_at).toISOString(),
    disabled_at: iso(r.disabled_at),
    etag: serviceClientEtag(r.id, r.row_version),
  };
}

const select = (tx: TenantTx) => tx.db.selectFrom('iam.service_client').select([...COLUMNS]);

/** The Membership that asks: its session must have passed the second factor within 10 minutes. */
export interface Actor {
  membershipId: string;
  sessionId: string;
  correlationId: string;
}

/** Whether the calling Membership's session has a fresh second factor (the step-up of PADR-092; M10-22 uses it too). */
export async function freshFactor(tx: TenantTx, actor: Actor, now: Date): Promise<boolean> {
  const identityId = await identityOfMembership(tx, actor.membershipId);
  return (
    identityId !== null &&
    (await requireFreshSecondFactor(tx, { identityId, sessionId: actor.sessionId, now }))
  );
}

const auditAs = (tx: TenantTx, actor: Actor, action: string, id: string) =>
  audit(tx, {
    actorType: 'membership',
    actorId: actor.membershipId,
    action,
    entityType: 'service_client',
    entityId: id,
    correlationId: actor.correlationId,
  });

// ---------- reads ----------

export async function listServiceClients(tx: TenantTx): Promise<ServiceClientView[]> {
  const rows = (await select(tx)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(LIST_LIMIT)
    .execute()) as Row[];
  return rows.map(view);
}

/** One client of this tenant, or null (another tenant's, an unknown and a malformed id alike). */
export async function getServiceClient(tx: TenantTx, id: string): Promise<ServiceClientView | null> {
  if (!isUuid(id)) return null;
  const row = (await select(tx).where('id', '=', id).executeTakeFirst()) as Row | undefined;
  return row ? view(row) : null;
}

export interface GrantView {
  role_id: string;
  role_name: string;
  scope_type: string;
  location_id: string | null;
  expires_at: string | null;
}

/** The client's role assignments (iam.role_assignment by service_client_id), or null when there is no such client. */
export async function listServiceClientGrants(tx: TenantTx, id: string): Promise<GrantView[] | null> {
  if (!(await getServiceClient(tx, id))) return null;
  const rows = await tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.role as r', (j) =>
      j.onRef('r.id', '=', 'a.role_id').onRef('r.tenant_id', '=', 'a.tenant_id'),
    )
    .select(['a.role_id', 'r.name as role_name', 'a.scope_type', 'a.location_id', 'a.expires_at'])
    .where('a.service_client_id', '=', id)
    .orderBy('r.name')
    .orderBy('a.id')
    .execute();
  return rows.map((r) => ({
    role_id: r.role_id,
    role_name: r.role_name,
    scope_type: r.scope_type,
    location_id: r.location_id,
    expires_at: iso(r.expires_at),
  }));
}

// ---------- writes ----------

export type CreateResult =
  | { status: 'created'; client: ServiceClientView }
  | { status: 'second_factor_required' }
  | { status: 'invalid_jwk' }
  | { status: 'owner_unknown' };

export async function createServiceClient(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  input: { name: string; purpose: string; ownerMembershipId: string; publicJwk: unknown },
): Promise<CreateResult> {
  const now = clock.now();
  if (!(await freshFactor(tx, actor, now))) return { status: 'second_factor_required' };
  let key: Awaited<ReturnType<typeof checkClientKey>>;
  try {
    key = await checkClientKey(input.publicJwk);
  } catch (e) {
    if (e instanceof InvalidJwkError) return { status: 'invalid_jwk' };
    throw e;
  }
  // the owner is an active staff Membership of THIS tenant (row level security hides another tenant's)
  const owner = isUuid(input.ownerMembershipId)
    ? await tx.db
        .selectFrom('iam.membership')
        .select('id')
        .where('id', '=', input.ownerMembershipId)
        .where('kind', '=', 'staff')
        .where('status', '=', 'active')
        .where('removed_at', 'is', null)
        .executeTakeFirst()
    : undefined;
  if (!owner) return { status: 'owner_unknown' };
  const id = uuidv7();
  await tx.db
    .insertInto('iam.service_client')
    .values({
      id,
      client_id: newClientId(tx.tenantId),
      name: input.name,
      purpose: input.purpose,
      owner_membership_id: owner.id,
      public_jwk: JSON.stringify(key.jwk),
      public_key_thumbprint: key.thumbprint,
    })
    .execute();
  await auditAs(tx, actor, 'service_client.created', id);
  const created = (await select(tx).where('id', '=', id).executeTakeFirstOrThrow()) as Row;
  return { status: 'created', client: view(created) };
}

export type WriteResult =
  | { status: 'ok'; client: ServiceClientView }
  | { status: 'not_found' }
  | { status: 'stale'; etag: string }
  | { status: 'second_factor_required' }
  | { status: 'invalid_jwk' }
  | { status: 'same_key' }
  | { status: 'disabled' }
  | { status: 'overlap_active' };

/** Locks the client row (a second writer waits here, then sees the first one's change) and compares the ETag. */
async function lockForWrite(
  tx: TenantTx,
  id: string,
  ifMatch: string,
): Promise<{ row: Row } | { status: 'not_found' } | { status: 'stale'; etag: string }> {
  if (!isUuid(id)) return { status: 'not_found' };
  const row = (await select(tx).where('id', '=', id).forUpdate().executeTakeFirst()) as Row | undefined;
  if (!row) return { status: 'not_found' };
  const etag = serviceClientEtag(row.id, row.row_version);
  if (etag !== ifMatch) return { status: 'stale', etag };
  return { row };
}

const liveOverlap = (r: Row, now: Date) =>
  r.previous_key_thumbprint !== null &&
  r.previous_key_expires_at !== null &&
  new Date(r.previous_key_expires_at).getTime() > now.getTime();

export async function rotateServiceClientKey(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  input: { id: string; ifMatch: string; publicJwk: unknown },
): Promise<WriteResult> {
  const now = clock.now();
  if (!(await freshFactor(tx, actor, now))) return { status: 'second_factor_required' };
  let key: Awaited<ReturnType<typeof checkClientKey>>;
  try {
    key = await checkClientKey(input.publicJwk);
  } catch (e) {
    if (e instanceof InvalidJwkError) return { status: 'invalid_jwk' };
    throw e;
  }
  const locked = await lockForWrite(tx, input.id, input.ifMatch);
  if (!('row' in locked)) return locked;
  const cur = locked.row;
  // one way: a rotation never brings a disabled client back
  if (cur.status !== 'active') return { status: 'disabled' };
  if (liveOverlap(cur, now)) return { status: 'overlap_active' };
  if (cur.public_key_thumbprint === key.thumbprint) return { status: 'same_key' };
  const expiresAt = new Date(now.getTime() + KEY_OVERLAP_MS);
  // conditional: the version read under the lock and no live overlap (belt and braces with the lock above). A client
  // with no key yet (a row from before M10-05) simply gets its first key, with no previous one.
  const hasCurrent = cur.public_key_thumbprint !== null && cur.public_jwk !== null;
  const done = await tx.db
    .updateTable('iam.service_client')
    .set((eb) => ({
      previous_public_jwk: hasCurrent ? JSON.stringify(cur.public_jwk) : null,
      previous_key_thumbprint: hasCurrent ? cur.public_key_thumbprint : null,
      previous_key_expires_at: hasCurrent ? expiresAt : null,
      public_jwk: JSON.stringify(key.jwk),
      public_key_thumbprint: key.thumbprint,
      key_rotated_at: now,
      row_version: eb('row_version', '+', 1),
    }))
    .where('id', '=', cur.id)
    .where('row_version', '=', cur.row_version)
    .where('status', '=', 'active')
    .where((eb) =>
      eb.or([eb('previous_key_thumbprint', 'is', null), eb('previous_key_expires_at', '<=', now)]),
    )
    .executeTakeFirst();
  if (done.numUpdatedRows !== 1n)
    return { status: 'stale', etag: serviceClientEtag(cur.id, cur.row_version) };
  await auditAs(tx, actor, 'service_client.key_rotated', cur.id);
  return {
    status: 'ok',
    client: view((await select(tx).where('id', '=', cur.id).executeTakeFirstOrThrow()) as Row),
  };
}

/**
 * Ends a key overlap at once (the path for a compromised old key). No second factor. When there is no overlap left
 * the answer is the unchanged client (nothing to end: no write, no audit row).
 */
export async function endKeyOverlap(
  tx: TenantTx,
  actor: Actor,
  input: { id: string; ifMatch: string },
): Promise<WriteResult> {
  const locked = await lockForWrite(tx, input.id, input.ifMatch);
  if (!('row' in locked)) return locked;
  const cur = locked.row;
  if (cur.previous_key_thumbprint === null) return { status: 'ok', client: view(cur) };
  await tx.db
    .updateTable('iam.service_client')
    .set((eb) => ({
      previous_public_jwk: null,
      previous_key_thumbprint: null,
      previous_key_expires_at: null,
      row_version: eb('row_version', '+', 1),
    }))
    .where('id', '=', cur.id)
    .execute();
  await auditAs(tx, actor, 'service_client.overlap_ended', cur.id);
  return {
    status: 'ok',
    client: view((await select(tx).where('id', '=', cur.id).executeTakeFirstOrThrow()) as Row),
  };
}

/** Disables a client, one way, effective at its tokens' next request. No second factor. Disabled already: unchanged. */
export async function disableServiceClient(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  input: { id: string; ifMatch: string },
): Promise<WriteResult> {
  const locked = await lockForWrite(tx, input.id, input.ifMatch);
  if (!('row' in locked)) return locked;
  const cur = locked.row;
  if (cur.status === 'disabled') return { status: 'ok', client: view(cur) };
  await tx.db
    .updateTable('iam.service_client')
    .set((eb) => ({ status: 'disabled', disabled_at: clock.now(), row_version: eb('row_version', '+', 1) }))
    .where('id', '=', cur.id)
    .execute();
  await auditAs(tx, actor, 'service_client.disabled', cur.id);
  return {
    status: 'ok',
    client: view((await select(tx).where('id', '=', cur.id).executeTakeFirstOrThrow()) as Row),
  };
}

// ---------- the token endpoint ----------

/**
 * The client-credentials grant with a signed assertion (RFC 6749 section 4.4, RFC 7523 section 2.2; PADR-092). The
 * tenant comes from the client id; the client is read under that tenant's row level security, so another tenant's client
 * is simply not found. The assertion is checked against the current key, or the previous key while its overlap lasts.
 * Every failure throws InvalidClientError, the same for every reason. Known residual: an unknown client skips the
 * signature check, so its answer can be faster (accepted in the plan, low priority).
 */
export async function mintAccessToken(
  db: Database,
  deps: { clock: Clock; signer: PlatformSigner; endpointUrl: string },
  input: { clientId: string; assertion: string },
): Promise<{ accessToken: string; expiresIn: number }> {
  const tenantId = tenantOfClientId(input.clientId);
  if (!tenantId) throw new InvalidClientError();
  const client = await db.withTenant(tenantId, async (tx) => {
    const tenant = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
    if (tenant?.state !== 'active') return undefined;
    return tx.db
      .selectFrom('iam.service_client')
      .select([
        'public_jwk',
        'public_key_thumbprint',
        'previous_public_jwk',
        'previous_key_thumbprint',
        'previous_key_expires_at',
      ])
      .where('client_id', '=', input.clientId)
      .where('status', '=', 'active')
      .executeTakeFirst();
  });
  if (!client?.public_jwk || !client.public_key_thumbprint) throw new InvalidClientError();

  const now = deps.clock.now();
  const expect = { clientId: input.clientId, audience: deps.endpointUrl };
  const candidates: { jwk: Record<string, unknown>; thumbprint: string }[] = [
    { jwk: client.public_jwk, thumbprint: client.public_key_thumbprint },
  ];
  if (
    client.previous_public_jwk &&
    client.previous_key_thumbprint &&
    client.previous_key_expires_at &&
    now.getTime() < new Date(client.previous_key_expires_at).getTime()
  )
    candidates.push({ jwk: client.previous_public_jwk, thumbprint: client.previous_key_thumbprint });

  let used: string | undefined;
  for (const c of candidates) {
    try {
      await verifyClientAssertion(input.assertion, c.jwk, deps.clock, expect);
      used = c.thumbprint;
      break;
    } catch {
      // try the next key; a failure of every key is the one answer below
    }
  }
  if (!used) throw new InvalidClientError();
  const accessToken = await signAccessToken(
    { tenantId, clientId: input.clientId, keyThumbprint: used },
    deps.signer,
    deps.clock,
    ACCESS_TOKEN_SECONDS,
  );
  return { accessToken, expiresIn: ACCESS_TOKEN_SECONDS };
}
