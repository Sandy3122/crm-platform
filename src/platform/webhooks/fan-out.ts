// From the change feed to the webhook deliveries (M12-13; PADR-050 "one delivery per subscription and change entry").
//
//  * It runs in the transaction that numbers the entries, so no entry is numbered without its deliveries. One read, one
//    insert and two work items per endpoint: the feed waits for nothing outside the database.
//  * Whether the client may SEE an entry is asked when it is sent, not here: roles can change in between.
//  * A write that never makes a business event (restore, migration, import, parameter_change) makes no webhook either; it is
//    in the feed.
//  * A fault here must not stop the numbering, which every reader of the feed waits for: it is undone to a savepoint, and the
//    same range is queued again (fan-out-again.ts) in the numbering transaction, so it is not lost.
import { NON_EVENT_ORIGINS } from '../automation/registry.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx, withSavepoint } from '../db/index.ts';
import type { NumberedRange } from '../feed/index.ts';
import { uuidv7 } from '../ids.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';

export const WEBHOOK_DELIVER_KIND = 'webhook.deliver';
/** PADR-050: how many requests one endpoint gets at the same time. */
export const WEBHOOK_AT_ONCE = 2;
/** what a work item's `ref_id` is: the endpoint, never a delivery */
export const WEBHOOK_ENDPOINT_REF = 'webhook_endpoint';

export const WEBHOOK_FAN_OUT_KIND = 'webhook.fan_out';

/**
 * Asks for the endpoint's senders at `at`. There are WEBHOOK_AT_ONCE of them, each with its own ordering key, so the work
 * queue itself never runs more at the same time. A sender that already waits keeps the earlier of the two times.
 */
export async function wakeSenders(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  endpointId: string,
  at: Date,
  correlationId: string,
): Promise<void> {
  for (let slot = 0; slot < WEBHOOK_AT_ONCE; slot++)
    await enqueue(tx, registry, clock, {
      kind: WEBHOOK_DELIVER_KIND,
      correlationId,
      refType: WEBHOOK_ENDPOINT_REF,
      refId: endpointId,
      orderingKey: `webhook:${endpointId}:${slot}`,
      dedupeKey: `${endpointId}:${slot}`,
      notBefore: at,
      keepEarliest: true,
    });
}

/** One delivery for each numbered entry and each endpoint that wants it. Answers how many were made. */
export async function fanOutChanges(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  range: NumberedRange,
  correlationId: string,
): Promise<number> {
  const now = clock.now();
  const wanted = await sql<{ entry_id: string; endpoint_id: string; slow_until: Date | null }>`
    select c.id as entry_id, e.id as endpoint_id, e.slow_until
      from platform.change_entry c
      join platform.webhook_subscription s on s.tenant_id = c.tenant_id and s.resource_type = c.entity_type and s.change_type = c.op
      join platform.webhook_endpoint e on e.tenant_id = s.tenant_id and e.id = s.endpoint_id
      join iam.service_client sc on sc.tenant_id = e.tenant_id and sc.id = e.service_client_id
     where c.seq > ${range.after.toString()}::bigint and c.seq <= ${range.through.toString()}::bigint
       and c.origin <> all(${[...NON_EVENT_ORIGINS]}::text[])
       -- a range that is done again later: an endpoint made after the entry was numbered gets nothing for it (a minute for clocks)
       and e.created_at <= c.sequenced_at + interval '1 minute'
       and e.deleted_at is null and e.state in ('healthy', 'failing') and sc.status = 'active'
     order by c.seq`.execute(tx.db);
  if (wanted.rows.length === 0) return 0;
  // in the order of the feed: deliveries of one moment are sent in the order of their ids
  const ids = wanted.rows.map(() => uuidv7(now.getTime())).sort();
  await sql`
    insert into platform.webhook_delivery (id, endpoint_id, kind, change_entry_id, next_attempt_at, created_at)
    select w.id, w.endpoint_id, 'change', w.entry_id, ${now}, ${now}
      from unnest(${ids}::uuid[],
                  ${wanted.rows.map((w) => w.endpoint_id)}::uuid[],
                  ${wanted.rows.map((w) => w.entry_id)}::uuid[]) as w(id, endpoint_id, entry_id)
    on conflict (tenant_id, endpoint_id, change_entry_id) do nothing`.execute(tx.db);
  const endpoints = new Map(wanted.rows.map((w) => [w.endpoint_id, w.slow_until]));
  for (const [id, slowUntil] of endpoints)
    await wakeSenders(
      tx,
      registry,
      clock,
      id,
      slowUntil !== null && slowUntil > now ? slowUntil : now,
      correlationId,
    );
  return wanted.rows.length;
}

/** The fan-out for the transaction that numbers: it never throws for a fault of its own. */
export async function fanOutOrQueue(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  range: NumberedRange,
  correlationId: string,
): Promise<void> {
  try {
    await withSavepoint(tx, () => fanOutChanges(tx, registry, clock, range, correlationId));
  } catch (e) {
    await enqueue(tx, registry, clock, {
      kind: WEBHOOK_FAN_OUT_KIND,
      correlationId,
      // a range is numbered once, so its key is never used twice
      dedupeKey: `${range.after}:${range.through}:${errorCodeOf(e)}`,
    });
  }
}

/** A code for the log, never a message: that can hold values. */
export const errorCodeOf = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};
