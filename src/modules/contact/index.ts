// Contact module: the public interface (PADR-014, 028, 035). The person, their contact points (shared ones
// included), their consent and (M16-11a) their "yes" or "no" to sharing results with ad platforms. Other modules use these commands and read functions, never the tables.

export {
  type AdSharingChoice,
  type AdSharingReason,
  type AdSharingRecord,
  type AdSharingState,
  type AdSharingStatus,
  adMatchPointKinds,
  adMatchPoints,
  adSharingHistory,
  adSharingState,
  adSharingStatus,
  type RecordAdSharingInput,
  recordAdSharing,
} from './ad-sharing.ts';
export { type BreakGlassRouteDeps, registerBreakGlassRoutes } from './break-glass-routes.ts';
export {
  type Actor,
  type AddContactPointInput,
  addContactPoint,
  type ConsentState,
  type ContactChangeHook,
  type ContactCtx,
  type ContactPointView,
  type ContactRecord,
  type CreateContactInput,
  canSendMarketing,
  contactFieldValues,
  createContact,
  effectiveConsent,
  erasedProblem,
  findContactsByPoint,
  findPhonePointId,
  getContact,
  getContactPoint,
  getContacts,
  listContactPoints,
  listContactPointsFor,
  listContacts,
  lockContactShared,
  type MarketingDecision,
  projectCustomValues,
  type RecordConsentInput,
  readContact,
  recordConsent,
  removeContactPoint,
  StaleVersion,
  type UpdateContactInput,
  updateContact,
} from './commands.ts';
export { activeContactsForSend } from './contact-time.ts';
export {
  CONTACT_ERASURE_KIND,
  type ContactSnapshotRow,
  clearErasedContact,
  contactErasureKind,
  copyBackContacts,
  ERASED_NAME,
  type ErasureHook,
  type ErasureResult,
  type ErasureRouteDeps,
  eraseContact,
  type MessageErasurePort,
  rebuildContactSearch,
  registerErasureRoutes,
} from './erasure.ts';
export {
  addExternalRef,
  deleteExternalRefs,
  type ExternalRefKey,
  type ExternalRefMatch,
  externalRefValueOf,
  findContactByExternalRef,
  moveExternalRefs,
} from './external-ref.ts';
export { contactFeedRules } from './feed-rules.ts';
export { type HeldSearchRouteDeps, registerContactHeldSearchRoutes } from './held-search-routes.ts';
export {
  cancelMerge,
  confirmMerge,
  getMergeRequest,
  type MergeMover,
  type MergeRequest,
  type MergeStatus,
  MergeTargetInactive,
  openMergesFor,
  proposeMerge,
  registerContactGuards,
} from './merge.ts';
export { type MergeRouteDeps, registerMergeRoutes } from './merge-routes.ts';
export { readableContactNames } from './names.ts';
export { registerContactPermissions } from './permissions.ts';
export {
  type AccessRefusal,
  accessIncludes,
  ageOn,
  type CreateRelationshipInput,
  createRelationship,
  getRelationship,
  listRelationships,
  minorStatus,
  type RelationshipAccess,
  type RelationshipRecord,
  type RelationshipScope,
  type RelationshipType,
  readWardContact,
  relationshipAccess,
  revokeRelationship,
  verifyRelationship,
} from './relationships.ts';
export {
  optOutsInForce,
  type ReminderContact,
  reminderContacts,
  type StoredOptOut,
  takeOverOptOuts,
} from './reminder-contacts.ts';
export {
  assertHeldVisible,
  erasureFingerprintValues,
  heldVisibleTo,
  placeContactHold,
  type RetentionRouteDeps,
  registerRetentionRoutes,
  releaseContactHold,
} from './retention.ts';
export { registerContactRoutes } from './routes.ts';
export {
  CONTACT_SEARCH_REBUILD_KIND,
  contactSearchRebuildKind,
  enqueueContactSearchRebuild,
  ensureContactSearchCurrent,
  rebuildContactSearchBatch,
} from './search-rebuild.ts';
export {
  registerContactSearchRoutes,
  runSearch,
  type SearchEntity,
  type SearchHit,
  type SearchRouteDeps,
} from './search-routes.ts';
export { contactTagsSeenBy } from './seen.ts';
export { MAX_SUGGESTIONS, registerContactSuggestRoutes } from './suggest-routes.ts';
export { registerContactTagRoutes, type TagRouteDeps } from './tag-routes.ts';
export {
  addContactTag,
  CONTACT_TAGS_CHANGED,
  type ContactTagRecord,
  contactHasTag,
  contactReadableForTags,
  createTagDefinition,
  deleteContactTags,
  getTagDefinition,
  listTagDefinitions,
  MAX_TAG_LABEL,
  mergeTagInto,
  moveContactTags,
  removeContactTag,
  TAG_CODE,
  type TagChange,
  type TagCtx,
  type TagDefinitionRecord,
  type TagEmit,
  tagContactCounts,
  tagsOfContact,
  updateTagDefinition,
} from './tags.ts';

import type { Database } from '../../platform/db/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { contactErasureKind as erasureKind } from './erasure.ts';
import { contactSearchRebuildKind } from './search-rebuild.ts';

/** The Contact module's work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function registerContactKinds(registry: WorkRegistry, db: Database): void {
  registry.register(erasureKind(db));
  registry.register(contactSearchRebuildKind());
}
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export { contactExportSources, contactRestoreSinks } from './export-sources.ts';
