// A Meta lead in the inbox becomes a Contact and an Inquiry (PADR-045 `05c` 296, 300; PADR-037; M5-06).
//
// The inbox entry is only a pointer (the webhook's or the sweep's), so the lead is read from Meta here, in three steps:
//   1. a short transaction reads the entry and its route (and the route's default Location);
//   2. OUTSIDE any transaction, the route's own channel (resolved with this tenant and this route, never the Page id
//      alone) reads the lead: no database lock is held during a vendor call;
//   3. one transaction locks the entry, checks it is still unprocessed and its route still active, applies the
//      tenant's map, hands the result to the intake port (the modules), keeps the unmapped answers and marks it done.
// A Page not connected (no token, no permission) HOLDS the entry: it is asked again in an hour, never marked done, so
// a lead stored before its connection works is processed once it does. Meta's `not_found` is ambiguous (also "no
// permission"), so it is retried and then goes to the dead letters (`clinic_needs_attention`), never dropped.
// Nothing here logs a value; the answers live only in this run.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { isLeadAdsError } from '../leadads/errors.ts';
import type { Lead, LeadAdsResolver } from '../leadads/types.ts';
import type { Logger, MetricsRegistry } from '../log/index.ts';
import type { Outcome, WorkContext, WorkRegistry } from '../work/index.ts';
import { loadFormMap, recordUnmapped, withoutRestrictedValues } from './form-map-store.ts';
import { applyFormMap } from './form-mapping.ts';
import { placementOf, recordLeadOutcome } from './lead-outcome.ts';
import type { LeadIntakePort } from './port.ts';

/** How long a lead waits when its Page is not connected (no token or no permission) before it is asked again. */
export const NOT_CONNECTED_WAIT_MS = 3_600_000;
/** Quick retries of a failing vendor read before the lead waits an hour between tries. */
export const VENDOR_FAST_RETRIES = 3;
const ID = /^[0-9A-Za-z_]{1,64}$/;

export interface LeadWiring {
  /** the route's own channel (src/platform/leadads/sweep.ts says what the resolver must guarantee) */
  readonly resolve: LeadAdsResolver;
  readonly intake: LeadIntakePort;
  /** the default Location of the route's connection (M5-04); null when there is none */
  readonly defaultLocation?: (tx: TenantTx, routeId: string) => Promise<string | null>;
  /** said when a lead made nothing because this clinic has it already (M12-05); the worker sets it */
  readonly alreadyHere?: LeadAlreadyHere;
}

export type LeadAlreadyHere = (info: { tenantId: string; workItemId: string; entryId: string }) => void;

/** One line and one counter, ids only: such an entry is processed without a `lead_outcome`, so nothing else would tell it. */
export function leadAlreadyHereNote(logger: Logger, metrics: MetricsRegistry): LeadAlreadyHere {
  const already = metrics.counter('inbound_leads_already_here_total');
  return ({ tenantId, workItemId, entryId }) => {
    already.inc();
    logger
      .with({ tenantId, correlationId: workItemId })
      .info('inbound.lead_already_here', { ref_id: entryId });
  };
}

const dead = (errorCode: string): Outcome => ({ status: 'dead', errorCode });

interface Pointer {
  readonly entryId: string;
  readonly leadId: string;
  readonly routeId: string;
  readonly pageExternalId: string;
  readonly defaultLocationId: string | null;
}

async function activeRoute(tx: TenantTx, routeId: string): Promise<{ externalId: string } | undefined> {
  const r = await tx.db
    .selectFrom('inbound.route')
    .select(['external_id'])
    .where('id', '=', routeId)
    .where('status', '=', 'active')
    .where('system', '=', 'meta_leadgen')
    .executeTakeFirst();
  return r && { externalId: r.external_id };
}

