// Reporting engine (PADR-052 as amended by 05e §7, PADR-034). Rollups are recomputed from the published read views on
// the primary database, in pool (d) only: one recompute at a time per tenant, two per pool copy, a 30 s statement limit,
// and "data as of" is the transaction time of the recompute.
//
// - Events are freshness signals only: the consumer maps an event to rollup keys and marks them dirty (old and new keys
//   where the source still shows both). At most one pending recompute item exists per key: the work item is
//   deduplicated on the dirty row's id, so 300 changes to one key give one recompute.
// - A rebuild (after a restore, backfill, migration, parameter change or definition change, nightly for recent months
//   and weekly for every month) recomputes every key the views support and removes rollup rows the views no longer support. Rebuilds
//   read state, never events, and emit nothing.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { consumeOnce, type EventBus } from '../events/index.ts';
import { uuidv7 } from '../ids.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import type { RollupKind, RollupRegistry } from './rollups.ts';
import { ensureServed, markServed, rebuildDue } from './served.ts';

export const REPORTING_EVENT_KIND = 'reporting.event';
export const ROLLUP_RECOMPUTE_KIND = 'reporting.rollup_recompute';
export const ROLLUP_REBUILD_KIND = 'reporting.rollup_rebuild';
export const ROLLUP_NIGHTLY_KIND = 'reporting.nightly_rebuild';
/** The nightly safety net runs at 02:00 UTC (the last three months, `recent`). */
export const NIGHTLY_HOUR_UTC = 2;
export const ROLLUP_WEEKLY_KIND = 'reporting.weekly_full_rebuild';
/** The weekly full rebuild (`all`, every month) runs on Sunday (UTC day 0) at 01:00 UTC: 05:00 in Dubai, 06:30 in India. */
export const WEEKLY_DAY_UTC = 0;
export const WEEKLY_HOUR_UTC = 1;
/** Pool (d) as the owner approved it (05e §7): one recompute per tenant at a time, two per pool copy. */
export const REPORTING_POOL = { pool: 'd', concurrency: 2, inflightCapPerTenant: 1 } as const;
export const RECOMPUTE_STATEMENT_TIMEOUT = '30s';
const RECENT_MONTHS = 3;

/** A rollup key without the kind: month (first day, `YYYY-MM-DD`), Location, and the kind's own dimension. */
export interface RollupKey {
  period: string;
  locationId: string;
  dimension: string;
}

export interface EventRef {
  type: string;
  entityType: string;
  entityId: string;
}

export interface RollupImpl {
  kind: RollupKind;
  /** the keys an event touches */
  keysFor(tx: TenantTx, ev: EventRef): Promise<RollupKey[]>;
  /** every key the published views currently support (rebuild) */
  allKeys(tx: TenantTx): Promise<RollupKey[]>;
  compute(tx: TenantTx, key: RollupKey): Promise<Record<string, unknown>>;
  /** runs in the recompute transaction after the numbers are stored (e.g. referral adjustments for a closed month) */
  onComputed?(tx: TenantTx, key: RollupKey, values: Record<string, unknown>, now: Date): Promise<void>;
}

export type ProbeEvent =
  | { type: 'recompute'; kind: string; statementTimeout: string; dataAsOf: Date }
  | { type: 'rebuild'; scope: string; statementTimeout: string };

export interface ReportingDeps {
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  rollups: RollupRegistry;
  impls: RollupImpl[];
  /** tests watch recomputes without changing them */
  probe?: (e: ProbeEvent) => void;
}

export interface Reporting {
  /** Mark a key dirty and make sure one recompute item is pending for it. */
  markDirty(tx: TenantTx, kind: string, key: RollupKey, correlationId: string): Promise<void>;
  /**
   * Mark dirty, NOW, every key each rollup implementation maps this event to from the current state. A command calls
   * it before a change that moves a record between rollup keys (the old keys, which the source no longer shows
   * afterwards) and again after it (the new keys). Every implementation decides by the event type; one that does not
   * use it returns no keys.
   */
  markDirtyFor(tx: TenantTx, ev: EventRef & { correlationId: string }): Promise<void>;
  /** Queue a rebuild of every key (`all`) or of the last three months (`recent`, the nightly safety net). */
  enqueueRebuild(tx: TenantTx, scope: 'all' | 'recent', correlationId: string): Promise<void>;
  /**
   * Make sure this tenant has its one nightly rebuild item (it re-arms itself every day). Safe to call again and
   * again, also from two workers at once: a per-tenant advisory lock makes the check and the insert one step.
   */
  ensureNightlyRebuild(tx: TenantTx, correlationId: string): Promise<boolean>;
  /**
   * Make sure this tenant has its one weekly full rebuild item (it re-arms itself every week). It repairs a change to a
   * month older than the nightly's three (an undone attendance, a moved invoice, a long rebook chain). Same lock as the
   * nightly, so it is safe to call again and again.
   */
  ensureWeeklyRebuild(tx: TenantTx, correlationId: string): Promise<boolean>;
}

