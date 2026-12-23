// The 30-day clearing of raw incoming WhatsApp messages (M12-21; owner's answer of 2026-12-22, for every tenant). The text
// a clinic works with is on the staff thread; the raw copy in `inbound.inbox` is blanked 30 days after it arrived.
//
//  * WhatsApp messages only (`gallabox`, `whatsapp`). Meta leads and website entries in the same table are not touched:
//    the owner's answer did not name them.
//  * Only PROCESSED messages. One that is still not processed after 30 days (a paused connection, a dead letter) is a
//    patient's message nobody has seen: it is left as it is and said once a day (`inbound.raw_messages_unprocessed`, a
//    warning with the tenant and a count, and a gauge), until somebody deals with it.
//  * What became of our own message, kept in maintenance (delivery-notice.ts), is cleared like a message. A moved-out clinic never
//    processes one, so there it is cleared after 30 days all the same, and it is not counted as unseen: the operator saw or accepted each failed
//    one before the new clinic opened (`set-up-reminders`, `messages_since_reminders`). Only a new clinic opened later than those 30 days
//    could miss one, about a message that is then a month old. A patient's own unread message is never cleared like that.
//  * The entry stays (its id, message id and times), so a webhook that is repeated later still stores nothing new.
//  * One item per tenant and day. The worker arms it every hour when the tenant has an old raw message and no run in the
//    last day (a dead one counts), so a new tenant, a restart or a dead item needs nothing else. A full
//    batch comes back in five minutes.
//  * Suspended: runs (messages keep arriving and being processed then; keeping them longer helps nobody). Maintenance:
//    waits, and catches up afterwards. Offboarding: does not run; the tenant's rows are deleted as a whole.
//  * Moved to another tenant (`moved_out_at`, M12-07): runs in maintenance and while offboarding, because that tenant never
//    opens again; until its deletion begins (step 5). The mark is read again by every run: after a cancelled move the
//    clinic is an ordinary one, and an item armed before waits like any other.
// Alerts, logs and the work item hold ids and counts only.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../tenancy/suspension.ts';
import {
  enqueue,
  ranWithinADay,
  releaseForMovedOut,
  type WorkKind,
  type WorkRegistry,
} from '../work/index.ts';
import { DELIVERY_NOTICE } from './event-types.ts';
import { blankRawMessages, STILL_RAW } from './raw-messages.ts';

export const RAW_MESSAGE_PURGE_KIND = 'inbound.purge_raw_messages';
export const RAW_MESSAGE_TTL_DAYS = 30;
export const RAW_MESSAGE_PURGE_BATCH = 500;
export const RAW_MESSAGE_PURGE_SOON_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'raw_message_purge';

