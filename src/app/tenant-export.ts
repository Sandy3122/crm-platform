// M11-11 (PADR-030): the tenant export with each owning module's entity types, and (M11-12, M11-13) the restore sinks of
// the same entity types and the derived-data rebuilds a restore runs after its last batch. The platform never reads a
// module's table by itself; the composition root hands it every module's sources, sinks and rebuilds (the same pattern
// as the field-index backfill).
// The API registers the kinds (POST /v1/exports enqueues the export), the worker registers the same kinds to run them.
import { adResultExportSources, adResultRestoreSinks } from '../modules/adresult/index.ts';
import {
  COMPANY_SEARCH_REBUILD_KIND,
  companyExportSources,
  companyRestoreSinks,
  companySearchRebuildKind,
  enqueueCompanySearchRebuild,
} from '../modules/company/index.ts';
import {
  CONTACT_SEARCH_REBUILD_KIND,
  contactExportSources,
  contactRestoreSinks,
  contactSearchRebuildKind,
  enqueueContactSearchRebuild,
} from '../modules/contact/index.ts';
import {
  conversationExportSources,
  conversationRestoreSinks,
  PREVIEW_KEY,
  PREVIEW_TEMPLATE,
  previewParameters,
} from '../modules/conversation/index.ts';
import { dealExportSources, dealRestoreSinks } from '../modules/deal/index.ts';
import {
  enqueueInquirySearchRebuild,
  INACTIVITY_KEY,
  INQUIRY_SEARCH_REBUILD_KIND,
  inquiryExportSources,
  inquiryRestoreSinks,
  inquirySearchRebuildKind,
  unusableWorkflowTargets,
} from '../modules/inquiry/index.ts';
import { integrationExportSources, integrationRestoreSinks } from '../modules/integration/index.ts';
import { taskExportSources, taskRestoreSinks } from '../modules/task/index.ts';
import { aiExportSources, aiRestoreSinks } from '../platform/ai/export-sources.ts';
import {
  automationExportSources,
  automationRestoreSinksWith,
} from '../platform/automation/export-sources.ts';
import { armHistoryPrune, HISTORY_PRUNE_KIND } from '../platform/automation/retention.ts';
import { bookingDetailSources } from '../platform/booking/export-sources.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import {
  type ExportSource,
  platformExportSources,
  tenantExportCleanupKind,
  tenantExportKind,
} from '../platform/export/index.ts';
import { FIELD_INDEX_BACKFILL_KIND, requestFieldIndexRebuild } from '../platform/fields/index.ts';
import type { Files } from '../platform/files/index.ts';
import { formExportSources, formRestoreSinks } from '../platform/inbound/export-sources.ts';
import {
  CHAT_LEADS_KEY,
  CHAT_LEADS_TEMPLATE,
  chatLeadsParameters,
} from '../platform/messaging/chat-leads.ts';
import {
  CONTACT_TIME_DEFAULT_KEY,
  CONTACT_TIME_DEFAULT_TEMPLATE,
  contactTimeParameters,
} from '../platform/messaging/contact-time.ts';
import { messagingExportSources, messagingRestoreSinks } from '../platform/messaging/export-sources.ts';
import {
  notificationExportSources,
  notificationRestoreSinks,
} from '../platform/notifications/export-sources.ts';
import { rebuildServiceRelationships } from '../platform/relationship/index.ts';
import { moneyExportSources, moneyRestoreSinks } from '../platform/reporting/export-sources.ts';
import { enqueueRollupRebuild, ROLLUP_REBUILD_KIND } from '../platform/reporting/index.ts';
import {
  platformNotRestored,
  platformRestoreSinks,
  type RestoreRebuild,
  type RestoreSink,
  useDataMigrations,
  useErasedSenders,
  useExportTables,
  useNotRestored,
  useOutboxDiscard,
  useParameterLimits,
  useRestoreRebuilds,
  useRestoreSinks,
} from '../platform/restore/index.ts';
import type { FingerprintKeys } from '../platform/retention/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';
import { registerFieldIndexBackfill } from './field-index.ts';
import { inactivity } from './inquiry-config.ts';

import { erasedSendersCheck } from './restore-erased.ts';

export { TENANT_EXPORT_CLEANUP_KIND, TENANT_EXPORT_KIND } from '../platform/export/index.ts';

import { deleteOutboxRows } from './send-ports.ts';

/** Every exportable entity type: the platform's and each module's (one file each). */
export const EXPORT_SOURCES: readonly ExportSource[] = [
  ...platformExportSources,
  ...bookingDetailSources,
  ...automationExportSources,
  ...notificationExportSources,
  ...messagingExportSources,
  ...formExportSources,
  ...contactExportSources,
  ...companyExportSources,
  ...inquiryExportSources,
  ...taskExportSources,
  ...dealExportSources,
  ...conversationExportSources,
  ...integrationExportSources,
  ...moneyExportSources,
  // M16-11b (format 14)
  ...adResultExportSources,
  // M15-IX group C (format 19): the AI set-up, never a key
  ...aiExportSources,
];

/**
 * M11-12, M11-13: the entity types the restore and move tool loads back, each declared by its owner next to its export
 * source. Every exported entity type is either here or in platformNotRestored (people invited again, reconnections).
 */
