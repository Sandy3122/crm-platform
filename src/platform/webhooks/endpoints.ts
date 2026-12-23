// The webhook endpoints of a tenant and their signing keys in the database (PADR-043, 050, 099; M12-12b). Everything here
// runs inside the caller's tenant transaction; nothing here calls DNS or the secret store.
//
//  * An endpoint belongs to one service client for good. Staff with `webhooks.manage` see every endpoint; a service client
//    with it sees its own, and any other one answers like an unknown id.
//  * Every secret is named by a row of platform.webhook_key: `reserveKey` commits the row before the secret is stored, and
//    `sweep.ts` deletes it after the secret is removed. `retire_at` says when that is due; null is the current key.
//  * A deleted endpoint keeps its row, without the address, until its deliveries are purged (M12-14).
//  * A disabled client cannot come back (PADR-092), so its keys go at once and its endpoints can only be deleted; until then
//    they are shown, without a key, and count.
//  * Audit rows hold ids, codes and the host name: never the path or the query of an address, a key or a secret reference.
import { createHash } from 'node:crypto';
import { type AuditInput, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx, type Updateable } from '../db/index.ts';
import type { WebhookEndpointTable } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { checkCap, enforce } from '../limits/index.ts';
import { limitsIn } from '../limits/resolver.ts';
import type { SecretRef } from '../secrets/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import { auditedHost } from './address.ts';
import { wakeSenders } from './fan-out.ts';
import { WEBHOOK_KEY_OVERLAP_MS, type WebhookScheme } from './keys.ts';
import type { WebhookSubscription } from './subscriptions.ts';
import { WEBHOOK_KEY_SWEEP_KIND } from './sweep.ts';
import { nextTurnAt, startAgain } from './turn.ts';

/** How long a key that was made may wait for its endpoint to be saved. */
export const WEBHOOK_KEY_RESERVED_MS = 3_600_000;
/** A reservation this close to its end is not bound any more, so a slow write and the sweep never meet. */
export const WEBHOOK_KEY_BIND_MARGIN_MS = 600_000;

export interface WebhookActor {
  kind: 'membership' | 'service_client';
  id: string;
  correlationId: string;
}

