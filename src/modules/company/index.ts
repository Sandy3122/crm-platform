// Company module: the public interface (PADR-014, 017). Organizations the tenant deals with and the Contacts that
// belong to them. Other modules use these commands and read functions, never the tables.
export {
  type CompanyCtx,
  type CompanyCustomWrite,
  type CompanyLink,
  type CompanyRecord,
  companyErasureHook,
  companyFieldValues,
  companyMergeMover,
  createCompany,
  getCompany,
  linkContact,
  listCompanies,
  listCompaniesOfContact,
  listCompanyLinks,
  lockCompanyShared,
  StaleCompanyVersion,
  type UpdateCompanyInput,
  unlinkContact,
  updateCompany,
} from './commands.ts';
// M11-11: this module's entity types in the tenant export (the composition root hands them to the export kind)
export { companyExportSources, companyRestoreSinks } from './export-sources.ts';
export { companyFeedRules } from './feed-rules.ts';
export { registerCompanyPermissions } from './permissions.ts';
export { type CompanyRouteDeps, registerCompanyRoutes } from './routes.ts';
export { companySearchEntity, indexCompany } from './search-index.ts';
export {
  COMPANY_SEARCH_REBUILD_KIND,
  companySearchRebuildKind,
  enqueueCompanySearchRebuild,
  ensureCompanySearchCurrent,
  rebuildCompanySearchBatch,
  registerCompanyKinds,
} from './search-rebuild.ts';
