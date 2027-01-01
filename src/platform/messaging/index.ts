// The messaging channel component (PADR-081; M4-01). The interface, the typed errors and the simulator.
// The Gallabox client (M4-04) and the one outbound send path (M4-07) are added behind and on top of this.

export {
  CHAT_LEADS_KEY,
  CHAT_LEADS_TEMPLATE,
  chatLeadsOn,
  chatLeadsParameters,
  setChatLeads,
} from './chat-leads.ts';
export type {
  ChannelClaimOutcome,
  ConnectDeps,
  ConnectionErrorCode,
  ConnectionView,
  ConnectRequest,
  StoredConnectRequest,
} from './connection.ts';
export {
  ConnectionError,
  claimProvenChannel,
  connectGallabox,
  connectGallaboxStored,
  connectionAlert,
  getConnection,
  listConnections,
  removeConnection,
  removeConnectionByHand,
  rotateWebhookToken,
  setConnectionPaused,
} from './connection.ts';
export { CONSENT_MIRROR_KIND, consentMirrorKind, enqueueConsentMirror } from './consent-mirror.ts';
export type {
  ContactTimePreference,
  ContactTimeRecord,
  LocationWindows,
  WindowRange,
} from './contact-time.ts';
export {
  CONTACT_TIME_DEFAULT_KEY,
  CONTACT_TIME_PREFERENCES,
  CONTACT_WINDOWS,
  DEFAULT_WINDOWS,
  deleteContactTimePreferences,
  earliestByPreference,
  getContactTimePreference,
  locationWindows,
  moveContactTimePreference,
  nextWindowStart,
  pickWindow,
  preferencesOf,
  setContactTimePreference,
  setLocationWindow,
  setTenantDefaultPreference,
  tenantDefaultPreference,
  WINDOW_BOUNDS,
  windowInBounds,
  windowsInOrder,
} from './contact-time.ts';
export type { MessagingErrorCode, SentCertainty } from './errors.ts';
export { isMessagingError, MessagingError } from './errors.ts';
export type { GallaboxCredentials, GallaboxOptions } from './gallabox.ts';
export {
  createGallaboxChannel,
  GALLABOX_BASE_URL,
  gallaboxChannelFromSecret,
  gallaboxStoredRegion,
  setGallaboxStoredRegion,
} from './gallabox.ts';
export { parseGallaboxInbound } from './gallabox-inbound.ts';
export type {
  ConnectionFacts,
  InboundEvent,
  InboundVerdict,
  MessageContent,
  MessageContentKind,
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
// M15-IX group B (PADR-111): the short-lived link a provider fetches a staff file through
export {
  deleteMediaLinksOf,
  MEDIA_LINK_PATH,
  MEDIA_TOKEN_SHAPE,
  mediaLinkLimits,
  mediaTokenDigest,
  mintMediaLink,
  redeemMediaLink,
  tenantOfMediaToken,
} from './media-link.ts';
export type {
  ChecklistEntry,
  ConnectionRequestDeps,
  ConnectionRequestKind,
  ConnectionRequestView,
  LocationLink,
  MoveRequest,
  NewConnectionRequest,
  SettingsConnection,
  SettingsTemplate,
  TemplateBlockedReason,
} from './settings.ts';
export {
  assertConnectionRequestKindRegistered,
  CHECKLIST_ITEMS,
  CONNECTION_REQUEST_KIND,
  CONNECTION_REQUEST_KINDS,
  CONNECTION_REQUEST_SWEEP_KIND,
  connectionRequestKind,
  connectionRequestSweepKind,
  connectionSecretRefs,
  createConnectionRequest,
  endMoveRequestDone,
  endRequestWithoutSecret,
  GALLABOX_SECRET_PURPOSE,
  getChecklist,
  getConnectionRequest,
  getSettingsConnection,
  getSettingsTemplate,
  listConnectionRequests,
  listLocationLinks,
  listSettingsConnections,
  listSettingsTemplates,
  lockLiveConnection,
  moveRequestsIn,
  openMoveRequest,
  RequestKeyUsed,
  registerConnectionRequestKind,
  requestSecrets,
  setChecklistItem,
  setLocationConnection,
  setTemplatePlatformCategory,
  takeMoveRequest,
  unsetLocationConnection,
} from './settings.ts';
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
  applyTemplates,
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
  ChannelHealthProblem,
  ConsentMirror,
  ContactRef,
  GallaboxRegion,
  MessageStatus,
  MessageStatusRead,
  MessagingChannel,
  OutboundContent,
  OutboundMediaKind,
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
export {
  GALLABOX_REGIONS,
  isGallaboxRegion,
  MESSAGE_STATUSES,
  mergeStatus,
  OUTBOUND_MEDIA_KINDS,
  WEBHOOK_EVENTS,
} from './types.ts';