export interface WebhookKeyView {
  id: string;
  public_key: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface WebhookEndpointView {
  id: string;
  name: string;
  service_client_id: string;
  service_client_status: 'active' | 'disabled';
  url: string;
  signature_scheme: WebhookScheme;
  subscriptions: WebhookSubscription[];
  state: 'healthy' | 'failing' | 'paused' | 'disabled';
  keys: WebhookKeyView[];
  created_at: string;
  updated_at: string;
  etag: string;
}

export interface WebhookDeps {
  clock: Clock;
  registry: WorkRegistry;
}

const iso = (d: Date | string) => new Date(d).toISOString();

const etagOf = (id: string, rowVersion: number): string =>
  createHash('sha256')
    .update(`webhook_endpoint|${id}|${rowVersion}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');

/** The rows this caller may see: every live endpoint, or a client's own. */
const live = (tx: TenantTx, actor: Pick<WebhookActor, 'kind' | 'id'>) =>
  tx.db
    .selectFrom('platform.webhook_endpoint as e')
    .where('e.deleted_at', 'is', null)
    .$if(actor.kind === 'service_client', (q) => q.where('e.service_client_id', '=', actor.id));

async function views(
  tx: TenantTx,
  actor: Pick<WebhookActor, 'kind' | 'id'>,
  now: Date,
  id?: string,
): Promise<WebhookEndpointView[]> {
  const rows = await live(tx, actor)
    .innerJoin('iam.service_client as c', (j) =>
      j.onRef('c.id', '=', 'e.service_client_id').onRef('c.tenant_id', '=', 'e.tenant_id'),
    )
    .select([
      'e.id',
      'e.name',
      'e.service_client_id',
      'c.status as client_status',
      'e.url',
      'e.signature_scheme',
      'e.state',
      'e.created_at',
      'e.updated_at',
      'e.row_version',
    ])
    .$if(id !== undefined, (q) => q.where('e.id', '=', id as string))
    .orderBy('e.created_at', 'desc')
    .orderBy('e.id', 'desc')
    .execute();
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const keys = await tx.db
    .selectFrom('platform.webhook_key')
    .select(['id', 'endpoint_id', 'public_key', 'created_at', 'retire_at'])
    .where('endpoint_id', 'in', ids)
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .orderBy(sql`retire_at desc nulls first`)
    .execute();
  const wanted = await tx.db
    .selectFrom('platform.webhook_subscription')
    .select(['endpoint_id', 'resource_type', 'change_type'])
    .where('endpoint_id', 'in', ids)
    .orderBy('resource_type')
    .orderBy('change_type')
    .execute();
  return rows.map((r) => {
    const subscriptions = new Map<string, string[]>();
    for (const w of wanted)
      if (w.endpoint_id === r.id)
        subscriptions.set(w.resource_type, [...(subscriptions.get(w.resource_type) ?? []), w.change_type]);
    return {
      id: r.id,
      name: r.name,
      service_client_id: r.service_client_id,
      service_client_status: r.client_status,
      url: r.url as string, // never null on a live row (CHECK)
      signature_scheme: r.signature_scheme,
      subscriptions: [...subscriptions].map(([resource_type, change_types]) => ({
        resource_type,
        change_types,
      })),
      state: r.state,
      keys: keys
        .filter((k) => k.endpoint_id === r.id)
        .map((k) => ({
          id: k.id,
          public_key: k.public_key,
          created_at: iso(k.created_at),
          expires_at: k.retire_at === null ? null : iso(k.retire_at),
        })),
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
      etag: etagOf(r.id, r.row_version),
    };
  });
}

/** Newest first; as many as there are (the plan's cap bounds them). */
export const listWebhookEndpoints = (
  tx: TenantTx,
  actor: Pick<WebhookActor, 'kind' | 'id'>,
  now: Date,
): Promise<WebhookEndpointView[]> => views(tx, actor, now);

/** Null for an unknown, malformed, deleted or another tenant's id, and for another client's endpoint. */
export async function getWebhookEndpoint(
  tx: TenantTx,
  actor: Pick<WebhookActor, 'kind' | 'id'>,
  id: string,
  now: Date,
): Promise<WebhookEndpointView | null> {
  return isUuid(id) ? ((await views(tx, actor, now, id))[0] ?? null) : null;
}

export const auditAs = (
  tx: TenantTx,
  actor: WebhookActor,
  action: string,
  id: string,
  data: AuditInput['data'],
) =>
  audit(tx, {
    actorType: actor.kind,
    actorId: actor.id,
    action: `webhook_endpoint.${action}`,
    entityType: 'webhook_endpoint',
    entityId: id,
    correlationId: actor.correlationId,
    ...(data ? { data } : {}),
  });

const asCodes = (s: readonly WebhookSubscription[]) =>
  s.flatMap((x) => x.change_types.map((c) => `${x.resource_type}:${c}`));

// ---------- keys ----------

/**
 * The first step of making a key: a row that names where its secret WILL be. Commit it, then store the secret. Not bound to
 * an endpoint within the hour: the sweep removes both.
 */
export async function reserveKey(
  tx: TenantTx,
  deps: WebhookDeps,
  key: { scheme: WebhookScheme; ref: SecretRef; publicKey: string | null },
  correlationId: string,
): Promise<string> {
  const now = deps.clock.now();
  const id = uuidv7();
  const retireAt = new Date(now.getTime() + WEBHOOK_KEY_RESERVED_MS);
  await tx.db
    .insertInto('platform.webhook_key')
    .values({
      id,
      endpoint_id: null,
      signature_scheme: key.scheme,
      secret_ref: key.ref,
      public_key: key.publicKey,
      created_at: now,
      retire_at: retireAt,
    })
    .execute();
  await sweepAt(tx, deps, retireAt, correlationId);
  return id;
}

/**
 * After the secret was stored, or may have been: does its reservation still stand? The sweep or the deletion of the tenant can
 * have removed the row while the store was slow, and then nothing names the secret any more: the caller removes it. The shared
 * lifecycle lock is the one the freeze and the deletion take alone, so the answer holds until this transaction ends.
 */
export async function reservationStands(tx: TenantTx, keyId: string): Promise<boolean> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const row = await tx.db
    .selectFrom('platform.webhook_key')
    .select('id')
    .where('id', '=', keyId)
    .executeTakeFirst();
  return row !== undefined;
}

const sweepAt = (tx: TenantTx, deps: WebhookDeps, at: Date, correlationId: string) =>
  enqueue(tx, deps.registry, deps.clock, { kind: WEBHOOK_KEY_SWEEP_KIND, correlationId, notBefore: at });

/** The reserved key becomes the endpoint's current one. One within ten minutes of its end is not taken. */
async function bindKey(tx: TenantTx, keyId: string, endpointId: string, scheme: WebhookScheme, now: Date) {
  const r = await tx.db
    .updateTable('platform.webhook_key')
    .set({ endpoint_id: endpointId, retire_at: null })
    .where('id', '=', keyId)
    .where('endpoint_id', 'is', null)
    .where('signature_scheme', '=', scheme)
    .where('retire_at', '>=', new Date(now.getTime() + WEBHOOK_KEY_BIND_MARGIN_MS))
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new Error('webhook key: the reservation is gone');
}

// ---------- create ----------

export interface NewEndpoint {
  name: string;
  serviceClientId: string;
  scheme: WebhookScheme;
  subscriptions: WebhookSubscription[];
}

export type CreateCheck = 'ok' | 'not_found' | 'client_disabled';

/**
 * May this endpoint be made? The client is the tenant's (and the caller itself when the caller is a client) and active. Then
 * the plan's cap, under one lock per tenant held to the commit: of two requests at once the second counts the first.
 */
export async function checkNewEndpoint(
  tx: TenantTx,
  actor: WebhookActor,
  serviceClientId: string,
): Promise<CreateCheck> {
  if (!isUuid(serviceClientId)) return 'not_found';
  if (actor.kind === 'service_client' && serviceClientId !== actor.id) return 'not_found';
  await sql`select pg_advisory_xact_lock(hashtextextended('webhook-endpoints:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
  // FOR SHARE: it cannot be disabled between this check and the commit
  const client = await tx.db
    .selectFrom('iam.service_client')
    .select('status')
    .where('id', '=', serviceClientId)
    .forShare()
    .executeTakeFirst();
  if (!client) return 'not_found';
  if (client.status !== 'active') return 'client_disabled';
  const used = await tx.db
    .selectFrom('platform.webhook_endpoint')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  enforce(checkCap(await limitsIn(tx), 'webhook_endpoints', Number(used.n)));
  return 'ok';
}

/** After `checkNewEndpoint` in the same transaction. */
export async function insertEndpoint(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  input: NewEndpoint,
  address: { url: string; host: string },
  keyId: string,
): Promise<WebhookEndpointView> {
  const now = deps.clock.now();
  const id = uuidv7();
  await tx.db
    .insertInto('platform.webhook_endpoint')
    .values({
      id,
      service_client_id: input.serviceClientId,
      name: input.name,
      url: address.url,
      host: address.host,
      signature_scheme: input.scheme,
      state_changed_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await insertSubscriptions(tx, id, input.subscriptions);
  await bindKey(tx, keyId, id, input.scheme, now);
  await auditAs(tx, actor, 'created', id, {
    service_client_id: input.serviceClientId,
    signature_scheme: input.scheme,
    host: auditedHost(address.host),
    key_id: keyId,
    subscriptions: asCodes(input.subscriptions),
  });
  return written(tx, actor, id, now);
}

const insertSubscriptions = (tx: TenantTx, endpointId: string, subscriptions: WebhookSubscription[]) =>
  tx.db
    .insertInto('platform.webhook_subscription')
    .values(
      subscriptions.flatMap((s) =>
        s.change_types.map((change_type) => ({
          endpoint_id: endpointId,
          resource_type: s.resource_type,
          change_type,
        })),
      ),
    )
    .execute();

async function written(
  tx: TenantTx,
  actor: WebhookActor,
  id: string,
  now: Date,
): Promise<WebhookEndpointView> {
  const view = await getWebhookEndpoint(tx, actor, id, now);
  if (!view) throw new Error('webhook endpoint: not readable after its own write');
  return view;
}

// ---------- change, rotate, end the overlap, delete ----------

/**
 * Locks the row for this change (a second writer waits, then sees the first one's version). As `lockSending`: no key changes, so
 * the numbering of the feed can still add deliveries that name the endpoint.
 */
export async function lockEndpoint(
  tx: TenantTx,
  actor: WebhookActor,
  id: string,
  now: Date,
): Promise<WebhookEndpointView | null> {
  if (!isUuid(id)) return null;
  const row = await live(tx, actor).select('e.id').where('e.id', '=', id).forNoKeyUpdate().executeTakeFirst();
  return row ? getWebhookEndpoint(tx, actor, id, now) : null;
}

type HealthOrAddress =
  | 'name'
  | 'url'
  | 'host'
  | 'state'
  | 'state_changed_at'
  | 'consecutive_failures'
  | 'failing_since'
  | 'slow_until';
const touch = (
  tx: TenantTx,
  id: string,
  now: Date,
  set: Pick<Updateable<WebhookEndpointTable>, HealthOrAddress>,
) =>
  tx.db
    .updateTable('platform.webhook_endpoint')
    .set((eb) => ({ ...set, updated_at: now, row_version: eb('row_version', '+', 1) }))
    .where('id', '=', id)
    .execute();

const FRESH = { consecutive_failures: 0, failing_since: null, slow_until: null } as const;

async function wakeWaiting(tx: TenantTx, deps: WebhookDeps, actor: WebhookActor, id: string, now: Date) {
  const at = await nextTurnAt(tx, id, now, false);
  if (at) await wakeSenders(tx, deps.registry, deps.clock, id, at, actor.correlationId);
}

export interface EndpointChange {
  name?: string | undefined;
  address?: { url: string; host: string } | undefined;
  subscriptions?: WebhookSubscription[] | undefined;
}

/** `cur` from `lockEndpoint`. What is already so is no change: no new version and no audit row. */
export async function changeEndpoint(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
  change: EndpointChange,
): Promise<WebhookEndpointView> {
  const now = deps.clock.now();
  const name = change.name !== undefined && change.name !== cur.name ? change.name : undefined;
  const address = change.address && change.address.url !== cur.url ? change.address : undefined;
  const subscriptions =
    change.subscriptions && asCodes(change.subscriptions).join() !== asCodes(cur.subscriptions).join()
      ? change.subscriptions
      : undefined;
  if (name === undefined && !address && !subscriptions) return cur;
  if (subscriptions) {
    await tx.db.deleteFrom('platform.webhook_subscription').where('endpoint_id', '=', cur.id).execute();
    await insertSubscriptions(tx, cur.id, subscriptions);
  }
  await touch(tx, cur.id, now, {
    ...(name === undefined ? {} : { name }),
    ...(address ? { ...address, ...FRESH } : {}),
    ...(address && cur.state === 'failing' ? { state: 'healthy', state_changed_at: now } : {}),
  });
  // nothing the old address did, answered or asked for counts for the new one; `paused` and `disabled` stay until enabled
  if (address) {
    await startAgain(tx, cur.id, now);
    await wakeWaiting(tx, deps, actor, cur.id, now);
  }
  await auditAs(tx, actor, 'changed', cur.id, {
    changed: [
      ...(name === undefined ? [] : ['name']),
      ...(address ? ['url'] : []),
      ...(subscriptions ? ['subscriptions'] : []),
    ],
    ...(address ? { host: auditedHost(address.host) } : {}),
    ...(address && cur.state === 'failing' ? { was: cur.state } : {}),
    ...(subscriptions ? { subscriptions: asCodes(subscriptions) } : {}),
  });
  return written(tx, actor, cur.id, now);
}

export const overlapActive = (e: WebhookEndpointView): boolean => e.keys.some((k) => k.expires_at !== null);

/** The reserved key becomes current; the one it replaces signs for 24 more hours. `cur` from `lockEndpoint`, no overlap. */
export async function rotateKey(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
  keyId: string,
): Promise<WebhookEndpointView> {
  const now = deps.clock.now();
  const until = new Date(now.getTime() + WEBHOOK_KEY_OVERLAP_MS);
  await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: until })
    .where('endpoint_id', '=', cur.id)
    .where('retire_at', 'is', null)
    .execute();
  await bindKey(tx, keyId, cur.id, cur.signature_scheme, now);
  await touch(tx, cur.id, now, {});
  await sweepAt(tx, deps, until, actor.correlationId);
  await auditAs(tx, actor, 'key_rotated', cur.id, {
    key_id: keyId,
    previous_key_id: cur.keys[0]?.id ?? null,
  });
  return written(tx, actor, cur.id, now);
}

/** The replaced key stops now. Without one the endpoint is unchanged. */
export async function endOverlap(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
): Promise<WebhookEndpointView> {
  const now = deps.clock.now();
  const ended = await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: now })
    .where('endpoint_id', '=', cur.id)
    .where('retire_at', '>', now)
    .returning('id')
    .execute();
  if (ended.length === 0) return cur;
  await touch(tx, cur.id, now, {});
  await sweepAt(tx, deps, now, actor.correlationId);
  await auditAs(tx, actor, 'overlap_ended', cur.id, { previous_key_id: ended[0]?.id ?? null });
  return written(tx, actor, cur.id, now);
}

/**
 * An administrator turns a `paused` or `disabled` endpoint on again (M12-14, PADR-050): it starts as healthy as a new one. What
 * was not made or not delivered meanwhile is in the feed; a dead delivery can be replayed. `cur` from `lockEndpoint`. One that is
 * not stopped is unchanged.
 */
export async function enableEndpoint(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
): Promise<WebhookEndpointView> {
  if (cur.state !== 'paused' && cur.state !== 'disabled') return cur;
  const now = deps.clock.now();
  await touch(tx, cur.id, now, { state: 'healthy', state_changed_at: now, ...FRESH });
  // a delivery that no sender has closed yet goes now, with all its attempts
  await startAgain(tx, cur.id, now);
  await wakeWaiting(tx, deps, actor, cur.id, now);
  await auditAs(tx, actor, 'enabled', cur.id, { was: cur.state });
  return written(tx, actor, cur.id, now);
}

/** Gone for every caller at the commit; the sweep removes its secrets right after. */
export async function deleteEndpoint(
  tx: TenantTx,
  deps: WebhookDeps,
  actor: WebhookActor,
  cur: WebhookEndpointView,
): Promise<void> {
  const now = deps.clock.now();
  await tx.db
    .updateTable('platform.webhook_endpoint')
    .set({ url: null, host: null, deleted_at: now, updated_at: now })
    .where('id', '=', cur.id)
    .execute();
  await tx.db.deleteFrom('platform.webhook_subscription').where('endpoint_id', '=', cur.id).execute();
  await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: now })
    .where('endpoint_id', '=', cur.id)
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .execute();
  await sweepAt(tx, deps, now, actor.correlationId);
  await auditAs(tx, actor, 'deleted', cur.id, { service_client_id: cur.service_client_id });
}

