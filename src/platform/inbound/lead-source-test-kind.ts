// The values of a lead source's last test go after 24 hours (M16-05 part 05b, B5; PADR-049, 101). A test of an incoming
// webhook keeps the field names and types (for the mapping screen) and its values: those are a real person's data when a tool
// sends a real lead as its test, so they are kept until the map is saved and at most 24 hours. The answer of the staff route
// hides them after 24 hours even when this runs late (lead-sources.ts `lastLeadSourceTest`); this deletes them.
//
// One item per source (`lead_source_test:<id>`), armed by the delivery that stored a test (lead-source-accept.ts), due 24 hours
// after it. A later test moves `test_at`: the item that comes too early is put off to the new time. Runs while the business is
// suspended (the values must go all the same) and waits in maintenance. The item holds ids only.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { TEST_VALUES_KEPT_MS } from './lead-sources.ts';

export const LEAD_SOURCE_TEST_VALUES_KIND = 'inbound.lead_source_test_values_expire';

/** Whether the kind is registered here: no test value is written where nothing would delete it (privacy review of 05a). */
export const testValuesKindRegistered = (registry: WorkRegistry): boolean =>
  registry.all().some((k) => k.name === LEAD_SOURCE_TEST_VALUES_KIND);

/** Arms the deletion of the source's test values, due 24 hours after `testAt`, in the transaction that stored them. */
export async function scheduleTestValuesExpiry(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  sourceId: string,
  testAt: Date,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: LEAD_SOURCE_TEST_VALUES_KIND,
    correlationId,
    refType: 'lead_source',
    refId: sourceId,
    dedupeKey: `lead_source_test:${sourceId}`,
    notBefore: new Date(testAt.getTime() + TEST_VALUES_KEPT_MS),
  });
}

export function leadSourceTestValuesKind(clock: Clock): WorkKind {
  return {
    name: LEAD_SOURCE_TEST_VALUES_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late run still deletes the same personal data; dropping it would keep them for ever',
    },
    // the values must go while the business is suspended; in maintenance nothing of the business is written
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'lead_source' || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
      const sourceId = d.refId;
      return ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return { status: 'done' as const }; // the pool records "fenced"
        const s = await tx.db
          .selectFrom('inbound.lead_source')
          .select(['test_at'])
          .where('id', '=', sourceId)
          .executeTakeFirst();
        // "record not found" is an error (PADR-019): a source is never deleted but with its business
        if (!s) return { status: 'dead' as const, errorCode: 'lead_source_missing' };
        const now = clock.now();
        if (s.test_at !== null) {
          const due = new Date(new Date(s.test_at).getTime() + TEST_VALUES_KEPT_MS);
          // a later test: its own 24 hours
          if (due.getTime() > now.getTime()) return { status: 'reschedule' as const, notBefore: due };
        }
        await tx.db
          .updateTable('inbound.lead_source')
          .set({ test_values: null })
          .where('id', '=', sourceId)
          .where('test_values', 'is not', null)
          .execute();
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/** Registers the kind (the composition root: the API arms it with a test, the worker runs it). */
export function registerLeadSourceTestValuesKind(registry: WorkRegistry, deps: { clock: Clock }): void {
  registry.register(leadSourceTestValuesKind(deps.clock));
}

/**
 * Erasure (privacy review of 05a): the test values name no Contact, so an erasure cannot tell whose they are. Every lead
 * source's test values of the business go in the erasure's transaction; the field names stay. Answers how many sources.
 */
export async function clearLeadSourceTestValues(tx: TenantTx): Promise<number> {
  const r = await tx.db
    .updateTable('inbound.lead_source')
    .set({ test_values: null })
    .where('test_values', 'is not', null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}
