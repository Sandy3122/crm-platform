// The stored usage of service clients (M12-16, PADR-044; table platform.service_client_usage): the writer behind the
// counter's port (client-usage.ts), the read of GET /v1/service-clients/{id}/usage, and the 90-day purge.
//
//  * The writer ADDS to the stored row, so several API processes may write the same day. Rows are locked in one order in
//    every process. The client is found by its client id inside the tenant; a client or tenant that is gone, or a tenant
//    in offboarding, takes no row and gives no error (a deletion starts at least 30 days after that state begins).
//  * Maintenance: rows are written. No restore or move reads or writes this table, and reads by clients go on.
//  * The purge keeps today and the 89 days before it. One item per tenant, armed by the worker's hourly check when an older
//    day exists. Suspended: runs. Maintenance: waits, like the purge of the feed.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { UsageFlushPort } from './client-usage.ts';

export const CLIENT_USAGE_PURGE_KIND = 'platform.client_usage_purge';
export const CLIENT_USAGE_DAYS = 90;
export const CLIENT_USAGE_PURGE_BATCH = 5_000;
export const CLIENT_USAGE_PURGE_SOON_MS = 60_000;
/** one write must not hold its connection longer than this */
const WRITE_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'client_usage_purge';

/** The UTC day `back` days before now, yyyy-mm-dd. */
const dayBefore = (now: Date, back: number): string =>
  new Date(now.getTime() - back * DAY_MS).toISOString().slice(0, 10);
const oldestKept = (now: Date): string => dayBefore(now, CLIENT_USAGE_DAYS - 1);

export function clientUsageWriter(db: Database, clock: Clock): UsageFlushPort {
  return {
    async add(tenantId, rows) {
      await db.withTenant(
        tenantId,
        (tx) =>
          sql`
          insert into platform.service_client_usage (service_client_id, day, measure, n, updated_at)
          select c.id, v.day, v.measure, v.n, ${clock.now()}
            from unnest(${rows.map((r) => r.clientId)}::text[], ${rows.map((r) => r.day)}::date[],
                        ${rows.map((r) => r.measure)}::text[], ${rows.map((r) => r.count)}::bigint[])
                 as v (client_id, day, measure, n)
            join iam.service_client c on c.client_id = v.client_id
           where exists (select 1 from platform.tenant where state in ('active', 'suspended'))
           order by c.id, v.day, v.measure
          on conflict (tenant_id, service_client_id, day, measure)
          do update set n = service_client_usage.n + excluded.n, updated_at = excluded.updated_at`.execute(
            tx.db,
          ),
        { statementTimeoutMs: WRITE_TIMEOUT_MS },
      );
    },
  };
}

export interface ClientUsageDay {
  day: string;
  requests: number;
  idempotency_replays: number;
  deprecated_calls: number;
  errors: { code: string; count: number }[];
}

/** The last `days` UTC days up to today, newest first; a day without calls is left out. The caller checked the client. */
export async function readClientUsage(
  tx: TenantTx,
  serviceClientId: string,
  days: number,
  now: Date,
): Promise<{ from: string; to: string; data: ClientUsageDay[] }> {
  const from = dayBefore(now, days - 1);
  const to = dayBefore(now, 0);
  const r = await sql<{ day: string; measure: string; n: string }>`
    select to_char(day, 'YYYY-MM-DD') as day, measure, n::text as n
      from platform.service_client_usage
     where service_client_id = ${serviceClientId}::uuid and day between ${from}::date and ${to}::date
     order by day desc, measure`.execute(tx.db);
  const byDay = new Map<string, ClientUsageDay>();
  for (const { day, measure, n } of r.rows) {
    const entry = byDay.get(day) ?? {
      day,
      requests: 0,
      idempotency_replays: 0,
      deprecated_calls: 0,
      errors: [],
    };
    byDay.set(day, entry);
    const count = Number(n);
    if (measure === 'requests' || measure === 'idempotency_replays' || measure === 'deprecated_calls')
      entry[measure] = count;
    else entry.errors.push({ code: measure.slice('error.'.length), count });
  }
  return { from, to, data: [...byDay.values()] };
}

export interface ClientUsagePurgeAlert {
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function clientUsagePurgeAlert(logger: Logger, metrics: MetricsRegistry): ClientUsagePurgeAlert {
  const dead = metrics.counter('client_usage_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    purged: ({ tenantId, workItemId, count }) =>
      line(tenantId, workItemId).info('client_usage.purged', { count, reason_code: 'usage_retention' }),
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('client_usage.purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

/** The worker's hourly call for each runnable tenant. Arms a run when a day is past its time; answers whether it did. */
export async function ensureClientUsagePurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const due = await sql<{ due: boolean }>`
    select exists (select 1 from platform.service_client_usage where day < ${oldestKept(clock.now())}::date)
       and not exists (select 1 from platform.work_item
                        where kind = ${CLIENT_USAGE_PURGE_KIND} and state in ('ready', 'claimed')) as due`.execute(
    tx.db,
  );
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, {
    kind: CLIENT_USAGE_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
  });
  return true;
}

function clientUsagePurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: ClientUsagePurgeAlert | undefined;
}): WorkKind {
  return {
    name: CLIENT_USAGE_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still deletes the same days' },
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const purged = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await sql`
          delete from platform.service_client_usage
           where (service_client_id, day, measure) in (
                 select service_client_id, day, measure from platform.service_client_usage
                  where day < ${oldestKept(now)}::date
                  order by day
                  limit ${CLIENT_USAGE_PURGE_BATCH})`.execute(tx.db);
        const count = Number(r.numAffectedRows ?? 0n);
        if (count === CLIENT_USAGE_PURGE_BATCH)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: CLIENT_USAGE_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + CLIENT_USAGE_PURGE_SOON_MS),
          });
        await ctx.completeIn(tx);
        return count;
      });
      // after the commit: a rolled-back or fenced run says nothing
      if (purged > 0)
        deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count: purged });
      return { status: 'done' };
    },
  };
}

/** Registers the purge (the composition root: the API and the worker alike; the worker arms and runs it). */
export function registerClientUsagePurge(
  registry: WorkRegistry,
  deps: { clock: Clock; alert?: ClientUsagePurgeAlert },
): void {
  registry.register(clientUsagePurgeKind({ ...deps, registry: () => registry }));
}
