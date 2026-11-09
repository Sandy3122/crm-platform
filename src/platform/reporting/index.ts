export * from './engine.ts';
export * from './funnel.ts';
export * from './outcome.ts';
export * from './read.ts';
export * from './rollups.ts';
export * from './sources.ts';

import { FUNNEL_ACTIVITY, funnelActivityImpl, REFERRAL_COUNTS, referralCountsImpl } from './funnel.ts';
import { INQUIRY_OUTCOME, inquiryOutcomeImpl } from './outcome.ts';
import { RollupRegistry } from './rollups.ts';

/** The platform's rollup kinds and their implementations. */
export function createReportingRegistry(): RollupRegistry {
  return new RollupRegistry().register(FUNNEL_ACTIVITY).register(REFERRAL_COUNTS).register(INQUIRY_OUTCOME);
}
export const reportingImpls = [funnelActivityImpl, referralCountsImpl, inquiryOutcomeImpl];
export * from './health.ts';
