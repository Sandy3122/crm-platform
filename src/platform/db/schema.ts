// Table types for the query builder. Written by hand during M0; generated from the migrated schema
// (kysely-codegen) and checked in CI once the M0 schema settles (PADR-069 item 5).
import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type TenantId = Generated<string>; // defaults from the tenant context; code never sets it
/** a jsonb JWK: read as an object, written as its JSON text */
type JwkColumn = ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;

export interface TenantTable {
  id: Generated<string>;
  name: string;
  country_code: string;
  state: Generated<'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted'>;
  mode: Generated<'normal' | 'maintenance'>;
  created_at: Generated<Date>;
  state_changed_at: Generated<Date>;
  /** M12-19: a clinic, or a partner's sandbox with made-up data; set by the insert and never changed (tenant_kind_frozen) */
  kind: ColumnType<'standard' | 'sandbox', 'standard' | 'sandbox' | undefined, never>;
  /** M11-07: when the current suspension began; null when not suspended (written by the lifecycle command) */
  suspended_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M11-07: the clinic's own phone (E.164) the holding reply names; null = no holding reply */
  clinic_phone: ColumnType<string | null, string | null | undefined, string | null>;
  /** M11-08: the day a person decides about a suspended tenant (yyyy-mm-dd; read as ::text); null if not suspended */
  decision_due_on: ColumnType<Date | null, string | null | undefined, string | null>;
  /** M11-08: when the current maintenance began; null when mode is normal */
  maintenance_since: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M11-12: when the restore tool last loaded an export into this tenant; null when never restored */
  last_restore_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M11-12: the export id the last restore loaded (an id only) */
  last_restore_export: ColumnType<string | null, string | null | undefined, string | null>;
  /** M12-02a: when the records were moved to another tenant (or a move into it was cancelled); null when not moved */
  moved_out_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M12-02a: the tenant that holds the clinic now (an id only); set and cleared together with moved_out_at */
  moved_to: ColumnType<string | null, string | null | undefined, string | null>;
  /** M12-02a: on a move's source, the target's mode_changes when the move began; null on a target sealed by a cancel */
  moved_target_changes: ColumnType<number | null, never, number | null>;
  /** M12-02a: on a move's target, the tenant whose records are loaded into it; set once */
  move_source: ColumnType<string | null, never, string | null>;
  /** M12-02a: when that whole load finished; until then the tenant cannot leave maintenance */
  move_loaded_at: ColumnType<Date | null, never, Date | null>;
  /** M12-02a: how often the tenant entered or left maintenance; written by the trigger only */
  mode_changes: ColumnType<number, never, never>;
  /** M11-14: the offboarding step recorded last (1..5); null when not offboarding (written by the offboarding tool) */
  offboarding_step: ColumnType<number | null, number | null | undefined, number | null>;
  /** M11-14: the support ticket of the verified offboarding request (a code) */
  offboarding_ticket: ColumnType<string | null, string | null | undefined, string | null>;
  offboarding_requested_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M11-14: the export (step 3) the tenant took out; an id only */
  offboarding_export_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** M11-14: SHA-256 (hex) of the export manifest the tenant admin confirmed receiving (step 4) */
  offboarding_receipt_sha256: ColumnType<string | null, string | null | undefined, string | null>;
  /** M11-14: deletion is refused before this time (the confirmation + 30 days, platform clock) */
  offboarding_wait_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** M11-14: when the deletion finished and the tenant became a tombstone */
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface LocationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  country_code: string;
  time_zone: string;
  phone_country: string;
  // moves when opening hours, closures or booking rules change (M2-03); the change feed entity 'location_schedule'
  schedule_version: Generated<number>;
  created_at: Generated<Date>;
}

export interface LocationLocaleTable {
  tenant_id: TenantId;
  location_id: string;
  pack_code: string;
  pack_version: string;
  settings: unknown; // validated by src/platform/locale before it is written
  updated_at: Timestamp;
}

// M9-07: the tenant-wide IP allow-list (PADR-017). An empty list means unrestricted.
export interface TenantIpAllowlistTable {
  tenant_id: TenantId;
  id: Generated<string>;
  /** a PostgreSQL `cidr`, read back as its text form; validated by src/platform/security before it is written */
  cidr: string;
  label: string | null;
  created_at: Timestamp;
}

// M10-03 (PADR-023): the tenant's optional allow-list of SELF-DECLARED operator access location labels (unverified
// policy labels, not a network control). An empty list means unrestricted. Select, insert and delete only.
export interface TenantOperatorAccessLocationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  label: string;
  created_at: Timestamp;
}

export interface RoleTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  created_at: Generated<Date>;
  /** the tenant's bootstrap role (ensureTenantAdminRole); false for every role a person makes */
  is_system: Generated<boolean>;
}

export interface RolePermissionTable {
  tenant_id: TenantId;
  role_id: string;
  permission: string;
}

export interface RoleAssignmentTable {
  tenant_id: TenantId;
  id: Generated<string>;
  membership_id: string | null;
  service_client_id: string | null;
  role_id: string;
  scope_type: 'tenant' | 'location' | 'treating_doctor';
  location_id: string | null;
  expires_at: Timestamp | null;
  created_at: Generated<Date>;
}

export interface SearchEntryTable {
  tenant_id: TenantId;
  entity_type: string;
  record_id: string;
  tier: 'normal' | 'sensitive' | 'health';
  name_keys: Generated<string[]>;
  /** the expanded name keys joined by spaces (migration 000037): what the trigram index reads */
  name_text: Generated<string>;
  /** the pack and engine version the row was written with (migration 000037); the rebuild job rewrites older ones */
  index_version: Generated<string>;
  trigram_text: Generated<string>;
  tsv: unknown; // written with to_tsvector('simple', ...) in SQL
  phone_digits: string | null;
  phone_reversed: string | null;
  external_refs: Generated<string[]>;
  field_values: Generated<string[]>;
  location_ids: Generated<string[]>;
  held: Generated<boolean>;
  updated_at: Timestamp;
}

export interface FieldDefinitionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  entity_type: string;
  key: string;
  label: string;
  field_type: 'text' | 'number' | 'boolean' | 'date' | 'datetime' | 'choice' | 'reference';
  required: Generated<boolean>;
  options: Generated<unknown>;
  validation: Generated<unknown>;
  filterable: Generated<boolean>;
  is_unique: Generated<boolean>;
  searchable: Generated<boolean>;
  classification: Generated<'normal' | 'sensitive' | 'health'>;
  erasure_class: Generated<'delete' | 'keep_for_counts'>;
  permission: string;
  external_owner: string | null;
  status: Generated<'active' | 'archived' | 'purged'>;
  version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface FieldValueIndexTable {
  tenant_id: TenantId;
  entity_type: string;
  record_id: string;
  field_id: string;
  value_text: string | null;
  value_number: string | null;
  value_bool: boolean | null;
  value_date: string | null;
  value_ts: Timestamp | null;
  unique_key: string | null;
  updated_at: Timestamp;
}

export interface ContactTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  date_of_birth: string | null;
  preferred_language: string | null;
  location_id: string | null;
  custom_values: Generated<unknown>;
  status: Generated<'active' | 'merged' | 'erased'>;
  merged_into: string | null;
  version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CompanyTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  custom_values: Generated<unknown>;
  status: Generated<'active' | 'archived'>;
  version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CompanyContactTable {
  tenant_id: TenantId;
  company_id: string;
  contact_id: string;
  role: string | null;
  created_at: Timestamp;
}

export interface ContactPointTable {
  tenant_id: TenantId;
  id: Generated<string>;
  kind: 'phone' | 'email';
  value: string;
  created_at: Timestamp;
}

export interface ContactPointLinkTable {
  tenant_id: TenantId;
  contact_id: string;
  contact_point_id: string;
  is_primary: Generated<boolean>;
  created_at: Timestamp;
}

export interface ConsentTable {
  tenant_id: TenantId;
  id: Generated<string>;
  contact_point_id: string;
  contact_id: string | null;
  channel: 'whatsapp' | 'sms' | 'email' | 'voice';
  purpose: 'marketing' | 'transactional';
  kind: 'opt_in' | 'opt_out';
  source: string;
  evidence_ref: string | null;
  recorded_by: string | null;
  recorded_at: Timestamp;
}

/** M16-11a: a person's "yes" or "no" to sharing their results with ad platforms (append-only; names the person, never a point). */
export interface AdSharingTable {
  tenant_id: TenantId;
  id: Generated<string>;
  contact_id: string;
  choice: 'yes' | 'no';
  source: string;
  evidence_ref: string | null;
  recorded_by: string | null;
  recorded_at: Timestamp;
  /** false: a "yes" from a form for a person whose answer was "no"; never counts until staff record a "yes" */
  confirmed: Generated<boolean>;
}

// ---- M16-11b: results sent to ad platforms (schema adresult) ---------------------------------------------------------------

export type AdPlatformColumn = 'meta' | 'google';
export type AdChannelColumn = 'main' | 'whatsapp';
export type AdRuleEventColumn = 'lead_received' | 'stage_entered' | 'visit_booked' | 'visit_attended' | 'won';
/** a numeric(14,2): read as its text, written as a string or a number */
type Amount = ColumnType<string | null, string | number | null | undefined, string | number | null>;