/**
 * Queue a rebuild of every key (`all`) or of the last three months (`recent`), coalesced with one already waiting. The
 * engine's own `enqueueRebuild`; exported for a caller that has the registry but not the engine (M11-13: a restore).
 */
export async function enqueueRollupRebuild(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  scope: 'all' | 'recent',
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: ROLLUP_REBUILD_KIND,
    correlationId,
    refType: `rebuild_${scope}`,
    dedupeKey: `rebuild:${scope}`,
  });
}

/** The next 02:00 UTC strictly after `now`. */
export function nextNightly(now: Date): Date {
  const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), NIGHTLY_HOUR_UTC);
  return new Date(t > now.getTime() ? t : t + 24 * 3_600_000);
}

/** The next Sunday 01:00 UTC strictly after `now`. */
export function nextWeekly(now: Date): Date {
  const ahead = (WEEKLY_DAY_UTC - now.getUTCDay() + 7) % 7;
  const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ahead, WEEKLY_HOUR_UTC);
  return new Date(t > now.getTime() ? t : t + 7 * 24 * 3_600_000);
}

const firstOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export function createReporting(deps: ReportingDeps): Reporting {
  const { clock, registry, bus, rollups } = deps;
  const impls = new Map(deps.impls.map((i) => [i.kind.name, i]));
  // every registered kind has an implementation and the other way round: a kind cannot be forgotten
  for (const k of rollups.list())
    if (!impls.has(k.name)) throw new Error(`rollup kind "${k.name}" has no implementation`);
  for (const i of deps.impls) rollups.get(i.kind.name);

  const limitStatements = async (tx: TenantTx): Promise<string> => {
    await sql`select set_config('statement_timeout', ${RECOMPUTE_STATEMENT_TIMEOUT}, true)`.execute(tx.db);
    const r = await sql<{ t: string }>`select current_setting('statement_timeout') as t`.execute(tx.db);
    return r.rows[0]?.t ?? '';
  };

  async function store(tx: TenantTx, impl: RollupImpl, key: RollupKey, now: Date): Promise<void> {
    const values = await impl.compute(tx, key);
    // a higher version is being written: record what is served first, so the new rows are not served half built (A6 gap d)
    if (await ensureServed(tx, impl.kind, now)) await enqueueRebuild(tx, 'all', uuidv7());
    await sql`
      insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
      values (${impl.kind.name}, ${impl.kind.definitionVersion}, ${key.period}::date, ${key.locationId}, ${key.dimension},
              ${JSON.stringify(values)}::jsonb, ${now})
      on conflict (tenant_id, kind, definition_version, period, location_id, dimension)
      do update set "values" = excluded."values", data_as_of = excluded.data_as_of`.execute(tx.db);
    await impl.onComputed?.(tx, key, values, now);
  }

  async function markDirty(tx: TenantTx, kind: string, key: RollupKey, correlationId: string): Promise<void> {
    const impl = impls.get(kind);
    if (!impl) throw new Error(`unknown rollup kind "${kind}"`);
    const r = await sql<{ id: string }>`
      insert into platform.rollup_dirty (kind, definition_version, period, location_id, dimension, marked_at)
      values (${kind}, ${impl.kind.definitionVersion}, ${key.period}::date, ${key.locationId}, ${key.dimension},
              ${clock.now()})
      on conflict (tenant_id, kind, definition_version, period, location_id, dimension)
      do update set marked_at = excluded.marked_at
      returning id`.execute(tx.db);
    const id = r.rows[0]?.id as string;
    // the unique index on (kind, dedupe key) among ready items keeps one pending recompute per key
    await enqueue(tx, registry, clock, {
      kind: ROLLUP_RECOMPUTE_KIND,
      correlationId,
      refType: 'rollup_dirty',
      refId: id,
      dedupeKey: `dirty:${id}`,
    });
  }

  async function markDirtyFor(tx: TenantTx, ev: EventRef & { correlationId: string }): Promise<void> {
    const ref = { type: ev.type, entityType: ev.entityType, entityId: ev.entityId };
    for (const impl of impls.values())
      for (const key of await impl.keysFor(tx, ref))
        await markDirty(tx, impl.kind.name, key, ev.correlationId);
  }

  async function enqueueRebuild(tx: TenantTx, scope: 'all' | 'recent', correlationId: string): Promise<void> {
    await enqueueRollupRebuild(tx, registry, clock, scope, correlationId);
  }

  // One perpetual schedule item per tenant and kind. The nightly and the weekly take the same per-tenant advisory lock,
  // so the check and the insert are one step for both.
  async function ensureScheduled(
    tx: TenantTx,
    kind: string,
    notBefore: Date,
    correlationId: string,
  ): Promise<boolean> {
    await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, 73))`.execute(
      tx.db,
    );
    const live = await sql`select 1 from platform.work_item
                           where kind = ${kind} and state in ('ready', 'claimed')`.execute(tx.db);
    if (live.rows.length > 0) return false;
    await enqueue(tx, registry, clock, { kind, correlationId, notBefore });
    return true;
  }

  const ensureNightlyRebuild = (tx: TenantTx, correlationId: string) =>
    ensureScheduled(tx, ROLLUP_NIGHTLY_KIND, nextNightly(clock.now()), correlationId);
  const ensureWeeklyRebuild = (tx: TenantTx, correlationId: string) =>
    ensureScheduled(tx, ROLLUP_WEEKLY_KIND, nextWeekly(clock.now()), correlationId);

  const eventKind: WorkKind = {
    name: REPORTING_EVENT_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a business event must reach reporting, however late, or a number stays stale',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'business_event' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const eventId = d.refId;
      return ctx.inTenant(async (tx) => {
        const r = await sql<{ type: string; entity_type: string; entity_id: string; correlation_id: string }>`
          select type, entity_type, entity_id, correlation_id from platform.business_event
          where id = ${eventId}`.execute(tx.db);
        const ev = r.rows[0];
        if (!ev) return { status: 'dead' as const, errorCode: 'event_not_found' };
        await consumeOnce(tx, 'reporting', eventId, async () => {
          for (const k of rollups.affectedBy(ev.type)) {
            const impl = impls.get(k.name) as RollupImpl;
            const keys = await impl.keysFor(tx, {
              type: ev.type,
              entityType: ev.entity_type,
              entityId: ev.entity_id,
            });
            for (const key of keys) await markDirty(tx, k.name, key, ev.correlation_id);
          }
        });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };

  // Recompute: pool d, incremental (P2).
  const recomputeKind: WorkKind = {
    name: ROLLUP_RECOMPUTE_KIND,
    pool: 'd',
    priority: 2,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a stale rollup is wrong until recomputed; the dirty row stays until it is',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 2000, maxDelayMs: 120_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'rollup_dirty' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const dirtyId = d.refId;
      return ctx.inTenant(async (tx) => {
        const statementTimeout = await limitStatements(tx);
        const now = clock.now(); // "data as of" is the transaction time
        const r = await sql<{
          kind: string;
          period: string;
          location_id: string;
          dimension: string;
          marked_at: Date;
        }>`select kind, period::text as period, location_id, dimension, marked_at
           from platform.rollup_dirty where id = ${dirtyId} for update`.execute(tx.db);
        const row = r.rows[0];
        // a rebuild may have cleared the row already: nothing is left to do for this key
        if (!row) {
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        }
        const impl = impls.get(row.kind);
        if (!impl) return { status: 'dead' as const, errorCode: 'unknown_rollup_kind' };
        const key = { period: row.period, locationId: row.location_id, dimension: row.dimension };
        await store(tx, impl, key, now);
        deps.probe?.({ type: 'recompute', kind: row.kind, statementTimeout, dataAsOf: now });
        // a change that arrived while this ran has a newer marked_at and its own pending item
        await sql`delete from platform.rollup_dirty where id = ${dirtyId} and marked_at = ${row.marked_at}`.execute(
          tx.db,
        );
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };

  // Rebuild: pool d, P3. Reads state only; emits nothing.
  const rebuildKind: WorkKind = {
    name: ROLLUP_REBUILD_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a rebuild after a restore or migration must happen, however late' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 5000, maxDelayMs: 300_000 },
    leaseMs: 300_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      const scope = d.refType === 'rebuild_all' ? 'all' : d.refType === 'rebuild_recent' ? 'recent' : null;
      if (!scope) return { status: 'dead', errorCode: 'bad_work_item' };
      return ctx.inTenant(async (tx) => {
        const statementTimeout = await limitStatements(tx);
        const now = clock.now();
        const from =
          scope === 'recent'
            ? isoDate(
                firstOfMonth(
                  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (RECENT_MONTHS - 1), 1)),
                ),
              )
            : null;
        for (const impl of impls.values()) {
          const keys = (await impl.allKeys(tx)).filter((k) => from === null || k.period >= from);
          const seen = new Set<string>();
          for (const key of keys) {
            seen.add(`${key.period}|${key.locationId}|${key.dimension}`);
            await store(tx, impl, key, now);
          }
          // rows the views no longer support (a restore that removed their source)
          const existing = await sql<{ period: string; location_id: string; dimension: string }>`
            select period::text as period, location_id, dimension from platform.rollup
            where kind = ${impl.kind.name} and definition_version = ${impl.kind.definitionVersion}
              and (${from}::date is null or period >= ${from}::date)`.execute(tx.db);
          for (const e of existing.rows)
            if (!seen.has(`${e.period}|${e.location_id}|${e.dimension}`))
              await sql`delete from platform.rollup
                        where kind = ${impl.kind.name} and definition_version = ${impl.kind.definitionVersion}
                          and period = ${e.period}::date and location_id = ${e.location_id}
                          and dimension = ${e.dimension}`.execute(tx.db);
          // a COMPLETE rebuild of the kind: from now on the tenant's reports read this version (the `recent` rebuild covers only
          // the last months and never moves the pointer)
          if (scope === 'all') await markServed(tx, impl.kind, now);
        }
        deps.probe?.({ type: 'rebuild', scope, statementTimeout });
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };

  // Nightly: queue the `recent` rebuild (coalesced with any already waiting), then wake again tomorrow. One perpetual
  // item per tenant, so a rebuild that is slow or fails never stops the next night from being scheduled.
  const nightlyKind: WorkKind = {
    name: ROLLUP_NIGHTLY_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late nightly rebuild is still right; the next one is scheduled from now',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 5000, maxDelayMs: 300_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      // a kind whose definition version was raised needs ONE full rebuild before its new rows are served (A6 gap d); every
      // other night the last months are enough
      await ctx.inTenant(async (tx) => {
        let full = false;
        for (const impl of impls.values()) if (await rebuildDue(tx, impl.kind)) full = true;
        await enqueueRebuild(tx, full ? 'all' : 'recent', ctx.item.id);
      });
      return { status: 'reschedule', notBefore: nextNightly(clock.now()) };
    },
  };

  // Weekly: queue the FULL rebuild (every month, coalesced with any `all` already waiting), then wake again next week.
  // It never rebuilds itself: the rebuild item runs in pool (d), which runs one item per tenant at a time, so it never
  // overlaps the nightly's `recent` rebuild for the same tenant. Reads state, emits nothing.
  const weeklyKind: WorkKind = {
    name: ROLLUP_WEEKLY_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late weekly rebuild is still right; the next one is scheduled from now',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 5000, maxDelayMs: 300_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      await ctx.inTenant((tx) => enqueueRebuild(tx, 'all', ctx.item.id));
      return { status: 'reschedule', notBefore: nextWeekly(clock.now()) };
    },
  };

  registry.register(eventKind);
  registry.register(recomputeKind);
  registry.register(rebuildKind);
  registry.register(nightlyKind);
  registry.register(weeklyKind);
  const types = new Set(rollups.list().flatMap((k) => k.dirtyingEvents));
  bus.subscribe({ consumer: 'reporting', eventTypes: [...types], kind: REPORTING_EVENT_KIND });
  return { markDirty, markDirtyFor, enqueueRebuild, ensureNightlyRebuild, ensureWeeklyRebuild };
}