export interface RawPurgeAlert {
  cleared(info: { tenantId: string; workItemId: string; count: number }): void;
  /** how many messages older than 30 days were never processed and are still there (0 = none): somebody must look */
  unprocessed(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function rawPurgeAlert(logger: Logger, metrics: MetricsRegistry): RawPurgeAlert {
  const cleared = metrics.counter('inbound_raw_messages_cleared_total');
  // the number now, over the tenants this process looked at last (a tenant id is never a metric label)
  const unprocessed = metrics.gauge('inbound_raw_messages_unprocessed');
  const perTenant = new Map<string, number>();
  const dead = metrics.counter('inbound_raw_message_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    cleared({ tenantId, workItemId, count }) {
      cleared.inc({}, count);
      line(tenantId, workItemId).info('inbound.raw_messages_cleared', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'raw_message_retention',
      });
    },
    unprocessed({ tenantId, workItemId, count }) {
      if (count > 0) perTenant.set(tenantId, count);
      else perTenant.delete(tenantId);
      unprocessed.set([...perTenant.values()].reduce((a, b) => a + b, 0));
      if (count === 0) return;
      line(tenantId, workItemId).warn('inbound.raw_messages_unprocessed', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'never_processed',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('inbound.raw_message_purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

const cutoffOf = (now: Date): Date => new Date(now.getTime() - RAW_MESSAGE_TTL_DAYS * DAY_MS);

/**
 * The worker's hourly call for each runnable tenant and each one being offboarded (where only a moved-out one is armed).
 * Arms a run when one is due; answers whether it did.
 */
export async function ensureRawMessagePurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  // under the lock: the deletion (step 5) takes it alone before it empties the work queue, so nothing is armed after that
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const standing = await clearingStandingIn(tx);
  if (standing === 'closed') return false;
  const movedOut = standing === 'moved_out';
  if (movedOut) await releaseForMovedOut(tx, registry, RAW_MESSAGE_PURGE_KIND);
  const due = await sql<{ due: boolean }>`
    select exists (select 1 from inbound.inbox where ${STILL_RAW} and received_at < ${cutoffOf(now)})
       and not ${ranWithinADay(RAW_MESSAGE_PURGE_KIND, now)} as due`.execute(tx.db);
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, {
    kind: RAW_MESSAGE_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
    runsWhenMovedOut: movedOut,
  });
  return true;
}

export function rawMessagePurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: RawPurgeAlert | undefined;
}): WorkKind {
  return {
    name: RAW_MESSAGE_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still clears the same messages' },
    // it blanks stored messages, which an export holds (PADR-100)
    pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true, besideExport: 'counts' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    // the worker's next hourly check arms a fresh item; the dead one is said
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const cutoff = cutoffOf(now);
      const counts = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const standing = await clearingStandingIn(tx);
        if (standing === 'closed' || standing === 'maintenance') return 'not_now' as const;
        if (!(await ctx.stillClaimedIn(tx))) return undefined; // the pool records "fenced"
        // a row an erasure holds right now is skipped: the erasure blanks it
        const old = await sql<{ id: string }>`
          select id from inbound.inbox
           where ${STILL_RAW} and received_at < ${cutoff}
             and (processed or (${standing === 'moved_out'} and event_type = ${DELIVERY_NOTICE}))
           order by received_at
           limit ${RAW_MESSAGE_PURGE_BATCH}
             for update skip locked`.execute(tx.db);
        const cleared = await blankRawMessages(
          tx,
          deps.clock,
          old.rows.map((r) => r.id),
        );
        const full = old.rows.length === RAW_MESSAGE_PURGE_BATCH;
        if (full)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: RAW_MESSAGE_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + RAW_MESSAGE_PURGE_SOON_MS),
            runsWhenMovedOut: standing === 'moved_out',
          });
        // said once, by the day's last batch
        const waiting = full
          ? undefined
          : Number(
              (
                await sql<{ n: string }>`
                  select count(*)::text as n from inbound.inbox
                   where ${STILL_RAW} and not processed and event_type <> ${DELIVERY_NOTICE}
                     and received_at < ${cutoff}`.execute(tx.db)
              ).rows[0]?.n ?? 0,
            );
        await ctx.completeIn(tx);
        return { cleared, waiting };
      });
      // the worker's next hourly check arms a fresh item, held until maintenance ends
      if (counts === 'not_now') return { status: 'dropped', reason: 'tenant_paused' };
      // after the commit: a rolled-back or fenced run says nothing
      if (counts) {
        const at = { tenantId: ctx.item.tenantId, workItemId: ctx.item.id };
        if (counts.cleared > 0) deps.alert?.cleared({ ...at, count: counts.cleared });
        if (counts.waiting !== undefined) deps.alert?.unprocessed({ ...at, count: counts.waiting });
      }
      return { status: 'done' };
    },
  };
}

/** Registers the clearing (the composition root: the API and the worker alike; the worker arms and runs it). */
export function registerRawMessagePurge(
  registry: WorkRegistry,
  deps: { clock: Clock; alert?: RawPurgeAlert },
): void {
  registry.register(rawMessagePurgeKind({ ...deps, registry: () => registry }));
}
