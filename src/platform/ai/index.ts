// The one AI gateway (PADR-110, PADR-072 Decision 4, PADR-054): the only place that calls a model vendor.
export {
  type AutoReplyOutcome,
  type ComposeAutoReplyInput,
  composeAutoReply,
  readAutoReplyStop,
} from './auto-reply.ts';
export {
  type AiBusinessSwitches,
  type AiJobConfig,
  type AiTenantConfig,
  type AiTenantConfigStore,
  DEFAULT_AI_SWITCHES,
  InMemoryAiConfigStore,
} from './config-store.ts';
export {
  AI_INPUT_CAPS,
  AI_JOB_MAX_OUTPUT_TOKENS,
  type AiGateway,
  type AiGatewayOptions,
  type AiInteraction,
  type AiRunInput,
  type AiRunResult,
  createAiGateway,
  defaultAdapters,
  modelWarning,
} from './gateway.ts';
export { AI_DEFAULT_RETRIES, AI_DEFAULT_TIMEOUT_MS, type AiHttpOptions } from './http.ts';
export { AI_KEY_MIN_LENGTH, AI_KEY_PURPOSE, checkAiKeyValue, keyLast4 } from './keys.ts';
export {
  AI_ALL_OFF,
  AI_AUTO_REPLY_PER_MINUTE_SETTING,
  AI_PLATFORM_SETTING,
  AI_SWITCH_CACHE_MS,
  type AiPlatformState,
  type AiPlatformSwitches,
  type AiPlatformSwitchName,
  aiPlatformSwitchResolver,
  DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
  memoryAiPlatformSwitches,
  setAiPlatformSwitch,
} from './platform-switches.ts';
export { AI_SCHEMA, aiReady, requireAi } from './ready.ts';
export {
  AI_LOG_PURGE_BATCH,
  AI_LOG_RETENTION_DAYS,
  type AiLogRow,
  aiLogDue,
  autoRepliesSentSince,
  autoReplyVendorCallsSince,
  lastAutoReplyHandoff,
  purgeAiLog,
  writeAiLog,
} from './reply-log.ts';
export * from './safety.ts';
export { type AiService, type AiServiceOptions, createAiService } from './service.ts';
export {
  AI_PROVIDER_LIST,
  AI_SETTING_LIMITS,
  type AiJobState,
  type AiKeyState,
  type AiSettings,
  type AiSettingsPatch,
  AiSettingsRefused,
  aiSettingsWarnings,
  applyAiSettingsPatch,
  DEFAULT_AI_SETTINGS,
  dbAiConfigStore,
  deleteAiKeyRow,
  forgetAiKeySecret,
  isModelId,
  keyCheckOf,
  listAiJobs,
  listAiKeys,
  readAiSettings,
  readAutoReplySwitch,
  removeAiKey,
  removeEveryAiKey,
  saveAiJob,
  saveAiKey,
  saveAiSettings,
  type TenantRun,
} from './store.ts';
export * from './types.ts';
