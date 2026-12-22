// API errors (PADR-013): every refusal is RFC 9457 problem details with a stable code. The client keeps the
// code, the status, the field errors (field name and code only, never values) and the correlation id a person
// can quote. Unknown codes are kept as they are: clients must accept codes added later.

import { i18n } from '@lingui/core';
import type { ProblemDetails } from '../components/patterns/form-pattern';

export interface FieldProblem {
  field: string;
  code: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly fieldErrors: FieldProblem[];
  readonly correlationId: string | null;
  /** seconds, from Retry-After (429 and 409 request_in_progress) */
  readonly retryAfter: number | null;
  /** 409 record_merged: the id of the record it was merged into, when the server says (never a free-form address) */
  readonly mergedInto: string | null;

  constructor(init: {
    status: number;
    code: string;
    title?: string;
    fieldErrors?: FieldProblem[];
    correlationId?: string | null;
    retryAfter?: number | null;
    mergedInto?: string | null;
  }) {
    super(init.code);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.title = init.title ?? '';
    this.fieldErrors = init.fieldErrors ?? [];
    this.correlationId = init.correlationId ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.mergedInto = init.mergedInto ?? null;
  }

  /** 412: someone else saved the record first (If-Match was stale). */
  get isStale(): boolean {
    return this.status === 412;
  }

  /** For useFormErrors().applyProblem: field codes become messages a person can act on. */
  toProblemDetails(): ProblemDetails {
    const errors: Record<string, string[]> = {};
    for (const f of this.fieldErrors) errors[f.field] = [...(errors[f.field] ?? []), fieldMessage(f.code)];
    return { status: this.status, title: problemMessage(this), errors };
  }
}

/** 403 `ip_not_allowed` (M9-08): the workspace limits access to listed addresses and this one is not on the list. */
export const isIpBlocked = (e: { status: number; code?: string | null }): boolean =>
  e.status === 403 && e.code === 'ip_not_allowed';

/**
 * A 403 that is about a permission. Screens word "you do not have permission" only when this is true: an address
 * refusal is also a 403, but sending the person to their role would be the wrong advice (the default words of
 * `problemMessage` say what to do).
 */
export const isForbidden = (e: { status: number; code?: string | null }): boolean =>
  e.status === 403 && e.code !== 'ip_not_allowed' && e.code !== 'second_factor_required';

/** 403 `second_factor_required`: the sign-in policy holds the session, or a step-up write needs a fresh second factor. */
export const isSecondFactorRequired = (e: { status: number; code?: string | null }): boolean =>
  e.status === 403 && e.code === 'second_factor_required';