/** M16-11b: one row per business and platform: the mode, its moment, the switches, the pace of the sender (no health). */
export interface AdResultSettingTable {
  tenant_id: TenantId;
  platform: ColumnType<AdPlatformColumn, AdPlatformColumn, never>;
  mode: Generated<'off' | 'test' | 'live'>;
  live_since: Timestamp | null;
  test_since: Timestamp | null;
  automation_stages: Generated<boolean>;
  send_phone_hash: Generated<boolean>;
  send_email_hash: Generated<boolean>;
  /** M16 C0: website leads are sent to Meta (M16-13c); off by default */
  send_website_leads: Generated<boolean>;
  slow_until: Timestamp | null;
  next_send_at: Timestamp | null;
  last_accepted_at: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type AdConnectionPurposeColumn = 'results' | 'test' | 'whatsapp';
export type AdConnectionStatusColumn = 'pending' | 'active' | 'needs_token' | 'removed';
export type AdConnectionHealthColumn = 'ok' | 'access_expired' | 'blocked';

/** M16 C0: a connection to an ad platform; the token is in the secret store, only its reference is here (emptied, never changed). */
export interface AdResultConnectionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  platform: ColumnType<AdPlatformColumn, AdPlatformColumn, never>;
  purpose: ColumnType<AdConnectionPurposeColumn, AdConnectionPurposeColumn, never>;
  account_id: ColumnType<string, string, never>;
  login_account_id: ColumnType<string | null, string | null | undefined, never>;
  wa_account_id: ColumnType<string | null, string | null | undefined, never>;
  secret_ref: ColumnType<string | null, string | null | undefined, null>;
  status: Generated<AdConnectionStatusColumn>;
  health: Generated<AdConnectionHealthColumn>;
  health_code: string | null;
  health_changed_at: Timestamp | null;
  checked_at: Timestamp | null;
  connected_by: ColumnType<string | null, string | null | undefined, never>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** M16 C0: a Google sign-in in progress (10 minutes); hashes only, never exported. */
export interface AdResultGoogleSignInTable {
  tenant_id: TenantId;
  id: Generated<string>;
  state_hash: ColumnType<Buffer, Buffer, never>;
  member_id: ColumnType<string, string, never>;
  session_ref: ColumnType<Buffer, Buffer, never>;
  account_id: ColumnType<string | null, string | null | undefined, never>;
  login_account_id: ColumnType<string | null, string | null | undefined, never>;
  expires_at: ColumnType<Date, Date | string, never>;
  used_at: Timestamp | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  // M16-14a (migration 000097): the Google connection and its version when the sign-in began; insert only
  seen_connection_id: ColumnType<string | null, string | null | undefined, never>;
  seen_version: ColumnType<number | null, number | null | undefined, never>;
  /** M16-14c (99 when joined): the reference of a pick's refresh token, written once with the use; never the token */
  secret_ref: ColumnType<string | null, string | null | undefined, string | null>;
  /** M16-14c (99 when joined): when the pick was ended early; its row goes after the 30 minutes */
  pick_ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** M16-11b: on or off per platform and Location; no row means "on". */
export interface AdResultLocationSwitchTable {
  tenant_id: TenantId;
  platform: ColumnType<AdPlatformColumn, AdPlatformColumn, never>;
  location_id: ColumnType<string, string, never>;
  enabled: boolean;
  changed_at: Timestamp;
}

/** M16-11b: "this event, then this platform event". */
export interface AdResultRuleTable {
  tenant_id: TenantId;
  id: Generated<string>;
  platform: ColumnType<AdPlatformColumn, AdPlatformColumn, never>;
  channel: Generated<AdChannelColumn>;
  location_id: string | null;
  event: AdRuleEventColumn;
  stage_id: string | null;
  target: string;
  wait_minutes: Generated<number>;
  value_mode: Generated<'none' | 'fixed' | 'field'>;
  value_amount: Amount;
  value_field_id: string | null;
  currency: string | null;
  enabled: Generated<boolean>;
  on_since: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** M16-11b: the send record, one per lead, platform and target (the channel is a column, fixed at the first attempt). */
export interface AdResultTable {
  tenant_id: TenantId;
  id: Generated<string>;
  inquiry_id: ColumnType<string, string, never>;
  platform: ColumnType<AdPlatformColumn, AdPlatformColumn, never>;
  channel: Generated<AdChannelColumn>;
  target: ColumnType<string, string, never>;
  event: AdRuleEventColumn;
  stage_id: string | null;
  /** M15-DEL2 (PADR-107): the deleted stage's name (null while the stage exists) */
  stage_label: ColumnType<string | null, string | null | undefined, string | null>;
  rule_id: string | null;
  occurred_at: Timestamp;
  event_id: string | null;
  state: Generated<
    'waiting' | 'sending' | 'checking' | 'accepted' | 'tested' | 'refused' | 'not_sent' | 'unknown'
  >;
  reason: string | null;
  provider_code: string | null;
  attempts: Generated<number>;
  turn: Generated<number>;
  next_attempt_at: Timestamp | null;
  lease_until: Timestamp | null;
  first_attempt_at: Timestamp | null;
  last_attempt_at: Timestamp | null;
  request_id: string | null;
  value_sent: Amount;
  currency_sent: string | null;
  correction: 'due' | 'sent' | 'failed' | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  finished_at: Timestamp | null;
}

/** Contact tags (PADR-086): the tenant's closed list of tag definitions. The label is tenant configuration. */
export interface TagDefinitionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  code: string;
  label: string;
  retired: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
}

/** A tag carried by a Contact (PADR-086): ids, a time and the origin code that attached it. No text. */
export interface ContactTagTable {
  tenant_id: TenantId;
  contact_id: string;
  tag_id: string;
  added_at: Timestamp;
  added_by_origin: string;
}

export interface RelationshipTable {
  tenant_id: TenantId;
  id: Generated<string>;
  from_contact_id: string;
  to_contact_id: string;
  type: 'guardian_of' | 'authorized_representative_of' | 'spouse_of';
  scope: Generated<string[]>;
  authorization_source: string | null;
  authorization_ref: string | null;
  verified_at: Timestamp | null;
  verified_by: string | null;
  valid_from: Timestamp | null;
  valid_until: Timestamp | null;
  revoked_at: Timestamp | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  version: Generated<number>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface MergeRequestTable {
  tenant_id: TenantId;
  id: Generated<string>;
  loser_id: string;
  survivor_id: string;
  status: Generated<'proposed' | 'confirmed' | 'cancelled' | 'superseded'>;
  proposed_by: string | null;
  proposed_at: Timestamp;
  decided_by: string | null;
  decided_at: Timestamp | null;
  moved: unknown | null;
  version: Generated<number>;
}

export interface RetentionHoldTable {
  tenant_id: TenantId;
  id: Generated<string>;
  entity_type: string;
  record_id: string;
  reason: HoldReason;
  review_on: ColumnType<string | Date, string, string>;
  placed_by: string | null;
  placed_at: Timestamp;
  released_by: string | null;
  released_at: Timestamp | null;
  release_reason: HoldReleaseReason | null;
  version: Generated<number>;
}

export type HoldReason = 'dispute' | 'legal_request' | 'crm_duty' | 'other';
export type HoldReleaseReason = 'resolved' | 'duty_ended' | 'placed_in_error' | 'other';

export interface ErasureLedgerTable {
  tenant_id: TenantId;
  id: Generated<string>;
  entity_type: string;
  record_id: string;
  related_ids: ColumnType<string[], string[] | undefined, never>;
  erased_by: string | null;
  erased_at: Timestamp;
  keep_until: Timestamp;
}

export interface ErasureFingerprintTable {
  tenant_id: TenantId;
  kind: 'phone' | 'email';
  fingerprint: Buffer;
  key_version: number;
  ledger_id: string;
  created_at: Timestamp;
  /** M12-02f: the tenant whose key made it; empty = this tenant's own */
  key_owner: ColumnType<string | null, string | null | undefined, never>;
}

export interface IdentityTable {
  id: Generated<string>;
  issuer: string;
  subject: string;
  created_at: Generated<Date>;
  /** M17-15 (PADR-102): when an operator blocked this person's sign-in; null = not blocked (crm_app updates only this) */
  sign_in_blocked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface MembershipTable {
  tenant_id: TenantId;
  id: Generated<string>;
  identity_id: string;
  kind: Generated<'staff' | 'operator'>;
  status: Generated<'active' | 'removed'>;
  expires_at: Timestamp | null;
  created_at: Generated<Date>;
  removed_at: Timestamp | null;
}

export interface SessionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  token_hash: Buffer;
  membership_id: string;
  authenticated_at: Timestamp;
  last_seen_at: Timestamp;
  ended_at: Timestamp | null;
  end_reason: 'logout' | 'idle' | 'overall' | 'switched' | 'revoked' | null;
  /** M10-04 (PADR-091): when this session last passed a second-factor check; null = never */
  second_factor_verified_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  second_factor_kind: ColumnType<
    'totp' | 'passkey' | null,
    'totp' | 'passkey' | null | undefined,
    'totp' | 'passkey' | null
  >;
}

export interface MembershipInviteTable {
  tenant_id: TenantId;
  id: Generated<string>;
  membership_id: string;
  token_hash: Buffer;
  invited_by: string | null;
  created_at: Timestamp;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  voided_at: Timestamp | null;
}

export interface ServiceClientTable {
  tenant_id: TenantId;
  id: Generated<string>;
  client_id: string;
  status: Generated<'active' | 'disabled'>;
  created_at: Generated<Date>;
  disabled_at: Timestamp | null;
  // M10-05 (PADR-092, migration 000059): nullable for rows from before it; the application requires them on create
  name: string | null;
  purpose: string | null;
  owner_membership_id: string | null;
  auth_method: Generated<'private_key_jwt'>;
  /** the registered PUBLIC JWK (jsonb) */
  public_jwk: JwkColumn;
  public_key_thumbprint: string | null;
  previous_public_jwk: JwkColumn;
  previous_key_thumbprint: string | null;
  previous_key_expires_at: Timestamp | null;
  key_rotated_at: Timestamp | null;
  row_version: Generated<number>;
}

export type WorkState =
  | 'ready'
  | 'claimed'
  | 'done'
  | 'failed'
  | 'dead'
  | 'dropped'
  | 'outcome_unknown'
  | 'withheld';
export interface WorkItemTable {
  tenant_id: TenantId;
  id: Generated<string>;
  kind: string;
  pool: 'a' | 'b' | 'c' | 'd' | 'e';
  priority: number;
  ordering_key: string | null;
  dedupe_key: string | null;
  runs_in_maintenance: boolean;
  runs_when_suspended: boolean;
  /** M11-14 (PADR-031 Stage 08): copied from the kind; an offboarding tenant's items run only when true */
  runs_when_offboarding: Generated<boolean>;
  not_before: Timestamp;
  drop_after: Timestamp | null;
  state: Generated<WorkState>;
  attempt: Generated<number>;
  failures: Generated<number>;
  claimed_by: string | null;
  claimed_at: Timestamp | null;
  lease_until: Timestamp | null;
  ref_type: string | null;
  ref_id: string | null;
  membership_id: string | null;
  /** the Location the route checked when the person started it; null means tenant-wide (PADR-074) */
  deliver_location_id: string | null;
  correlation_id: string;
  last_error_code: string | null;
  created_at: Generated<Date>;
  finished_at: Timestamp | null;
}

export type Origin = 'user' | 'integration' | 'automation' | 'assistant' | 'sync' | 'system';
// M15-DEL1 (PADR-107): `settings_move`, the records a "move and delete" of a setting moved (feed only, no event, no webhook)
export type FeedOrigin = Origin | 'restore' | 'migration' | 'import' | 'parameter_change' | 'settings_move';

export interface NotificationTypeTable {
  tenant_id: TenantId;
  type_code: string;
  enabled: Generated<boolean>;
  /** T: the moment the type starts sending; nothing goes out before it */
  start_at: Timestamp | null;
  /** the admin's recorded confirmation that the old sender of this type is off (PADR-062) */
  old_sender_off_at: Timestamp | null;
  old_sender_off_by: string | null;
  template_name: string | null;
  template_language: string | null;
  offset_minutes: Generated<number>;
  workflow_id: string | null;
  backfill_armed_at: Timestamp | null;
  backfill_armed_runs: number | null;
  switched_off_at: Timestamp | null;
  version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface NotificationTypeLocationTable {
  tenant_id: TenantId;
  type_code: string;
  location_id: string;
}

export interface NotificationDuplicateFlagTable {
  tenant_id: TenantId;
  id: Generated<string>;
  type_code: string;
  conversation_id: string;
  flagged_by: string | null;
  flagged_at: Timestamp;
}

export interface BusinessEventTable {
  tenant_id: TenantId;
  id: Generated<string>;
  type: string;
  origin: Origin;
  entity_type: string;
  entity_id: string;
  entity_version: ColumnType<string, number | string | bigint, never>;
  correlation_id: string;
  causation_id: string | null;
  chain_depth: Generated<number>;
  created_at: Generated<Date>;
  /** M9-02: small and coded (ids and codes only, never a value or free text); null for most events */
  data: ColumnType<Record<string, unknown> | null, string | null | undefined, never>;
}

export interface ProcessedEventTable {
  tenant_id: TenantId;
  consumer: string;
  event_id: string;
  processed_at: Generated<Date>;
}

export type ChangeOp = 'created' | 'updated' | 'deleted' | 'merged' | 'erased' | 'removed_from_scope';

export interface ChangeEntryTable {
  tenant_id: TenantId;
  id: Generated<string>;
  xid: Generated<string>;
  seq: ColumnType<string | null, never, number | string | bigint>;
  entity_type: string;
  entity_id: string;
  entity_version: ColumnType<string, number | string | bigint, never>;
  op: ChangeOp;
  origin: FeedOrigin;
  created_at: Generated<Date>;
  sequenced_at: Timestamp | null;
  /** the surviving record, on `merged` entries only; null on those written before M12-10 */
  merged_into: ColumnType<string | null, string | null | undefined, never>;
}

export interface FeedStateTable {
  tenant_id: TenantId;
  /** which feed a cursor belongs to; set by the database, renewed only by renewFeeds */
  feed_id: Generated<string>;
  last_seq: ColumnType<string, number | string | bigint | undefined, number | string | bigint>;
  purged_through_seq: ColumnType<string, number | string | bigint | undefined, number | string | bigint>;
}

/** M10-06 (PADR-093): the default classification of a new free-text custom field; one row per tenant, no row = normal */
export interface FieldSettingsTable {
  tenant_id: TenantId;
  free_text_default: ColumnType<'normal' | 'health', 'normal' | 'health' | undefined, 'normal' | 'health'>;
  version: Generated<number>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** M11-02 (PADR-097): the plan catalogue; limits name -> value, bounds name -> {min, max}. Written only by migrations. */
export interface PlanTable {
  code: string;
  limits: ColumnType<Record<string, number>, never, never>;
  bounds: ColumnType<Record<string, { min: number; max: number }>, never, never>;
  created_at: ColumnType<Date, never, never>;
}

/** M11-02 (PADR-097): the tenant's current plan and its overrides; one row per tenant, no row = plan1 (crm_app reads only) */
export interface TenantPlanTable {
  tenant_id: TenantId;
  plan_code: string;
  overrides: ColumnType<Record<string, number>, string | undefined, string>;
  effective_from: ColumnType<Date, Date | string, Date | string>;
  updated_at: ColumnType<Date, Date | string, Date | string>;
  updated_by: string;
}

/** M11-06 (PADR-097): a recorded bundle; append only (a correction is a new row naming the replaced one); crm_app reads only */
export interface TenantBundleTable {
  tenant_id: TenantId;
  id: string;
  term_months: 3 | 6 | 12;
  /** dates as yyyy-mm-dd text on write; read them with ::text (a pg date parses to local midnight) */
  starts_on: ColumnType<Date, string, never>;
  ends_on: ColumnType<Date, string, never>;
  payment_state: 'recorded_paid' | 'recorded_unpaid' | 'void';
  replaces_id: ColumnType<string | null, string | null | undefined, never>;
  recorded_at: ColumnType<Date, Date, never>;
  recorded_by: ColumnType<string, string, never>;
}

/** M11-06 (PADR-097): the CRM's own invoice record; number from platform.invoice_number_seq; append only */
export interface TenantInvoiceTable {
  tenant_id: TenantId;
  id: string;
  number: ColumnType<string, string | number, never>;
  bundle_id: ColumnType<string, string, never>;
  period_start: ColumnType<Date, string, never>;
  period_end: ColumnType<Date, string, never>;
  amount_minor: ColumnType<string, string | number, never>;
  currency: ColumnType<string, string, never>;
  state: ColumnType<'issued' | 'void', 'issued' | 'void', never>;
  issued_at: ColumnType<Date, Date, never>;
  replaces_id: ColumnType<string | null, string | null | undefined, never>;
}

/** M11-06 (PADR-097): the later payment of a bundle recorded unpaid; append only, one per bundle; crm_app reads only */
export interface TenantBundlePaymentTable {
  tenant_id: TenantId;
  id: string;
  bundle_id: ColumnType<string, string, never>;
  recorded_at: ColumnType<Date, Date, never>;
  recorded_by: ColumnType<string, string, never>;
}

/**
 * M11-11 (PADR-030): an export a Membership asked for. The files are in the files helper under `exports/<id>/<run>/`; the
 * manifest holds file names, row counts, SHA-256 and the schema version only. crm_app: SELECT, INSERT, UPDATE of the
 * state columns.
 */
export interface TenantExportTable {
  tenant_id: TenantId;
  id: Generated<string>;
  requested_by: ColumnType<string, string, never>;
  state: Generated<'queued' | 'running' | 'done' | 'failed'>;
  requested_at: ColumnType<Date, Date, never>;
  finished_at: Timestamp | null;
  /** jsonb: read as an object, written as its JSON text */
  manifest: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  error_code: string | null;
}

/** M11-14 (PADR-031): what each offboarding step did (codes, ids, counts); insert-only, kept after the deletion */
export interface TenantOffboardingEventTable {
  tenant_id: TenantId;
  id: Generated<string>;
  at: Date;
  step: number;
  action: string;
  operator: string | null;
  ticket: string | null;
  /** jsonb: read as an object, written as its JSON text */
  data: ColumnType<Record<string, unknown>, string | undefined, never>;
}

/** M11-06 (PADR-097): renewal reminders sent, once per (bundle, offset); written by the daily sweep */
export interface BillingNoticeTable {
  tenant_id: TenantId;
  bundle_id: string;
  offset_days: number;
  sent_on: ColumnType<Date, string, never>;
}

/** M10-04b (PADR-071 D5/D6): the methods a tenant-admin identity must have verified; one row per tenant, no row = email_otp */
export interface TenantSignInPolicyTable {
  tenant_id: TenantId;
  required_methods: ColumnType<string[], string[] | undefined, string[]>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_by_membership_id: string | null;
}

export interface AuditLogTable {
  tenant_id: TenantId;
  id: Generated<string>;
  at: Generated<Date>;
  actor_type: 'membership' | 'service_client' | 'automation' | 'assistant' | 'system' | 'operator';
  actor_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  correlation_id: string;
  data: Generated<Record<string, unknown>>;
}

export interface IdempotencyRecordTable {
  tenant_id: TenantId;
  principal_id: string;
  key: string;
  request_hash: Buffer;
  response_status: number | null;
  response_body: unknown;
  created_at: Generated<Date>;
  expires_at: Timestamp;
}

export interface IdentityEmailTable {
  identity_id: string;
  email_hash: Buffer;
  email_ciphertext: Buffer;
  created_at: Generated<Date>;
}

/** M17-02 (PADR-102): one of our own operators; platform-scoped; the address sealed (operator id as AAD) and found by HMAC */
export interface OperatorTable {
  id: Generated<string>;
  identity_id: ColumnType<string, string, never>;
  issuer: ColumnType<'crm-ops', 'crm-ops' | undefined, never>;
  email_hash: ColumnType<Buffer, Buffer, never>;
  email_ciphertext: ColumnType<Buffer, Buffer, never>;
  role: 'owner' | 'support' | 'billing';
  state: Generated<'invited' | 'active' | 'disabled'>;
  created_at: ColumnType<Date, Date | string, never>;
  disabled_at: Timestamp | null;
  /** M17-18: when the invite was last sent; null = created_at (an invite works for 7 days) */
  invited_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/** M17-02 (PADR-102): a server-side operator session; the HMAC of the cookie's secret, never the secret; ended stays ended */
export interface OperatorSessionTable {
  id: Generated<string>;
  token_hash: ColumnType<Buffer, Buffer, never>;
  operator_id: ColumnType<string, string, never>;
  created_at: ColumnType<Date, Date | string, never>;
  last_seen_at: Timestamp;
  expires_at: ColumnType<Date, Date | string, never>;
  step_up_at: Timestamp | null;
  ended_at: Timestamp | null;
  end_reason: 'logout' | 'idle' | 'overall' | 'disabled' | 'revoked' | 'role_changed' | 'factor_reset' | null;
}

/** M17-02 (PADR-102): the add-only activity log of operator actions; codes, ids and times only (no update, no delete) */
export interface OperatorActionTable {
  id: Generated<string>;
  at: ColumnType<Date, Date | string, never>;
  operator_id: ColumnType<string, string, never>;
  operator_role: ColumnType<'owner' | 'support' | 'billing', 'owner' | 'support' | 'billing', never>;
  action: ColumnType<string, string, never>;
  business_id: ColumnType<string | null, string | null | undefined, never>;
  reason_code: ColumnType<string | null, string | null | undefined, never>;
  ticket: ColumnType<string | null, string | null | undefined, never>;
  result: ColumnType<OperatorActionResultValue, OperatorActionResultValue, never>;
  result_code: ColumnType<string | null, string | null | undefined, never>;
  correlation_id: ColumnType<string | null, string | null | undefined, never>;
  /** the founder look's chosen length, 60 to 480 minutes; null for every other action */
  duration_minutes: ColumnType<number | null, number | null | undefined, never>;
}
type OperatorActionResultValue = 'attempted' | 'done' | 'refused' | 'failed' | 'preview';

/** M17-17 (05f section 49): one founder look (platform-scoped, hidden from the business); ended stays ended (trigger) */
export interface FounderLookTable {
  id: Generated<string>;
  operator_id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  reason_code: ColumnType<string, string, never>;
  ticket: ColumnType<string, string, never>;
  duration_minutes: ColumnType<number, number, never>;
  started_at: ColumnType<Date, Date | string, never>;
  expires_at: ColumnType<Date, Date | string, never>;
  ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string>;
  end_reason: ColumnType<
    FounderLookEndReason | null,
    FounderLookEndReason | null | undefined,
    FounderLookEndReason
  >;
}
export type FounderLookEndReason = 'ended' | 'expired' | 'operator_disabled';

/**
 * M17-16 (PADR-102 point 11): a one-time hand-off code (HMAC only) and the read-only CRM view session it becomes at its use.
 * Bound to one support-access grant (`grant_id`) or one founder look (`look_id`), exactly one of the two.
 */
export interface OperatorHandoffTable {
  id: Generated<string>;
  code_hash: ColumnType<Buffer, Buffer, never>;
  operator_id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  /** the grant's operator Membership; null for a look (a look touches no Membership) */
  membership_id: ColumnType<string | null, string | null | undefined, never>;
  look_id: ColumnType<string | null, string | null | undefined, never>;
  grant_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, Date | string, never>;
  code_expires_at: ColumnType<Date, Date | string, never>;
  used_at: ColumnType<Date | null, Date | string | null | undefined, Date | string>;
  session_token_hash: ColumnType<Buffer | null, Buffer | null | undefined, Buffer>;
  last_seen_at: ColumnType<Date | null, Date | string | null | undefined, Date | string>;
  ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string>;
  end_reason: ColumnType<HandoffEndReason | null, HandoffEndReason | null | undefined, HandoffEndReason>;
}
export type HandoffEndReason = 'logout' | 'ended' | 'refused' | 'expired';

/** M17-17 (05f section 49 point 6): the add-only log of each read of a view session (route template and uuids only) */
export interface OperatorLookReadTable {
  id: Generated<string>;
  at: ColumnType<Date, Date | string, never>;
  handoff_id: ColumnType<string, string, never>;
  look_id: ColumnType<string | null, string | null | undefined, never>;
  grant_id: ColumnType<string | null, string | null | undefined, never>;
  operator_id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  method: ColumnType<'GET' | 'HEAD' | 'POST', 'GET' | 'HEAD' | 'POST', never>;
  route: ColumnType<string, string, never>;
  /** emptied only by the offboarding of the business (the trigger allows nothing else) */
  path_ids: ColumnType<string[], string[] | undefined, string[]>;
}

// M15-IX-11 (PADR-110): the AI switches of the operator console, whole numbers 1 = on, 0 = off (src/platform/ai/platform-switches.ts);
// no migration: the table takes any name of its pattern
type PlatformSettingName =
  | 'signup_daily_cap'
  | 'unite_sandbox_url'
  | 'unite_production_url'
  // M15-IX group B (PADR-111 point 3): the media link's minutes and fetches
  | 'media_link_minutes'
  | 'media_link_fetches'
  // M15-IX-5 (PADR-109 point 6): the inbox search's message-text window and minimum length
  | 'inbox_search_window_days'
  | 'inbox_search_min_chars'
  // M15-IX group C (PADR-110): the platform-wide AI switch and the switch of each provider
  | 'ai_platform_enabled'
  | 'ai_provider_anthropic'
  | 'ai_provider_openai'
  | 'ai_provider_gemini'
  | 'ai_provider_openrouter'
  // M15-IX group C (PADR-110 point 10): the automatic replies' vendor calls per business and minute
  | 'ai_auto_reply_per_minute';

/**
 * M17-20 (PADR-102): a platform-wide setting an owner sets in the operator console (no row = the deployment setting): a number,
 * or from M15-S2 a short text
 */
export interface PlatformSettingTable {
  name: ColumnType<PlatformSettingName, PlatformSettingName, never>;
  /** a number setting; null on a text setting (M15-S2: exactly one of the two is set) */
  value_int: number | null;
  /** M15-S2 (schema 107): a text setting, an https origin (the Unite API hosts); absent on schema 106 */
  value_text: ColumnType<string | null, string | null | undefined, string | null>;
  changed_at: Timestamp;
  changed_by: string;
}

/** M17-20 (PADR-102): a platform app key in the secret store: the opaque reference only, never a value */
export interface PlatformKeyTable {
  name: ColumnType<string, string, never>;
  secret_ref: ColumnType<string, string, never>;
  created_at: ColumnType<Date, Date | string, never>;
  changed_at: Timestamp;
  changed_by: string;
}

/** M17-21 (PADR-102): one system e-mail attempt; the HMAC of the address, never the address; never updated */
export interface MailDeliveryTable {
  id: Generated<string>;
  at: ColumnType<Date, Date | string, never>;
  kind: ColumnType<string, string, never>;
  result: ColumnType<'sent' | 'failed' | 'bounced', 'sent' | 'failed' | 'bounced', never>;
  error_code: ColumnType<string | null, string | null | undefined, never>;
  business_id: ColumnType<string | null, string | null | undefined, never>;
  address_hash: ColumnType<Buffer, Buffer, never>;
}

// M17-12/13 (PADR-097 amendment 1): Razorpay and Stripe. Platform-scoped tables, crm_app only (src/platform/billing/online.ts).
type PaymentProviderValue = 'razorpay' | 'stripe';
/** one row per provider, off by default; secret-store references only, never a key */
export interface PaymentProviderSettingTable {
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, never>;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  mode: ColumnType<'test' | 'live', 'test' | 'live' | undefined, 'test' | 'live'>;
  api_key_ref: ColumnType<string | null, string | null | undefined, string | null>;
  hook_key_ref: ColumnType<string | null, string | null | undefined, string | null>;
  changed_at: ColumnType<Date, Date, Date>;
  changed_by: ColumnType<string | null, string | null | undefined, string | null>;
}
/** an owner's choice of provider for one business */
export interface BusinessPaymentProviderTable {
  business_id: ColumnType<string, string, never>;
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, PaymentProviderValue>;
  changed_at: ColumnType<Date, Date, Date>;
  changed_by: ColumnType<string | null, string | null | undefined, string | null>;
}
export type PaymentLinkState = 'requested' | 'open' | 'paid' | 'mismatch' | 'failed' | 'cancelled';
/** our row for each hosted payment link (a callback finds the business here) */
export interface PaymentLinkTable {
  id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  bundle_id: ColumnType<string, string, never>;
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, never>;
  provider_link_id: ColumnType<string | null, string | null | undefined, string | null>;
  amount_minor: ColumnType<string, number, never>;
  currency: ColumnType<string, string, never>;
  state: ColumnType<PaymentLinkState, PaymentLinkState | undefined, PaymentLinkState>;
  url: ColumnType<string | null, string | null | undefined, string | null>;
  failure_code: ColumnType<string | null, string | null | undefined, string | null>;
  payment_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  updated_at: ColumnType<Date, Date, Date>;
  paid_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}
export type PaymentSubscriptionState =
  | 'requested'
  | 'awaiting_customer'
  | 'active'
  | 'past_due'
  | 'cancel_requested'
  | 'cancelled'
  | 'failed';
/** our row for each automatic renewal; one live row per business */
export interface PaymentSubscriptionTable {
  id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, never>;
  term_months: ColumnType<number, number, never>;
  amount_minor: ColumnType<string, number, never>;
  currency: ColumnType<string, string, never>;
  provider_link_id: ColumnType<string | null, string | null | undefined, string | null>;
  provider_subscription_id: ColumnType<string | null, string | null | undefined, string | null>;
  state: ColumnType<PaymentSubscriptionState, PaymentSubscriptionState | undefined, PaymentSubscriptionState>;
  url: ColumnType<string | null, string | null | undefined, string | null>;
  failure_code: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  updated_at: ColumnType<Date, Date, Date>;
  last_charged_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  cancelled_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}
export type PaymentEventKind =
  | 'link_paid'
  | 'charge_paid'
  | 'charge_failed'
  | 'subscription_bound'
  | 'subscription_active'
  | 'subscription_ended';
/** each signed provider callback once per provider event id; only the outcome is written later, once */
export interface PaymentProviderEventTable {
  id: ColumnType<string, string, never>;
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, never>;
  event_id: ColumnType<string, string, never>;
  event_type: ColumnType<string, string, never>;
  kind: ColumnType<PaymentEventKind, PaymentEventKind, never>;
  received_at: ColumnType<Date, Date, never>;
  business_id: ColumnType<string | null, string | null | undefined, never>;
  link_id: ColumnType<string | null, string | null | undefined, never>;
  subscription_id: ColumnType<string | null, string | null | undefined, never>;
  payment_id: ColumnType<string | null, string | null | undefined, never>;
  provider_subscription_id: ColumnType<string | null, string | null | undefined, never>;
  amount_minor: ColumnType<string | null, number | null | undefined, never>;
  currency: ColumnType<string | null, string | null | undefined, never>;
  outcome: ColumnType<string | null, string | null | undefined, string>;
  processed_at: ColumnType<Date | null, Date | null | undefined, Date>;
}
export type PaymentAttentionReason =
  | 'charge_failed'
  | 'amount_mismatch'
  | 'paid_twice'
  | 'charge_after_cancel'
  | 'bundle_changed'
  | 'unmatched_payment'
  | 'mode_mismatch';
/** a payment that needs a person's decision (the decision-due list); cleared, never deleted */
export interface PaymentAttentionTable {
  id: ColumnType<string, string, never>;
  business_id: ColumnType<string, string, never>;
  reason: ColumnType<PaymentAttentionReason, PaymentAttentionReason, never>;
  provider: ColumnType<PaymentProviderValue, PaymentProviderValue, never>;
  event_id: ColumnType<string | null, string | null | undefined, never>;
  subscription_id: ColumnType<string | null, string | null | undefined, never>;
  link_id: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, Date, never>;
  cleared_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  cleared_by: ColumnType<string | null, string | null | undefined, string | null>;
  clear_code: ColumnType<string | null, string | null | undefined, string | null>;
}

/** M10-04 (PADR-091): a second-factor credential of a global identity (platform-scoped; revoked, never deleted) */
export interface IdentityCredentialTable {
  id: Generated<string>;
  identity_id: string;
  kind: 'totp' | 'passkey';
  status: Generated<'pending' | 'active' | 'revoked'>;
  /** AES-256-GCM sealed secret, the row id as additional data; null for a passkey (a CHECK keeps it set for totp) */
  secret_ciphertext: Buffer | null;
  algorithm: Generated<'sha1' | 'sha256' | 'sha512'>;
  digits: Generated<number>;
  period_seconds: Generated<number>;
  /** bigint: read as a string by the driver */
  last_accepted_step: ColumnType<string, string | number | bigint | undefined, string | number | bigint>;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  confirmed_at: Timestamp | null;
  revoked_at: Timestamp | null;
  revoked_reason: string | null;
  /** M10-04c: the WebAuthn credential id of a passkey (unique); null for totp */
  credential_id: Buffer | null;
  /** M10-04c: the passkey's COSE public key */
  public_key: Buffer | null;
  /** M10-04c: the last signature counter the passkey reported; bigint, read as a string by the driver */
  sign_count: ColumnType<
    string | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
  transports: string[] | null;
  aaguid: string | null;
}

/** M10-04c (PADR-091): a single-use WebAuthn challenge, bound to the identity and the session that opened it */
export interface WebauthnChallengeTable {
  id: Generated<string>;
  identity_id: string;
  session_id: string;
  challenge: Buffer;
  purpose: 'register' | 'authenticate';
  created_at: Timestamp;
  expires_at: Timestamp;
  used_at: Timestamp | null;
}

export interface IdentityTenantTable {
  identity_id: string;
  sign_in_tenant: string;
  created_at: Generated<Date>;
}

export interface LoginChallengeTable {
  id: Generated<string>;
  email_hash: Buffer;
  identity_id: string | null;
  code_hash: Buffer;
  created_at: Timestamp;
  expires_at: Timestamp;
  wrong_attempts: Generated<number>;
  consumed_at: Timestamp | null;
  /** M11-15: what the code is for; sign-in and signup each read only their own */
  purpose: Generated<'sign_in' | 'signup'>;
  /** M11-15: the tenant a signup code made, set in the statement that uses the code up (an id only) */
  signup_tenant_id: string | null;
}

export interface LoginAttemptTable {
  id: Generated<string>;
  kind: 'request' | 'verify_failed';
  scope: 'account' | 'source';
  key_hash: Buffer;
  at: Timestamp;
}

export interface BookableResourceTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string | null; // null: a person who can work at several Locations
  name: string;
  resource_type_id: string | null;
  /** the person's Membership (M2-08, PADR-033); null for a thing, or a person with no CRM user */
  membership_id: string | null;
  /** explicitly "this person has no CRM user": their patients are never found through a Membership */
  no_crm_user: Generated<boolean>;
  version: Generated<number>;
  updated_at: Generated<Date>;
  created_at: Generated<Date>;
}

/** Derived data (M2-08, PADR-033): "this Resource treats this Contact". Rebuilt on demand; no personal data. */
export interface ServiceRelationshipTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  contact_id: string;
  source: 'booking_derived' | 'staff_assigned';
  valid_from: Timestamp;
  valid_until: Timestamp | null;
}

/** Time-limited access to ONE Contact (M2-09, PADR-007). `note` is staff free text: never logged, audited or shown. */
export interface BreakGlassGrantTable {
  tenant_id: TenantId;
  id: Generated<string>;
  membership_id: string;
  contact_id: string;
  reason_code: 'emergency' | 'covering_colleague' | 'referral' | 'other';
  note: string;
  created_at: Timestamp;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
  last_alerted_at: Timestamp | null;
}

// M10-02 (PADR-023): a platform operator's request for time-limited, read-only access to one tenant. "Expired" is not
// a status: an approved row whose expires_at has passed is expired (derived at read time).
export interface OperatorAccessRequestTable {
  tenant_id: TenantId;
  id: Generated<string>;
  requested_by: string;
  reason_code: string;
  ticket_code: string;
  requested_minutes: Generated<number>;
  status: Generated<'pending' | 'approved' | 'denied' | 'revoked'>;
  membership_id: string | null;
  decided_by: string | null;
  decided_at: Timestamp | null;
  expires_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_at: Generated<Date>;
  /** M10-03: the location label the operator SELF-DECLARED (unverified); null when none was given */
  requested_location: string | null;
}

// Scheduling configuration (M2-02, PADR-061). Times are local wall-clock 'HH:MM:SS' (no zone, no offset); the zone is
// the Location's. Weekday is ISO 1 (Monday) to 7 (Sunday). Days are SQL `date` columns, first and last day included:
// the driver returns a JavaScript Date for them (read them as `first_day::text` for 'YYYY-MM-DD'); writes take either.
type DateColumn = ColumnType<Date, Date | string, Date | string>;
export interface LocationOpeningHoursTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string;
  weekday: number;
  opens_at: string;
  closes_at: string;
}

export interface LocationClosureTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string;
  first_day: DateColumn;
  last_day: DateColumn;
  category: 'holiday' | 'maintenance' | 'training' | 'other';
}

export interface ResourceTypeTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
}

export interface ResourceWorkingHoursTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  location_id: string;
  weekday: number;
  starts_at: string;
  ends_at: string;
}

