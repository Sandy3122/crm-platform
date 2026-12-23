// The clinic's settings in the tenant export (M12-06a; PADR-030). The restore side is src/platform/restore/settings-sinks.ts.
// Their names come after `audit_entries`, so a change made while the export runs counts as made after it.
import { type ExportSource, tableSource } from './core.ts';

export const settingsSources: readonly ExportSource[] = [
  tableSource({
    entity: 'location_locales',
    table: 'platform.location_locale',
    columns: ['location_id', 'pack_code', 'pack_version', 'settings', 'updated_at'],
    key: [{ column: 'location_id', type: 'uuid' }],
  }),
  tableSource({
    entity: 'parameter_versions',
    table: 'platform.parameter_version',
    columns: [
      'key',
      'version',
      'value',
      'min_value',
      'max_value',
      'effective_from',
      'mode',
      'set_by_membership',
      'set_at',
    ],
    key: [
      { column: 'key', type: 'text' },
      { column: 'version', type: 'integer' },
    ],
  }),
  tableSource({
    entity: 'saved_views',
    table: 'platform.saved_view',
    columns: [
      'id',
      'entity_type',
      'owner_member_id',
      'name',
      'filters',
      'shared',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'field_settings',
    table: 'platform.field_settings',
    columns: ['free_text_default', 'version', 'updated_at'],
    key: [],
  }),
  tableSource({
    entity: 'sign_in_policy',
    table: 'platform.tenant_sign_in_policy',
    columns: ['required_methods', 'updated_at', 'updated_by_membership_id'],
    key: [],
  }),
  // the blocks the clinic typed itself; never the address of a person
  tableSource({
    entity: 'ip_allowlist',
    table: 'platform.tenant_ip_allowlist',
    columns: ['id', 'cidr', 'label', 'created_at'],
  }),
];
