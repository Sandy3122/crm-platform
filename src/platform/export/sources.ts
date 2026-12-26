// The platform's own entity types in the tenant export (M11-11, PADR-030): configuration (Locations, custom field
// definitions, roles and what they hold, Memberships, service clients, WhatsApp connections, booking setup), bookings
// and the audit history. Allow-listed columns only. Left out on purpose:
//  * Memberships: the identity link and every sign-in detail (e-mail, session, sign-in code, second factor) — the
//    identity is platform-wide, not the tenant's record;
//  * service clients: every key column (the public keys too; the thumbprint names the key without holding it);
//  * WhatsApp connections: the webhook token digest, the secret reference, the routes and the provider webhook id;
//  * operational and derived tables (work items, idempotency, the change feed, rollups, search, the typed index).
import { sql } from '../db/index.ts';
import { accessSources } from './access-sources.ts';
import { type ExportSource, tableSource } from './core.ts';
import { settingsSources } from './settings-sources.ts';

export const platformExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'locations',
    table: 'platform.location',
    columns: ['id', 'name', 'country_code', 'time_zone', 'phone_country', 'created_at'],
  }),
  tableSource({
    entity: 'custom_field_definitions',
    table: 'platform.field_definition',
    columns: [
      'id',
      'entity_type',
      'key',
      'label',
      'field_type',
      'required',
      'options',
      'validation',
      'filterable',
      'is_unique',
      'searchable',
      'classification',
      'erasure_class',
      'permission',
      'external_owner',
      'status',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'memberships',
    table: 'iam.membership',
    columns: ['id', 'kind', 'status', 'expires_at', 'created_at', 'removed_at'],
    // M17-17 (05f section 49 point 6): staff, and operator Memberships the business itself approved (support access, its
    // own list shows them); a founder look's Membership was never the business's to see, so its export leaves it out
    where: sql`(t.kind = 'staff' or exists (select 1 from iam.operator_access_request r
                where r.tenant_id = t.tenant_id and r.membership_id = t.id))`,
  }),
  tableSource({
    entity: 'roles',
    table: 'iam.role',
    columns: ['id', 'name', 'is_system', 'created_at'],
  }),
  tableSource({
    entity: 'role_permissions',
    table: 'iam.role_permission',
    columns: ['role_id', 'permission'],
    key: [
      { column: 'role_id', type: 'uuid' },
      { column: 'permission', type: 'text' },
    ],
  }),
  tableSource({
    entity: 'role_assignments',
    table: 'iam.role_assignment',
    columns: [
      'id',
      'membership_id',
      'service_client_id',
      'role_id',
      'scope_type',
      'location_id',
      'expires_at',
      'created_at',
    ],
  }),
  tableSource({
    entity: 'service_clients',
    table: 'iam.service_client',
    columns: [
      'id',
      'client_id',
      'name',
      'purpose',
      'status',
      'auth_method',
      'owner_membership_id',
      'public_key_thumbprint',
      'key_rotated_at',
      'created_at',
      'disabled_at',
    ],
  }),
  // M12-12b: the host name only. The rest of the address can hold a token of the receiver; the keys never leave
  tableSource({
    entity: 'webhook_endpoints',
    table: 'platform.webhook_endpoint',
    columns: [
      'id',
      'service_client_id',
      'name',
      'host',
      'signature_scheme',
      'state',
      'created_at',
      'updated_at',
    ],
    where: sql<boolean>`t.deleted_at is null`,
  }),
  tableSource({
    entity: 'webhook_subscriptions',
    table: 'platform.webhook_subscription',
    columns: ['endpoint_id', 'resource_type', 'change_type'],
    key: [
      { column: 'endpoint_id', type: 'uuid' },
      { column: 'resource_type', type: 'text' },
      { column: 'change_type', type: 'text' },
    ],
  }),
  tableSource({
    entity: 'whatsapp_connections',
    table: 'inbound.whatsapp_connection',
    columns: [
      'id',
      'provider',
      'display_phone',
      'phone_number_id',
      'waba_id',
      'provider_account_id',
      'provider_channel_id',
      'status',
      'created_at',
    ],
  }),
  tableSource({
    entity: 'booking_services',
    table: 'platform.booking_service',
    columns: [
      'id',
      'name',
      'duration_minutes',
      'buffer_before_min',
      'buffer_after_min',
      'group_capacity',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'bookable_resources',
    table: 'platform.bookable_resource',
    columns: [
      'id',
      'location_id',
      'name',
      'resource_type_id',
      'membership_id',
      'no_crm_user',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'bookings',
    table: 'platform.booking',
    columns: [
      'id',
      'location_id',
      'service_id',
      'starts_at',
      'ends_at',
      'capacity',
      'status',
      'cancel_reason',
      'rebooked_booking_id',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'booking_attendees',
    table: 'platform.booking_attendee',
    columns: [
      'id',
      'booking_id',
      'contact_id',
      'status',
      'overbooked',
      'overbook_reason',
      'attended_at',
      'cancel_reason_code',
      'rebooked_attendee_id',
      'created_at',
      'updated_at',
    ],
  }),
  // M11-13: a booking's link to its Unite appointment (ids, external ids, Unite's raw times and status code and the
  // sync's fingerprint; the free-text visit type stays out). Without it a restored booking has no link, and the next
  // Unite poll would load the same appointment again as a NEW booking (isolation review of M11-13, finding 1).
  tableSource({
    entity: 'booking_external_links',
    table: 'platform.booking_external_link',
    columns: [
      'id',
      'booking_id',
      'unite_connection_id',
      'clinic_id',
      'appointment_id',
      'doctor_id',
      'raw_start',
      'raw_end',
      'raw_status',
      'visit_type_raw',
      'fingerprint',
      'sync_state',
      'first_seen_at',
      'last_seen_at',
      'version',
      'updated_at',
    ],
  }),
  // the audit history (PADR-030): ids and codes only by construction (src/platform/audit refuses anything else)
  tableSource({
    entity: 'audit_entries',
    table: 'platform.audit_log',
    columns: [
      'id',
      'at',
      'actor_type',
      'actor_id',
      'action',
      'entity_type',
      'entity_id',
      'correlation_id',
      'data',
    ],
  }),
  // M12-06a
  ...settingsSources,
  ...accessSources,
];
