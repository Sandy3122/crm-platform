// Retention purge of website-form answers that never became a Contact (M5 gap 6, docs/status/M5-CLOSE.md section 3).
//
// A website submission keeps its answers apart (`inbound.hosted_submission`) until processing turns them into records
// an erasure reaches (then the row goes in the same transaction). An entry that never got that far (dead-lettered as
// `lead_not_identified`, or waiting) keeps them with no Contact link, so no erasure could find them. Owner's default
// decision: they are deleted 30 days after they were stored, with a warning from day 23, and the deletion is said out
// loud (each one is a lost lead).
//
// One work kind per tenant (`inbound.purge_hosted_answers`, pool b), armed in the transaction that stores a NEW answers
// row (src/platform/inbound/hosted-accept.ts) one day later, and re-armed by itself one day later only while answers
// remain. A run, in the item's tenant and one transaction: deletes the rows stored more than 30 days before the platform
// clock (passed as a parameter, never the database's `now()`), counts the rows 23 to 30 days old for the warning, and
// re-arms when any row is left. The inbox entries stay (they hold the submission id only); a dead letter retried after
// the purge finds no answers and goes dead again with `payload_unreadable`.
// Alerts, logs, metrics and the work item hold the tenant id and counts only: never an answer.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, WorkRegistry } from '../work/index.ts';

export const HOSTED_ANSWERS_PURGE_KIND = 'inbound.purge_hosted_answers';
/** Answers of a submission that never became a Contact are deleted this many days after they were stored. */
export const HOSTED_ANSWERS_TTL_DAYS = 30;
/** The warning covers the answers this many days before their deletion (from day 23). */
export const HOSTED_ANSWERS_WARN_DAYS = 7;
const DAY_MS = 86_400_000;
const PURGE_DEDUPE_KEY = 'hosted_answers_purge';

/** Told by a run: answers that will be deleted within the warning window, and answers deleted. Ids and counts only. */
export interface PurgeAlert {
  expiring(info: { tenantId: string; count: number }): void;
  purged(info: { tenantId: string; count: number }): void;
}

/** The production alert: one event code and one counter per event; the tenant id and the count only. */
export function purgeAlert(log: BoundLogger, metrics: MetricsRegistry): PurgeAlert {
  const expiring = metrics.counter('inbound_hosted_answers_expiring_total');
  const purged = metrics.counter('inbound_hosted_answers_purged_total');
  return {
    expiring({ tenantId, count }) {
      expiring.inc({}, count);
      log.warn('inbound.hosted_answers_expiring', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'answers_retention',
      });
    },
    purged({ tenantId, count }) {
      purged.inc({}, count);
      log.warn('inbound.hosted_answers_purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'answers_retention',
      });
    },
  };
}

export interface HostedAnswersPurgeDeps {
  clock: Clock;
  alert?: PurgeAlert;
  /** the registry the kind is in (to re-arm itself); registerHostedAnswersPurge sets it */
  registry?: () => WorkRegistry;
}

/** The tenant's one waiting purge (coalesced), a day from now; nothing where the kind is not registered. */
export async function scheduleHostedAnswersPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<void> {
  if (!registry.all().some((k) => k.name === HOSTED_ANSWERS_PURGE_KIND)) return;
  await enqueue(tx, registry, clock, {
    kind: HOSTED_ANSWERS_PURGE_KIND,
    correlationId,
    dedupeKey: PURGE_DEDUPE_KEY,
    notBefore: new Date(clock.now().getTime() + DAY_MS),
  });
}

export function hostedAnswersPurgeKind(deps: HostedAnswersPurgeDeps): WorkKind {
  let own: WorkRegistry | undefined;
  const registryOf = (): WorkRegistry => {
    if (deps.registry) return deps.registry();
    // a kind built on its own (not registered) re-arms through a registry holding only itself
    if (!own) {
      own = new WorkRegistry();
      own.register(kind);
    }
    return own;
  };
  const kind: WorkKind = {
    name: HOSTED_ANSWERS_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late purge still deletes the same answers; ending the chain early would keep them for ever',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      const now = deps.clock.now();
      const cutoff = new Date(now.getTime() - HOSTED_ANSWERS_TTL_DAYS * DAY_MS);
      const warnFrom = new Date(
        now.getTime() - (HOSTED_ANSWERS_TTL_DAYS - HOSTED_ANSWERS_WARN_DAYS) * DAY_MS,
      );
      const counts = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return undefined; // the pool records "fenced"
        const deleted = await tx.db
          .deleteFrom('inbound.hosted_submission')
          .where('created_at', '<', cutoff)
          .executeTakeFirst();
        const expiring = await tx.db
          .selectFrom('inbound.hosted_submission')
          .select((e) => e.fn.countAll<string>().as('n'))
          .where('created_at', '>=', cutoff)
          .where('created_at', '<=', warnFrom)
          .executeTakeFirstOrThrow();
        const left = await tx.db
          .selectFrom('inbound.hosted_submission')
          .select('inbox_id')
          .limit(1)
          .executeTakeFirst();
        if (left) await scheduleHostedAnswersPurge(tx, registryOf(), deps.clock, d.correlationId);
        await ctx.completeIn(tx);
        return { purged: Number(deleted.numDeletedRows), expiring: Number(expiring.n) };
      });
      // after the commit: a rolled-back or fenced run says nothing
      if (counts) {
        const tenantId = ctx.item.tenantId;
        if (counts.expiring > 0) deps.alert?.expiring({ tenantId, count: counts.expiring });
        if (counts.purged > 0) deps.alert?.purged({ tenantId, count: counts.purged });
      }
      return { status: 'done' };
    },
  };
  return kind;
}

/** Registers the purge (the composition root: the API arms it when it stores answers, the worker runs it). */
export function registerHostedAnswersPurge(
  registry: WorkRegistry,
  deps: Omit<HostedAnswersPurgeDeps, 'registry'>,
): void {
  registry.register(hostedAnswersPurgeKind({ ...deps, registry: () => registry }));
}
