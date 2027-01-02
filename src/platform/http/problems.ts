// RFC 9457 problem details with stable codes (PADR-013). The registry is the one list of codes the API may
// emit: codes are never renamed or reused, new ones are additive, and api/openapi.yaml's Problem.code enum
// must match (a test pins it). Bodies carry no internals, ids from the request or personal data; the
// correlation id travels in the X-Correlation-Id header so a cross-tenant 404 stays byte-identical to an
// unknown-id 404.

export const PROBLEMS = {
  bad_request: { status: 400, title: 'Bad request' },
  idempotency_key_required: { status: 400, title: 'Idempotency-Key header required' },
  credentials_in_query: { status: 400, title: 'Credentials must be sent in the Authorization header' },
  tenant_mismatch: { status: 400, title: 'Tenant header does not match the credential' },
  unauthenticated: { status: 401, title: 'Authentication required' },
  forbidden: { status: 403, title: 'Forbidden' },
  tenant_suspended: { status: 403, title: 'Tenant suspended' },
  csrf_token_invalid: { status: 403, title: 'CSRF token missing or wrong' },
  ip_not_allowed: { status: 403, title: 'Request address is not on the tenant allow-list' },
  second_factor_required: {
    status: 403,
    title: 'A second-factor verification within the last 10 minutes is required',
  },
  // M17-16/17 (05f section 49 point 4): a support view or a founder look never writes, exports or downloads
  operator_read_only: { status: 403, title: 'This session can only read' },
  ip_lockout: { status: 409, title: 'The change would block your own address; confirm it to go ahead' },
  field_owned_by_external_system: { status: 422, title: 'Field owned by an external system' },
  plan_limit_reached: { status: 403, title: 'Plan limit reached' },
  field_not_permitted: { status: 403, title: 'Field not permitted' },
  filter_not_permitted: { status: 403, title: 'Filter not permitted' },
  not_found: { status: 404, title: 'Not found' },
  record_merged: { status: 409, title: 'The record was merged into another' },
  record_erased: { status: 410, title: 'The record was erased' },
  merge_already_proposed: { status: 409, title: 'A merge of this record is already proposed' },
  merge_not_open: { status: 409, title: 'The merge request is no longer open' },
  record_held: { status: 409, title: 'The record is under a retention hold' },
  retention_hold_exists: { status: 409, title: 'The record already has an open retention hold' },
  retention_hold_not_open: { status: 409, title: 'The record has no open retention hold' },
  company_archived: { status: 409, title: 'The Company is archived' },
  inquiry_stage_retired: { status: 409, title: 'The stage is retired' },
  lost_reason_required: { status: 422, title: 'A lost reason is required for a lost stage' },
  lost_reason_not_allowed: { status: 422, title: 'A lost reason is only allowed for a lost stage' },
  referrer_is_self: { status: 422, title: "The Inquiry's own Contact cannot be its referrer" },
  referrer_retired: { status: 409, title: 'The referrer is retired' },
  attendee_contact_mismatch: { status: 422, title: "The attendee is not the Inquiry's Contact" },
  task_subject_mismatch: { status: 422, title: "The Inquiry does not belong to the task's Contact" },
  conversation_subject_mismatch: {
    status: 422,
    title: "The Inquiry does not belong to the conversation's Contact",
  },
  conversation_closed: { status: 409, title: 'The conversation is closed' },
  deal_party_is_primary: { status: 422, title: "The Deal's primary Contact cannot also be a party" },
  deal_closed: { status: 409, title: 'The Deal is closed' },
  subject_type_unknown: { status: 404, title: 'Not found' },
  subject_not_found: { status: 404, title: 'Not found' },
  conversation_already_linked: { status: 409, title: 'The conversation is already linked to a Contact' },
  attendee_already_linked: { status: 409, title: 'The attendee is already linked to another Inquiry' },
  stage_category_immutable: { status: 422, title: 'A stage category cannot be changed' },
  retired_stage_not_initial: { status: 422, title: 'A retired stage cannot be the initial stage' },
  parameter_out_of_bounds: { status: 422, title: 'The value is outside the allowed range' },
  preview_expired: { status: 409, title: 'The preview has expired' },
  preview_stale: { status: 409, title: 'The setting changed after the preview was made' },
  parameter_change_in_progress: { status: 409, title: 'Another change of this setting is still running' },
  inactivity_target_missing: { status: 409, title: 'No active stage is marked as the inactivity target' },
  slot_conflict: { status: 409, title: 'The resource is already booked or held for that time' },
  capacity_full: { status: 409, title: 'The session is full' },
  booking_cancelled: { status: 409, title: 'The booking is cancelled' },
  operator_access_not_open: { status: 409, title: 'The operator access request is already decided or ended' },
  operator_access_conflict: {
    status: 409,
    title: 'The operator is staff of this tenant or already has access that has not ended',
  },
  // M10-05 (PADR-092): the token endpoint's one refusal of a client (RFC 6749 section 5.2 `invalid_client`)
  invalid_client: { status: 401, title: 'Client authentication failed' },
  key_overlap_active: {
    status: 409,
    title: 'The previous key is still valid; end the overlap before registering another key',
  },
  invalid_jwk: { status: 400, title: 'The key is not a usable public key' },
  precondition_failed: { status: 412, title: 'The record changed since you read it' },
  precondition_required: { status: 428, title: 'If-Match header required' },
  request_in_progress: { status: 409, title: 'A request with this Idempotency-Key is still running' },
  cursor_expired: { status: 410, title: 'Cursor expired' },
  idempotency_key_reused: { status: 422, title: 'Idempotency-Key was used with a different request' },
  rate_limited: { status: 429, title: 'Too many requests' },
  internal_error: { status: 500, title: 'Internal error' },
  database_unavailable: { status: 503, title: 'Service not ready' },
  schema_out_of_range: { status: 503, title: 'Service not ready' },
  shutting_down: { status: 503, title: 'Service not ready' },
  /** M11-09 (PADR-021, 031): a write to a tenant in maintenance; carries Retry-After from configuration */
  tenant_maintenance: { status: 503, title: 'Service in maintenance' },
  /** M17-14: "Pay now" or automatic renewal refused; errors[0].code says why (provider_off, already_paid, renewal_on, ...) */
  payment_refused: { status: 409, title: 'The payment could not be started' },
  /** M15-DEL1 (PADR-107): a delete of a setting still used; `usage` lists the counts per kind */
  in_use: { status: 409, title: 'The item is still in use' },
  /** M15-DEL1: the replacement of a "move and delete" is the item itself, retired, or of another kind */
  target_invalid: { status: 422, title: 'The replacement cannot take the place of this item' },
  /** M15-DEL1: a business keeps at least one Location */
  last_location: { status: 409, title: 'The last Location cannot be deleted' },
  /** M15-DEL1: a built-in item (a system role, a notification type's automation) is never deleted */
  built_in: { status: 409, title: 'A built-in item cannot be deleted' },
  /** M15-DEL1: more records to move than one request moves; `usage` lists the counts */
  too_many_to_move: { status: 409, title: 'Too many records to move at once' },
} as const;

