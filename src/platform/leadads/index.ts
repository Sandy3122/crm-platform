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
export {
  enqueueQuestionRead,
  MAX_FORMS_PER_READ,
  type QuestionAlert,
  questionAlert,
  READ_FORM_QUESTIONS_KIND,
  readFormQuestionsKind,
} from './questions.ts';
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