export interface ResourceBreakTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  weekday: number;
  starts_at: string;
  ends_at: string;
}

export interface ResourceTimeOffTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  first_day: DateColumn;
  last_day: DateColumn;
  category: 'leave' | 'training' | 'unavailable' | 'other';
}

export interface BookingServiceEligibilityTable {
  tenant_id: TenantId;
  id: Generated<string>;
  service_id: string;
  resource_type_id: string | null; // exactly one of the two is set
  resource_id: string | null;
}

// M2-03: a Location whose booking system of record is an external connection (one active row at most, 05e:172).
export interface LocationBookingConnectionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string;
  provider: string;
  state: Generated<'active' | 'disabled'>;
  // M3-03: which Unite connection and clinic this Location is bound to (null for other providers)
  unite_connection_id: string | null;
  external_clinic_id: string | null;
  finance_clinic_id: string | null;
  created_at: Generated<Date>;
}

/** M3-03 (migration 000034): the Unite adapter's tables. See PADR-079. */
export interface UniteConnectionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  environment: Generated<'sandbox' | 'production'>;
  /** an opaque reference into the secret store, never the credential */
  credential_ref: string;
  state: Generated<'active' | 'disabled'>;
  health: Generated<'healthy' | 'unhealthy' | 'paused'>;
  consecutive_failures: Generated<number>;
  last_success_at: Date | null;
  last_failure_at: Date | null;
  last_contract_check_at: Date | null;
  last_contract_check_ok: boolean | null;
  fallback_service_id: string | null;
  pacer_next_call_at: Date | null;
  pacer_lease_until: Date | null;
  /** M3-19: when the connection is synced (continuous windows, set times, or only on request) */
  sync_mode: Generated<'continuous' | 'scheduled' | 'manual'>;
  /** 'HH:MM' in each Location's own time zone, scheduled mode only */
  sync_times: Generated<string[]>;
  /** ISO weekdays, 1 = Monday ... 7 = Sunday, scheduled mode only */
  sync_days: Generated<number[]>;
  last_manual_sync_at: Date | null;
  version: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface UniteDoctorMapTable {
  tenant_id: TenantId;
  id: Generated<string>;
  unite_connection_id: string;
  doctor_id: string;
  external_name: string;
  resource_id: string;
  created_at: Generated<Date>;
}

