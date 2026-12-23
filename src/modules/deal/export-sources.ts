// The Deal module's entity types in the tenant export (M11-11, PADR-030): products, Deals, their parties and
// (M12-05) the subjects a vertical linked to them.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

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
  tableSource({
    entity: 'deal_subject_links',
    table: 'deal.subject_link',
    columns: ['id', 'deal_id', 'subject_type', 'subject_id', 'role', 'created_at'],
  }),
];

const src = (entity: string) => sourceOf(dealExportSources, entity);

/**
 * The restore sinks (M11-13): products by stable id (a clash on the SKU with the target's own is left out), Deals after
 * their Lead and Contact, parties last. A Deal or party of an erased Contact is skipped (PADR-029); on a move the
 * source's assignee Membership is not carried.
 */
export const dealRestoreSinks: readonly RestoreSink[] = [
  // same SKU: the product that is here stays
  tableSink(src('products'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('deals'), {
    stage: 5,
    erasedRefs: ['primary_contact_id'],
    requires: [
      { column: 'inquiry_id', table: 'inquiry.inquiry' },
      { column: 'primary_contact_id', table: 'contact.contact' },
      { column: 'location_id', table: 'platform.location' },
      { column: 'product_id', table: 'deal.product' },
    ],
    clearOnMove: ['assignee_membership_id'],
    feed: 'deal',
  }),
  tableSink(src('deal_parties'), {
    stage: 6,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'deal_id', table: 'deal.deal' },
      { column: 'contact_id', table: 'contact.contact' },
      { column: 'company_id', table: 'company.company' },
    ],
  }),
  // the core does not know what a subject is: its id goes across as it is, and is still asked of the erasure ledger
  tableSink(src('deal_subject_links'), {
    stage: 6,
    erasedRefs: ['subject_id'],
    erasedVia: {
      column: 'deal_id',
      entity: 'deals',
      parentColumn: 'id',
      personColumn: 'primary_contact_id',
      when: 'any',
    },
    requires: [{ column: 'deal_id', table: 'deal.deal' }],
    // the Deal is tied to this subject here already
    skipAnyConflict: true,
  }),
];
