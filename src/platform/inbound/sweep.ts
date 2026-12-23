// Sweep of lost webhooks (PADR-045): once an hour per connected Page, read the vendor's own list of leads from
// the last 48 hours and enter whatever the inbox lacks, marked source 'sweep'. The vendor call is behind a seam
// (VendorLeadLister): tests give a fake; the real lister over the Meta Graph client is src/platform/leadads/sweep.ts (M5-03).
// WhatsApp has no list call, so it gets only an absence-of-traffic alert (not built here).
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import { dropWaiting, enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { storeInboxEntry } from './index.ts';
import { enqueueInboxProcessing } from './process.ts';

export const INBOUND_SWEEP_KIND = 'inbound.sweep_leads';
export const SWEEP_LOOKBACK_MS = 48 * 3_600_000;
export const SWEEP_INTERVAL_MS = 3_600_000;
const SWEEP_FAST_RETRIES = 3;
/** Alert from the third failed attempt in a row for one Page (a success starts a fresh item, so it resets the count). */
export const SWEEP_ALERT_AFTER = 3;

/** Told when a Page's sweep keeps failing; the vendor error text is never passed on. */
export interface SweepAlert {
  failing(info: { consecutive: number; routeId: string }): void;
  /**
   * The vendor listed items that could not be read (no id, no time, another form): they are not stored. Every item
   * skipped would look like "no new leads", so it is said out loud (count and route id only). Optional for older alerts.
   */
  skipped?(info: { count: number; routeId: string }): void;
  /** The Page's read health could not be written (route id and a code only); the sweep goes on. Optional. */
  healthNotWritten?(info: { routeId: string }): void;
}

/**
 * What the sweep tells the connection about each vendor read (M5-04 condition (v): health is written by the sweep's
 * success and failure paths only). Each call runs in its own short tenant transaction, never the storing one, and a
 * failure is said, never thrown: a write that cannot be made must not fail or stall the sweep.
 */
export interface SweepReadHealth {
  ok(tx: TenantTx, routeId: string, at: Date): Promise<void>;
  failed(tx: TenantTx, routeId: string, error: unknown): Promise<void>;
}

/** What the first sweep of a Page after the opening of a moved clinic needs (M12-02c; src/platform/leadads/first-sweep.ts). */
export interface FirstSweep {
  /** the opening whose leads no sweep of this Page has stored yet; null: this is an ordinary sweep */
  openingOf(tx: TenantTx, routeId: string): Promise<Date | null>;
  /** in the transaction that stores the leads and completes the item, so a run that failed anywhere is no success */
  succeeded(tx: TenantTx, routeId: string, opening: Date, correlationId: string): Promise<void>;
}

/** The production alert: one event code and one counter, IDs and numbers only. */
export function sweepAlert(log: BoundLogger, metrics: MetricsRegistry): SweepAlert {
  const failing = metrics.counter('inbound_sweep_failing_total');
  const skipped = metrics.counter('inbound_sweep_items_skipped_total');
  return {
    skipped({ count, routeId }) {
      skipped.inc({}, count);
      log.warn('inbound.sweep_items_skipped', {
        count,
        ref_id: routeId,
        reason_code: 'vendor_item_unreadable',
      });
    },
    failing({ consecutive, routeId }) {
      failing.inc();
      log.warn('inbound.sweep_failing', {
        count: consecutive,
        ref_id: routeId,
        reason_code: 'sweep_vendor_error',
      });
    },
    healthNotWritten({ routeId }) {
      log.warn('inbound.sweep_health_not_written', { ref_id: routeId, reason_code: 'health_write_failed' });
    },
  };
}

export interface VendorLead {
  leadId: string;
  createdAt: Date;
  payload: unknown;
}

/**
 * The vendor's own list of leads for one Page (Meta: every form of the Page, filtered by time created). It is given
 * the work item's tenant and route, so it finds that route's own connection and token in that tenant only, never by
 * the Page id alone (M5-03 isolation review). `deadline`: stop and throw before it, so the run never times out.
 */
export interface VendorLeadLister {
  listLeads(args: {
    tenantId: string;
    routeId: string;
    pageExternalId: string;
    since: Date;
    deadline: Date;
    /** called with the number of listed items that could not be read; the sweep alerts on it */
    onSkipped?: (count: number) => void;
  }): Promise<VendorLead[]>;
}

/** How long one run may spend on the vendor: well inside the kind's timeout, so a slow Page retries, never dies. */
export const SWEEP_VENDOR_BUDGET_MS = 240_000;

/** Start the hourly sweep for a connected Page. Call it where the route is connected (the M5-04 Page connect). */
export async function scheduleSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  routeId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: INBOUND_SWEEP_KIND,
    correlationId,
    refType: 'inbound_route',
    refId: routeId,
    dedupeKey: `sweep:${routeId}`,
    ...(notBefore ? { notBefore } : {}),
  });
}