export interface UniteVisitTypeMapTable {
  tenant_id: TenantId;
  id: Generated<string>;
  unite_connection_id: string;
  raw_value: string;
  service_id: string | null;
  first_seen_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ContactExternalRefTable {
  tenant_id: TenantId;
  id: Generated<string>;
  contact_id: string;
  connection_id: string;
  kind: string;
  scope: Generated<string>;
  value: string;
  created_at: Generated<Date>;
}

export interface BookingExternalLinkTable {
  tenant_id: TenantId;
  id: Generated<string>;
  booking_id: string;
  unite_connection_id: string;
  clinic_id: string;
  appointment_id: string;
  doctor_id: string | null;
  visit_type_raw: string | null;
  raw_start: string;
  raw_end: string;
  raw_status: string;
  fingerprint: string;
  sync_state: Generated<'in_sync' | 'missing_in_external' | 'needs_attention'>;
  first_seen_at: Generated<Date>;
  last_seen_at: Generated<Date>;
  version: Generated<number>;
  updated_at: Generated<Date>;
}

export interface UniteWindowStateTable {
  tenant_id: TenantId;
  id: Generated<string>;
  unite_connection_id: string;
  location_id: string;
  window_kind: 'near' | 'recent' | 'far' | 'nightly' | 'sweep';
  next_due_at: Date;
  last_attempt_at: Date | null;
  last_complete_at: Date | null;
  first_load_completed_at: Date | null;
  /** M3-10: set while the 30-minute absence-of-success alert is up for this Location (near window row) */
  success_alert_at: Date | null;
  last_row_count: number | null;
  consecutive_failures: Generated<number>;
}

/** M3-08 (migration 000035): the clinic's attention queue for the Unite sync. Ids and codes only. */
export interface SyncAttentionItemTable {
  tenant_id: TenantId;
  id: Generated<string>;
  unite_connection_id: string;
  location_id: string;
  kind:
    | 'missing'
    | 'needs_attention'
    | 'possible_rebooking'
    | 'unknown_status'
    | 'bad_time'
    | 'no_pin'
    | 'erased_patient'
    | 'reopened'
    | 'attendance_reverted'
    | 'operation_conflict'
    | 'operation_unknown';
  appointment_id: string;
  booking_id: string | null;
  related_booking_id: string | null;
  state: Generated<'open' | 'resolved'>;
  resolution: 'dismissed' | 'linked' | 'restored' | 'confirmed_gone' | 'retried' | null;
  due_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  resolved_at: Date | null;
  resolved_by: string | null;
  version: Generated<number>;
}

/** M3-09 (migration 000035): the record of every write to Unite (PADR-047). */
export interface ExternalOperationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  unite_connection_id: string;
  booking_id: string;
  appointment_key: string;
  kind: 'create' | 'reschedule' | 'cancel' | 'status_update';
  state: Generated<
    'pending' | 'submitting' | 'applied_in_external' | 'outcome_unknown' | 'needs_attention' | 'abandoned'
  >;
  attempts: Generated<number>;
  change: Generated<unknown>;
  fresh_fingerprint: string | null;
  error_code: string | null;
  correlation_id: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  last_attempt_at: Date | null;
  version: Generated<number>;
}

/** The read-only sync state of a booking (a view, PADR-047). */
export interface BookingSyncStateView {
  tenant_id: string;
  booking_id: string;
  unite_connection_id: string;
  sync_state: 'waiting_for_unite' | 'needs_attention' | 'missing_in_external' | 'in_sync';
}

export interface LocationBookingRuleTable {
  tenant_id: TenantId;
  location_id: string;
  slot_granularity_min: number;
  min_notice_min: number;
  max_days_ahead: number;
  updated_at: Timestamp;
}

export interface WorkflowTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  trigger_event: string;
  definition: unknown;
  allow_chained: Generated<boolean>;
  status: Generated<'draft' | 'active' | 'paused' | 'archived'>;
  pause_reason: string | null;
  version: Generated<number>;
  created_at: Timestamp;
  draft_definition: unknown | null;
  draft_trigger_event: string | null;
  draft_allow_chained: boolean | null;
  draft_updated_at: Timestamp | null;
  /** which notification type this workflow IS (M6-12); null for every ordinary tenant workflow */
  system_type: string | null;
}

export interface WorkflowVersionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  workflow_id: string;
  version: number;
  definition: unknown;
  trigger_event: string;
  allow_chained: boolean;
  content_hash: string;
  published_by: string | null;
  published_at: Timestamp;
}

export interface WorkflowRunStepTable {
  tenant_id: TenantId;
  id: Generated<string>;
  run_id: string;
  step_id: string;
  outcome_code: string;
  created_at: Timestamp;
}

/** `platform.rv_contact_visit` (M6-04b): one row per (booking, attendee); read by the workflow `visit` condition. */
export interface ContactVisitView {
  tenant_id: TenantId;
  contact_id: string;
  booking_id: string;
  location_id: string;
  booking_status: string;
  attendee_status: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  attended_at: Timestamp | null;
}

export interface WorkflowRunFactView {
  tenant_id: TenantId;
  id: string;
  workflow_id: string;
  workflow_version: number;
  entity_type: string;
  entity_id: string;
  origin: string;
  chain_depth: number;
  state: string;
  reason: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** M16-08a2: the run's Setup by its id; null = the first Setup (a run made before 000084) or none */
  setup_id: string | null;
}

export interface WorkflowRunTable {
  tenant_id: TenantId;
  id: Generated<string>;
  /** M15-DEL1 (PADR-107): null once the automation was deleted; the run then keeps its name in `workflow_name` */
  workflow_id: ColumnType<string | null, string, string | null>;
  /** M15-DEL1: the deleted automation's name, written by the delete helper (null while the automation exists) */
  workflow_name: ColumnType<string | null, string | null | undefined, string | null>;
  workflow_version: number;
  entity_type: string;
  entity_id: string;
  trigger_event_id: string;
  trigger_entity_version: ColumnType<string, number | string | bigint, never>;
  origin: string;
  chain_depth: number;
  state: Generated<'waiting' | 'completed' | 'exited' | 'dropped' | 'blocked'>;
  reason: string | null;
  step_index: Generated<number>;
  grace_pending: Generated<boolean>;
  anchor_value: Timestamp | null;
  deadline: Timestamp | null;
  correlation_id: string;
  created_at: Timestamp;
  updated_at: Timestamp;
  /**
   * M16-08a2 (PADR-101 amendment 2): the Setup of this run, by its id. Null = the first Setup of the run's version (a run
   * made before 000084), or a run stopped before any Setup. Never a title.
   */
  setup_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** the Setup this run must still start (the place its pass reached); null = nothing to hand on */
  next_setup_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** when the Setup's conditions were judged, once, as it started */
  setup_checked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** M12-16: calls per service client, UTC day and measure; written, read and purged by http/client-usage-store.ts */
export interface ServiceClientUsageTable {
  tenant_id: TenantId;
  service_client_id: string;
  /** UTC day, yyyy-mm-dd */
  day: ColumnType<string, string, string>;
  measure: string;
  n: ColumnType<string, number | string, number | string>;
  updated_at: Timestamp;
}

/** M12-12b (PADR-043, 050): written by src/platform/webhooks; the health columns are M12-13's */
export interface WebhookEndpointTable {
  tenant_id: TenantId;
  id: string;
  service_client_id: ColumnType<string, string, never>;
  name: string;
  /** null once deleted, like `host` */
  url: string | null;
  host: string | null;
  signature_scheme: ColumnType<'v2a' | 'v1', 'v2a' | 'v1', never>;
  state: Generated<'healthy' | 'failing' | 'paused' | 'disabled'>;
  state_changed_at: Timestamp;
  consecutive_failures: Generated<number>;
  failing_since: Timestamp | null;
  last_success_at: Timestamp | null;
  slow_until: Timestamp | null;
  next_send_at: Timestamp | null;
  row_version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
  deleted_at: Timestamp | null;
}

export interface WebhookSubscriptionTable {
  tenant_id: TenantId;
  endpoint_id: string;
  resource_type: string;
  change_type: string;
}

/** The only place that names a webhook secret: committed before the secret is stored, deleted after it is removed. */
export interface WebhookKeyTable {
  tenant_id: TenantId;
  id: string;
  /** null: reserved (its owner is not saved yet), or the key of a lead source */
  endpoint_id: string | null;
  /** M16-05a: the lead source that proves its deliveries with this key; at most one of endpoint_id and lead_source_id */
  lead_source_id: string | null;
  signature_scheme: ColumnType<'v2a' | 'v1', 'v2a' | 'v1', never>;
  secret_ref: ColumnType<string, string, never>;
  public_key: ColumnType<string | null, string | null, never>;
  created_at: Timestamp;
  /** null: the current key. Else: it signs until then, and its secret goes */
  retire_at: Timestamp | null;
}

export interface WebhookDeliveryTable {
  tenant_id: TenantId;
  id: Generated<string>;
  endpoint_id: string;
  kind: 'change' | 'ping';
  change_entry_id: string | null;
  state: Generated<'waiting' | 'sending' | 'delivered' | 'dead' | 'dropped'>;
  attempts: Generated<number>;
  next_attempt_at: Timestamp;
  lease_until: Timestamp | null;
  last_attempt_at: Timestamp | null;
  last_status: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  replays: Generated<number>;
  created_at: Timestamp;
  finished_at: Timestamp | null;
}

export interface UsageCounterTable {
  tenant_id: TenantId;
  name: string;
  /** first day of the month (UTC), as a calendar date */
  period: ColumnType<string, string, string>;
  used: ColumnType<string, number | string, number | string>;
  warned: Generated<0 | 80 | 95 | 100>;
  over_since: Timestamp | null;
  updated_at: Timestamp;
  /** M11-04: UTC day (yyyy-mm-dd) of the last 100% notice for this counter; null = none yet (at most one per day) */
  last_notice_on: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface WorkflowActionLogTable {
  tenant_id: TenantId;
  id: Generated<string>;
  workflow_id: string;
  run_id: string;
  step_id: string;
  action: string;
  execution_key: string;
  created_at: Timestamp;
}

export interface ReferrerTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  created_at: Timestamp;
}

export interface InquiryTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string;
  referrer_id: string | null;
  patient_kind: 'new' | 'existing';
  created_at: Timestamp;
  version: Generated<number>;
}

export interface InquiryLinkTable {
  tenant_id: TenantId;
  id: Generated<string>;
  inquiry_id: string;
  booking_attendee_id: string;
  method: 'exact' | 'auto_matched' | 'staff_confirmed';
  linked_at: Timestamp;
}

export interface InvoiceTable {
  tenant_id: TenantId;
  id: Generated<string>;
  external_ref: string;
  amount_minor: ColumnType<string, number | string | bigint, number | string | bigint>;
  currency: string;
  issued_at: Timestamp;
  booking_id: string | null;
  version: Generated<number>;
}

export interface RollupTable {
  tenant_id: TenantId;
  kind: string;
  definition_version: number;
  period: ColumnType<string, string, string>;
  location_id: string;
  dimension: Generated<string>;
  values: unknown;
  data_as_of: Timestamp;
}

export interface RollupServedTable {
  tenant_id: TenantId;
  kind: string;
  served_version: number;
  switched_at: Timestamp;
}

export interface RollupDirtyTable {
  tenant_id: TenantId;
  id: Generated<string>;
  kind: string;
  definition_version: number;
  period: ColumnType<string, string, string>;
  location_id: string;
  dimension: Generated<string>;
  marked_at: Timestamp;
}

export interface ReferralCloseTable {
  tenant_id: TenantId;
  month: ColumnType<string, string, string>;
  closed_at: Timestamp;
  frozen: unknown;
}

export interface ReferralAdjustmentTable {
  tenant_id: TenantId;
  id: Generated<string>;
  source_month: ColumnType<string, string, string>;
  target_month: ColumnType<string, string, string>;
  location_id: string;
  referrer_id: string | null;
  step: 'enquiries' | 'booked' | 'attended';
  patient_kind: 'new' | 'existing';
  inquiry_id: string;
  delta: number;
  created_at: Timestamp;
}

export interface BookingServiceTable {
  tenant_id: TenantId;
  id: Generated<string>;
  name: string;
  duration_minutes: number;
  buffer_before_min: Generated<number>;
  buffer_after_min: Generated<number>;
  group_capacity: Generated<number>;
  version: Generated<number>;
  updated_at: Generated<Date>;
  created_at: Generated<Date>;
}

