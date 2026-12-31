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
// remain. A run, in the item's tenant and one transaction: deletes (at most HOSTED_ANSWERS_PURGE_BATCH rows) the rows
// stored more than 30 days before the platform clock (passed as a parameter, never the database's `now()`), counts the
// rows 23 to 30 days old for the warning, and re-arms when any row is left (a few minutes later when the batch was full).
// A row whose inbox entry still has a live processing item (ready or claimed: a tenant suspended for weeks, a backlog)
// is never deleted: it is about to become records, and deleting it would lose an accepted lead. It counts as left, so
// the chain keeps coming back. The inbox entries stay (they hold the submission id only); a dead letter retried after
// the purge finds no answers and goes dead again with `payload_unreadable`. A purge item that ends in the dead letters
// is said (operations alert) and a fresh one is armed in its tenant, so the chain never ends while answers remain.
// M16-05: the same purge covers the raw bodies of incoming webhook deliveries (rows of the same table) and clears the hash of
// such a body 24 hours after it came; while a hash is left the chain is armed for the time the earliest one is due.
// Alerts, logs, metrics and the work item hold the tenant id and counts only: never an answer.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import type { BoundLogger, Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, WorkRegistry } from '../work/index.ts';
import { leadLogReady } from './lead-outcome.ts';
import { INBOUND_PROCESS_KIND } from './process.ts';

export const HOSTED_ANSWERS_PURGE_KIND = 'inbound.purge_hosted_answers';
/** Answers of a submission that never became a Contact are deleted this many days after they were stored. */
export const HOSTED_ANSWERS_TTL_DAYS = 30;
/** The warning covers the answers this many days before their deletion (from day 23). */
export const HOSTED_ANSWERS_WARN_DAYS = 7;
/** At most this many rows are deleted by one run; a full batch re-arms after HOSTED_ANSWERS_PURGE_SOON_MS. */
export const HOSTED_ANSWERS_PURGE_BATCH = 1_000;
export const HOSTED_ANSWERS_PURGE_SOON_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** M15-L2: the lead log's counts (inbound.intake_count) are deleted this many days after their hour (owner, 2026-12-31) */
export const INTAKE_COUNT_DAYS = 90;
/** M16-05: how long the hash of a webhook delivery's body is kept (lead-source-accept.ts reads it for duplicates) */
const BODY_HASH_KEPT_MS = DAY_MS;
/** the chain never comes back for a body hash sooner than this */
const BODY_HASH_RECHECK_MIN_MS = 60_000;
const PURGE_DEDUPE_KEY = 'hosted_answers_purge';
const ALERT_CORRELATION = 'hosted-answers-purge';

/** Told by a run: answers that will be deleted within the warning window, and answers deleted. Ids and counts only. */
export interface PurgeAlert {
  expiring(info: { tenantId: string; count: number }): void;
  purged(info: { tenantId: string; count: number }): void;
  /** a purge item ended in the dead letters (a fresh one is armed); the work queue's error code only */
  deadLettered?(info: { tenantId: string; workItemId: string; errorCode: string }): void;
  /** the fresh item could not be armed after a dead letter: the chain has ended while answers may remain */
  rearmFailed?(info: { tenantId: string; workItemId: string }): void;
}

/**
 * The production alert: one event code and one counter per event; the tenant id and the count only. Given the root
 * logger, each line is written with the item's tenant (as lead-attention.ts does); a bound logger keeps its own.
 */
export function purgeAlert(log: Logger | BoundLogger, metrics: MetricsRegistry): PurgeAlert {
  const expiring = metrics.counter('inbound_hosted_answers_expiring_total');
  const purged = metrics.counter('inbound_hosted_answers_purged_total');
  // made on first use: a registry lists only the counters a process has used
  let dead: ReturnType<MetricsRegistry['counter']> | undefined;
  let rearmFail: ReturnType<MetricsRegistry['counter']> | undefined;
  const lineOf = (tenantId: string, correlationId = ALERT_CORRELATION): BoundLogger =>
    'with' in log ? log.with({ tenantId, correlationId }) : log;
  return {
    expiring({ tenantId, count }) {
      expiring.inc({}, count);
      lineOf(tenantId).warn('inbound.hosted_answers_expiring', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'answers_retention',
      });
    },
    purged({ tenantId, count }) {
      purged.inc({}, count);
      lineOf(tenantId).warn('inbound.hosted_answers_purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'answers_retention',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead ??= metrics.counter('inbound_hosted_answers_purge_dead_letter_total');
      dead.inc();
      lineOf(tenantId, workItemId).error('inbound.hosted_answers_purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
        reason_code: 'purge_rearm_requested',
      });
    },
    rearmFailed({ tenantId, workItemId }) {
      rearmFail ??= metrics.counter('inbound_hosted_answers_purge_rearm_failed_total');
      rearmFail.inc();
      lineOf(tenantId, workItemId).error('inbound.hosted_answers_purge_rearm_failed', {
        ref_type: 'work_item',
        ref_id: workItemId,
        reason_code: 'purge_chain_ended',
      });
    },
  };
}

export interface HostedAnswersPurgeDeps {
  clock: Clock;
  alert?: PurgeAlert;
  /** the registry the kind is in (to re-arm itself); registerHostedAnswersPurge sets it */
  registry?: () => WorkRegistry;
  /** to arm a fresh item when one ends in the dead letters; without it the hook only alerts */
  db?: Database;
}

/**
 * The tenant's one waiting purge (coalesced), a day from now (or `delayMs`); nothing where the kind is not registered.
 * A shorter delay (a full batch) also brings an already waiting item forward to that time.
 */
