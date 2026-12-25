// Ad-result module: the public interface (M16-11b, PADR-101). Which results a business sends to an ad platform (Meta, Google),
// and the record of each send. It uses the Inquiry and Contact modules through their index.ts only; no module imports it
// (src/app joins it). Part 1: storage, commands, life cycle. Part 2: the consumer of business events, the checks before sending
// and the notices. The sender comes with M16-12a.

export {
  AD_RESULT_LIMITS,
  type AdClickId,
  type AdClickIdKind,
  type AdPlatformLimits,
  type CheckDeps,
  checkBeforeSending,
  chooseClickId,
  endOpenResult,
  type SendCheck,
  type SendFacts,
  stillGoes,
} from './checks.ts';
export {
  AD_RESULTS_CONSUMER,
  AD_RESULTS_EVENT_KIND,
  AD_RESULTS_EVENT_TYPES,
  type AdResultDecisionInput,
  type AdResultEventDeps,
  adResultEventKind,
  type DecisionVisit,
  decideAdResult,
  type FilledAdResult,
  fillAdResults,
  leadsOfEvent,
  startOf,
  subscribeAdResults,
} from './consumer.ts';
export { adResultErasureHook, eraseAdResultsOfInquiries } from './erasure.ts';
export { AD_RESULT_EVENT_ID_VERSION, adResultEventId, eventIdOrReason, lengthPrefixed } from './event-id.ts';
export { adResultExportSources, adResultRestoreSinks } from './export-sources.ts';
export {
  AD_RESULT_RULE_REF,
  AD_RESULTS_NOTICE_KIND,
  AD_RESULTS_NOTICE_PERMISSION,
  type AdResultNoticeDeps,
  adResultNoticeKind,
  ensureAdResultRuleNotices,
  queueAdResultNotice,
} from './notice.ts';
export {
  type AdResultRecord,
  adResultsOfInquiry,
  asRestored,
  endOpenAfterRestore,
  getAdResult,
  type NewAdResult,
  type PutAdResultOutcome,
  putAdResult,
  reopenEntries,
} from './results.ts';
export {
  AD_RULE_TARGET_MAX,
  AD_RULE_WAIT_DEFAULT_MINUTES,
  AD_RULE_WAIT_MAX_MINUTES,
  AD_RULES_MAX,
  type AdRule,
  type AdRuleInput,
  type AdRulePatch,
  type AdRuleWarning,
  createAdRule,
  getAdRule,
  listAdRules,
  removeAdRule,
  rulesInForce,
  updateAdRule,
} from './rules.ts';
export {
  type AdResultLocationSwitch,
  type AdResultSetting,
  type AdResultSwitches,
  adResultLocationOn,
  getAdResultSetting,
  listAdResultLocations,
  listAdResultSettings,
  setAdResultLocation,
  setAdResultMode,
  setAdResultSwitches,
  switchOffAfterRestore,
} from './settings.ts';
export {
  AD_CHANNELS,
  AD_MODES,
  AD_PLATFORMS,
  AD_RESULT_FINAL_STATES,
  AD_RESULT_OPEN_STATES,
  AD_RESULT_REASONS,
  AD_RESULT_REOPENABLE,
  AD_RESULT_STATES,
  AD_RULE_EVENTS,
  AD_VALUE_MODES,
  type AdChannel,
  type AdMode,
  type AdPlatform,
  type AdResultCtx,
  type AdResultReason,
  type AdResultState,
  type AdRuleEvent,
  type AdValueMode,
} from './types.ts';
