// Deal module: the public interface (PADR-014 amendments A and B; PADR-017 Stage 04; R-004 follow-up note). Deals
// made from an Inquiry with exactly one primary Contact (the Inquiry's, kept by a composite foreign key), their parties
// (Contacts or Companies with a role code that grants nothing) and links to vertical-owned subjects. Other modules use
// these commands and read functions, never the tables.
export {
  type CloseDealInput,
  type CreateDealInput,
  closeDeal,
  createDeal,
  type DealCtx,
  type DealCustomWrite,
  type DealQuery,
  type DealRecord,
  dealErasureHook,
  dealFieldValues,
  dealMergeMover,
  getDeal,
  listDeals,
  listDealsOfContact,
  reopenDeal,
  StaleDealVersion,
  type UpdateDealInput,
  updateDeal,
} from './commands.ts';
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export { dealExportSources, dealRestoreSinks } from './export-sources.ts';
export { dealFeedRules } from './feed-rules.ts';
export {
  type AddDealPartyInput,
  addDealParty,
  type DealPartyRecord,
  listDealParties,
  removeDealParty,
} from './parties.ts';
export { registerDealPermissions } from './permissions.ts';
export { type ProductRouteDeps, registerProductRoutes } from './product-routes.ts';
export { type DealRouteDeps, registerDealRoutes } from './routes.ts';
export {
  type AddSubjectLinkInput,
  addSubjectLink,
  listSubjectLinks,
  registerSubjectValidator,
  removeSubjectLink,
  type SubjectLinkRecord,
  type SubjectValidator,
} from './subjects.ts';