export type ProblemCode = keyof typeof PROBLEMS;

/** One kind of use of an item that is being deleted (M15-DEL1, PADR-107): counts only, never a name or a value. */
export interface UsageCount {
  /** what uses it, a snake_case code (`contacts`, `future_bookings`, `published_automations`, ...) */
  kind: string;
  count: number;
  /** `move`: "move and delete" moves them; `remove`: they go with the item; `block`: change them first */
  action: 'move' | 'remove' | 'block';
}

type ProblemExtra = Pick<ProblemBody, 'detail' | 'errors' | 'merged_into' | 'error' | 'usage'>;

export interface ProblemBody {
  type: 'about:blank';
  title: string;
  status: number;
  code: ProblemCode;
  detail?: string;
  errors?: { field: string; code: string }[];
  /** record_merged only: the surviving record's id */
  merged_into?: string;
  /** the token endpoint only: the RFC 6749 section 5.2 error code, so a standard OAuth client can read the refusal */
  error?: string;
  /** in_use and too_many_to_move only (M15-DEL1): what still uses the item, per kind */
  usage?: UsageCount[];
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export function problemBody(code: ProblemCode, extra?: ProblemExtra): ProblemBody {
  const { status, title } = PROBLEMS[code];
  return { type: 'about:blank', title, status, code, ...extra };
}

/** Thrown inside a handler or the pipeline; the one error handler turns it into a response. */
export class ProblemError extends Error {
  readonly code: ProblemCode;
  readonly extra: ProblemExtra | undefined;
  /** seconds for the Retry-After header (429, 409 request_in_progress and 503 tenant_maintenance) */
  readonly retryAfterSeconds: number | undefined;
  constructor(code: ProblemCode, extra?: ProblemExtra, retryAfterSeconds?: number) {
    super(code);
    this.code = code;
    this.extra = extra;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
