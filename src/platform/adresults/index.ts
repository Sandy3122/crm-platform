// Ad results (PADR-101; M16-12a): the port for sending lead results to an ad platform, its errors, the pace of sending
// and the simulator. The Meta and Google adapters plug in behind the same port (M16-13a, M16-14b).
export { AdResultsError, type AdResultsErrorCode, isAdResultsError, safeRefusalCode } from './errors.ts';
export {
  afterNoAnswer,
  BUSY_FIRST_MS,
  BUSY_MAX_MS,
  busySlowdown,
  isTooOld,
  MAX_RULES_PER_PLATFORM,
  MAX_SENDS_PER_RUN,
  NO_ANSWER_LAST_WAIT_MS,
  NO_ANSWER_WAITS_MS,
  nextSendAt,
  noAnswerWaitMs,
  PER_BUSINESS_PER_MINUTE,
  PER_PROCESS_PER_MINUTE,
  PROBE_AFTER_NO_ANSWERS,
  REPEAT_MARGIN_MS,
  WAIT_SPREAD,
} from './pace.ts';
export {
  type AdResultsSimulatorControls,
  type AdResultsSimulatorOptions,
  createSimulatedAdResults,
  type ReceivedMessage,
  SIMULATED_LIMITS,
  type SimBehaviour,
} from './simulator.ts';
export {
  AD_RESULT_MESSAGE_KEYS,
  type AdPlatform,
  type AdResultAnswer,
  type AdResultMessage,
  type AdResultSender,
  checkAdResultMessage,
  PLATFORM_ID_KINDS,
  type PlatformIdKind,
  platformIdOf,
  type RepeatRule,
  type SenderLimits,
  type SendMode,
  type SendOptions,
} from './types.ts';
