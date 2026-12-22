// The Company module's entity types in the tenant export (M11-11, PADR-030): its own tables, allow-listed columns.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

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