/**
 * Start the hourly sweep of a Page unless its chain is alive (an item waiting or running): a repeated connect step or a
 * reconnect repairs a Page whose chain ended, and never starts a second chain beside a running one (whose own
 * reschedule would then clash with the waiting copy).
 */
export async function ensureSweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  routeId: string,
  correlationId: string,
): Promise<void> {
  const alive = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('kind', '=', INBOUND_SWEEP_KIND)
    .where('dedupe_key', '=', `sweep:${routeId}`)
    .where('state', 'in', ['ready', 'claimed'])
    .executeTakeFirst();
  if (!alive) await scheduleSweep(tx, registry, clock, routeId, correlationId);
}

/**
 * End the hourly sweep of a Page whose route was disconnected (the M5-04 Page remove), in the remove's tenant
 * transaction: the waiting item is dropped at once (`route_not_sweepable`, as the kind itself would record it), so a
 * removed Page leaves nothing queued. An item already claimed sees the disconnected route and drops itself.
 */
export async function endSweep(tx: TenantTx, clock: Clock, routeId: string): Promise<void> {
  await dropWaiting(tx, clock, {
    kind: INBOUND_SWEEP_KIND,
    dedupeKey: `sweep:${routeId}`,
    reason: 'route_not_sweepable',
  });
}

