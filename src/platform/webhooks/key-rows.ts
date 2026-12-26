// The rows of platform.webhook_key and the secrets they name (PADR-043, 099; M12-12b), for each owner of a key: an outgoing
// webhook endpoint (endpoints.ts) or a lead source of the incoming webhook (src/platform/inbound/lead-sources.ts, M16-05a). One
// path for both: reserve, bind, rotate with a 24-hour overlap, stop the old key now, end every key, and the sweep (sweep.ts).
//
//  * `reserveKey` commits a row that names where the secret WILL be, before the secret is stored; the sweep removes a row that
//    was not bound within the hour, secret first. `retire_at` says when a key ends; null is the current one.
//  * A reserved key has no owner. Binding gives it one, and only one (CHECK webhook_key_one_owner).
//  * Everything except `makeStoredKey` runs inside the caller's tenant transaction; nothing here calls DNS. Logs hold ids only,
//    never a reference or a secret.
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import type { BoundLogger } from '../log/index.ts';
import { newSecretRef, SecretError, type SecretRef, type SecretStore } from '../secrets/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import { newWebhookKey, WEBHOOK_KEY_OVERLAP_MS, WEBHOOK_KEY_PURPOSE, type WebhookScheme } from './keys.ts';
import { WEBHOOK_KEY_SWEEP_KIND } from './sweep.ts';

/** How long a key that was made may wait for its owner to be saved. */
export const WEBHOOK_KEY_RESERVED_MS = 3_600_000;
/** A reservation this close to its end is not bound any more, so a slow write and the sweep never meet. */
export const WEBHOOK_KEY_BIND_MARGIN_MS = 600_000;

export interface KeyRowDeps {
  clock: Clock;
  registry: WorkRegistry;
}

/** Whose key it is. */
export type KeyOwner = { endpointId: string } | { leadSourceId: string };

const ownerColumn = (o: KeyOwner) =>
  'endpointId' in o
    ? ({ column: 'endpoint_id', id: o.endpointId } as const)
    : ({ column: 'lead_source_id', id: o.leadSourceId } as const);

/**
 * The first step of making a key: a row that names where its secret WILL be. Commit it, then store the secret. Not bound to
 * an owner within the hour: the sweep removes both.
 */
export async function reserveKey(
  tx: TenantTx,
  deps: KeyRowDeps,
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
      lead_source_id: null,
      signature_scheme: key.scheme,
      secret_ref: key.ref,
      public_key: key.publicKey,
      created_at: now,
      retire_at: retireAt,
    })
    .execute();
  await sweepKeysAt(tx, deps, retireAt, correlationId);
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

/** A run of the sweep at `at` (keys that end then go with their secrets). */
export const sweepKeysAt = (tx: TenantTx, deps: KeyRowDeps, at: Date, correlationId: string) =>
  enqueue(tx, deps.registry, deps.clock, { kind: WEBHOOK_KEY_SWEEP_KIND, correlationId, notBefore: at });

/**
 * The reserved key becomes the owner's current one. It must have no owner yet (an endpoint's key is never a source's, and the
 * other way round) and the right scheme; one within ten minutes of its end is not taken.
 */
export async function bindKey(
  tx: TenantTx,
  keyId: string,
  owner: KeyOwner,
  scheme: WebhookScheme,
  now: Date,
): Promise<void> {
  const o = ownerColumn(owner);
  const r = await tx.db
    .updateTable('platform.webhook_key')
    .set(
      o.column === 'endpoint_id'
        ? { endpoint_id: o.id, retire_at: null }
        : { lead_source_id: o.id, retire_at: null },
    )
    .where('id', '=', keyId)
    .where('endpoint_id', 'is', null)
    .where('lead_source_id', 'is', null)
    .where('signature_scheme', '=', scheme)
    .where('retire_at', '>=', new Date(now.getTime() + WEBHOOK_KEY_BIND_MARGIN_MS))
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new Error('webhook key: the reservation is gone');
}

