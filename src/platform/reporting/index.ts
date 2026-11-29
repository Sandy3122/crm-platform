export * from './engine.ts';
export * from './etag.ts';
export * from './funnel.ts';
export * from './outcome.ts';
export * from './queues.ts';
export * from './read.ts';
export * from './rollups.ts';
export * from './source.ts';
export * from './sources.ts';
export * from './workflows.ts';

import { FUNNEL_ACTIVITY, funnelActivityImpl, REFERRAL_COUNTS, referralCountsImpl } from './funnel.ts';
import { INQUIRY_OUTCOME, inquiryOutcomeImpl } from './outcome.ts';
import { RollupRegistry } from './rollups.ts';
import { FUNNEL_SOURCE, funnelSourceImpl } from './source.ts';

/** The platform's rollup kinds and their implementations. */
export function createReportingRegistry(): RollupRegistry {
  return new RollupRegistry()
    .register(FUNNEL_ACTIVITY)
    .register(REFERRAL_COUNTS)
    .register(INQUIRY_OUTCOME)
    .register(FUNNEL_SOURCE);
}
export const reportingImpls = [funnelActivityImpl, referralCountsImpl, inquiryOutcomeImpl, funnelSourceImpl];
export * from './health.ts';
