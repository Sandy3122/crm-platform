export * from './ad-names.ts';
export * from './attribution.ts';
export * from './engine.ts';
export * from './etag.ts';
export * from './funnel.ts';
export * from './lost.ts';
export * from './outcome.ts';
export * from './queues.ts';
export * from './read.ts';
export * from './revenue.ts';
export * from './rollups.ts';
export * from './served.ts';
export * from './source.ts';
export * from './sources.ts';
export * from './workflows.ts';

import {
  ACTIVITY_ORIGIN,
  activityOriginImpl,
  INQUIRY_ATTRIBUTION,
  inquiryAttributionImpl,
} from './attribution.ts';
import { FUNNEL_ACTIVITY, funnelActivityImpl, REFERRAL_COUNTS, referralCountsImpl } from './funnel.ts';
import { INQUIRY_LOST, inquiryLostImpl } from './lost.ts';
import { INQUIRY_OUTCOME, inquiryOutcomeImpl } from './outcome.ts';
import { CONTACT_LTV, contactLtvImpl, REVENUE_SOURCE, revenueSourceImpl } from './revenue.ts';
import { RollupRegistry } from './rollups.ts';
import { FUNNEL_SOURCE, funnelSourceImpl } from './source.ts';

/** The platform's rollup kinds and their implementations. */
export function createReportingRegistry(): RollupRegistry {
  return new RollupRegistry()
    .register(FUNNEL_ACTIVITY)
    .register(REFERRAL_COUNTS)
    .register(INQUIRY_OUTCOME)
    .register(FUNNEL_SOURCE)
    .register(INQUIRY_ATTRIBUTION)
    .register(ACTIVITY_ORIGIN)
    .register(INQUIRY_LOST)
    .register(REVENUE_SOURCE)
    .register(CONTACT_LTV);
}
export const reportingImpls = [
  funnelActivityImpl,
  referralCountsImpl,
  inquiryOutcomeImpl,
  funnelSourceImpl,
  inquiryAttributionImpl,
  activityOriginImpl,
  inquiryLostImpl,
  revenueSourceImpl,
  contactLtvImpl,
];
export * from './health.ts';
