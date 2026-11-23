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
import { LeadAdsError } from './errors.ts';
import type { LeadAdsChannel } from './types.ts';

/** The channel of the connection behind one routed Page (M5-04 reads its token from the secret store). */
export type LeadAdsResolver = (route: { routeId: string; pageExternalId: string }) => Promise<LeadAdsChannel>;

/** Until a Page connection exists (M5-04) every route answers "not connected": the sweep retries and alerts. */
export const notConnectedResolver: LeadAdsResolver = async () => {
  throw new LeadAdsError('auth_failed');
};

export function createLeadLister(resolve: LeadAdsResolver): VendorLeadLister {
  return {
    async listLeads({ routeId, pageExternalId, since }) {
      if (routeId === undefined) throw new LeadAdsError('invalid_request');
      const channel = await resolve({ routeId, pageExternalId });
      const forms = await channel.listForms(pageExternalId);
      const out: VendorLead[] = [];
      for (const form of forms) {
        const page = await channel.listLeads({ formId: form.formId, since });
        if (!page.complete) throw new LeadAdsError('unavailable');
        for (const lead of page.leads)
          out.push({
            leadId: lead.leadId,
            createdAt: lead.createdAt,
            // the webhook's own shape (docs/status/META-LEADADS-FACTS.md section 1): a pointer, no answers
            payload: {
              leadgen_id: lead.leadId,
              page_id: pageExternalId,
              form_id: lead.formId,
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
  deps: { clock: Clock; resolve: LeadAdsResolver; alert?: SweepAlert },
): void {
  registry.register(inboundSweepKind(deps.clock, createLeadLister(deps.resolve), () => registry, deps.alert));
}