/** Runs one Meta lead entry. `done` and `dead` outcomes are final; the caller's runtime records the others. */
export async function processMetaLead(
  ctx: WorkContext,
  clock: Clock,
  registry: () => WorkRegistry,
  wiring: LeadWiring,
  entryId: string,
): Promise<Outcome> {
  // 1. what to read, in a short transaction
  const pointer = await ctx.inTenant(async (tx): Promise<Pointer | Outcome> => {
    const e = await tx.db
      .selectFrom('inbound.inbox')
      .select(['id', 'route_id', 'processed', 'vendor_event_id'])
      .where('id', '=', entryId)
      .executeTakeFirst();
    if (!e) return dead('inbox_entry_missing');
    if (e.processed) {
      await ctx.completeIn(tx);
      return { status: 'done' };
    }
    if (!e.route_id || !ID.test(e.vendor_event_id)) return dead('bad_lead_entry');
    const route = await activeRoute(tx, e.route_id);
    // a lead stored before its Page was disconnected cannot be read any more (the token is gone): said, never dropped
    if (!route) return dead('route_disconnected');
    return {
      entryId: e.id,
      leadId: e.vendor_event_id,
      routeId: e.route_id,
      pageExternalId: route.externalId,
      defaultLocationId: (await wiring.defaultLocation?.(tx, e.route_id)) ?? null,
    };
  });
  if ('status' in pointer) return pointer;

  // 2. the lead, outside any transaction
  let lead: Lead;
  try {
    const channel = await wiring.resolve({
      tenantId: ctx.item.tenantId,
      routeId: pointer.routeId,
      pageExternalId: pointer.pageExternalId,
    });
    lead = await channel.readLead(pointer.leadId);
  } catch (e) {
    const now = clock.now().getTime();
    if (isLeadAdsError(e)) {
      if (e.code === 'auth_failed' || e.code === 'permission_missing')
        return { status: 'reschedule', notBefore: new Date(now + NOT_CONNECTED_WAIT_MS) };
      if (e.code === 'rate_limited' && e.retryAt && e.retryAt.getTime() > now)
        return { status: 'reschedule', notBefore: e.retryAt };
    }
    // A vendor that keeps failing (unavailable, or Meta's ambiguous not_found) must never send a lead to the dead
    // letters, where nobody looks: a few quick retries, then once an hour, as the sweep does (milestone review H2).
    if (ctx.item.attempt <= VENDOR_FAST_RETRIES)
      return { status: 'retry', errorCode: isLeadAdsError(e) ? `lead_${e.code}` : 'lead_read_failed' };
    return { status: 'reschedule', notBefore: new Date(now + NOT_CONNECTED_WAIT_MS) };
  }

  // 3. the records, in one transaction with the completion
  let alreadyHere = false;
  const outcome = await ctx.inTenant(async (tx) => {
    const locked = await tx.db
      .selectFrom('inbound.inbox')
      .select(['processed'])
      .where('id', '=', pointer.entryId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return dead('inbox_entry_missing');
    if (locked.processed) {
      await ctx.completeIn(tx);
      return { status: 'done' as const };
    }
    if (!(await activeRoute(tx, pointer.routeId))) return dead('route_disconnected');
    const source = { routeId: pointer.routeId };
    const map = await loadFormMap(tx, source, lead.formId, pointer.defaultLocationId);
    const intake = applyFormMap(lead.answers, lead.consents, map);
    const result = await wiring.intake.createLead({
      tx,
      registry: registry(),
      correlationId: ctx.item.id,
      intake,
      sourceCategory: lead.isOrganic === true ? 'organic_social' : 'meta_ads',
      channel: 'meta_form',
      attribution: {
        formId: lead.formId,
        adId: lead.adId,
        adsetId: lead.adsetId,
        campaignId: lead.campaignId,
        campaignName: lead.campaignName ?? null,
        adsetName: lead.adsetName ?? null,
        adName: lead.adName ?? null,
        organic: lead.isOrganic === true,
      },
      leadRef: lead.leadId,
      consentSource: 'meta_lead_form',
      // never later than now: a vendor clock ahead of ours must not date the first touch or consent in the future
      submittedAt: new Date(Math.min(lead.createdAt.getTime(), clock.now().getTime())),
    });
    // A lead with no usable phone or e-mail is not dropped: it goes to the clinic's dead letters (the pointer stays,
    // the lead can be read again), never `done` with nothing made (isolation review M1)
    if (result.outcome === 'not_identified') return dead('lead_not_identified');
    alreadyHere = result.outcome === 'already_here';
    // what the lead made, counted on the entry (ids and a code only, isolation review M3); a lead that was already here made
    // nothing, and its unmapped answers were listed the first time
    // M15-L1 (schema 109): a lead already here is noted too, and a made one with its lead and field names, for the lead log
    await recordLeadOutcome(tx, pointer.entryId, {
      outcome: result.outcome,
      ...(result.outcome === 'created'
        ? {
            inquiryId: result.inquiryId,
            contactNew: result.newContact,
            placement: placementOf(map, lead.answers, lead.consents, [
              ...intake.unmapped,
              ...(result.unmapped ?? []),
            ]),
          }
        : result.outcome === 'already_here' && result.inquiryId !== undefined
          ? // M15-L5b: the Lead that was already here, so the log links it like a made one
            { inquiryId: result.inquiryId }
          : {}),
    });
    // Unmapped answers are listed for the admin. Raw values are kept only with a Contact (so an erasure can find and
    // remove them); without one only the field and the reason are kept (counts); an erased person's lead keeps nothing.
    if (result.outcome !== 'erased' && result.outcome !== 'already_here')
      await recordUnmapped(tx, {
        source,
        formId: lead.formId,
        inboxId: pointer.entryId,
        contactId: result.outcome === 'created' ? result.contactId : null,
        unmapped:
          result.outcome === 'created'
            ? [
                // the mapper's entries are keyed by the question (checked against the map); the intake's own are
                // already safe (it lists a field it may not fill without the value)
                ...(await withoutRestrictedValues(tx, map, intake.unmapped)),
                ...(result.unmapped ?? []),
              ]
            : intake.unmapped.map((u) => ({ ...u, values: [] })),
      });
    await tx.db
      .updateTable('inbound.inbox')
      .set({ processed: true, processed_at: clock.now() })
      .where('id', '=', pointer.entryId)
      .where('processed', '=', false)
      .execute();
    await ctx.completeIn(tx);
    return { status: 'done' as const };
  });
  // after the commit: a try that was rolled back is not counted
  if (alreadyHere)
    wiring.alreadyHere?.({
      tenantId: ctx.item.tenantId,
      workItemId: ctx.item.id,
      entryId: pointer.entryId,
    });
  return outcome;
}
