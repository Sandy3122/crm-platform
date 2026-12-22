// M11-11 (PADR-030): the tenant export with each owning module's entity types, and (M11-12) the restore sinks of the
// same entity types. The platform never reads a module's table by itself; the composition root hands it every module's
// sources and sinks (the same pattern as the field-index backfill).
// The API registers the kinds (POST /v1/exports enqueues the export), the worker registers the same kinds to run them.
import { companyExportSources, companyRestoreSinks } from '../modules/company/index.ts';
import { contactExportSources, contactRestoreSinks } from '../modules/contact/index.ts';
import { conversationExportSources } from '../modules/conversation/index.ts';
import { dealExportSources } from '../modules/deal/index.ts';
import { inquiryExportSources } from '../modules/inquiry/index.ts';
import { taskExportSources } from '../modules/task/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import {
  type ExportSource,
  platformExportSources,
  tenantExportCleanupKind,
  tenantExportKind,
} from '../platform/export/index.ts';
import type { Files } from '../platform/files/index.ts';
import { platformRestoreSinks, type RestoreSink, useRestoreSinks } from '../platform/restore/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

export { TENANT_EXPORT_CLEANUP_KIND, TENANT_EXPORT_KIND } from '../platform/export/index.ts';

/** Every exportable entity type: the platform's and each module's (one file each). */
export const EXPORT_SOURCES: readonly ExportSource[] = [
  ...platformExportSources,
  ...contactExportSources,
  ...companyExportSources,
  ...inquiryExportSources,
  ...taskExportSources,
  ...dealExportSources,
  ...conversationExportSources,
];

/**
 * M11-12: the entity types the restore and move tool loads back (part 1: configuration, contacts, companies), each
 * declared by its owner next to its export source.
 */
export const RESTORE_SINKS: readonly RestoreSink[] = [
  ...platformRestoreSinks,
  ...contactRestoreSinks,
  ...companyRestoreSinks,
];

/** Hands the restore its sinks (the restore tool; registerTenantExport does it too, so export and restore go together). */
export function registerTenantRestore(): void {
  useRestoreSinks(RESTORE_SINKS);
}

export function registerTenantExport(
  registry: WorkRegistry,
  opts: {
    /** the process's database; the kind itself works in the item's own tenant transactions */
    db?: Database;
    clock: Clock;
    /** the one files helper (filesFromConfig); absent = an export cannot be written (the routes answer 503) */
    files: Files | undefined;
    pageSize?: number;
  },
): void {
  registry.register(
    tenantExportKind({
      clock: opts.clock,
      registry: () => registry,
      files: opts.files,
      sources: EXPORT_SOURCES,
      ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
    }),
  );
  // the removal of a failed export's files, queued by the export kind when it ends without a delivery
  registry.register(tenantExportCleanupKind({ files: opts.files }));
  // the restore reads what the export writes: its sinks are declared with the sources above
  registerTenantRestore();
}