export async function scheduleHostedAnswersPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
  delayMs: number = DAY_MS,
): Promise<void> {
  if (!registry.all().some((k) => k.name === HOSTED_ANSWERS_PURGE_KIND)) return;
  const notBefore = new Date(clock.now().getTime() + delayMs);
  const id = await enqueue(tx, registry, clock, {
    kind: HOSTED_ANSWERS_PURGE_KIND,
    correlationId,
    dedupeKey: PURGE_DEDUPE_KEY,
    notBefore,
  });
  if (id === null && delayMs < DAY_MS)
    await tx.db
      .updateTable('platform.work_item')
      .set({ not_before: notBefore })
      .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
      .where('dedupe_key', '=', PURGE_DEDUPE_KEY)
      .where('state', '=', 'ready')
      .where('not_before', '>', notBefore)
      .execute();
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
    // the chain must not end while answers remain: say it, and arm a fresh item in the same tenant (a day later)
    onDeadLetter: (item, errorCode) => {
      deps.alert?.deadLettered?.({ tenantId: item.tenantId, workItemId: item.id, errorCode });
      const db = deps.db;
      if (!db) return;
      void db
        .withTenant(item.tenantId, (tx) => scheduleHostedAnswersPurge(tx, registryOf(), deps.clock, item.id))
        // a failed re-arm is said (ids only, never the error text): the chain has ended until the next submission
        .catch(() => deps.alert?.rearmFailed?.({ tenantId: item.tenantId, workItemId: item.id }));
    },
    handler: async (ctx) => {
      const d = await ctx.details();
      const now = deps.clock.now();
      const cutoff = new Date(now.getTime() - HOSTED_ANSWERS_TTL_DAYS * DAY_MS);
      const warnFrom = new Date(
        now.getTime() - (HOSTED_ANSWERS_TTL_DAYS - HOSTED_ANSWERS_WARN_DAYS) * DAY_MS,
      );
      const counts = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return undefined; // the pool records "fenced"
        // a row whose entry is still being processed (a live item) is not ours: it is about to become records
        const deleted = await sql`
          delete from inbound.hosted_submission
           where inbox_id in (
                 select s.inbox_id
                   from inbound.hosted_submission s
                  where s.created_at < ${cutoff}
                    and not exists (
                        select 1 from platform.work_item w
                         where w.kind = ${INBOUND_PROCESS_KIND}
                           and w.ref_type = 'inbox_entry'
                           and w.ref_id = s.inbox_id
                           and w.state in ('ready', 'claimed'))
                  order by s.created_at
                  limit ${HOSTED_ANSWERS_PURGE_BATCH})`.execute(tx.db);
        const purged = Number(deleted.numAffectedRows ?? 0n);
        // the warning names the rows that WILL be deleted: those 23 to 30 days old with no live processing item (a row
        // being processed now becomes records, or goes to the dead letters and is warned about on a later run)
        const expiring = await sql<{ n: number }>`
          select count(*)::int as n
            from inbound.hosted_submission s
           where s.created_at >= ${cutoff}
             and s.created_at <= ${warnFrom}
             and not exists (
                 select 1 from platform.work_item w
                  where w.kind = ${INBOUND_PROCESS_KIND}
                    and w.ref_type = 'inbox_entry'
                    and w.ref_id = s.inbox_id
                    and w.state in ('ready', 'claimed'))`.execute(tx.db);
        // M16-05: the hash of a webhook delivery's body is kept 24 hours (the duplicate rule); after that it goes
        await tx.db
          .updateTable('inbound.inbox')
          .set({ body_hash: null })
          .where('lead_source_id', 'is not', null)
          .where('body_hash', 'is not', null)
          .where('received_at', '<=', new Date(now.getTime() - BODY_HASH_KEPT_MS))
          .execute();
        // M15-L2 (PADR-106): the lead log's counts of attempts that never got in are kept 90 days
        let countsLeft = false;
        if (await leadLogReady(tx)) {
          await tx.db
            .deleteFrom('inbound.intake_count')
            .where('hour', '<', new Date(now.getTime() - INTAKE_COUNT_DAYS * DAY_MS))
            .execute();
          countsLeft =
            (await tx.db
              .selectFrom('inbound.intake_count')
              .select('owner_id')
              .limit(1)
              .executeTakeFirst()) !== undefined;
        }
        // every row left counts, protected ones too, so the chain comes back for them
        const left = await tx.db
          .selectFrom('inbound.hosted_submission')
          .select('inbox_id')
          .limit(1)
          .executeTakeFirst();
        // a body hash left: the chain comes back when the earliest of them is 24 hours old (never later than a day)
        const earliestHash = await tx.db
          .selectFrom('inbound.inbox')
          .select((eb) => eb.fn.min('received_at').as('at'))
          .where('lead_source_id', 'is not', null)
          .where('body_hash', 'is not', null)
          .executeTakeFirst();
        const hashDue =
          earliestHash?.at == null
            ? undefined
            : Math.min(
                DAY_MS,
                Math.max(
                  BODY_HASH_RECHECK_MIN_MS,
                  new Date(earliestHash.at).getTime() + BODY_HASH_KEPT_MS - now.getTime(),
                ),
              );
        if (purged >= HOSTED_ANSWERS_PURGE_BATCH)
          await scheduleHostedAnswersPurge(
            tx,
            registryOf(),
            deps.clock,
            d.correlationId,
            HOSTED_ANSWERS_PURGE_SOON_MS,
          );
        else if (left || countsLeft || hashDue !== undefined)
          await scheduleHostedAnswersPurge(tx, registryOf(), deps.clock, d.correlationId, hashDue ?? DAY_MS);
        await ctx.completeIn(tx);
        return { purged, expiring: Number(expiring.rows[0]?.n ?? 0) };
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
