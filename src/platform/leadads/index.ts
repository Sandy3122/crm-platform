// Lead ads (PADR-045; M5): the provider-neutral channel, its typed errors, the simulator and the Meta Graph client.
export {
  connectMetaPage,
  createPageResolver,
  getMetaPage,
  getMetaPageIn,
  listMetaPages,
  listMetaPagesIn,
  META_PAGE_ERRORS,
  MetaPageError,
  type MetaPageErrorCode,
  type PageAlertEvent,
  type PageConnectRequest,
  type PageDeps,
  type PageStatus,
  type PageView,
  pageAlert,
  reconnectMetaPage,
  removeMetaPage,
  setMetaPageDefaultLocation,
  setMetaPagePaused,
} from './connection.ts';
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
export {
  createPageRequest,
  getPageRequest,
  META_PAGE_TOKEN_PURPOSE,
  type NewPageRequest,
  PAGE_REQUEST_KIND,
  PAGE_REQUEST_KINDS,
  type PageRequestDeps,
  PageRequestKeyUsed,
  type PageRequestKind,
  type PageRequestView,
  pageRequestKind,
} from './requests.ts';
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
