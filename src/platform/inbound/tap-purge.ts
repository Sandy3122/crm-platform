// The deletion of unused WhatsApp codes (M16-06; PADR-101). A tap on a business's marked WhatsApp link stores the hash of a code
// with the visit (inbound.whatsapp_tap) for at most 7 days. The message that carries the code takes its row at once (06b); a code
// nobody sent is deleted here when its time is over, with its visit. M15-S7 (S7-3): the same kind deletes the unused visits of a
// website's own visitor id (inbound.whatsapp_site_visit, schema 108) by their `expires_at`, in the same run.
//
//  * Armed by the worker's hourly check whenever an expired code is there and no run is waiting or running, so a code is gone at
//    most about an hour after its end (no once-a-day rule). A full batch comes back in a minute. A dead item is said, and the
//    next one is armed a day after it.
//  * Suspended: runs. Maintenance: waits (a restore or a move may be running) and catches up after. Offboarding: does not run;
//    the tenant's rows are deleted as a whole. Moved to another tenant: runs, as the raw-message clearing (raw-purge.ts).
//  * crm_app may not update a tap (no row can be changed), so it cannot lock one either (`for update ... skip locked` needs the
//    update right). A plain batched delete it is: at worst it waits for the one message that is taking a code at that moment,
//    and a message waits only for a code that had expired anyway.
// Alerts, logs and the work item hold ids and counts only: never a code, its hash or a visit.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../tenancy/suspension.ts';
import { enqueue, releaseForMovedOut, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { websiteWhatsappReady } from './websites.ts';

export const WHATSAPP_TAP_PURGE_KIND = 'inbound.purge_whatsapp_taps';
export const WHATSAPP_TAP_PURGE_BATCH = 1_000;
export const WHATSAPP_TAP_PURGE_SOON_MS = 60_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'purge_whatsapp_taps';

export interface TapPurgeAlert {
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function tapPurgeAlert(logger: Logger, metrics: MetricsRegistry): TapPurgeAlert {
  const purged = metrics.counter('whatsapp_taps_purged_total');
  const dead = metrics.counter('whatsapp_tap_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    purged({ tenantId, workItemId, count }) {
      purged.inc({}, count);
      line(tenantId, workItemId).info('inbound.whatsapp_taps_purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'whatsapp_tap_expired',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('inbound.whatsapp_tap_purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

/**
 * an unused code, or (M15-S7) an unused visit of a website's own visitor id, whose time is over (indexes whatsapp_tap_expires
 * and whatsapp_site_visit_expires). The site visits exist from schema 108; on 107 only the codes are looked at.
 */
const expired = (now: Date, sites: boolean) =>
  sites
    ? sql<boolean>`(exists (select 1 from inbound.whatsapp_tap where expires_at <= ${now})
                or exists (select 1 from inbound.whatsapp_site_visit where expires_at <= ${now}))`
    : sql<boolean>`exists (select 1 from inbound.whatsapp_tap where expires_at <= ${now})`;

/**
 * Delete at most `batch` expired codes and at most `batch` expired site visits (M15-S7). Answers how many in all, and whether
 * more may be due.
 */
export async function purgeWhatsAppTaps(
  tx: TenantTx,
  now: Date,
  batch = WHATSAPP_TAP_PURGE_BATCH,
): Promise<{ purged: number; more: boolean }> {
  const r = await sql<{ n: number }>`
    with due as (
      select tenant_id, code_hash from inbound.whatsapp_tap
       where expires_at <= ${now}
       order by expires_at
       limit ${batch}
    ), gone as (
      delete from inbound.whatsapp_tap t using due
       where t.tenant_id = due.tenant_id and t.code_hash = due.code_hash
      returning 1
    ) select count(*)::int as n from gone`.execute(tx.db);
  const codes = r.rows[0]?.n ?? 0;
  const sites = await websiteWhatsappReady(tx);
  let visits = 0;
  if (sites) {
    const v = await sql<{ n: number }>`
      with due as (
        select tenant_id, id from inbound.whatsapp_site_visit
         where expires_at <= ${now}
         order by expires_at
         limit ${batch}
      ), gone as (
        delete from inbound.whatsapp_site_visit t using due
         where t.tenant_id = due.tenant_id and t.id = due.id
        returning 1
      ) select count(*)::int as n from gone`.execute(tx.db);
    visits = v.rows[0]?.n ?? 0;
  }
  const purged = codes + visits;
  if (codes === batch || visits === batch) return { purged, more: true };
  // this transaction sees its own rows deleted, so one still here came while it ran
  const left = await sql<{ left: boolean }>`select ${expired(now, sites)} as left`.execute(tx.db);
  return { purged, more: left.rows[0]?.left === true };
}

/**
 * The worker's hourly call for each runnable tenant and each one being offboarded (where only a moved-out one is armed). Arms a
 * run when an expired code is there and no run waits or runs (a dead one holds the next back for a day); answers whether it did.
 */
export async function ensureWhatsAppTapPurge(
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
  if (movedOut) await releaseForMovedOut(tx, registry, WHATSAPP_TAP_PURGE_KIND);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const due = await sql<{ due: boolean }>`
    select ${expired(now, await websiteWhatsappReady(tx))} and not exists (
      select 1 from platform.work_item
       where kind = ${WHATSAPP_TAP_PURGE_KIND}
         and (state in ('ready', 'claimed') or (state = 'dead' and claimed_at > ${dayAgo}))) as due`.execute(
    tx.db,
  );
  if (!due.rows[0]?.due) return false;
  await enqueue(tx, registry, clock, {
    kind: WHATSAPP_TAP_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
    runsWhenMovedOut: movedOut,
  });
  return true;
}

export function whatsAppTapPurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: TapPurgeAlert | undefined;
}): WorkKind {
  return {
    name: WHATSAPP_TAP_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still deletes the same expired codes' },
    // the export does not hold the codes (not-exported.ts), so it changes nothing an export holds
    pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true, besideExport: 'harmless' },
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
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const standing = await clearingStandingIn(tx);
        if (standing === 'closed' || standing === 'maintenance') return 'not_now' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await purgeWhatsAppTaps(tx, now);
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: WHATSAPP_TAP_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + WHATSAPP_TAP_PURGE_SOON_MS),
            runsWhenMovedOut: standing === 'moved_out',
          });
        await ctx.completeIn(tx);
        return r.purged;
      });
      // the worker's next hourly check arms a fresh item, held until maintenance ends
      if (purged === 'not_now') return { status: 'dropped', reason: 'tenant_paused' };
      // after the commit: a rolled-back or fenced run says nothing
      if (purged > 0)
        deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count: purged });
      return { status: 'done' };
    },
  };
}

/** Registers the deletion (the composition root: the API and the worker alike; the worker arms and runs it). */
export function registerWhatsAppTapPurge(
  registry: WorkRegistry,
  deps: { clock: Clock; alert?: TapPurgeAlert },
): void {
  registry.register(whatsAppTapPurgeKind({ ...deps, registry: () => registry }));
}
