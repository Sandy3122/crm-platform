// The real lister behind the hourly lead sweep (PADR-045 `05c` 297; M5-03). Each run lists the Page's forms again (a
// form created since the last run is swept too), then each form's leads created in the window, through LeadAdsChannel.
//
// What it hands the sweep is the same pointer the webhook carries (lead id, Page, form, ad, time), never the answers:
// the inbox holds no personal data whichever way a lead arrived, and processing reads the lead itself (M5-06).
// A form list or a lead list that cannot be read in full is an error, so the sweep retries and alerts: a short list
// that looked complete would lose leads silently.
import type { Clock } from '../clock/index.ts';
import {
  inboundSweepKind,
  type SweepAlert,
  type VendorLead,
  type VendorLeadLister,
} from '../inbound/sweep.ts';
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

export function createLeadLister(resolve: LeadAdsResolver, clock: Clock): VendorLeadLister {
  return {
    async listLeads({ tenantId, routeId, pageExternalId, since, deadline, onSkipped }) {
      // stop before the run's budget, never in the middle of the kind's timeout (that would skip the sweep's catch)
      const inTime = () => {
        if (clock.now().getTime() >= deadline.getTime()) throw new LeadAdsError('unavailable');
      };
      inTime();
      const channel = await resolve({ tenantId, routeId, pageExternalId });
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
  deps: { clock: Clock; resolve: LeadAdsResolver; alert?: SweepAlert; questionAlert?: QuestionAlert },
): void {
  registry.register(
    inboundSweepKind(
      deps.clock,
      createLeadLister(deps.resolve, deps.clock),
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
