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
export { registerContactPermissions } from './permissions.ts';
export { registerContactRoutes } from './routes.ts';
