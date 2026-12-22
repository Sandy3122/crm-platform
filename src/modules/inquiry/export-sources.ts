// The Inquiry module's entity types in the tenant export (M11-11, PADR-030): the configuration (stages, lost reasons,
// sources), the referrers, the Inquiries and their stage history. Previews, bulk jobs and first-touch identifiers are
// operational and are not exported. M11-13: the inactivity rule's version and value of a Lead closed by inactivity go
// out too (numbers, no personal data): the table requires them for that outcome, so without them such a Lead could not
// be restored.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { type RestoreSink, sourceOf, tableSink } from '../../platform/restore/index.ts';

export const inquiryExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'inquiry_stages',
    table: 'inquiry.stage',
    columns: [
      'id',
      'key',
      'label',
      'category',
      'position',
      'is_initial',
      'is_inactivity_target',
      'retired_at',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_lost_reasons',
    table: 'inquiry.lost_reason',
    columns: ['id', 'key', 'label', 'retired_at', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'inquiry_sources',
    table: 'inquiry.source',
    columns: ['id', 'key', 'label', 'category', 'retired_at', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'referrers',
    table: 'inquiry.referrer',
    columns: ['id', 'contact_id', 'company_id', 'status', 'version', 'created_at'],
  }),
  tableSource({
    entity: 'inquiries',
    table: 'inquiry.inquiry',
    columns: [
      'id',
      'contact_id',
      'location_id',
      'stage_id',
      'outcome',
      'closed_at',
      'outcome_reason',
      'outcome_rule_version',
      'outcome_rule_value',
      'lost_reason_id',
      'assignee_membership_id',
      'patient_kind',
      'referrer_id',
      'last_activity_at',
      'custom_values',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'inquiry_stage_changes',
    table: 'inquiry.stage_change',
    columns: [
      'id',
      'inquiry_id',
      'from_stage_id',
      'to_stage_id',
      'outcome',
      'outcome_reason',
      'lost_reason_id',
      'rule_version',
      'rule_value',
      'origin',
      'membership_id',
      'changed_at',
    ],
  }),
];

const src = (entity: string) => sourceOf(inquiryExportSources, entity);
const CONTACT = 'contact.contact';
const STAGE = 'inquiry.stage';
const LOST = 'inquiry.lost_reason';

/**
 * The restore sinks of the same entity types (M11-13, PADR-030 related record set). The configuration has a natural key
 * (stage, lost reason and source keys; one initial stage): a clash with the target's own is left out like a role's, and
 * the Leads naming the left-out row wait as missing references. A Lead or referrer of an erased Contact is skipped
 * (PADR-029). On a move the source's Membership ids (assignee, who moved a stage) are not carried (M11-12 decision).
 */
export const inquiryRestoreSinks: readonly RestoreSink[] = [
  tableSink(src('inquiry_stages'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('inquiry_lost_reasons'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('inquiry_sources'), { stage: 0, skipAnyConflict: true }),
  tableSink(src('referrers'), {
    stage: 3,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'company_id', table: 'company.company' },
    ],
    feed: 'referrer',
  }),
  tableSink(src('inquiries'), {
    stage: 4,
    erasedRefs: ['contact_id'],
    requires: [
      { column: 'contact_id', table: CONTACT },
      { column: 'location_id', table: 'platform.location' },
      { column: 'stage_id', table: STAGE },
      { column: 'lost_reason_id', table: LOST },
      { column: 'referrer_id', table: 'inquiry.referrer' },
    ],
    clearOnMove: ['assignee_membership_id'],
    feed: 'inquiry',
  }),
  tableSink(src('inquiry_stage_changes'), {
    stage: 5,
    requires: [
      { column: 'inquiry_id', table: 'inquiry.inquiry' },
      { column: 'from_stage_id', table: STAGE },
      { column: 'to_stage_id', table: STAGE },
      { column: 'lost_reason_id', table: LOST },
    ],
    clearOnMove: ['membership_id'],
  }),
];
