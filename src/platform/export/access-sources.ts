// Who was let in, in the tenant export (M12-06a; PADR-030, 031). The two histories are for the clinic to keep: no restore or
// move ever loads them (`history_only`), so an old grant or approval opens nothing. Left out: the note a person typed
// (NOT_EXPORTED `emergency_access_notes`) and the operator's platform-wide sign-in.
import { type ExportSource, tableSource } from './core.ts';

export const accessSources: readonly ExportSource[] = [
  tableSource({
    entity: 'emergency_access_grants',
    table: 'iam.break_glass_grant',
    columns: ['id', 'membership_id', 'contact_id', 'reason_code', 'created_at', 'expires_at', 'revoked_at'],
  }),
  tableSource({
    entity: 'operator_access_requests',
    table: 'iam.operator_access_request',
    columns: [
      'id',
      'reason_code',
      'ticket_code',
      'requested_minutes',
      'requested_location',
      'status',
      'membership_id',
      'decided_by',
      'decided_at',
      'expires_at',
      'revoked_at',
      'created_at',
    ],
  }),
  // the places operators may ask from: a rule, not history. Loaded like the IP list
  tableSource({
    entity: 'operator_access_locations',
    table: 'platform.tenant_operator_access_location',
    columns: ['id', 'label', 'created_at'],
  }),
];
