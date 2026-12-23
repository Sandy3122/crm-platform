// The real lister behind the hourly lead sweep (PADR-045 `05c` 297; M5-03). Each run lists the Page's forms again (a
// form created since the last run is swept too), then each form's leads created in the window, through LeadAdsChannel.
//
// What it hands the sweep is the same pointer the webhook carries (lead id, Page, form, ad, time), never the answers:
// the inbox holds no personal data whichever way a lead arrived, and processing reads the lead itself (M5-06).
// A form list or a lead list that cannot be read in full is an error, so the sweep retries and alerts: a short list
// that looked complete would lose leads silently.
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { otherHolders } from '../inbound/index.ts';
import {
  inboundSweepKind,
  type SweepAlert,
  type VendorLead,
  type VendorLeadLister,
} from '../inbound/sweep.ts';
import { sameClinic } from '../tenancy/moved-out.ts';
import type { WorkRegistry } from '../work/index.ts';
import { recordPageRead, recordPageReadFailure } from './connection.ts';
import { LeadAdsError } from './errors.ts';
import { enqueueQuestionRead, type QuestionAlert, readFormQuestionsKind } from './questions.ts';
import type { LeadAdsResolver } from './types.ts';

export type { LeadAdsResolver } from './types.ts';

/** Until a Page connection exists (M5-04) every route answers "not connected": the sweep retries and alerts. */
export const notConnectedResolver: LeadAdsResolver = async () => {
  throw new LeadAdsError('auth_failed');
};

/** The earliest moment a Page's sweep may ask for: `since`, or later (see `createSweepStart`). */
export type SweepStart = (route: {
  tenantId: string;
  routeId: string;
  pageExternalId: string;
  since: Date;
}) => Promise<Date>;

/**
 * M12-02e. A Page can go from one tenant to another. Meta gives its leads of the last 48 hours to whoever has a token for it, so a
 * sweep would hand the new tenant leads made while the Page was another clinic's, or nobody's after that. Such a tenant's sweep
 * begins at its own connect. Not when no other tenant ever had the Page, and not between the two tenants of one move.
 */
export function createSweepStart(db: Database): SweepStart {
  return async ({ tenantId, routeId, pageExternalId, since }) => {
    const own = await db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.meta_page_connection')
        .select('connected_at')
        .where('route_id', '=', routeId)
        .executeTakeFirst(),
    );
    const connectedAt = own ? new Date(own.connected_at as string | Date) : null;
    if (connectedAt === null || connectedAt.getTime() <= since.getTime()) return since;
    const holders = await db.withRouter((tx) => otherHolders(tx, 'meta_leadgen', pageExternalId, tenantId));
    for (const other of holders) if (!(await sameClinic(db, tenantId, other))) return connectedAt;
    return since;
  };
}

export function createLeadLister(
  resolve: LeadAdsResolver,
  clock: Clock,
  start?: SweepStart,
): VendorLeadLister {
  return {
    async listLeads({ tenantId, routeId, pageExternalId, since: lookback, deadline, onSkipped }) {
      // stop before the run's budget, never in the middle of the kind's timeout (that would skip the sweep's catch)
      const inTime = () => {
        if (clock.now().getTime() >= deadline.getTime()) throw new LeadAdsError('unavailable');
      };
      inTime();
      const channel = await resolve({ tenantId, routeId, pageExternalId });
      const since = start ? await start({ tenantId, routeId, pageExternalId, since: lookback }) : lookback;
      inTime();
      const forms = await channel.listForms(pageExternalId, { deadline });
      const out: VendorLead[] = [];
      for (const form of forms) {
        inTime();
        const page = await channel.listLeads({ formId: form.formId, since, deadline });
        if (page.skipped > 0) onSkipped?.(page.skipped);
        // a short list that looked complete would lose leads silently: retry and alert instead. A form with more
        // than the client's cap (5,000) in 48 hours cannot be swept in one run and alerts each hour (stated, accepted)
        if (!page.complete) throw new LeadAdsError('unavailable');
        for (const lead of page.leads)
          out.push({
            leadId: lead.leadId,
            createdAt: lead.createdAt,
            // the webhook's own shape (docs/status/META-LEADADS-FACTS.md section 1): a pointer, no answers; the form
            // is the one we asked about, never a value from the answer
            payload: {
              leadgen_id: lead.leadId,
              page_id: pageExternalId,
              form_id: form.formId,
              ...(lead.adId ? { ad_id: lead.adId } : {}),
              created_time: Math.floor(lead.createdAt.getTime() / 1000),
            },
          });
      }
      return out;
    },
  };
}

/** Registers the hourly sweep kind with the real lister. The API and the worker both call this (same ports). */
export function registerLeadSweep(
  registry: WorkRegistry,
  deps: {
    clock: Clock;
    resolve: LeadAdsResolver;
    /** absent only where no real Page can be read (tests of the sweep itself) */
    start?: SweepStart;
    alert?: SweepAlert;
    questionAlert?: QuestionAlert;
  },
): void {
  registry.register(
    inboundSweepKind(
      deps.clock,
      createLeadLister(deps.resolve, deps.clock, deps.start),
      () => registry,
      deps.alert,
      // after each successful sweep, the Page's form questions are read again (M5-05): new ones are listed for mapping
      (tx, routeId, correlationId) => enqueueQuestionRead(tx, registry, deps.clock, routeId, correlationId),
      // each read writes the Page's health and last success (M5-04 condition (v); M5 exit demo D2)
      { ok: recordPageRead, failed: recordPageReadFailure },
    ),
  );
  registry.register(readFormQuestionsKind(deps.clock, deps.resolve, deps.questionAlert));
}
