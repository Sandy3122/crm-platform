// The Company module's entity types in the tenant export (M11-11, PADR-030): its own tables, allow-listed columns.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

export const companyExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'companies',
    table: 'company.company',
    columns: ['id', 'name', 'custom_values', 'status', 'version', 'created_at', 'updated_at'],
  }),
  tableSource({
    entity: 'company_contacts',
    table: 'company.company_contact',
    columns: ['company_id', 'contact_id', 'role', 'created_at'],
    key: [
      { column: 'company_id', type: 'uuid' },
      { column: 'contact_id', type: 'uuid' },
    ],
  }),
];

const src = (entity: string) => sourceOf(companyExportSources, entity);

/** The restore sinks of the same entity types (M11-12): a link of an erased Contact is skipped (PADR-029). */
export const companyRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('companies'), { stage: 2, feed: 'company' }),
  tableSink(src('company_contacts'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'company_id', table: 'company.company' },
      { column: 'contact_id', table: 'contact.contact' },
    ],
  }),
];
