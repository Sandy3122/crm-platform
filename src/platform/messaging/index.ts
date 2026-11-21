// The messaging channel component (PADR-081; M4-01). The interface, the typed errors and the simulator.
// The Gallabox client (M4-04) and the one outbound send path (M4-07) are added behind and on top of this.

export type { ConnectDeps, ConnectionErrorCode, ConnectionView, ConnectRequest } from './connection.ts';
export {
  ConnectionError,
  connectGallabox,
  getConnection,
  listConnections,
  removeConnection,
  rotateWebhookToken,
  setConnectionPaused,
} from './connection.ts';
export type { MessagingErrorCode, SentCertainty } from './errors.ts';
export { isMessagingError, MessagingError } from './errors.ts';
export type { GallaboxCredentials, GallaboxOptions } from './gallabox.ts';
export { createGallaboxChannel, GALLABOX_BASE_URL, gallaboxChannelFromSecret } from './gallabox.ts';
export { parseGallaboxInbound } from './gallabox-inbound.ts';
export type {
  ConnectionFacts,
  InboundEvent,
  InboundVerdict,
  ParkedEvent,
  ParkReason,
  SilenceAction,
  UnrecognisedReason,
} from './inbound.ts';
export {
  checkInbound,
  DEFAULT_SILENCE_WINDOW_MS,
  newWebhookToken,
  parkedEvent,
  silenceAction,
  webhookTokenDigest,
  webhookTokenMatches,
} from './inbound.ts';
export { parkedIdentifier, WEBHOOK_BODY_CAP_BYTES } from './limits.ts';
export {
  connectionSilenceKind,
  createSilenceAlert,
  MESSAGING_SILENCE_KIND,
  registerMessagingKinds,
  SILENCE_CHECK_INTERVAL_MS,
  type SilenceAlert,
  scheduleSilenceCheck,
} from './silence.ts';
export type { SimulatedChannel, SimulatorControls } from './simulator.ts';
export { createSimulatedChannel } from './simulator.ts';
export type {
  AffectedBooking,
  MessagingCheckAlert,
  MessagingCheckDeps,
  MessagingCheckEvent,
  StricterTemplateTasks,
} from './templates.ts';
export {
  assertMessagingKindsRegistered,
  ensureMessagingChecks,
  HEALTH_INTERVAL_MS,
  HEALTH_KIND,
  hasMessagingChecks,
  healthKind,
  MESSAGING_CHECK_KINDS,
  RECONCILE_INTERVAL_MS,
  RECONCILE_KIND,
  RECONCILE_MIN_AGE_MS,
  ROTATE_KIND,
  reconcileKind,
  registerMessagingChecks,
  rotateKind,
  scheduleConnectionChecks,
  scheduleHealthCheck,
  scheduleReconcile,
  scheduleRotate,
  scheduleTemplateSync,
  TEMPLATE_SYNC_INTERVAL_MS,
  TEMPLATE_SYNC_KIND,
  templateSyncKind,
} from './templates.ts';
export type {
  ChannelCapabilities,
  ChannelHealth,
  ConsentMirror,
  ContactRef,
  MessageStatus,
  MessageStatusRead,
  MessagingChannel,
  OutboundContent,
  ProviderKind,
  ProviderTemplate,
  QualityRating,
  RateLimitObserver,
  RateLimitSnapshot,
  SendReceipt,
  SendRequest,
  TemplateCategory,
  TemplateStatus,
  WebhookEvent,
  WebhookInfo,
  WebhookRegistration,
} from './types.ts';
export { MESSAGE_STATUSES, mergeStatus, WEBHOOK_EVENTS } from './types.ts';