export const RESTORE_SINKS: readonly RestoreSink[] = [
  ...platformRestoreSinks,
  // M16-08c: with the Inquiry module's answer for the stage and lost-reason ids a step names
  ...automationRestoreSinksWith({ unusable: unusableWorkflowTargets }),
  ...notificationRestoreSinks,
  ...messagingRestoreSinks,
  ...formRestoreSinks,
  ...contactRestoreSinks,
  ...companyRestoreSinks,
  ...inquiryRestoreSinks,
  ...dealRestoreSinks,
  ...taskRestoreSinks,
  ...conversationRestoreSinks,
  ...integrationRestoreSinks,
  ...moneyRestoreSinks,
  ...adResultRestoreSinks,
  ...aiRestoreSinks,
];

/**
 * M11-13 (PADR-021 step 4): the derived data a restore rebuilds after its last batch, each through its owner's existing
 * rebuild: the service relationship projection directly (one SQL, from the bookings), and by queueing the owner's
 * existing work kind the search rows of Contacts, Companies and Leads, the typed custom-field index, the reporting
 * rollups (every key). The queued kinds hold while the tenant is in maintenance and run when it ends. No business event,
 * no send. No Unite poll is queued (isolation review of M11-13, finding 1): the bookings' Unite links are restored with
 * them, so the next scheduled poll finds every restored appointment linked and adds nothing.
 */
export const RESTORE_REBUILDS: readonly RestoreRebuild[] = [
  {
    name: 'service_relationships',
    kinds: [],
    run: (tx, c) => rebuildServiceRelationships(tx, c.clock),
  },
  {
    name: 'search',
    kinds: [CONTACT_SEARCH_REBUILD_KIND, COMPANY_SEARCH_REBUILD_KIND, INQUIRY_SEARCH_REBUILD_KIND],
    async run(tx, c) {
      await enqueueContactSearchRebuild(tx, c.registry, c.clock, c.correlationId);
      await enqueueCompanySearchRebuild(tx, c.registry, c.clock, c.correlationId);
      await enqueueInquirySearchRebuild(tx, c.registry, c.clock, c.correlationId);
    },
  },
  {
    name: 'field_index',
    kinds: [FIELD_INDEX_BACKFILL_KIND],
    async run(tx, c) {
      await requestFieldIndexRebuild(tx, c.registry, c.clock, c.correlationId);
    },
  },
  {
    name: 'reporting',
    kinds: [ROLLUP_REBUILD_KIND],
    run: (tx, c) => enqueueRollupRebuild(tx, c.registry, c.clock, 'all', c.correlationId),
  },
  {
    // M12-03: not a rebuild: loaded run history can be past its keeping time, and only a new run would arm the clean-up
    name: 'workflow_history',
    kinds: [HISTORY_PRUNE_KIND],
    run: (tx, c) => armHistoryPrune(tx, c.registry, c.clock, c.correlationId, c.clock.now()),
  },
];

/**
 * Hands the restore its sinks, rebuilds and the entity types it never loads (the restore tool; registerTenantExport does
 * it too, so export and restore go together). No module declares a data step for an older export yet (M11-13).
 * `keys` (M12-04): without them a tenant that erased people is refused, because their numbers cannot be recognised.
 */
export function registerTenantRestore(keys?: FingerprintKeys): void {
  useErasedSenders(erasedSendersCheck(keys));
  useRestoreSinks(RESTORE_SINKS);
  useRestoreRebuilds(RESTORE_REBUILDS);
  useNotRestored(platformNotRestored);
  useExportTables(EXPORT_SOURCES);
  useDataMigrations([]);
  useParameterLimits([
    { key: INACTIVITY_KEY, ...inactivity },
    {
      key: CONTACT_TIME_DEFAULT_KEY,
      catalogue: contactTimeParameters,
      template: CONTACT_TIME_DEFAULT_TEMPLATE,
    },
    // M15-S7: whether a new WhatsApp chat makes a lead
    { key: CHAT_LEADS_KEY, catalogue: chatLeadsParameters, template: CHAT_LEADS_TEMPLATE },
    // M15-IX: whether the inbox list shows the last message
    { key: PREVIEW_KEY, catalogue: previewParameters, template: PREVIEW_TEMPLATE },
  ]);
  useOutboxDiscard(deleteOutboxRows); // M12-02a: a move ends the source's unsent messages
}

/**
 * For a process that runs a restore but not the worker (the restore tool, tests): registers the work kinds the rebuilds
 * queue that the registry does not hold yet, so they can be queued (the worker registers the same kinds to run them).
 * The reporting rebuild kind comes with buildRuntime.
 */
export function registerRestoreRebuildKinds(registry: WorkRegistry): void {
  const has = (name: string) => registry.all().some((k) => k.name === name);
  if (!has(CONTACT_SEARCH_REBUILD_KIND)) registry.register(contactSearchRebuildKind());
  if (!has(COMPANY_SEARCH_REBUILD_KIND)) registry.register(companySearchRebuildKind());
  if (!has(INQUIRY_SEARCH_REBUILD_KIND)) registry.register(inquirySearchRebuildKind());
  if (!has(FIELD_INDEX_BACKFILL_KIND)) registerFieldIndexBackfill(registry);
  if (!has(ROLLUP_REBUILD_KIND)) throw new Error('the reporting kinds come with buildRuntime');
}

export function registerTenantExport(
  registry: WorkRegistry,
  opts: {
    /** the process's database; the kind itself works in the item's own tenant transactions */
    db?: Database;
    clock: Clock;
    /** the one files helper (src/app/stores.ts); absent = an export cannot be written (the routes answer 503) */
    files: Files | undefined;
    pageSize?: number;
    /** only for a process that also restores (tests); the API and the worker never do */
    fingerprintKeys?: FingerprintKeys;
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
  registerTenantRestore(opts.fingerprintKeys);
}
