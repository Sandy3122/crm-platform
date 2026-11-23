// Lead ads (PADR-045; M5): the provider-neutral channel, its typed errors, the simulator and the Meta Graph client.
export { isLeadAdsError, LeadAdsError, type LeadAdsErrorCode } from './errors.ts';
export {
  classifyGraphError,
  createGraphLeadAds,
  GRAPH_BASE_URL,
  type GraphOptions,
  graphLeadAdsFromSecret,
  parseGraphTime,
} from './graph.ts';
export { createSimulatedLeadAds, type SimulatorControls, type SimulatorOptions } from './simulator.ts';
export { createLeadLister, type LeadAdsResolver, notConnectedResolver, registerLeadSweep } from './sweep.ts';
export type {
  FormQuestion,
  FormStatus,
  Lead,
  LeadAdsChannel,
  LeadAnswer,
  LeadConsent,
  LeadForm,
  LeadPage,
  LeadPointer,
  UsageObserver,
} from './types.ts';