export interface BookingTable {
  tenant_id: TenantId;
  id: Generated<string>;
  location_id: string;
  service_id: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  capacity: number;
  status: Generated<'booked' | 'cancelled'>;
  cancel_reason: string | null;
  rebooked_booking_id: string | null;
  version: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
  /** M15-DEL1 (PADR-107): a past booking moved off a deleted Location keeps that Location's name here (null otherwise) */
  location_name: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface BookingResourceTable {
  tenant_id: TenantId;
  id: Generated<string>;
  booking_id: string;
  resource_id: string;
  created_at: Generated<Date>;
}

export interface BookingAttendeeTable {
  tenant_id: TenantId;
  id: Generated<string>;
  booking_id: string;
  contact_id: string;
  status: Generated<'booked' | 'confirmed' | 'attended' | 'no_show' | 'cancelled'>;
  overbooked: Generated<boolean>;
  overbook_reason: string | null;
  attended_at: Timestamp | null;
  /** M6-04a: why this seat was cancelled; null = not recorded (a Unite cancellation). Only on a cancelled seat. */
  cancel_reason_code: ColumnType<CancelReasonCode | null, CancelReasonCode | null | undefined>;
  /** M9-04: on a seat that was given up, the seat the same person took instead (same tenant by the composite key) */
  rebooked_attendee_id: ColumnType<string | null, string | null | undefined>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
}

/** platform-defined (05b:266): `patient` and `clinic` are recorded by staff, `rebooked` only by the platform */
export type CancelReasonCode = 'patient' | 'clinic' | 'rebooked';

export interface SlotReservationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  expires_at: Timestamp;
  state: Generated<'active' | 'expired' | 'released'>;
  created_at: Generated<Date>;
}

// `occupied` is a tstzrange: written and compared in SQL fragments (src/platform/booking), never read as a value.
export interface ResourceOccupancyTable {
  tenant_id: TenantId;
  id: Generated<string>;
  resource_id: string;
  kind: 'booking' | 'reservation';
  booking_resource_id: string | null;
  reservation_id: string | null;
  occupied: unknown;
  active: Generated<boolean>;
  overbooked: Generated<boolean>;
  overbook_reason: string | null;
  created_at: Generated<Date>;
}

// --- Inbound pipeline (PADR-045, PADR-048) ---

export interface InboundRouteTable {
  id: Generated<string>;
  system: 'meta_leadgen' | 'whatsapp' | 'gallabox' | 'gallabox_channel';
  external_id: string;
  tenant_id: TenantId;
  status: Generated<'active' | 'disconnected'>;
  connected_at: Generated<Date>;
  disconnected_at: Timestamp | null;
}

export interface ParkedNotificationTable {
  id: Generated<string>;
  system: 'meta_leadgen' | 'whatsapp' | 'gallabox';
  external_id: string;
  vendor_event_id: string;
  received_at: Generated<Date>;
  resolved: Generated<boolean>;
  resolved_at: Timestamp | null;
}

export interface InboxTable {
  tenant_id: TenantId;
  id: Generated<string>;
  /** Exactly one of route_id, hosted_form_id and lead_source_id is set. */
  route_id: string | null;
  hosted_form_id: string | null;
  /** M16-05a: the lead source of an incoming webhook (system `lead_webhook`) */
  lead_source_id: Generated<string | null>;
  system: 'meta_leadgen' | 'whatsapp' | 'gallabox' | 'hosted_form' | 'lead_webhook';
  vendor_event_id: string;
  event_type: string;
  /**
   * M5-06: what a processed lead made (`created`, `erased`), or `dismissed` by staff (M16-05); null for other entries. A
   * `lead_webhook` entry is never processed without one (CHECK).
   */
  lead_outcome: Generated<'created' | 'erased' | 'dismissed' | 'already_here' | 'linked' | null>;
  /** M15-L1 (schema 109): the lead it made or joined; read and written only after leadLogReady */
  inquiry_id: Generated<string | null>;
  /** M15-L1: the customer was made for this attempt */
  contact_new: Generated<boolean | null>;
  /** M15-L1: the field names that arrived, each with where it went (never a value; a personal-looking name is never stored) */
  placement: ColumnType<unknown, string | null | undefined, string | null>;
  /** M16-05a: SHA-256 of a webhook delivery's body, for the duplicate rule; cleared after 24 hours */
  body_hash: Generated<Buffer | null>;
  payload: Generated<unknown>;
  received_at: Generated<Date>;
  processed: Generated<boolean>;
  processed_at: Timestamp | null;
  source: Generated<'webhook' | 'sweep' | 'hosted_form'>;
}

/** M15-L2 (schema 109): attempts refused or dropped before an inbox row existed, per owner, reason and hour. Counts only. */
export interface IntakeCountTable {
  tenant_id: TenantId;
  owner_kind: 'hosted_form' | 'lead_source';
  owner_id: string;
  reason: string;
  hour: Timestamp;
  count: number;
}

export interface WhatsAppConnectionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  route_id: string;
  phone_number_id: string | null;
  display_phone: string;
  waba_id: string | null;
  status: Generated<'active' | 'disabled' | 'removed'>;
  created_at: Generated<Date>;
  provider: Generated<'meta_cloud' | 'gallabox'>;
  provider_account_id: string | null;
  provider_channel_id: string | null;
  /** SHA-256 of the webhook path token (hex). The token itself is never stored. */
  webhook_token_digest: string | null;
  /** A reference into the secret store for the provider key pair; never the key itself. */
  secret_ref: string | null;
  provider_webhook_id: string | null;
  /** When WE last received an event on this connection (never a provider time). */
  last_event_at: Timestamp | null;
  silence_alert_open: Generated<boolean>;
  /** While a token rotation is in progress: the old route, which still maps to this connection. */
  previous_route_id: string | null;
}

export interface WhatsAppTemplateTable {
  tenant_id: TenantId;
  id: Generated<string>;
  connection_id: string;
  template_name: string;
  language: string;
  meta_category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  platform_category: 'transactional' | 'marketing';
  effective_category: ColumnType<'transactional' | 'marketing', never, never>;
  meta_status: Generated<'APPROVED' | 'PAUSED' | 'DISABLED' | 'REJECTED' | 'PENDING'>;
  quality: Generated<'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN'>;
  params: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
  /** the provider's id for the template, written by the template sync (000039) */
  provider_template_id: string | null;
  /** when the template was last read from the provider (000039) */
  last_synced_at: Timestamp | null;
  /** registered by the sync, blocked until staff set its platform category (000039, M4-06) */
  awaiting_platform_category: Generated<boolean>;
}

export interface WhatsAppConversationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  connection_id: string;
  /** digits without "+" for a phone sender; the provider's user id exactly for a sender with no phone (000039) */
  contact_wa_id: string;
  last_inbound_at: Timestamp;
  window_expires_at: Timestamp;
  opted_out: Generated<boolean>;
  opted_out_at: Timestamp | null;
  first_touch_referral: unknown | null;
  /** M16-06a: when the first message (the one with the referral) was sent; its click id ages from it (else created_at) */
  first_touch_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
  /** the staff thread (conversation.conversation) of this sender, once processed (000039); no foreign key */
  conversation_id: string | null;
  sender_kind: Generated<'phone' | 'provider_user'>;
  /** when an automated send was last dropped for this conversation by the per-conversation cap (M6-07) */
  automation_flagged_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** why it was flagged: a fixed code (`automation_cap_hour`, `automation_cap_day`), never free text */
  automation_flag_code: ColumnType<string | null, string | null | undefined, string | null>;
  /** M11-07: when the last holding reply was queued while the tenant was suspended (one per 24 h) */
  holding_reply_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface WhatsAppConsentTable {
  tenant_id: TenantId;
  id: Generated<string>;
  connection_id: string;
  contact_wa_id: string;
  category: 'transactional' | 'marketing';
  granted: boolean;
  evidence: string;
  recorded_at: Generated<Date>;
}

/** M5-05 (PADR-037): the tenant's map from a form field to a record (migration block 13). */
export interface FormFieldMapTable {
  tenant_id: TenantId;
  id: Generated<string>;
  /** exactly one of route_id (a Meta Page), hosted_form_id and lead_source_id (M16-05a; then form_id is its id) */
  route_id: string | null;
  hosted_form_id: string | null;
  lead_source_id: Generated<string | null>;
  form_id: string;
  field_key: string;
  kind: 'contact' | 'inquiry_field' | 'location' | 'ignore' | 'consent' | 'visit' | 'ad_sharing';
  /** the kind's details (checked by src/platform/inbound/form-map-store.ts) */
  target: unknown;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** M5-08: a website submission's answers, apart from the inbox (deleted once processed; block 13e). */
export interface HostedSubmissionTable {
  tenant_id: TenantId;
  inbox_id: string;
  /** a website form's answers; null for a webhook delivery (M16-05a), which has `raw_body` */
  answers: unknown;
  /** M16-05a: the exact bytes of a webhook delivery, at most 64 KiB, and the content type it came with */
  raw_body: Generated<Buffer | null>;
  content_type: Generated<string | null>;
  created_at: Generated<Date>;
}

/** M5-05: an answer no map covered, kept raw for re-mapping (personal data; erased with the Contact). */
/** Migration block 13g (M5-05): a Meta lead form's question, keyed by its field key; the label is shown only. */
export interface FormQuestionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  route_id: string;
  form_id: string;
  field_key: string;
  label: string;
  question_type: string;
  first_seen_at: Timestamp;
  last_seen_at: Timestamp;
}

export interface UnmappedAnswerTable {
  tenant_id: TenantId;
  id: Generated<string>;
  route_id: string | null;
  hosted_form_id: string | null;
  /** M16-05a: the lead source; then form_id is its id */
  lead_source_id: Generated<string | null>;
  form_id: string;
  field_key: string;
  reason:
    | 'no_mapping'
    | 'unknown_option'
    | 'unknown_location'
    | 'extra_value'
    | 'checkbox_no_mapping'
    | 'consent_without_contact_point'
    | 'duplicate_key';
  raw_values: Generated<string[]>;
  inbox_id: string;
  contact_id: string | null;
  created_at: Generated<Date>;
}

/** Which connection sends for a Location (000039, M4-07): one per Location, never a fallback. */
export interface ConnectionLocationTable {
  tenant_id: TenantId;
  id: Generated<string>;
  /** null: the Location sends from no connection (unset by staff, M4-10) */
  connection_id: string | null;
  location_id: string;
  created_at: Generated<Date>;
}

export type MessageAttemptStatus =
  | 'queued'
  | 'pending'
  | 'accepted'
  | 'outcome_unknown'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

/**
 * One outbound send (000039, M4-07; PADR-081 item 6). Written before the provider call. The recipient is a keyed hash
 * only; `provider_message_id` is personal data and never logged.
 */
export interface MessageAttemptTable {
  tenant_id: TenantId;
  id: string;
  connection_id: ColumnType<string, string, never>;
  /** null once the Location was deleted (M15-DEL1, PADR-107): `location_name` then keeps its name */
  location_id: ColumnType<string | null, string | null | undefined, null>;
  /** M15-DEL1: the deleted Location's name, written by the delete helper (null while the Location exists) */
  location_name: ColumnType<string | null, string | null | undefined, string | null>;
  booking_id: ColumnType<string | null, string | null | undefined, never>;
  template_id: ColumnType<string | null, string | null | undefined, never>;
  category: ColumnType<
    'reply' | 'transactional' | 'deferrable',
    'reply' | 'transactional' | 'deferrable',
    never
  >;
  status: ColumnType<MessageAttemptStatus, MessageAttemptStatus | undefined, MessageAttemptStatus>;
  recipient_hash: ColumnType<string, string, never>;
  provider_message_id: string | null;
  attempt_no: Generated<number>;
  failure_codes: Generated<number[]>;
  error_code: string | null;
  status_at: Timestamp | null;
  /** the caller's key: a repeated request returns the same attempt (unique per tenant when given) */
  idempotency_key: ColumnType<string | null, string | null | undefined, never>;
  /** the workflow whose action asked for the send (M6-07): an id, set once, never changed */
  workflow_id: ColumnType<string | null, string | null | undefined, never>;
  /**
   * The WhatsApp Conversation the send belongs to (M6-07): the per-conversation caps are counted from it. Named
   * `wa_conversation_id` because `inbound.whatsapp_conversation.conversation_id` is a different record (the staff
   * thread), and two columns of the same name meaning different things would be a trap.
   */
  wa_conversation_id: ColumnType<string | null, string | null | undefined, never>;
  /** after this (plus a grace hour) the sweep expires a queued attempt whose work item is gone */
  drop_after: ColumnType<Date | null, Date | null | undefined, never>;
  /** the send work item (platform.work_item.id); no foreign key, finished items are pruned */
  work_item_id: ColumnType<string | null, string | null | undefined, string>;
  /** when the reconcile last read this attempt's status back from the provider (M4-06 fix pass); never read: null */
  last_status_read_at: ColumnType<Date | null, never, Date>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

/** The recipient and content of a queued send, kept out of the work item and the attempt row (000039, M4-07). */
/** PADR-111 (schema 115): the short-lived link a provider fetches a staff file through; the token's SHA-256 only */
export interface MediaLinkTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  token_digest: ColumnType<string, string, never>;
  file_key: ColumnType<string, string, never>;
  mime: ColumnType<string, string, never>;
  expires_at: ColumnType<Date, Date | string, never>;
  fetches: ColumnType<number, number | undefined, number>;
  max_fetches: ColumnType<number, number, never>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface MessageOutboxTable {
  tenant_id: TenantId;
  attempt_id: string;
  payload: unknown;
  expires_at: Timestamp;
  created_at: Generated<Date>;
}

/** The health state of a messaging connection (000039, M4-06): provider labels and codes only. */
export interface ConnectionHealthTable {
  tenant_id: TenantId;
  connection_id: string;
  quality_rating: 'high' | 'medium' | 'low' | null;
  tier: string | null;
  broadcast_limit: number | null;
  error_streak: Generated<number>;
  unhealthy: Generated<boolean>;
  needs_rotation: Generated<boolean>;
  last_checked_at: Timestamp | null;
  updated_at: Timestamp;
}

export interface ConnectionRequestTable {
  tenant_id: TenantId;
  id: Generated<string>;
  kind: 'connect' | 'pause' | 'resume' | 'rotate' | 'remove';
  connection_id: string | null;
  status: Generated<'pending' | 'done' | 'failed'>;
  error_code:
    | 'keys_refused'
    | 'channel_unavailable'
    | 'provider_failed'
    | 'invalid_input'
    | 'not_found'
    | null;
  idempotency_key: string;
  /** a pending connect's key pair in the secret store; cleared when the request ends (000039, M4-10) */
  secret_ref: string | null;
  provider_account_id: string | null;
  provider_channel_id: string | null;
  requested_by_membership: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  completed_at: Timestamp | null;
  /** the request's work item (no foreign key: finished items are pruned); the request sweep reads it */
  work_item_id: string | null;
}

/**
 * A tenant's connected Facebook Page (pending 000040, M5-04). Written by crm_connector only; crm_app updates
 * `default_location_id`, `last_success_at` and `health`. The Page token is in the secret store: only its reference is here.
 */
export interface MetaPageConnectionTable {
  tenant_id: TenantId;
  id: Generated<string>;
  route_id: string;
  page_id: string;
  page_name: string;
  secret_ref: string;
  default_location_id: string | null;
  status: Generated<'active' | 'paused' | 'removed' | 'unsubscribe_unconfirmed'>;
  health: Generated<'ok' | 'token_rejected' | 'no_lead_access'>;
  last_success_at: Timestamp | null;
  /** set by the connect command from the platform clock (the database default is only a fallback) */
  connected_at: ColumnType<Date, Date | string | undefined, Date | string>;
  removed_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

/** The admin's asynchronous request to connect, reconnect, pause, resume or remove a Page (pending 000040, M5-04). */
export interface MetaPageRequestTable {
  tenant_id: TenantId;
  id: Generated<string>;
  kind: 'connect' | 'reconnect' | 'pause' | 'resume' | 'remove';
  connection_id: string | null;
  status: Generated<'pending' | 'done' | 'failed'>;
  error_code:
    | 'invalid_input'
    | 'token_refused'
    | 'no_lead_access'
    | 'page_unavailable'
    | 'provider_failed'
    | 'not_found'
    | null;
  idempotency_key: string;
  /** the Page token in the secret store until the request ends, then null */
  secret_ref: string | null;
  page_id: string | null;
  page_name: string | null;
  default_location_id: string | null;
  requested_by_membership: string | null;
  work_item_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  completed_at: Timestamp | null;
}

export type ChecklistItem =
  | 'bots'
  | 'auto_reply'
  | 'welcome_message'
  | 'away_message'
  | 're_engagement'
  | 'working_hours'
  | 'assignment_rules'
  | 'agent_inbox'
  | 'opt_in_out_update'
  | 'opt_in_out_reply';

export interface ConnectionChecklistTable {
  tenant_id: TenantId;
  connection_id: string;
  item: ChecklistItem;
  confirmed_by_membership: string | null;
  confirmed_at: Timestamp;
}

export type ContactWindow = 'morning' | 'afternoon' | 'evening';

export interface ContactTimeWindowTable {
  tenant_id: TenantId;
  location_id: string;
  time_window: ContactWindow;
  start_minute: number;
  end_minute: number;
  updated_at: Timestamp;
}

export interface ContactTimePreferenceTable {
  tenant_id: TenantId;
  contact_id: string;
  time_window: ContactWindow | 'any';
  updated_by_membership: string | null;
  updated_at: Timestamp;
}

// M16-03a: a business's website for the tracking script; the router reads five columns of it by the public key
export interface InboundWebsiteTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  name: string;
  public_key: ColumnType<string, string, never>;
  allowed_origins: string[];
  consent_mode: Generated<'immediate' | 'wait'>;
  status: Generated<'active' | 'paused'>;
  last_seen_at: Date | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: Date;
  // M15-S7 (schema 108): the WhatsApp mode, the business's numbers, where the site's own visitor id is read and its pattern,
  // and the live check's two times
  whatsapp_mode: Generated<'marked' | 'auto' | 'site_id'>;
  whatsapp_numbers: Generated<string[]>;
  site_id_source: ColumnType<
    'local_storage' | 'session_storage' | 'cookie' | 'global' | null,
    'local_storage' | 'session_storage' | 'cookie' | 'global' | null | undefined,
    'local_storage' | 'session_storage' | 'cookie' | 'global' | null
  >;
  site_id_name: ColumnType<string | null, string | null | undefined, string | null>;
  site_id_pattern: ColumnType<string | null, string | null | undefined, string | null>;
  last_whatsapp_click_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  last_whatsapp_match_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  last_whatsapp_refused_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/** M15-S7: a click on a WhatsApp link of a website in `site_id` mode, kept at most 7 days under the fingerprint of (website,
 * site's own id); never the id itself. Insert and delete, never update */
export interface WhatsAppSiteVisitTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  website_id: ColumnType<string, string, never>;
  id_hash: ColumnType<Buffer, Buffer, never>;
  visit: ColumnType<unknown, string, never>;
  created_at: ColumnType<Date, Date | undefined, never>;
  expires_at: ColumnType<Date, Date, never>;
}

/** M16-06: a tap on a marked WhatsApp link, kept at most 7 days; the code's hash only. Insert and delete, never update */
export interface WhatsAppTapTable {
  tenant_id: TenantId;
  code_hash: ColumnType<Buffer, Buffer, never>;
  website_id: ColumnType<string, string, never>;
  visit: ColumnType<unknown, string, never>;
  created_at: ColumnType<Date, Date | undefined, never>;
  expires_at: ColumnType<Date, Date, never>;
}

// M16-05a: a business's incoming webhook; the router reads four columns of it by the public id
export interface LeadSourceTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  name: string;
  public_id: ColumnType<string, string, never>;
  location_id: string;
  source_category: Generated<LeadSourceCategory>;
  status: Generated<LeadSourceStatus>;
  id_path: string | null;
  /** never exported or shown; set by the database */
  id_salt: ColumnType<Buffer, never, never>;
  rate_limit_per_minute: Generated<number>;
  test_fields: unknown | null;
  test_values: unknown | null;
  test_at: Date | null;
  tests_received: Generated<number>;
  last_received_at: Date | null;
  last_refused_at: Date | null;
  last_refused_code: string | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | undefined, never>;
  updated_at: Generated<Date>;
}
export type LeadSourceStatus = 'testing' | 'active' | 'paused' | 'removed';
export type LeadSourceCategory =
  | 'meta_ads'
  | 'whatsapp_ad'
  | 'google_ads'
  | 'website'
  | 'referral'
  | 'walk_in'
  | 'phone'
  | 'organic_social'
  | 'other';

