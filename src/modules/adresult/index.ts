// Ad-result module: the public interface (M16-11b, PADR-101). Which results a business sends to an ad platform (Meta, Google),
// and the record of each send. It uses the Inquiry and Contact modules through their index.ts only; no module imports it
// (src/app joins it). Part 1: storage, commands, life cycle. Part 2: the consumer of business events, the checks before sending
// and the notices. The sender comes with M16-12a.

export {
  AD_RESULT_LIMITS,
  type AdClickId,
  type AdClickIdKind,
  type AdMatchKeys,
  type AdPlatformLimits,
  type AdSendKey,
  type CheckDeps,
  checkBeforeSending,
  chooseClickId,
  endOpenResult,
  type SendCheck,
  type SendFacts,
  type StillGoes,
  stillGoes,
  stillGoesNow,
} from './checks.ts';
export {
  AD_CONNECTION_HEALTHS,
  AD_CONNECTION_PENDING_MS,
  AD_CONNECTION_PURPOSES,
  AD_CONNECTION_SECRET_PURPOSE,
  AD_CONNECTION_STATUSES,
  AD_CONNECTION_STORE_DEADLINE_MS,
  AD_GOOGLE_SIGN_INS_OPEN,
  type AdConnection,
  type AdConnectionAccount,
  type AdConnectionHealth,
  type AdConnectionInput,
  AdConnectionNotStored,
  type AdConnectionPurpose,
  type AdConnectionStatus,
  activateAdConnection,
  activeAdConnection,
  adConnectionAccount,
  adConnectionMovedOn,
  type ConnectionDeps,
  type ConnectionRun,
  cleanUpAdConnections,
  connectAdPlatform,
  currentAdConnection,
  disconnectAdPlatform,
  endAdConnectionBeingMade,
  endEveryAdConnection,
  forgetAdConnectionSecrets,
  getAdConnection,
  listAdConnections,
  purgeGoogleSignIns,
  purposeOf,
  removeAdConnection,
  reserveAdConnection,
  setAdConnectionHealth,
  storeAdConnectionToken,
  turnAdConnection,
  typedAdId,
} from './connections.ts';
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
// M16-12a part 2b: the hashed keys, the reopening of no_click_id rows, the none-accepted notice and the operations stop
export { noneAcceptedCheck } from './daily.ts';
export { adResultErasureHook, eraseAdResultsOfInquiries } from './erasure.ts';
export { AD_RESULT_EVENT_ID_VERSION, adResultEventId, eventIdOrReason, lengthPrefixed } from './event-id.ts';
export {
  adConnectionExportSource,
  adConnectionRestoreSink,
  adResultExportSources,
  adResultRestoreSinks,
} from './export-sources.ts';
export { GOOGLE_LISTS_DAY_BUDGET, GoogleListsQuota } from './google-lists-quota.ts';
export { adResultHealthSource } from './health.ts';
export {
  beginGooglePick,
  endGooglePicks,
  finishGooglePicks,
  GOOGLE_PICK_END_KIND,
  GOOGLE_PICK_MS,
  GOOGLE_PICK_SECRET_PURPOSE,
  googlePickEndKind,
  openGooglePick,
} from './google-pick.ts';
export {
  finishGoogleSignIn,
  GOOGLE_SIGN_IN_MS,
  type GoogleSignInInput,
  signInHash,
  startGoogleSignIn,
  useGoogleSignIn,
} from './google-sign-in.ts';
// M16-12b: the log, "Send again", the rights, the routes and the warnings
export {
  AD_RESULT_LOG_DEFAULT,
  AD_RESULT_LOG_MAX,
  type AdResultLogQuery,
  type AdResultLogRow,
  adResultLogRow,
  listAdResultLog,
  resendable,
} from './log.ts';
export {
  AD_MATCH_KEY_MAX_AGE_MS,
  type HashedKeys,
  hashedKeysOf,
  type MatchKeySkip,
  matchKeysPresent,
  normalisedEmail,
  normalisedPhone,
} from './match-keys.ts';
export { adResultValue, buildAdResultMessage, PLATFORM_ID_KIND_OF } from './message.ts';
export {
  AD_RESULT_CONNECTION_REF,
  AD_RESULT_RULE_REF,
  AD_RESULTS_NOTICE_KIND,
  AD_RESULTS_NOTICE_PERMISSION,
  type AdResultNoticeDeps,
  adResultNoticeKind,
  ensureAdResultRuleNotices,
  queueAdResultConnectionNotice,
  queueAdResultNotice,
} from './notice.ts';
export {
  AD_RESULT_STOP_REASONS,
  type AdResultStopReason,
  type AdResultStopScope,
  adResultStopState,
  adResultStopTarget,
  isAdResultOperatorCode,
  isStopMarker,
  resumeAdResults,
  stopAdResults,
  stopMarker,
} from './ops-stop.ts';
export { type OutcomeCtx, questionsAsked, type Recorded, recordAdResultAnswer } from './outcome.ts';
export { AD_RESULTS_MANAGE, AD_RESULTS_VIEW } from './permissions.ts';
export { reopenNoClickIdRows } from './reopen.ts';
export { sendAdResultAgain } from './resend.ts';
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
export { type AdResultRouteDeps, GOOGLE_CALLBACK_PATH, registerAdResultRoutes } from './routes.ts';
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
  AD_RESULT_REQUEST_MS,
  AD_RESULT_RETRY_MS,
  AD_RESULT_RUN_MS,
  AD_RESULT_SENDER_REF,
  AD_RESULTS_SEND_KIND,
  type AdResultOps,
  type AdResultOpsCode,
  type AdResultSendDeps,
  adResultSenderKey,
  adResultSendersIn,
  adResultSendKind,
  adResultWakeOf,
  ensureAdResultSenders,
  type OpenAdSender,
  wakeAdResultSender,
} from './sender.ts';
export {
  type AdResultLocationSwitch,
  type AdResultSetting,
  type AdResultSettingChange,
  type AdResultSwitches,
  adResultLocationOn,
  changeAdResultSetting,
  getAdResultSetting,
  goLiveAdResults,
  listAdResultLocations,
  listAdResultSettings,
  lockAdResultSettingRow,
  setAdResultLocation,
  setAdResultMode,
  setAdResultSwitches,
  switchOffAfterRestore,
} from './settings.ts';
export {
  AD_RESULT_LEASE_MS,
  type AdResultTurn,
  endLeaseExpired,
  matchKeysRepeat,
  nextAdResultTurnAt,
  noAnswerStreak,
  repeatOf,
  type TakeDeps,
  type TakeResult,
  takeAdResultTurn,
  usableChannels,
} from './turn.ts';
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
  type AdResultWake,
  type AdRuleEvent,
  type AdValueMode,
} from './types.ts';
export {
  AD_RESULT_WARNINGS,
  type AdResultWarning,
  connectWarnings,
  type PlatformFacts,
  platformWarnings,
  ruleWarnings,
} from './warnings.ts';
