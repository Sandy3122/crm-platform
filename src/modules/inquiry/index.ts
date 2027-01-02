// Inquiry module: the public interface (PADR-014, 018, 030, 034, 052). Enquiries, their stages and stored outcome,
// attribution (first touch) and Referrers. Other modules use these commands and read functions, never the tables.

export {
  BULK_BATCH_SIZE,
  BULK_JOB_REF,
  BULK_MAX_IDS,
  BULK_ORDERING_KEY,
  BULK_STAGE_KIND,
  type BulkJobRecord,
  type BulkPreview,
  type BulkStageRequest,
  bulkBatch,
  failOrphanedBulkJobs,
  getBulkJob,
  listBulkItems,
  parseBulkStage,
  previewBulkStage,
  startBulkStage,
} from './bulk.ts';
export { type BulkKindDeps, bulkStageKind } from './bulk-kinds.ts';
// M16-16: the campaign costs a business types (registered by the app next to the tracking settings)
export { registerCampaignCostRoutes } from './campaign-cost-routes.ts';
// M16-06: a Lead filled from a linked WhatsApp thread (its empty places only)
export {
  type ChatAd,
  type ChatFill,
  type ChatVisit,
  chatHasFill,
  fillFromChat,
} from './chat-fill.ts';
// M16-02: the 90-day deletion of click ids
export {
  CLICK_ID_PURGE_BATCH,
  CLICK_ID_PURGE_KIND,
  CLICK_ID_PURGE_SOON_MS,
  CLICK_ID_RETENTION_DAYS,
  type ClickIdPurgeAlert,
  clickIdPurgeAlert,
  clickIdPurgeKind,
  ensureClickIdPurge,
  purgeClickIds,
} from './click-id-purge.ts';
export {
  type AttendeeLinkMethod,
  // M16-12b: the ad-result log shows a lead's id only to who may see the lead (the same rule as visibleInquiryIds)
  bulkCandidates,
  type CreateInquiryInput,
  createInquiry,
  createReferrer,
  DEFAULT_INQUIRY_TEMPLATE,
  dentalInquiryTemplate,
  ensureInquirySetup,
  type FirstTouch,
  getInquiry,
  hasLeadOfMetaLead,
  InquiryAlreadyInStage,
  type InquiryCtx,
  type InquiryCustomWrite,
  type InquiryQuery,
  type InquiryRecord,
  type InquiryTemplate,
  inquiryErasureHook,
  inquiryFieldValues,
  inquiryMergeMover,
  leadOfMetaLead,
  leadRequestOf,
  linkAttendee,
  listInquiries,
  listInquiriesByIds,
  listInquiriesOfContact,
  lockInquiryForChange,
  makeInquiryMergeMover,
  moveStage,
  resolveStageTarget,
  StaleInquiryVersion,
  setReferrer,
  siteVisitorIdsOfLeads,
  touchInquiry,
  type UpdateInquiryInput,
  updateInquiry,
  visibleInquiryIds,
} from './commands.ts';
// M16-08b: the facts of a lead an automation condition may ask
export { inquiryConditionFacts } from './condition-facts.ts';
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export {
  inquiryExportSources,
  inquiryRestoreSinks,
  unusableWorkflowTargets,
} from './export-sources.ts';
export { inquiryFeedRules } from './feed-rules.ts';
export {
  applyInactivity,
  backlogBatch,
  DENTAL_INACTIVITY_TEMPLATE,
  deleteExpiredPreviews,
  ensureInactivityParameter,
  failOrphanedChanges,
  getInactivityChange,
  getInactivitySetting,
  INACTIVITY_BACKLOG_KIND,
  INACTIVITY_BATCH_SIZE,
  INACTIVITY_CHANGE_REF,
  INACTIVITY_KEY,
  INACTIVITY_ORDERING_KEY,
  INACTIVITY_PLATFORM_BOUNDS,
  INACTIVITY_SWEEP_KIND,
  type InactivityChangeRecord,
  type InactivityConfig,
  type InactivitySetting,
  inactivityConfig,
  inquiryParameters,
  PREVIEW_TTL_MS,
  previewInactivity,
  registerInquiryParameters,
  sweepBatch,
} from './inactivity.ts';
export {
  ensureInactivitySweep,
  type InactivityKindDeps,
  inactivityBacklogKind,
  inactivitySweepKind,
  registerInquiryKinds,
} from './inactivity-kinds.ts';
export { leadForViewer } from './lead-access.ts';
export {
  type LeadTrackingBrief,
  type LeadUtm,
  leadAttributionOf,
  leadIdsByTracking,
  leadIdsOfContacts,
  leadTrackingOf,
} from './lead-log-read.ts';
// M16-08c part 2: the values of a lead a "set a field" step may copy (`{{lead....}}`)
export {
  LEAD_PATH_MAX,
  type LeadPath,
  type LeadPathGroup,
  type LeadPathType,
  leadPaths,
  leadPathsFor,
  parseLeadPath,
  readLeadPath,
} from './lead-paths.ts';
// M12-02e: the Meta leads of a moved clinic and their Inquiries
export { existingInquiries, inquiriesOfLeads } from './moved-leads.ts';
export { registerInquiryPermissions } from './permissions.ts';
export { readableReferrerNames } from './referrer-names.ts';
// M16-11b: the shared lock on a lead and its result seed, for the ad-result module
export {
  type InquiryResultClickIds,
  type InquiryResultFacts,
  type InquiryStageEntry,
  inquiriesOfAttendees,
  inquiryResultFacts,
  inquiryResultNumber,
} from './result-facts.ts';
export { inquiryResultSeed, lockInquiryShared } from './result-seed.ts';
// M15-S7 (PADR-105): a lead's website marks and New / Returning label (the label decided by the composition root from a chat)
export {
  earlierLeadOfVisitor,
  type LeadMarksOut,
  type LeadSiteMarks,
  leadLabelsForViewer,
  leadMarksFor,
  type ReturningKind,
} from './returning.ts';
export { type InquiryRouteDeps, registerInquiryRoutes } from './routes.ts';
export { indexInquiry, inquiryContactChangeHook, inquirySearchEntity } from './search-index.ts';
export {
  enqueueInquirySearchRebuild,
  ensureInquirySearchCurrent,
  INQUIRY_SEARCH_REBUILD_KIND,
  inquirySearchRebuildKind,
  rebuildInquirySearchBatch,
} from './search-rebuild.ts';
export { listLostReasons, listSources, listStages, updateStage } from './settings.ts';
// M16-02: the visit a Lead is created with
// M16-03a part 2: what a visit means at intake, and the settings commands (routes in M16-03b)
export {
  addSourceRule,
  addUrlValue,
  addUrlValueMap,
  isClickName,
  isPersonalUrlName,
  keptTrackingNames,
  listSourceRules,
  listUnknownUrlNames,
  listUrlValueMaps,
  listUrlValues,
  loadTracking,
  mappedFields,
  mapWritable,
  matches,
  noteUnknownUrlNames,
  orderSourceRules,
  orderUrlValueMaps,
  PERSONAL_URL_NAMES,
  type ResolvedVisit,
  removeSourceRule,
  removeUrlValueMap,
  resolveVisit,
  resolveWith,
  type Saved,
  SOURCE_RULE_CATEGORIES,
  SOURCE_RULES_MAX,
  type SourceRuleInput,
  type SourceRuleRecord,
  setUrlValue,
  type Tracking,
  type TrackingCtx,
  type TrackingWarning,
  URL_NAMES_SEEN_MAX,
  URL_VALUE_MAPS_MAX,
  URL_VALUES_MAX,
  type UrlNameSeenRecord,
  type UrlValueMapInput,
  type UrlValueMapRecord,
  type UrlValueRecord,
  updateSourceRule,
  updateUrlValueMap,
  warningsOf,
} from './tracking.ts';
// M16-03b part 2: values without a mapping and filling older leads
export {
  fillPage,
  previewFill,
  startFill,
  TRACKING_FILL_KIND,
  trackingFillKind,
  trackingFillState,
  trackingSettingsTag,
  unmappedValues,
} from './tracking-fill.ts';
// M16-03b: the tracking settings routes
export { registerTrackingRoutes, type TrackingRouteDeps } from './tracking-routes.ts';
export {
  ensureTrackingRows,
  ensureTrackingSetup,
  STANDARD_SOURCE_RULES,
  STANDARD_TRACKING_NAMES,
  TRACKING_SETUP_KIND,
  type TrackingSetupActor,
} from './tracking-setup.ts';
export {
  OTHER_CLICK_IDS,
  type OtherClickId,
  STANDARD_CLICK_NAMES,
  VISIT_CLICK_IDS,
  type VisitClickId,
  type VisitInput,
  type VisitTouchInput,
} from './visit.ts';
// M16-03b: the visit of one Lead (shared with M16-08b and M16-08c)
export {
  latestOrOnly,
  readVisit,
  shutUrlNames,
  type Visit,
  type VisitTouch,
  type VisitValue,
  visitShownTo,
  visitValue,
} from './visit-read.ts';
// M16-08d B6: the starting examples of a lead automation
export { LEAD_EXAMPLES } from './workflow-examples.ts';
// M16-08c: the ready-made field "Working source"
export {
  ensureWorkingSourceField,
  ensureWorkingSourceSetup,
  WORKING_SOURCE_KEY,
  WORKING_SOURCE_KIND,
  WORKING_SOURCE_LIMIT_NOTICE,
  type WorkingSourceNotice,
  type WorkingSourceOutcome,
  type WorkingSourceStanding,
  workingSourceOptions,
  workingSourceStanding,
} from './working-source.ts';
