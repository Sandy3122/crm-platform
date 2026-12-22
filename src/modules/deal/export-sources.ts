// The Deal module's entity types in the tenant export (M11-11, PADR-030): products, Deals and their parties.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

export const dealExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'products',
    table: 'deal.product',
    columns: [
      'id',
      'name',
      'sku',
      'price_minor',
      'currency',
      'active',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'deals',
    table: 'deal.deal',
    columns: [
      'id',
      'inquiry_id',
      'primary_contact_id',
      'location_id',
      'product_id',
      'amount_minor',
      'currency',
      'outcome',
      'closed_at',
      'outcome_reason',
      'lost_reason',
      'assignee_membership_id',
      'custom_values',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'deal_parties',
    table: 'deal.deal_party',
    columns: ['id', 'deal_id', 'contact_id', 'company_id', 'role', 'visibility', 'created_at'],
  }),
];
