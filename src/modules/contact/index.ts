// Contact module: the public interface (PADR-014, 028, 035). The person, their contact points (shared ones
// included) and their consent. Other modules use these commands and read functions, never the tables.
export {
  type Actor,
  type AddContactPointInput,
  addContactPoint,
  type ConsentState,
  type ContactCtx,
  type ContactPointView,
  type ContactRecord,
  type CreateContactInput,
  canSendMarketing,
  createContact,
  effectiveConsent,
  findContactsByPoint,
  getContact,
  listContactPoints,
  listContactPointsFor,
  listContacts,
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
export { registerContactPermissions } from './permissions.ts';
export {
  type AccessRefusal,
  accessIncludes,
  ageOn,
  type CreateRelationshipInput,
  createRelationship,
  getRelationship,
  listRelationships,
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
  assertHeldVisible,
  erasureFingerprintValues,
  placeContactHold,
  type RetentionRouteDeps,
  registerRetentionRoutes,
  releaseContactHold,
} from './retention.ts';
export { registerContactRoutes } from './routes.ts';
