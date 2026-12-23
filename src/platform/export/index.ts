// The tenant export's public interface (M11-11, PADR-030). core.ts: the format, the sources and the request; kind.ts:
// the work kind that writes the files; sources.ts: the platform's own entity types; not-exported.ts: what the
// export does not carry (the offboarding deletion asks the operator to accept it).
export * from './core.ts';
export {
  EXPORT_LATE_FILES_MS,
  retireDamagedExport,
  tenantExportCleanupKind,
  tenantExportKind,
} from './kind.ts';
export {
  type AddedCategory,
  EXPORTED_SINCE,
  NOT_CLINIC_COLUMNS,
  NOT_CLINIC_RECORDS,
  NOT_EXPORTED,
  type NotExportedCategory,
  notExportedIn,
} from './not-exported.ts';
export { platformExportSources } from './sources.ts';
export { exportIsWhole } from './verify.ts';