export function inboundSweepKind(
  clock: Clock,
  lister: VendorLeadLister,
  registry: () => WorkRegistry,
  alert?: SweepAlert,
  /** called in the storing transaction of a successful run (M5-05: ask for the Page's form questions to be read) */
  afterSweep?: (tx: TenantTx, routeId: string, correlationId: string) => Promise<void>,
  /** the Page's read health (M5-04 (v)); absent for a system without one */
  readHealth?: SweepReadHealth,
  /** absent for a system no clinic is moved in */
  first?: FirstSweep,
): WorkKind {
  return {
    name: INBOUND_SWEEP_KIND,
    pool: 'b',
    priority: 2,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'the next hourly sweep covers the same 48 hours, but a late one is still right',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 900_000 },
    // a Page with many forms makes many sequential calls (each up to 15 s): the lister stops at its budget, well
    // inside this timeout, so a slow Page goes through the catch below (retry, then hourly) and never dead-letters
    leaseMs: 360_000,
    timeoutMs: 300_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'inbound_route' || !details.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const routeId = details.refId;
      const route = await ctx.inTenant((tx) =>
        tx.db
          .selectFrom('inbound.route')
          .select(['external_id', 'system', 'status'])
          .where('id', '=', routeId)
          .executeTakeFirst(),
      );
      // "record not found" is an error, not "nothing to do" (PADR-019)
      if (!route) return { status: 'dead', errorCode: 'route_missing' };
      // a disconnected Page, or a system with no list call, is not swept and is not scheduled again
      if (route.status !== 'active' || route.system !== 'meta_leadgen')
        return { status: 'dropped', reason: 'route_not_sweepable' };

      const now = clock.now();
      // the Page's read health, in its own short transaction: a write that fails is said, never thrown (M5-04 (v))
      const noteHealth = async (write: (tx: TenantTx) => Promise<void>): Promise<void> => {
        try {
          await ctx.inTenant(async (tx) => {
            // fenced by attempt: a timed-out attempt that is still running never writes over a newer run (review 2026-11-28)
            if (!(await ctx.stillClaimedIn(tx))) return;
            await write(tx);
          });
        } catch {
          alert?.healthNotWritten?.({ routeId });
        }
      };
      // the operator was told "comes by itself" counted from the opening, so a late or repeated first sweep asks from there
      const opening = first ? await ctx.inTenant((tx) => first.openingOf(tx, routeId)) : null;
      const from = Math.min(now.getTime(), opening?.getTime() ?? now.getTime());
      let leads: VendorLead[];
      try {
        leads = await lister.listLeads({
          tenantId: ctx.item.tenantId,
          routeId,
          pageExternalId: route.external_id,
          since: new Date(from - SWEEP_LOOKBACK_MS),
          deadline: new Date(now.getTime() + SWEEP_VENDOR_BUDGET_MS),
          onSkipped: (count) => {
            if (count > 0) alert?.skipped?.({ count, routeId });
          },
        });
      } catch (e) {
        if (readHealth) await noteHealth((tx) => readHealth.failed(tx, routeId, e));
        // A third failure in a row (attempt counts this chain of tries; a success makes a fresh item) is an alert,
        // then once an hour while it lasts. Nothing from the error is kept.
        if (ctx.item.attempt >= SWEEP_ALERT_AFTER) alert?.failing({ consecutive: ctx.item.attempt, routeId });
        // a throttled vendor names when to come back: wait until then instead of the short backoff
        const retryAt = (e as { retryAt?: unknown } | null)?.retryAt;
        if (retryAt instanceof Date && retryAt.getTime() > now.getTime())
          return { status: 'reschedule', notBefore: retryAt };
        // Retry a few times with backoff, then keep trying once an hour: the sweep must never end in the dead
        // letters, or that Page would silently stop being swept. Nothing is kept from the error text.
        if (ctx.item.attempt <= SWEEP_FAST_RETRIES)
          return { status: 'retry', errorCode: 'sweep_vendor_error' };
        return { status: 'reschedule', notBefore: new Date(now.getTime() + SWEEP_INTERVAL_MS) };
      }
      if (readHealth) await noteHealth((tx) => readHealth.ok(tx, routeId, now));
      return ctx.inTenant(async (tx) => {
        // The route may have been disconnected (and the Page connected by another tenant) while the vendor was read:
        // read it again in the storing transaction, so no lead is stored for a Page this tenant no longer has
        // (isolation review). Not FOR SHARE: that needs UPDATE rights, which crm_app must not have on routes. What is
        // left is a window of milliseconds between this read and the commit, instead of the whole vendor call.
        const still = await tx.db
          .selectFrom('inbound.route')
          .select('id')
          .where('id', '=', routeId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        // dropped, not done: the runtime records it; nothing was stored and no next sweep is scheduled
        if (!still) return { status: 'dropped' as const, reason: 'route_not_sweepable' };
        for (const lead of leads) {
          // a lead the database would refuse must not stop the sweep (a failed statement aborts the transaction)
          if (lead.leadId.length > 255 || JSON.stringify(lead.payload).length > 60_000) continue;
          const entry = await storeInboxEntry(tx, {
            routeId,
            system: 'meta_leadgen',
            vendorEventId: lead.leadId,
            eventType: 'leadgen',
            payload: lead.payload,
            source: 'sweep',
            receivedAt: clock.now(),
          });
          if (!entry.duplicate) await enqueueInboxProcessing(tx, registry(), clock, entry.id, ctx.item.id);
        }
        await scheduleSweep(
          tx,
          registry(),
          clock,
          routeId,
          ctx.item.id,
          new Date(now.getTime() + SWEEP_INTERVAL_MS),
        );
        await afterSweep?.(tx, routeId, ctx.item.id);
        if (first && opening) await first.succeeded(tx, routeId, opening, ctx.item.id);
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
