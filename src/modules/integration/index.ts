// Integration module: the public interface (PADR-013, 079). Connections to external booking systems (Unite EMR
// first): the admin routes that add a connection, bind Locations to its clinics and keep its visit-type map. The
// adapter itself (HTTP client, diff, operations) lives in src/platform/unite; the poll and sync work kinds come in
// M3-06 and M3-07 (registered through `registerUniteKinds`). Other modules use these exports, never the tables.
export {
  activeBindingsOf,
  type ConnectionRecord,
  fallbackServiceName,
  getConnection,
} from './connections.ts';
export {
  integrationExportSources,
  integrationRestoreSinks,
  uniteConnectionsLost,
  uniteLinksOf,
} from './export-sources.ts';
export { integrationFeedRules } from './feed-rules.ts';
export { type FormRouteDeps, registerFormSettingsRoutes } from './form-routes.ts';
export { type FormSubmissionDeps, registerFormSubmissionRoute } from './form-submission-route.ts';
export { type PublicFormDeps, registerPublicFormRoutes } from './hosted-form-public-route.ts';
export { type LeadLogRouteDeps, registerLeadLogRoutes } from './lead-log-routes.ts';
export { type PublicLeadSourceDeps, registerPublicLeadSourceRoutes } from './lead-source-public-route.ts';
export { type LeadSourceRouteDeps, registerLeadSourceRoutes } from './lead-source-routes.ts';
export { type MetaPageRouteDeps, registerMetaPageRoutes } from './meta-page-routes.ts';
export {
  bindMovedLocation,
  createMovedConnection,
  type MovedBinding,
  type MovedUniteConnection,
  uniteConnectionsToMove,
} from './moved-connection.ts';
export {
  FORMS_SUBMIT,
  INTEGRATIONS_MANAGE,
  INTEGRATIONS_VIEW,
  registerIntegrationPermissions,
} from './permissions.ts';
export { registerIntegrationRoutes } from './routes.ts';
export { registerUniteKinds, type UniteKindOptions, uniteClients } from './unite-kinds.ts';
export {
  type AttentionItem,
  createUniteSyncApplier,
  UNITE_PIN_KIND,
  type UniteSyncDeps,
} from './unite-sync.ts';
export {
  PUBLIC_WEBSITE_TRACKING_PATH,
  registerPublicWebsiteRoutes,
  type TrackingNames,
  type WebsiteTrackingAnswer,
  type WebsiteTrackingDeps,
} from './website-public-route.ts';
export { registerWhatsAppSettingsRoutes, type WhatsAppRouteDeps } from './whatsapp-routes.ts';
