// What is sent, and whether it may be (M12-13; PADR-043, PADR-099 point 3). Asked again before every attempt, in one read
// transaction, with nothing kept from an earlier one:
//
//  * the endpoint still subscribes to the change, its client is active and holds `changes.view` with the roles it has now;
//  * the entry passes the same check as the feed (`visibleEntries`), and what goes out is the entry that check gives back:
//    in it the survivor of a merge is already hidden when the client may not read it.
//  * a ping (M12-14) has no entry and says nothing about any record: it needs an active client, no right and no subscription.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { type FeedRules, publicEntry, visibleEntries } from '../feed/index.ts';
import { loadGrants, type PermissionCatalogue } from '../policy/index.ts';
import type { Turn } from './turn.ts';

/** `type` in the body of a ping. */
export const WEBHOOK_PING_TYPE = 'webhook.ping';

/** Why an entry is not sent. It is over for this delivery: a role that comes back later does not bring it back (as in the feed). */
export type NotSent =
  | 'entry_gone' // purged after 30 days
  | 'not_subscribed'
  | 'client_disabled'
  | 'not_permitted' // no `changes.view`
  | 'not_visible';

export type Prepared =
  | { ok: false; reason: NotSent; typeWithoutRule?: string }
  | { ok: true; body: Uint8Array; keys: { id: string; ref: string; retireAt: Date | null }[] };

export interface PrepareDeps {
  clock: Clock;
  rules: Partial<FeedRules>;
  catalogue: PermissionCatalogue;
}

export async function prepareDelivery(tx: TenantTx, deps: PrepareDeps, turn: Turn): Promise<Prepared> {
  const { clock, rules, catalogue } = deps;
  const { id: endpointId, clientId } = turn.endpoint;
  const no = (reason: NotSent): Prepared => ({ ok: false, reason });
  if (turn.kind === 'ping') {
    if (!(await clientIsActive(tx, clientId))) return no('client_disabled');
    // the same time on every attempt, as a change has
    const ping = { type: WEBHOOK_PING_TYPE, timestamp: turn.createdAt.toISOString(), data: {} };
    return { ok: true, body: asBody(ping), keys: await keysOf(tx, endpointId, clock.now()) };
  }
  const entry =
    turn.entryId === null
      ? undefined
      : await tx.db
          .selectFrom('platform.change_entry')
          .select(['entity_type', 'entity_id', 'entity_version', 'op', 'origin', 'created_at', 'merged_into'])
          .where('id', '=', turn.entryId)
          .executeTakeFirst();
  if (!entry) return no('entry_gone');
  const subscribed = await tx.db
    .selectFrom('platform.webhook_subscription')
    .select('endpoint_id')
    .where('endpoint_id', '=', endpointId)
    .where('resource_type', '=', entry.entity_type)
    .where('change_type', '=', entry.op)
    .executeTakeFirst();
  if (!subscribed) return no('not_subscribed');
  // the grants do not say it: a disabled client keeps its role rows
  if (!(await clientIsActive(tx, clientId))) return no('client_disabled');
  const now = clock.now();
  const principal = { kind: 'service_client', id: clientId } as const;
  const grants = await loadGrants(tx, catalogue, principal, now);
  if (!grants.hasAny('changes.view')) return no('not_permitted');
  const { created_at, ...rest } = entry;
  const seen = await visibleEntries(rules, tx, { clock, grants, principal }, [
    { ...rest, occurred_at: new Date(created_at).toISOString() },
  ]);
  const visible = seen.entries[0];
  if (!visible)
    return {
      ok: false,
      reason: 'not_visible',
      ...(seen.withoutRule[0] ? { typeWithoutRule: seen.withoutRule[0] } : {}),
    };
  const data = publicEntry(visible);
  // the three fields the Standard Webhooks specification advises; `data` is the entry as `GET /v1/changes` shows it
  const payload = {
    type: `${data.resource_type}.${data.change_type}`,
    timestamp: data.occurred_at,
    data,
  };
  return { ok: true, body: asBody(payload), keys: await keysOf(tx, endpointId, now) };
}

const asBody = (payload: { type: string; timestamp: string; data: object }): Uint8Array =>
  Buffer.from(JSON.stringify(payload), 'utf8');

async function clientIsActive(tx: TenantTx, clientId: string): Promise<boolean> {
  const client = await tx.db
    .selectFrom('iam.service_client')
    .select('status')
    .where('id', '=', clientId)
    .executeTakeFirst();
  return client?.status === 'active';
}

/** The keys that sign now: the current one first, then a replaced one in its last 24 hours. */
async function keysOf(tx: TenantTx, endpointId: string, now: Date) {
  const keys = await tx.db
    .selectFrom('platform.webhook_key')
    .select(['id', 'secret_ref', 'retire_at'])
    .where('endpoint_id', '=', endpointId)
    .where((eb) => eb.or([eb('retire_at', 'is', null), eb('retire_at', '>', now)]))
    .orderBy('created_at', 'desc')
    .execute();
  return keys.map((k) => ({
    id: k.id,
    ref: k.secret_ref,
    retireAt: k.retire_at === null ? null : new Date(k.retire_at),
  }));
}
