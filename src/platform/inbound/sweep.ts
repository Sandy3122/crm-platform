// Sweep of lost webhooks (PADR-045): once an hour per connected Page, read the vendor's own list of leads from
// the last 48 hours and enter whatever the inbox lacks, marked source 'sweep'. The vendor call is behind a seam
// (VendorLeadLister): tests give a fake; the real lister over the Meta Graph client is src/platform/leadads/sweep.ts (M5-03).
// WhatsApp has no list call, so it gets only an absence-of-traffic alert (not built here).
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { BoundLogger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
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
}

/** The production alert: one event code and one counter, IDs and numbers only. */
export function sweepAlert(log: BoundLogger, metrics: MetricsRegistry): SweepAlert {
  const failing = metrics.counter('inbound_sweep_failing_total');
  return {
    failing({ consecutive, routeId }) {
      failing.inc();
      log.warn('inbound.sweep_failing', {
        count: consecutive,
        ref_id: routeId,
        reason_code: 'sweep_vendor_error',
      });
    },
  };
}

export interface VendorLead {
  leadId: string;
  createdAt: Date;
  payload: unknown;
}

/** The vendor's own list of leads for one Page (Meta: every form of the Page, filtered by time created). */
export interface VendorLeadLister {
  listLeads(args: { routeId?: string; pageExternalId: string; since: Date }): Promise<VendorLead[]>;
}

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

export function inboundSweepKind(
  clock: Clock,
  lister: VendorLeadLister,
  registry: () => WorkRegistry,
  alert?: SweepAlert,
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
    leaseMs: 120_000,
    timeoutMs: 60_000,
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
      let leads: VendorLead[];
      try {
        leads = await lister.listLeads({
          routeId,
          pageExternalId: route.external_id,
          since: new Date(now.getTime() - SWEEP_LOOKBACK_MS),
        });
      } catch {
        // A third failure in a row (attempt counts this chain of tries; a success makes a fresh item) is an alert,
        // then once an hour while it lasts. Nothing from the error is kept.
        if (ctx.item.attempt >= SWEEP_ALERT_AFTER) alert?.failing({ consecutive: ctx.item.attempt, routeId });
        // Retry a few times with backoff, then keep trying once an hour: the sweep must never end in the dead
        // letters, or that Page would silently stop being swept. Nothing is kept from the error text.
        if (ctx.item.attempt <= SWEEP_FAST_RETRIES)
          return { status: 'retry', errorCode: 'sweep_vendor_error' };
        return { status: 'reschedule', notBefore: new Date(now.getTime() + SWEEP_INTERVAL_MS) };
      }
      return ctx.inTenant(async (tx) => {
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
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