type ProblemBody = { code?: unknown; title?: unknown; errors?: unknown; merged_into?: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Builds an ApiError from a refused response. Pass the body when it was already parsed (openapi-fetch reads
 * it); otherwise it is read from a clone, so the caller can still read the response.
 */
export async function apiErrorFrom(res: Response, parsed?: unknown): Promise<ApiError> {
  let body: ProblemBody = {};
  if (parsed && typeof parsed === 'object') body = parsed as ProblemBody;
  else if (!res.bodyUsed) {
    try {
      body = (await res.clone().json()) as ProblemBody;
    } catch {
      // not problem+json (a proxy page, an empty body): keep the status only
    }
  }
  const retry = Number(res.headers.get('retry-after'));
  return new ApiError({
    status: res.status,
    code: typeof body.code === 'string' ? body.code : `http_${res.status}`,
    title: typeof body.title === 'string' ? body.title : '',
    fieldErrors: Array.isArray(body.errors)
      ? body.errors.filter(
          (e): e is FieldProblem => typeof e?.field === 'string' && typeof e?.code === 'string',
        )
      : [],
    correlationId: res.headers.get('x-correlation-id'),
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
    // only an id counts: a link built from it can only ever point at a record screen
    mergedInto: typeof body.merged_into === 'string' && UUID.test(body.merged_into) ? body.merged_into : null,
  });
}

const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

/**
 * Words for one field's error code: the schema validator's keywords (`required`, `minLength`, `maxLength`,
 * `pattern`, `format`, `enum`, `type`, `maxItems`) and the domain codes the modules send (`invalid`, `unknown`,
 * `too_many`, `invalid_phone`, `invalid_email`). A code added later falls back to one safe sentence, never the code.
 */
export function fieldMessage(code: string): string {
  switch (code) {
    case 'required':
      return t('api.field.required', 'This field is required.');
    case 'format':
    case 'pattern':
      return t('api.field.format', 'Check the format of this field.');
    case 'minLength':
      return t('api.field.minLength', 'Enter at least one character.');
    case 'maxLength':
    case 'too_long':
      return t('api.field.maxLength', 'This is too long. Use a shorter value.');
    case 'enum':
      return t('api.field.enum', 'Pick one of the choices offered.');
    case 'maxItems':
    case 'too_many':
      return t('api.field.tooMany', 'There are too many entries. Remove some and try again.');
    case 'unknown':
      return t('api.field.unknown', 'This choice is not available. Pick another.');
    case 'invalid_phone':
      return t(
        'api.field.invalidPhone',
        'Enter a valid phone number. Add the country code if it is not a local number.',
      );
    case 'invalid_email':
      return t('api.field.invalidEmail', 'Enter a valid e-mail address.');
    // an action the record's current state does not allow (the screen reads the record again at once)
    case 'invalid_transition':
      return t(
        'api.field.invalidTransition',
        'This cannot be done in its current state. The page now shows the latest state.',
      );
    case 'already_open':
      return t('api.field.alreadyOpen', 'It is already open. The page now shows the latest state.');
    // custom fields (UI1-12) and staff access (UI1-13)
    case 'too_many_fields':
      return t(
        'api.field.tooManyFields',
        'This record type already has the most custom fields it can have (100). Archive one you no longer use.',
      );
    case 'invalid_definition':
      return t(
        'api.field.invalidDefinition',
        'This code is already used, also by an archived field, or the choices are not valid. Use another code.',
      );
    case 'immutable_field':
      return t('api.field.immutable', 'This cannot be changed after the field is created.');
    case 'field_archived':
      return t('api.field.archived', 'This field is archived and cannot be changed.');
    case 'archive_alone':
      return t('api.field.archiveAlone', 'Archive the field on its own, without other changes.');
    case 'last_admin':
      return t(
        'api.field.lastAdmin',
        'This would leave nobody able to manage staff and roles. Give another person both permissions first.',
      );
    case 'member_removed':
      return t(
        'api.field.memberRemoved',
        'Roles cannot be changed for a deactivated person. Reactivate them first.',
      );
    // bulk actions (UI1-10)
    case 'too_many_ids':
      return t('api.field.tooManyIds', 'Select at most 200 at a time.');
    case 'duplicate_ids':
      return t(
        'api.field.duplicateIds',
        'The same record is selected twice. Clear the selection and try again.',
      );
    // bookings (M2-11): moving a booking, and people on a booking. No record word (this file cannot reach the tenant's words).
    case 'slot_not_available':
      return t('api.field.slotNotAvailable', 'That time is not free any more. Pick another time.');
    case 'overbooked_cannot_move':
      return t(
        'api.field.overbookedCannotMove',
        'This is over capacity, so it cannot be moved. Cancel it and book again.',
      );
    case 'not_allowed_now':
      return t('api.field.notAllowedNow', 'This cannot be done in its current state. Reload and check.');
    case 'last_attendee':
      return t('api.field.lastAttendee', 'The last person cannot be taken out. Cancel it instead.');
    case 'duplicate':
      return t('api.field.duplicate', 'The same person is listed twice. Remove one.');
    case 'invalid':
    case 'type':
      return t('api.field.invalidValue', 'This value is not valid. Check it and try again.');
    default:
      return t('api.field.invalid', 'Check this field.');
  }
}

/** The one set of words for a suspended workspace: the bar, a refused change and the session check use it (M11-16). */
export const suspendedWords = (): string =>
  t(
    'api.problem.suspended',
    'This workspace is suspended. You can read and export your data; changes are turned off. Ask your platform operator to reactivate it.',
  );

/** The one set of words for maintenance: the bar and a refused change (503 tenant_maintenance) use it (M11-16). */
export const maintenanceWords = (): string =>
  t('api.problem.maintenance', 'Maintenance in progress. You can read; changes are paused until it ends.');

/** The one sentence for 412 (someone else saved first), everywhere it is shown: forms, the Archive message, form-pattern. */
export const CONFLICT = (): string =>
  t(
    'api.problem.preconditionFailed',
    'Someone else saved this record first. Reload to see the latest version. What you typed stays, so check it and save again.',
  );

/** A message for the whole request; the server's title is English-only, so known codes are translated here. */
export function problemMessage(e: ApiError): string {
  switch (e.code) {
    case 'rate_limited':
      return e.retryAfter
        ? t('api.problem.rateLimitedFor', 'Too many requests. Try again in {seconds} seconds.', {
            seconds: e.retryAfter,
          })
        : t('api.problem.rateLimited', 'Too many requests. Try again in a moment.');
    case 'forbidden':
      return t('api.problem.forbidden', 'You do not have permission to do this.');
    case 'ip_not_allowed':
      return t(
        'api.problem.ipNotAllowed',
        'Your address is not on this workspace’s allowed list. Sign in from an allowed address or ask an administrator.',
      );
    case 'second_factor_required':
      return t(
        'api.problem.secondFactorRequired',
        'Your workspace asks for a second factor before you can go on. Confirm it’s you, then try again.',
      );
    case 'tenant_suspended':
      return suspendedWords();
    case 'tenant_maintenance':
      return maintenanceWords();
    case 'not_found':
      return t('api.problem.notFound', 'This record does not exist or you cannot see it.');
    case 'csrf_token_invalid':
      return t('api.problem.csrf', 'Your session needs refreshing. Reload the page and try again.');
    // Writes. No record word here (a tenant can rename them and this file cannot reach the tenant's words), so
    // the sentences say "this record" and "it".
    case 'precondition_failed':
      return CONFLICT();
    case 'precondition_required':
      return t(
        'api.problem.preconditionRequired',
        'The change could not be checked against the saved version. Reload the record and try again.',
      );
    case 'idempotency_key_reused':
      return t(
        'api.problem.keyReused',
        'This form was already sent with different values. Close it, open it again and try again.',
      );
    case 'record_merged':
      return t(
        'api.problem.recordMerged',
        'This record was merged into another one and can no longer be changed.',
      );
    case 'record_erased':
      return t('api.problem.recordErased', 'This record was erased and can no longer be changed.');
    case 'company_archived':
      return t(
        'api.problem.companyArchived',
        'This record is archived and accepts no new links. Restore it first, then try again.',
      );
    case 'deal_closed':
      return t('api.problem.dealClosed', 'This record is closed. Reopen it to change it.');
    case 'lost_reason_required':
      return t('api.problem.lostReasonRequired', 'Pick a reason for losing it.');
    case 'lost_reason_not_allowed':
      return t(
        'api.problem.lostReasonNotAllowed',
        'A reason applies only to a lost stage. Remove the reason.',
      );
    case 'inquiry_stage_retired':
      return t('api.problem.stageRetired', 'This stage is retired. Pick another stage.');
    case 'task_subject_mismatch':
      return t(
        'api.problem.subjectMismatch',
        'The records chosen do not belong together. Close this form and start again from the record’s own page.',
      );
    // bookings (M2-11). Codes that need a record word are worded by the screen (calendar/refusal.ts).
    case 'slot_conflict':
      return t('api.problem.slotConflict', 'That slot is taken. Pick another time.');
    case 'capacity_full':
      return t('api.problem.capacityFull', 'This session is full. Pick another time.');
    case 'slot_not_available':
    case 'overbooked_cannot_move':
      return fieldMessage(e.code);
    case 'attendee_contact_mismatch':
      return t(
        'api.problem.attendeeContactMismatch',
        'This is a different person from the one listed. Check who it is and try again.',
      );
    case 'attendee_already_linked':
      return t('api.problem.attendeeAlreadyLinked', 'This person is already on the list.');
    case 'field_owned_by_external_system':
      return t(
        'api.problem.externalSystem',
        'This Location’s bookings are kept in another system, so they cannot be changed here. Change them there.',
      );
    case 'request_in_progress':
      return t(
        'api.problem.inProgress',
        'The same request is still running. Wait a moment and check the result.',
      );
    default:
      if (e.status >= 500)
        return t('api.problem.server', 'Something went wrong on our side. Try again in a moment.');
      return t('form.genericError', 'Something went wrong. Try again.');
  }
}