/**
 * The reserved key becomes current; the one it replaces works for 24 more hours. The caller holds the owner's row locked and
 * has checked that no overlap runs. Answers the id of the replaced key, if there was one.
 */
export async function rotateKeyOf(
  tx: TenantTx,
  deps: KeyRowDeps,
  owner: KeyOwner,
  keyId: string,
  scheme: WebhookScheme,
  correlationId: string,
): Promise<string | null> {
  const now = deps.clock.now();
  const o = ownerColumn(owner);
  const until = new Date(now.getTime() + WEBHOOK_KEY_OVERLAP_MS);
  const replaced = await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: until })
    .where(o.column, '=', o.id)
    .where('retire_at', 'is', null)
    .returning('id')
    .execute();
  await bindKey(tx, keyId, owner, scheme, now);
  await sweepKeysAt(tx, deps, until, correlationId);
  return replaced[0]?.id ?? null;
}

/** The replaced key stops now. Answers the ids that stopped (none: nothing changed). */
export async function endOverlapOf(
  tx: TenantTx,
  deps: KeyRowDeps,
  owner: KeyOwner,
  correlationId: string,
): Promise<string[]> {
  const now = deps.clock.now();
  const o = ownerColumn(owner);
  const ended = await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: now })
    .where(o.column, '=', o.id)
    .where('retire_at', '>', now)
    .returning('id')
    .execute();
  if (ended.length > 0) await sweepKeysAt(tx, deps, now, correlationId);
  return ended.map((k) => k.id);
}

/** Every key of the owner that still works stops now, the current one included; the sweep removes them right after. */
export async function endKeysOf(
  tx: TenantTx,
  deps: KeyRowDeps,
  owner: KeyOwner,
  correlationId: string,
): Promise<string[]> {
  const now = deps.clock.now();
  const o = ownerColumn(owner);
  const ended = await tx.db
    .updateTable('platform.webhook_key')
    .set({ retire_at: now })
    .where(o.column, '=', o.id)
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .returning('id')
    .execute();
  await sweepKeysAt(tx, deps, now, correlationId);
  return ended.map((k) => k.id);
}

export interface StoredKey {
  /** the reserved row; bind it in the write that follows */
  id: string;
  /** v1: the secret, to show once. Null for v2a */
  showOnce: string | null;
}

/** Why a key could not be made: the store did not take the secret, or the reservation was gone after it (secret removed). */
export class KeyNotStored extends Error {
  constructor() {
    super('webhook key: not stored');
  }
}

/**
 * Makes a key outside any transaction: a new key, a reserved row (committed by `reserve`, which runs it in the caller's own
 * transaction with its checks), then the secret under the reference the row names. If the row is gone by then, the secret is
 * removed again. Throws KeyNotStored when the key cannot be used; the reserved row is then left to the sweep.
 */
export async function makeStoredKey(
  deps: { db: Database; secrets: SecretStore; log: BoundLogger },
  scheme: WebhookScheme,
  reserve: (row: { scheme: WebhookScheme; ref: SecretRef; publicKey: string | null }) => Promise<{
    id: string;
    tenantId: string;
  }>,
): Promise<StoredKey> {
  const key = newWebhookKey(scheme);
  const ref = newSecretRef(WEBHOOK_KEY_PURPOSE);
  const { id, tenantId } = await reserve({ scheme, ref, publicKey: key.publicKey });
  const stored = await deps.secrets.putAt(tenantId, ref, key.signingKey).then(
    () => true,
    () => false, // the error is not passed on: a store's own message could name the reference
  );
  if (!(await deps.db.withTenant(tenantId, (tx) => reservationStands(tx, id)))) {
    await deps.secrets.remove(ref, tenantId).catch((e: unknown) => {
      if (e instanceof SecretError && e.code === 'not_found') return;
      deps.log.error('webhook.key_left_in_store', { ref_type: 'webhook_key', ref_id: id });
    });
    throw new KeyNotStored();
  }
  if (!stored) throw new KeyNotStored();
  return { id, showOnce: key.showOnce };
}