export interface HostedFormTable {
  tenant_id: TenantId;
  id: Generated<string>;
  form_key: string;
  allowed_origins: string[];
  rate_limit_per_minute: Generated<number>;
  rate_limit_per_source_per_minute: Generated<number>;
  status: Generated<'active' | 'disabled'>;
  created_at: Generated<Date>;
}

// M1-11a: the Inquiry module (schema "inquiry"). A stage's category, an Inquiry's patient_kind and first_touch are
// never updated (no column grant): the types say so with `never` on update.
export type InquiryOutcome = 'open' | 'won' | 'lost';
export type InquiryOutcomeReason = 'explicit' | 'inactivity' | 'automation';
export type SourceCategory =
  | 'meta_ads'
  | 'whatsapp_ad'
  | 'google_ads'
  | 'website'
  | 'referral'
  | 'walk_in'
  | 'phone'
  | 'organic_social'
  | 'other'
  | 'unknown';
/** M16-08f F2a: how a lead's request came in, the lead intake's channel (`first_touch_request_channel_known`). */
export type RequestChannel = 'website' | 'webhook' | 'meta_form';

export interface InquiryStageTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  key: ColumnType<string, string, never>;
  label: string;
  category: ColumnType<InquiryOutcome, InquiryOutcome, never>;
  position: Generated<number>;
  is_initial: Generated<boolean>;
  is_inactivity_target: Generated<boolean>;
  /** M16-09: the stage counts as qualified in the campaign report (a lead that is or ever was in it) */
  counts_as_qualified: Generated<boolean>;
  retired_at: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export interface InquiryLostReasonTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  key: ColumnType<string, string, never>;
  label: string;
  retired_at: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface InquirySourceTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  key: ColumnType<string, string, never>;
  label: string;
  category: ColumnType<SourceCategory, SourceCategory, never>;
  retired_at: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface InquiryReferrerTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  contact_id: string | null;
  company_id: ColumnType<string | null, string | null, never>;
  status: Generated<'active' | 'retired'>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface InquiryInquiryTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  contact_id: string;
  location_id: string;
  stage_id: string;
  outcome: Generated<InquiryOutcome>;
  closed_at: Timestamp | null;
  outcome_reason: InquiryOutcomeReason | null;
  lost_reason_id: string | null;
  outcome_rule_version: number | null;
  outcome_rule_value: number | null;
  outcome_workflow_id: string | null;
  outcome_workflow_version: number | null;
  assignee_membership_id: string | null;
  patient_kind: ColumnType<'new' | 'existing', 'new' | 'existing', never>;
  referrer_id: string | null;
  last_activity_at: Timestamp;
  custom_values: Generated<unknown>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export interface InquiryFirstTouchTable {
  tenant_id: TenantId;
  inquiry_id: ColumnType<string, string, never>;
  provenance: ColumnType<string, string, never>;
  source_category: ColumnType<SourceCategory, SourceCategory, never>;
  /** null once the source was deleted (M15-DEL2, PADR-107); `source_label` then keeps its name (a guard trigger) */
  source_id: ColumnType<string | null, string | null, null>;
  source_label: ColumnType<string | null, string | null | undefined, string | null>;
  campaign_id: ColumnType<string | null, string | null, never>;
  adset_id: ColumnType<string | null, string | null, never>;
  ad_id: ColumnType<string | null, string | null, never>;
  form_id: ColumnType<string | null, string | null, never>;
  organic: ColumnType<boolean, boolean | undefined, never>;
  wa_source_type: ColumnType<string | null, string | null, never>;
  first_touch_at: ColumnType<Date | null, Date | string | null | undefined, never>;
  captured_at: ColumnType<Date, Date | string, never>;
  /** M16-08f F2a (schema 96): how the person's request came in; written by lead intake only, once; null for every other lead */
  request_channel: ColumnType<RequestChannel | null, RequestChannel | null | undefined, never>;
  /** M15-S111 (schema 111): the Meta campaign, ad set and ad names of a lead ad's lead, 1-400 characters; written once by lead intake */
  campaign_name: ColumnType<string | null, string | null | undefined, never>;
  adset_name: ColumnType<string | null, string | null | undefined, never>;
  ad_name: ColumnType<string | null, string | null | undefined, never>;
}

export interface InquiryFirstTouchIdentifierTable {
  tenant_id: TenantId;
  inquiry_id: ColumnType<string, string, never>;
  ctwa_clid: ColumnType<string | null, string | null, string | null>;
  meta_lead_id: ColumnType<string | null, string | null, never>;
  wa_source_url: ColumnType<string | null, string | null, string | null>;
  wa_headline: ColumnType<string | null, string | null, string | null>;
  raw_source_value: ColumnType<string | null, string | null, never>;
  // M16-02, M16-06: an empty click id or click time may be filled and a filled one emptied, never changed into another value
  // (a trigger, migration 000090); the seed never changes
  gclid: ColumnType<string | null, string | null | undefined, string | null>;
  gbraid: ColumnType<string | null, string | null | undefined, string | null>;
  wbraid: ColumnType<string | null, string | null | undefined, string | null>;
  fbclid: ColumnType<string | null, string | null | undefined, string | null>;
  fbc: ColumnType<string | null, string | null | undefined, string | null>;
  fbp: ColumnType<string | null, string | null | undefined, string | null>;
  clicked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  result_seed: ColumnType<string | null, string | null | undefined, never>;
  // M16-06: the WhatsApp click's own time (older rows count ctwa_clid from clicked_at), the ad id and the ad type (filled once)
  wa_clicked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  wa_ad_id: ColumnType<string | null, string | null | undefined, string | null>;
  wa_ad_type: ColumnType<string | null, string | null | undefined, string | null>;
  // M16-08d B6 (migration 000097): the names of the click ids the Lead ever held (codes, never an id), sorted. Set by triggers,
  // names only added; null: a row from before 000097 or an older export (the age rule applies). Erased with the row.
  had_click_ids: ColumnType<string[] | null, string[] | null | undefined, string[] | null>;
  // M15-S7 (schema 108): the site's own visitor id and the WhatsApp code that brought the Lead (filled or emptied, never
  // changed), and its New / Returning label, written with the Lead and afterwards only emptied (a trigger)
  site_visitor_id: ColumnType<string | null, string | null | undefined, string | null>;
  whatsapp_ref: ColumnType<string | null, string | null | undefined, string | null>;
  returning_kind: ColumnType<
    'new' | 'known_number' | 'same_visitor' | null,
    'new' | 'known_number' | 'same_visitor' | null | undefined,
    null
  >;
  same_visitor_lead_id: ColumnType<string | null, string | null | undefined, null>;
}

/** M16-02: the first or the latest touch of the visit that made a Lead; insert only */
export interface InquiryTouchTable {
  tenant_id: TenantId;
  inquiry_id: ColumnType<string, string, never>;
  kind: ColumnType<'first' | 'latest', 'first' | 'latest', never>;
  visitor_id: ColumnType<string | null, string | null, never>;
  page: ColumnType<string | null, string | null, never>;
  referrer: ColumnType<string | null, string | null, never>;
  touched_at: ColumnType<Date, Date, never>;
  captured_at: ColumnType<Date, Date, never>;
}

/** M16-02: a URL value kept with a touch; insert only */
export interface InquiryTouchValueTable {
  tenant_id: TenantId;
  inquiry_id: ColumnType<string, string, never>;
  kind: ColumnType<'first' | 'latest', 'first' | 'latest', never>;
  name: ColumnType<string, string, never>;
  value: ColumnType<string, string, never>;
}

// M16-03a: what a business keeps of a visit, and the other platforms' click ids (insert and delete only)
export type SourceRuleCategory =
  | 'meta_ads'
  | 'whatsapp_ad'
  | 'google_ads'
  | 'website'
  | 'referral'
  | 'walk_in'
  | 'phone'
  | 'organic_social'
  | 'other';

export interface InquiryUrlValueTable {
  tenant_id: TenantId;
  name: ColumnType<string, string, never>;
  label: string | null;
  state: 'kept' | 'ignored';
  standard: ColumnType<boolean, boolean | undefined, never>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: Date;
}

export interface InquiryUrlNameSeenTable {
  tenant_id: TenantId;
  name: ColumnType<string, string, never>;
  first_seen_at: ColumnType<Date, Date, never>;
  last_seen_at: Date;
}

export interface InquiryUrlValueMapTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  url_name: ColumnType<string, string, never>;
  field_id: string;
  option_id: string;
  match: 'exact' | 'starts_with';
  pattern: string;
  case_sensitive: Generated<boolean>;
  position: number;
  version: Generated<number>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: Date;
}

/** M16-16: what an ad campaign cost per whole month, typed by the business (one row per field option, month and currency). */
export interface InquiryCampaignCostTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  field_id: ColumnType<string, string, never>;
  option_id: ColumnType<string, string, never>;
  /** a first-of-month date, read as 'YYYY-MM-DD' text */
  month: ColumnType<string, string, never>;
  currency: ColumnType<string, string, never>;
  /** bigint: pg returns it as text; the code turns it into a safe integer */
  amount_minor: ColumnType<string, number, number>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: Date;
  updated_by: string | null;
}

export interface InquirySourceRuleTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  url_name: ColumnType<string, string, never>;
  match: 'present' | 'exact' | 'starts_with';
  pattern: string | null;
  case_sensitive: Generated<boolean>;
  category: SourceRuleCategory;
  position: number;
  standard: ColumnType<boolean, boolean | undefined, never>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: Date;
}

export interface InquiryTouchClickIdTable {
  tenant_id: TenantId;
  inquiry_id: ColumnType<string, string, never>;
  name: ColumnType<string, string, never>;
  value: ColumnType<string, string, never>;
  clicked_at: ColumnType<Date, Date, never>;
}

export interface InquiryStageChangeTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  inquiry_id: ColumnType<string, string, never>;
  /** M15-DEL2 (PADR-107): null once the stage was deleted; `from_stage_label` then keeps its name */
  from_stage_id: ColumnType<string | null, string | null, null>;
  /** null once the stage was deleted (M15-DEL2); `to_stage_label` then keeps its name */
  to_stage_id: ColumnType<string | null, string, null>;
  from_stage_label: ColumnType<string | null, string | null | undefined, string | null>;
  to_stage_label: ColumnType<string | null, string | null | undefined, string | null>;
  outcome: ColumnType<InquiryOutcome, InquiryOutcome, never>;
  outcome_reason: ColumnType<InquiryOutcomeReason | null, InquiryOutcomeReason | null, never>;
  lost_reason_id: ColumnType<string | null, string | null, null>;
  lost_reason_label: ColumnType<string | null, string | null | undefined, string | null>;
  rule_version: ColumnType<number | null, number | null, never>;
  rule_value: ColumnType<number | null, number | null, never>;
  origin: ColumnType<FeedOrigin, FeedOrigin, never>;
  membership_id: ColumnType<string | null, string | null, never>;
  changed_at: ColumnType<Date, Date | string, never>;
  /** M1-11b: the inactivity change a backlog close belongs to */
  inactivity_change_id: ColumnType<string | null, string | null | undefined, never>;
}