/**
 * A service client was disabled, for good, in this same transaction: every key of its endpoints is over now, and the sweep
 * removes the secrets. The endpoints stay until somebody deletes them. They are locked first: a rotation under way
 * commits before, and its new key is seen here, or it comes after and finds the client disabled.
 */
export async function endKeysOfClient(
  tx: TenantTx,
  deps: { clock: Clock; registry: WorkRegistry | undefined },
  actor: WebhookActor,
  serviceClientId: string,
): Promise<void> {
  const now = deps.clock.now();
  const endpoints = await tx.db
    .updateTable('platform.webhook_endpoint')
    .set((eb) => ({ updated_at: now, row_version: eb('row_version', '+', 1) }))
    .where('service_client_id', '=', serviceClientId)
    .where('deleted_at', 'is', null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('platform.webhook_key as k')
          .select('k.id')
          .whereRef('k.endpoint_id', '=', 'platform.webhook_endpoint.id')
          .where('k.retire_at', 'is', null), // each live endpoint has one until this ran
      ),
    )
    .returning('id')
    .execute();
  if (endpoints.length === 0) return;
  await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: now })
    .where(
      'endpoint_id',
      'in',
      endpoints.map((e) => e.id),
    )
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .execute();
  // without a work queue in this process the worker's hourly pass finds the due keys
  if (deps.registry)
    await sweepAt(tx, { clock: deps.clock, registry: deps.registry }, now, actor.correlationId);
  for (const { id } of endpoints)
    await auditAs(tx, actor, 'keys_ended', id, {
      service_client_id: serviceClientId,
      reason: 'client_disabled',
    });
}
