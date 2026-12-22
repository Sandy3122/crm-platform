// The Inquiry module's entity types in the tenant export (M11-11, PADR-030): the configuration (stages, lost reasons,
// sources), the referrers, the Inquiries and their stage history. Previews, bulk jobs and first-touch identifiers are
// operational and are not exported.
import { type ExportSource, tableSource } from '../../platform/export/index.ts';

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
      'origin',
      'membership_id',
      'changed_at',
    ],
  }),
];