export interface InquiryReferrerChangeTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  inquiry_id: ColumnType<string, string, never>;
  /** null once the Referrer was deleted (M15-DEL2, PADR-107); `from_referrer_party` then says who it was */
  from_referrer_id: ColumnType<string | null, string | null, null>;
  to_referrer_id: ColumnType<string | null, string | null, null>;
  /** `contact:<id>` or `company:<id>` of a deleted Referrer, never a name: the name is read live */
  from_referrer_party: ColumnType<string | null, string | null | undefined, string | null>;
  to_referrer_party: ColumnType<string | null, string | null | undefined, string | null>;
  origin: ColumnType<FeedOrigin, FeedOrigin, never>;
  membership_id: ColumnType<string | null, string | null, never>;
  changed_at: ColumnType<Date, Date | string, never>;
}

export interface InquiryAttendeeLinkTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  inquiry_id: ColumnType<string, string, never>;
  booking_attendee_id: ColumnType<string, string, never>;
  method: ColumnType<
    'exact' | 'auto_matched' | 'staff_confirmed',
    'exact' | 'auto_matched' | 'staff_confirmed',
    never
  >;
  linked_at: ColumnType<Date, Date | string, never>;
}

// M1-11b: versioned tenant parameters (append-only) and the inactivity preview and change.
export type ParameterMode = 'forward' | 'backlog';
export type InactivityChangeState = 'running' | 'done' | 'cancelled' | 'failed';

export interface ParameterVersionTable {
  tenant_id: TenantId;
  key: ColumnType<string, string, never>;
  version: ColumnType<number, number, never>;
  value: ColumnType<number, number, never>;
  min_value: ColumnType<number, number, never>;
  max_value: ColumnType<number, number, never>;
  effective_from: ColumnType<Date, Date | string, never>;
  mode: ColumnType<ParameterMode, ParameterMode, never>;
  set_by_membership: ColumnType<string | null, string | null, never>;
  set_at: ColumnType<Date, Date | string, never>;
}

export interface InactivityPreviewTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  days: ColumnType<number, number, never>;
  base_version: ColumnType<number, number, never>;
  as_of: ColumnType<Date, Date | string, never>;
  cutoff: ColumnType<Date, Date | string, never>;
  count: ColumnType<number, number, never>;
  created_by: ColumnType<string | null, string | null, never>;
  expires_at: ColumnType<Date, Date | string, never>;
}

export interface InactivityPreviewItemTable {
  tenant_id: TenantId;
  preview_id: ColumnType<string, string, never>;
  inquiry_id: ColumnType<string, string, never>;
}

export interface InactivityChangeTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  preview_id: ColumnType<string, string, never>;
  version: ColumnType<number, number, never>;
  mode: ColumnType<ParameterMode, ParameterMode, never>;
  planned: ColumnType<number, number, never>;
  closed: ColumnType<number, number | undefined, number>;
  skipped: ColumnType<number, number | undefined, number>;
  cursor: string | null;
  state: InactivityChangeState;
  started_by: ColumnType<string | null, string | null, never>;
  started_at: ColumnType<Date, Date | string, never>;
  finished_at: Timestamp | null;
}

// UI1-10: bulk change-stage. Only the progress columns of a job are updated (column grant); items are insert only.
export type BulkJobState = 'running' | 'done' | 'failed' | 'cancelled';
export type BulkItemOutcome =
  | 'changed'
  | 'skipped_already'
  | 'not_found'
  | 'not_permitted'
  | 'invalid'
  | 'failed';

export interface BulkJobTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  state: BulkJobState;
  /** null once the stage was deleted (M15-DEL2, PADR-107; only a finished job): `stage_label` keeps its name */
  stage_id: ColumnType<string | null, string, null>;
  lost_reason_id: ColumnType<string | null, string | null | undefined, null>;
  stage_label: ColumnType<string | null, string | null | undefined, string | null>;
  lost_reason_label: ColumnType<string | null, string | null | undefined, string | null>;
  ids: ColumnType<string[], string[], never>;
  planned: ColumnType<number, number, never>;
  changed: ColumnType<number, number | undefined, number>;
  skipped: ColumnType<number, number | undefined, number>;
  failed: ColumnType<number, number | undefined, number>;
  cursor: string | null;
  started_by: ColumnType<string, string, never>;
  started_at: ColumnType<Date, Date | string, never>;
  finished_at: Timestamp | null;
}

export interface BulkJobItemTable {
  tenant_id: TenantId;
  job_id: ColumnType<string, string, never>;
  inquiry_id: ColumnType<string, string, never>;
  outcome: ColumnType<BulkItemOutcome, BulkItemOutcome, never>;
  code: ColumnType<string | null, string | null, never>;
}

// M1-12: the Task module (schema "task"). How a task came to be (origin, workflow run, execution key, type) and its
// creation time are never updated (no column grant): the types say so with `never` on update.
export type TaskState = 'open' | 'done' | 'cancelled';

export interface TaskTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  location_id: string | null;
  contact_id: string | null;
  inquiry_id: string | null;
  assignee_membership_id: string | null;
  due_at: Timestamp | null;
  state: Generated<TaskState>;
  type_code: ColumnType<string, string, never>;
  title: string | null;
  completion_note: string | null;
  origin: ColumnType<FeedOrigin, FeedOrigin, never>;
  workflow_run_id: ColumnType<string | null, string | null | undefined, never>;
  // M16-08d B6 (migration 000097): the automation an admin Task is about, written once; null for other Tasks and older ones
  workflow_id: ColumnType<string | null, string | null | undefined, never>;
  execution_key: ColumnType<string | null, string | null | undefined, never>;
  booking_id: string | null;
  done_at: Timestamp | null;
  done_by: string | null;
  cancelled_at: Timestamp | null;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

// M1-13: the Conversation module (schema "conversation"). channel, first_touch, id and created_at are set once (no
// column grant). A message body and provider id are updated only by the erasure hook (to null).
export type ConversationChannel = 'whatsapp' | 'sms' | 'email' | 'voice' | 'webchat' | 'other';
export type ConversationIdentityState = 'resolved' | 'held_for_staff' | 'detached';
export type ConversationStatus = 'open' | 'closed';
export type MessageDirection = 'inbound' | 'outbound';

export interface ConversationTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  channel: ColumnType<ConversationChannel, ConversationChannel, never>;
  contact_id: string | null;
  identity_state: ConversationIdentityState;
  location_id: string;
  inquiry_id: string | null;
  first_touch: ColumnType<Record<string, unknown>, string | undefined, never>;
  flagged_for_staff: Generated<boolean>;
  status: Generated<ConversationStatus>;
  /** the staff member the thread is assigned to (M4-08); composite key to iam.membership */
  assignee_membership_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** M15-IX (schema 114): the team the thread is given to; read through selectAll, written only after inboxReady */
  assignee_team_id: ColumnType<string | null, string | null | undefined, string | null>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

// M15-IX (schema 114): the inbox's teams, pins, chat tags and automatic sharing. Read and written only after inboxReady.
export interface TeamTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  name: string;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export interface TeamMemberTable {
  tenant_id: TenantId;
  team_id: ColumnType<string, string, never>;
  membership_id: ColumnType<string, string, never>;
  added_at: ColumnType<Date, Date | string, never>;
}

export interface ConversationPinTable {
  tenant_id: TenantId;
  membership_id: ColumnType<string, string, never>;
  conversation_id: ColumnType<string, string, never>;
  pinned_at: ColumnType<Date, Date | string, never>;
}

export interface ChatTagTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  label: string;
  retired: Generated<boolean>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export interface ConversationTagTable {
  tenant_id: TenantId;
  conversation_id: ColumnType<string, string, never>;
  tag_id: ColumnType<string, string, never>;
  added_at: ColumnType<Date, Date | string, never>;
}

export type AutoAssignMode = 'off' | 'round_robin';

export interface AutoAssignRuleTable {
  tenant_id: TenantId;
  location_id: ColumnType<string, string, never>;
  mode: AutoAssignMode;
  team_id: string | null;
  updated_at: Timestamp;
}

export interface AgentAvailabilityTable {
  tenant_id: TenantId;
  membership_id: ColumnType<string, string, never>;
  available: boolean;
  updated_at: Timestamp;
}

/** A person's last automatic turn per Location (M15-IX): the rotation's order, written with each automatic assignment. */
export interface AutoAssignTurnTable {
  tenant_id: TenantId;
  location_id: ColumnType<string, string, never>;
  membership_id: ColumnType<string, string, never>;
  last_at: Timestamp;
  turns: ColumnType<number, number | undefined, number>;
}

// M15-IX group B (schema 115): notes, mentions, quick replies and staff uploads. Read and written only after notesReady.
export interface NoteTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  conversation_id: ColumnType<string, string, never>;
  author_membership_id: ColumnType<string, string, never>;
  /** staff's words (personal data like a message body); null once deleted or erased */
  body: ColumnType<string | null, string, string | null>;
  created_at: ColumnType<Date, Date | string, never>;
  edited_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  deleted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface NoteMentionTable {
  tenant_id: TenantId;
  note_id: ColumnType<string, string, never>;
  membership_id: ColumnType<string, string, never>;
  conversation_id: ColumnType<string, string, never>;
  created_at: ColumnType<Date, Date | string, never>;
  read_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface QuickReplyTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  location_id: ColumnType<string | null, string | null | undefined, string | null>;
  shortcut: string;
  body: string;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export type AttachmentKind = 'image' | 'video' | 'audio' | 'document';

/** A staff upload not sent yet; its id becomes the message's id (M15-IX group B, PADR-111) */
export interface AttachmentTable {
  tenant_id: TenantId;
  id: ColumnType<string, string, never>;
  conversation_id: ColumnType<string, string, never>;
  uploaded_by: ColumnType<string, string, never>;
  content_kind: ColumnType<AttachmentKind, AttachmentKind, never>;
  mime: ColumnType<string, string, never>;
  bytes: ColumnType<number, number, never>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface ConversationIdentifierTable {
  tenant_id: TenantId;
  conversation_id: ColumnType<string, string, never>;
  // M16-06: an empty place may be filled, the click id and its time emptied; never one value into another (a trigger)
  ctwa_clid: ColumnType<string | null, string | null, string | null>;
  meta_lead_id: ColumnType<string | null, string | null, never>;
  wa_source_url: ColumnType<string | null, string | null, string | null>;
  wa_headline: ColumnType<string | null, string | null, string | null>;
  raw_source_value: ColumnType<string | null, string | null, never>;
  /** M16-06: the click time of ctwa_clid; without one (older rows) the thread's created_at counts */
  clicked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  wa_ad_id: ColumnType<string | null, string | null | undefined, string | null>;
  wa_ad_type: ColumnType<string | null, string | null | undefined, string | null>;
  // M15-S7 (schema 108): the site's own visitor id a message matched, and the code it used; filled or emptied, never changed
  site_visitor_id: ColumnType<string | null, string | null | undefined, string | null>;
  whatsapp_ref: ColumnType<string | null, string | null | undefined, string | null>;
}

/** M16-06: the website visit joined to a thread; its click ids apart, always with their click time */
export interface ConversationVisitTable {
  tenant_id: TenantId;
  conversation_id: ColumnType<string, string, never>;
  visit: ColumnType<unknown, string, string>;
  click_ids: ColumnType<unknown | null, string | null | undefined, string | null>;
  clicked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  joined_at: ColumnType<Date, Date, Date>;
  /** M15-S7 (schema 108): the tracking script's visitor id of the joined visit (as inquiry.touch.visitor_id) */
  visitor_id: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface MessageStubTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  conversation_id: ColumnType<string, string, never>;
  direction: ColumnType<MessageDirection, MessageDirection, never>;
  /** health-classed free text; updated only to null, by the erasure hook */
  body: ColumnType<string | null, string | null | undefined, null>;
  provider_message_id: ColumnType<string | null, string | null | undefined, null>;
  sent_at: ColumnType<Date, Date | string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  /** a staff reply's send attempt (inbound.message_attempt), set once on insert (M4-08 fix pass); null otherwise */
  attempt_id: ColumnType<string | null, string | null | undefined, never>;
  /** M15-S111 (schema 111): the kind of a message that is not text, set once on insert; read and written only after mediaReady */
  content_kind: ColumnType<MessageContentKind | null, MessageContentKind | null | undefined, never>;
  /** M15-S111: a file's name (the customer's words, health data like the body); updated only to null, by the erasure hook */
  attachment_name: ColumnType<string | null, string | null | undefined, null>;
  /** M15-S111: the saved media: pending, then stored, failed or too_big (the guard); null after an erasure or for none */
  media_status: ColumnType<MediaStatus | null, MediaStatus | null | undefined, MediaStatus | null>;
  media_mime: ColumnType<string | null, string | null | undefined, string | null>;
  media_bytes: ColumnType<number | null, number | null | undefined, number | null>;
  /** the files helper's key (ids only), never the provider's link */
  media_key: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * M15-IX group C (schema 116, PADR-110 point 8): the "Sent by AI" marker of an outbound message the assistant sent; set once
   * on insert (no UPDATE grant); read and written only after aiReady
   */
  sent_by_ai: ColumnType<boolean, boolean | undefined, never>;
}

export type MessageContentKind =
  | 'image'
  | 'voice'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contacts'
  | 'reply';
export type MediaStatus = 'pending' | 'stored' | 'failed' | 'too_big';

// M1-14: the Deal module (schema "deal"). inquiry_id and primary_contact_id are set once by the application (no
// column grant); primary_contact_id changes only through the ON UPDATE CASCADE from inquiry.inquiry (a Contact merge).
export type DealOutcome = 'open' | 'won' | 'lost';
export type DealOutcomeReason = 'explicit' | 'automation';
export type DealPartyVisibility = 'none' | 'own_data_only';

export interface SavedViewTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  entity_type: ColumnType<string, string, never>;
  owner_member_id: ColumnType<string, string, never>;
  name: string;
  filters: Generated<unknown>;
  shared: Generated<boolean>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
}

export interface DealTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  inquiry_id: ColumnType<string, string, never>;
  primary_contact_id: ColumnType<string, string, never>;
  location_id: string;
  amount_minor: ColumnType<string, number | string | bigint, number | string | bigint>;
  currency: string;
  outcome: Generated<DealOutcome>;
  closed_at: Timestamp | null;
  outcome_reason: DealOutcomeReason | null;
  lost_reason: string | null;
  assignee_membership_id: string | null;
  custom_values: Generated<unknown>;
  version: Generated<number>;
  created_at: ColumnType<Date, Date | string, never>;
  updated_at: Timestamp;
  /** M9-11: the one product this Deal names, if any (composite key to deal.product) */
  product_id: Generated<string | null>;
  /** M15-DEL2 (PADR-107): a won Deal keeps the deleted product's name (null otherwise) */
  product_name: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface DealPartyTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  deal_id: ColumnType<string, string, never>;
  contact_id: ColumnType<string | null, string | null, never>;
  company_id: ColumnType<string | null, string | null, never>;
  role: ColumnType<string, string, never>;
  visibility: Generated<DealPartyVisibility>;
  created_at: ColumnType<Date, Date | string, never>;
}

export interface DealSubjectLinkTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  deal_id: ColumnType<string, string, never>;
  subject_type: ColumnType<string, string, never>;
  subject_id: ColumnType<string, string, never>;
  role: ColumnType<string, string, never>;
  created_at: ColumnType<Date, Date | string, never>;
}

/** deal.product (M9-10, M9-11): the tenant's product list; the SKU is never updated (no UPDATE grant on it) */
export interface DealProductTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  name: string;
  sku: ColumnType<string | null, string | null | undefined, never>;
  price_minor: ColumnType<string, number | string | bigint, number | string | bigint>;
  currency: string;
  active: Generated<boolean>;
  created_at: ColumnType<Date, Date | string, never>;
  /** M9-11: raised by one on every change (If-Match) */
  version: Generated<number>;
  updated_at: Generated<Date>;
}

// M15-IX group C (schema 116, PADR-110): the schema "ai". Keys live in the secret store only (the reference here); the log holds
// ids, codes, counts and times, never a prompt or an answer.
export type AiProviderCode = 'anthropic' | 'openai' | 'gemini' | 'openrouter';
export type AiJobCode = 'summary' | 'reply_draft' | 'assist' | 'auto_reply';

export interface AiProviderKeyTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  provider: ColumnType<AiProviderCode, AiProviderCode, never>;
  /** the secret store's reference (never the key); kept when the key is replaced (the store rotates the value) */
  secret_ref: ColumnType<string, string, never>;
  key_last4: string;
  disclosure_accepted_by: string;
  disclosure_accepted_at: Timestamp;
  status: 'ok' | 'invalid' | 'unchecked';
  check_code: string | null;
  checked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_at: ColumnType<Date, Date | string, never>;
  changed_at: Timestamp;
  changed_by: string;
}

export interface AiJobConfigTable {
  tenant_id: TenantId;
  job: ColumnType<AiJobCode, AiJobCode, never>;
  provider: AiProviderCode;
  model: string;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  model_listed: boolean | null;
  changed_at: Timestamp;
  changed_by: string;
}

export interface AiSettingsTable {
  tenant_id: TenantId;
  ai_enabled: ColumnType<boolean, boolean | undefined, boolean>;
  disclosure: ColumnType<boolean, boolean | undefined, boolean>;
  disclosure_text: string | null;
  auto_reply_enabled: ColumnType<boolean, boolean | undefined, boolean>;
  auto_reply_when: ColumnType<
    'unassigned' | 'always',
    'unassigned' | 'always' | undefined,
    'unassigned' | 'always'
  >;
  hours_mode: ColumnType<
    'always' | 'within' | 'outside',
    'always' | 'within' | 'outside' | undefined,
    'always' | 'within' | 'outside'
  >;
  hours_start: ColumnType<number, number | undefined, number>;
  hours_end: ColumnType<number, number | undefined, number>;
  hours_days: ColumnType<number[], number[] | undefined, number[]>;
  reply_cap_per_hour: ColumnType<number, number | undefined, number>;
  reply_cap_per_day: ColumnType<number, number | undefined, number>;
  reply_max_length: ColumnType<number, number | undefined, number>;
  instructions: ColumnType<string, string | undefined, string>;
  knowledge: ColumnType<string, string | undefined, string>;
  link_hosts: ColumnType<string[], string[] | undefined, string[]>;
  allowed_emails: ColumnType<string[], string[] | undefined, string[]>;
  urgent_words: ColumnType<string[], string[] | undefined, string[]>;
  urgent_include_defaults: ColumnType<boolean, boolean | undefined, boolean>;
  handoff_words: ColumnType<string[], string[] | undefined, string[]>;
  handoff_include_defaults: ColumnType<boolean, boolean | undefined, boolean>;
  forbidden_words: ColumnType<string[], string[] | undefined, string[]>;
  version: ColumnType<number, number | undefined, number>;
  changed_at: Timestamp;
  changed_by: string;
}

export interface AiReplyLogTable {
  tenant_id: TenantId;
  id: ColumnType<string, string | undefined, never>;
  conversation_id: ColumnType<string | null, string | null | undefined, never>;
  requested_by: ColumnType<string | null, string | null | undefined, never>;
  job: ColumnType<AiJobCode, AiJobCode, never>;
  provider: ColumnType<AiProviderCode | null, AiProviderCode | null | undefined, never>;
  model: ColumnType<string | null, string | null | undefined, never>;
  outcome: ColumnType<string, string, never>;
  tokens_in: ColumnType<number, number | undefined, never>;
  tokens_out: ColumnType<number, number | undefined, never>;
  duration_ms: ColumnType<number, number | undefined, never>;
  at: ColumnType<Date, Date | string, never>;
}

export interface DB {
  'platform.tenant': TenantTable;
  'platform.location': LocationTable;
  'platform.location_locale': LocationLocaleTable;
  'platform.bookable_resource': BookableResourceTable;
  'platform.booking_service': BookingServiceTable;
  'platform.location_opening_hours': LocationOpeningHoursTable;
  'platform.location_closure': LocationClosureTable;
  'platform.resource_type': ResourceTypeTable;
  'platform.resource_working_hours': ResourceWorkingHoursTable;
  'platform.resource_break': ResourceBreakTable;
  'platform.resource_time_off': ResourceTimeOffTable;
  'platform.booking_service_eligibility': BookingServiceEligibilityTable;
  'platform.location_booking_rule': LocationBookingRuleTable;
  'platform.location_booking_connection': LocationBookingConnectionTable;
  'platform.unite_connection': UniteConnectionTable;
  'platform.unite_doctor_map': UniteDoctorMapTable;
  'platform.unite_visit_type_map': UniteVisitTypeMapTable;
  'contact.external_ref': ContactExternalRefTable;
  'platform.booking_external_link': BookingExternalLinkTable;
  'platform.unite_window_state': UniteWindowStateTable;
  'platform.sync_attention_item': SyncAttentionItemTable;
  'platform.external_operation': ExternalOperationTable;
  'platform.booking_sync_state': BookingSyncStateView;
  'platform.booking': BookingTable;
  'platform.booking_resource': BookingResourceTable;
  'platform.booking_attendee': BookingAttendeeTable;
  'platform.workflow': WorkflowTable;
  'platform.workflow_version': WorkflowVersionTable;
  'platform.workflow_run': WorkflowRunTable;
  'platform.workflow_run_step': WorkflowRunStepTable;
  'platform.usage_counter': UsageCounterTable;
  'platform.service_client_usage': ServiceClientUsageTable;
  'platform.webhook_endpoint': WebhookEndpointTable;
  'platform.webhook_subscription': WebhookSubscriptionTable;
  'platform.webhook_key': WebhookKeyTable;
  'platform.webhook_delivery': WebhookDeliveryTable;
  'platform.workflow_action_log': WorkflowActionLogTable;
  'platform.notification_type': NotificationTypeTable;
  'platform.notification_type_location': NotificationTypeLocationTable;
  'platform.notification_duplicate_flag': NotificationDuplicateFlagTable;
  'platform.tenant_ip_allowlist': TenantIpAllowlistTable;
  'platform.tenant_operator_access_location': TenantOperatorAccessLocationTable;
  'platform.rv_workflow_run_fact': WorkflowRunFactView;
  'platform.rv_contact_visit': ContactVisitView;
  'platform.referrer': ReferrerTable;
  'platform.inquiry': InquiryTable;
  'platform.inquiry_link': InquiryLinkTable;
  'platform.invoice': InvoiceTable;
  'platform.rollup': RollupTable;
  'platform.rollup_dirty': RollupDirtyTable;
  'platform.rollup_served': RollupServedTable;
  'platform.referral_close': ReferralCloseTable;
  'platform.referral_adjustment': ReferralAdjustmentTable;
  'platform.slot_reservation': SlotReservationTable;
  'platform.resource_occupancy': ResourceOccupancyTable;
  'platform.search_entry': SearchEntryTable;
  'platform.field_definition': FieldDefinitionTable;
  'platform.field_value_index': FieldValueIndexTable;
  'platform.saved_view': SavedViewTable;
  'contact.contact': ContactTable;
  'contact.contact_point': ContactPointTable;
  'contact.contact_point_link': ContactPointLinkTable;
  'contact.consent': ConsentTable;
  'contact.ad_sharing': AdSharingTable;
  'adresult.setting': AdResultSettingTable;
  'adresult.location_switch': AdResultLocationSwitchTable;
  'adresult.rule': AdResultRuleTable;
  'adresult.ad_result': AdResultTable;
  'adresult.connection': AdResultConnectionTable;
  'adresult.google_sign_in': AdResultGoogleSignInTable;
  'contact.tag_definition': TagDefinitionTable;
  'contact.contact_tag': ContactTagTable;
  'contact.relationship': RelationshipTable;
  'contact.merge_request': MergeRequestTable;
  'company.company': CompanyTable;
  'company.company_contact': CompanyContactTable;
  'inquiry.stage': InquiryStageTable;
  'inquiry.lost_reason': InquiryLostReasonTable;
  'inquiry.source': InquirySourceTable;
  'inquiry.referrer': InquiryReferrerTable;
  'inquiry.inquiry': InquiryInquiryTable;
  'inquiry.first_touch': InquiryFirstTouchTable;
  'inquiry.first_touch_identifier': InquiryFirstTouchIdentifierTable;
  'inquiry.touch': InquiryTouchTable;
  'inquiry.touch_value': InquiryTouchValueTable;
  'inquiry.touch_click_id': InquiryTouchClickIdTable;
  'inquiry.url_value': InquiryUrlValueTable;
  'inquiry.url_name_seen': InquiryUrlNameSeenTable;
  'inquiry.url_value_map': InquiryUrlValueMapTable;
  'inquiry.campaign_cost': InquiryCampaignCostTable;
  'inquiry.source_rule': InquirySourceRuleTable;
  'inquiry.stage_change': InquiryStageChangeTable;
  'inquiry.referrer_change': InquiryReferrerChangeTable;
  'inquiry.attendee_link': InquiryAttendeeLinkTable;
  'inquiry.inactivity_preview': InactivityPreviewTable;
  'inquiry.inactivity_preview_item': InactivityPreviewItemTable;
  'inquiry.inactivity_change': InactivityChangeTable;
  'inquiry.bulk_job': BulkJobTable;
  'inquiry.bulk_job_item': BulkJobItemTable;
  'task.task': TaskTable;
  'conversation.conversation': ConversationTable;
  'conversation.conversation_identifier': ConversationIdentifierTable;
  'conversation.conversation_visit': ConversationVisitTable;
  'conversation.message_stub': MessageStubTable;
  'conversation.team': TeamTable;
  'conversation.team_member': TeamMemberTable;
  'conversation.conversation_pin': ConversationPinTable;
  'conversation.chat_tag': ChatTagTable;
  'conversation.conversation_tag': ConversationTagTable;
  'conversation.auto_assign_rule': AutoAssignRuleTable;
  'conversation.agent_availability': AgentAvailabilityTable;
  'conversation.auto_assign_turn': AutoAssignTurnTable;
  'conversation.note': NoteTable;
  'conversation.note_mention': NoteMentionTable;
  'conversation.quick_reply': QuickReplyTable;
  'conversation.attachment': AttachmentTable;
  'ai.provider_key': AiProviderKeyTable;
  'ai.job_config': AiJobConfigTable;
  'ai.settings': AiSettingsTable;
  'ai.reply_log': AiReplyLogTable;
  'deal.deal': DealTable;
  'deal.deal_party': DealPartyTable;
  'deal.subject_link': DealSubjectLinkTable;
  'deal.product': DealProductTable;
  'platform.parameter_version': ParameterVersionTable;
  'iam.identity': IdentityTable;
  'iam.identity_email': IdentityEmailTable;
  'iam.identity_tenant': IdentityTenantTable;
  'iam.identity_credential': IdentityCredentialTable;
  'iam.webauthn_challenge': WebauthnChallengeTable;
  'iam.login_challenge': LoginChallengeTable;
  'iam.login_attempt': LoginAttemptTable;
  'iam.membership': MembershipTable;
  'iam.role': RoleTable;
  'iam.role_permission': RolePermissionTable;
  'iam.role_assignment': RoleAssignmentTable;
  'iam.service_relationship': ServiceRelationshipTable;
  'iam.break_glass_grant': BreakGlassGrantTable;
  'iam.operator_access_request': OperatorAccessRequestTable;
  'iam.session': SessionTable;
  'iam.membership_invite': MembershipInviteTable;
  'iam.service_client': ServiceClientTable;
  'platform.work_item': WorkItemTable;
  'platform.business_event': BusinessEventTable;
  'platform.processed_event': ProcessedEventTable;
  'platform.change_entry': ChangeEntryTable;
  'platform.retention_hold': RetentionHoldTable;
  'platform.erasure_ledger': ErasureLedgerTable;
  'platform.erasure_fingerprint': ErasureFingerprintTable;
  'platform.feed_state': FeedStateTable;
  'platform.field_settings': FieldSettingsTable;
  'platform.tenant_sign_in_policy': TenantSignInPolicyTable;
  'platform.plan': PlanTable;
  'platform.operator': OperatorTable;
  'platform.operator_session': OperatorSessionTable;
  'platform.operator_action': OperatorActionTable;
  'platform.founder_look': FounderLookTable;
  'platform.operator_handoff': OperatorHandoffTable;
  'platform.operator_look_read': OperatorLookReadTable;
  'platform.platform_setting': PlatformSettingTable;
  'platform.platform_key': PlatformKeyTable;
  'platform.mail_delivery': MailDeliveryTable;
  'platform.payment_provider_setting': PaymentProviderSettingTable;
  'platform.business_payment_provider': BusinessPaymentProviderTable;
  'platform.payment_link': PaymentLinkTable;
  'platform.payment_subscription': PaymentSubscriptionTable;
  'platform.payment_provider_event': PaymentProviderEventTable;
  'platform.payment_attention': PaymentAttentionTable;
  'platform.tenant_plan': TenantPlanTable;
  'platform.tenant_bundle': TenantBundleTable;
  'platform.tenant_invoice': TenantInvoiceTable;
  'platform.billing_notice': BillingNoticeTable;
  'platform.tenant_bundle_payment': TenantBundlePaymentTable;
  'platform.tenant_export': TenantExportTable;
  'platform.tenant_offboarding_event': TenantOffboardingEventTable;
  'platform.audit_log': AuditLogTable;
  'platform.idempotency_record': IdempotencyRecordTable;
  'inbound.route': InboundRouteTable;
  'inbound.parked_notification': ParkedNotificationTable;
  'inbound.inbox': InboxTable;
  'inbound.intake_count': IntakeCountTable;
  'inbound.whatsapp_connection': WhatsAppConnectionTable;
  'inbound.whatsapp_template': WhatsAppTemplateTable;
  'inbound.whatsapp_conversation': WhatsAppConversationTable;
  'inbound.whatsapp_consent': WhatsAppConsentTable;
  'inbound.connection_location': ConnectionLocationTable;
  'inbound.message_attempt': MessageAttemptTable;
  'inbound.message_outbox': MessageOutboxTable;
  'inbound.media_link': MediaLinkTable;
  'inbound.connection_health': ConnectionHealthTable;
  'inbound.connection_request': ConnectionRequestTable;
  'inbound.meta_page_connection': MetaPageConnectionTable;
  'inbound.meta_page_request': MetaPageRequestTable;
  'inbound.connection_checklist': ConnectionChecklistTable;
  'inbound.contact_time_window': ContactTimeWindowTable;
  'inbound.contact_time_preference': ContactTimePreferenceTable;
  'inbound.hosted_form': HostedFormTable;
  'inbound.website': InboundWebsiteTable;
  'inbound.whatsapp_tap': WhatsAppTapTable;
  'inbound.whatsapp_site_visit': WhatsAppSiteVisitTable;
  'inbound.lead_source': LeadSourceTable;
  'inbound.form_field_map': FormFieldMapTable;
  'inbound.unmapped_answer': UnmappedAnswerTable;
  'inbound.form_question': FormQuestionTable;
  'inbound.hosted_submission': HostedSubmissionTable;
}
