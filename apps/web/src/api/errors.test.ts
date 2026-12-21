// M1-18c1: every refusal a form can meet is shown in words that say what happened and how to fix it, and an
// unknown code (the API may add codes later) falls back to a safe generic message, never the raw code.
// Plain node: relative imports only.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError, apiErrorFrom, fieldMessage, isForbidden, isIpBlocked, problemMessage } from './errors';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const problem = (status: number, code: string, extra: { retryAfter?: number } = {}) =>
  new ApiError({ status, code, ...extra });

describe('problemMessage: the codes the forms can meet', () => {
  const CODES: [number, string][] = [
    [409, 'deal_closed'],
    [422, 'lost_reason_required'],
    [422, 'lost_reason_not_allowed'],
    [409, 'inquiry_stage_retired'],
    [409, 'company_archived'],
    [409, 'record_merged'],
    [422, 'idempotency_key_reused'],
    [428, 'precondition_required'],
    [412, 'precondition_failed'],
    [422, 'task_subject_mismatch'],
  ];

  it('each known code has its own words, not the generic fallback', () => {
    const generic = problemMessage(problem(400, 'some_unknown_code'));
    const seen = new Set<string>();
    for (const [status, code] of CODES) {
      const text = problemMessage(problem(status, code));
      expect(text, code).not.toBe(generic);
      expect(text, code).not.toContain(code);
      expect(text.length, code).toBeGreaterThan(15);
      seen.add(text);
    }
    expect(seen.size).toBe(CODES.length); // no two codes share one sentence
  });

  it('412 is one plain sentence: someone else saved first, reload, and what was typed is kept', () => {
    const text = problemMessage(problem(412, 'precondition_failed'));
    expect(text).toMatch(/^Someone else saved this record first\./);
    expect(text).toMatch(/reload/i);
    expect(text).toMatch(/typed stays|typed is still here/i);
  });

  it('428 says the change could not be checked against the saved version', () => {
    expect(problemMessage(problem(428, 'precondition_required'))).toMatch(/version|reload/i);
  });

  it('company_archived says what to do (restore it)', () => {
    expect(problemMessage(problem(409, 'company_archived'))).toMatch(/archived/i);
    expect(problemMessage(problem(409, 'company_archived'))).toMatch(/restore/i);
  });

  it('record_merged says the record was merged and offers no instruction that needs a link it may not have', () => {
    expect(problemMessage(problem(409, 'record_merged'))).toMatch(/merged/i);
  });

  it('idempotency_key_reused asks the person to send the form again', () => {
    expect(problemMessage(problem(422, 'idempotency_key_reused'))).toMatch(/again|try/i);
  });

  it('keeps the earlier codes working (rate limit with seconds)', () => {
    expect(problemMessage(problem(429, 'rate_limited', { retryAfter: 12 }))).toContain('12');
  });

  it('an unknown 4xx code gets a generic message that never shows the code', () => {
    const text = problemMessage(problem(418, 'teapot_overflow'));
    expect(text).not.toContain('teapot');
    expect(text.length).toBeGreaterThan(10);
  });

  it('an unknown 5xx code says the problem is on our side', () => {
    expect(problemMessage(problem(503, 'shutting_down_soon'))).toMatch(/our side|moment/i);
  });
});

describe('fieldMessage: codes the server sends for a field', () => {
  // codes from the schema validator (keyword names) and from the domain rules (grep of src/modules, 2026-11-12)
  const CODES = [
    'format',
    'required',
    'invalid',
    'unknown',
    'minLength',
    'maxLength',
    'pattern',
    'enum',
    'type',
    'maxItems',
    'too_many',
    'invalid_phone',
    'invalid_email',
  ];

  it('every known code has words, none of them the code itself', () => {
    for (const code of CODES) {
      const text = fieldMessage(code);
      expect(text, code).not.toBe(code);
      expect(text.length, code).toBeGreaterThan(8);
    }
  });

  it('the phone and e-mail codes name what to fix', () => {
    expect(fieldMessage('invalid_phone')).toMatch(/phone/i);
    expect(fieldMessage('invalid_email')).toMatch(/e-?mail/i);
  });

  it('a length error says it is a length problem', () => {
    expect(fieldMessage('maxLength')).toMatch(/long|characters|shorter/i);
    expect(fieldMessage('minLength')).toMatch(/enter|short|least/i);
  });

  it('an unknown code falls back to a safe message that says to check the field', () => {
    const text = fieldMessage('a_code_added_next_year');
    expect(text).toMatch(/check/i);
    expect(text).not.toContain('a_code_added_next_year');
  });

  it('the generic fallback is the same for every unknown code', () => {
    expect(fieldMessage('zzz_one')).toBe(fieldMessage('zzz_two'));
  });
});

describe('toProblemDetails: field errors become messages under the field', () => {
  it('keeps the field name and turns the code into words', () => {
    const e = new ApiError({
      status: 400,
      code: 'bad_request',
      fieldErrors: [{ field: 'name', code: 'required' }],
    });
    const details = e.toProblemDetails();
    expect(details.errors?.name?.[0]).toMatch(/required/i);
  });
});

describe('apiErrorFrom: where a merged record went', () => {
  const SURVIVOR = '01900000-0000-7000-8000-c00000000002';
  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 409,
      headers: { 'content-type': 'application/problem+json' },
    });

  it('keeps merged_into when the server names the surviving record', async () => {
    const e = await apiErrorFrom(reply({ code: 'record_merged', status: 409, merged_into: SURVIVOR }));
    expect(e.mergedInto).toBe(SURVIVOR);
  });

  it('ignores a merged_into that is not an id, so the screen never builds an odd link', async () => {
    const e = await apiErrorFrom(reply({ code: 'record_merged', status: 409, merged_into: '../../x' }));
    expect(e.mergedInto).toBeNull();
  });

  it('is null when the server says nothing', async () => {
    const e = await apiErrorFrom(reply({ code: 'record_merged', status: 409 }));
    expect(e.mergedInto).toBeNull();
  });
});

describe('fieldMessage: the wrong-state and length codes of the actions (M1-18c2)', () => {
  const generic = fieldMessage('some_unknown_code');
  it('each has its own words', () => {
    for (const code of ['invalid_transition', 'already_open', 'too_long']) {
      expect(fieldMessage(code)).not.toBe(generic);
      expect(fieldMessage(code)).not.toContain(code);
    }
  });
  it('a wrong-state refusal tells the person to look at the current state', () => {
    expect(fieldMessage('invalid_transition')).toMatch(/state|already/i);
    expect(fieldMessage('already_open')).toMatch(/open/i);
  });
});

describe('bookings: the codes a move meets (M2-11)', () => {
  const generic = problemMessage(problem(400, 'some_unknown_code'));
  const fieldGeneric = fieldMessage('some_unknown_code');

  it('each field code inside a 400 has its own plain words, none shared and none the code', () => {
    const codes = [
      'slot_not_available',
      'overbooked_cannot_move',
      'not_allowed_now',
      'last_attendee',
      'duplicate',
    ];
    const seen = new Set<string>();
    for (const code of codes) {
      const text = fieldMessage(code);
      expect(text, code).not.toBe(fieldGeneric);
      expect(text, code).not.toContain(code);
      seen.add(text);
    }
    expect(seen.size).toBe(codes.length);
  });

  it('says what to do', () => {
    expect(fieldMessage('slot_not_available')).toMatch(/not free.*pick another time/i);
    expect(fieldMessage('overbooked_cannot_move')).toMatch(/cannot be moved.*cancel it and book again/i);
    expect(fieldMessage('last_attendee')).toMatch(/last person cannot be taken out/i);
    expect(fieldMessage('duplicate')).toMatch(/twice/i);
    expect(fieldMessage('not_allowed_now')).toMatch(/current state/i);
  });

  it('a 400 bad_request carries them to the message under the field', () => {
    const e = new ApiError({
      status: 400,
      code: 'bad_request',
      fieldErrors: [{ field: 'starts_at', code: 'slot_not_available' }],
    });
    expect(e.toProblemDetails().errors?.starts_at?.[0]).toBe(fieldMessage('slot_not_available'));
  });

  it('each top-level code has its own words, none shared, none the code, no record word', () => {
    const cases: [number, string][] = [
      [409, 'slot_conflict'],
      [409, 'capacity_full'],
      [409, 'attendee_contact_mismatch'],
      [409, 'attendee_already_linked'],
      [422, 'field_owned_by_external_system'],
    ];
    const seen = new Set<string>();
    for (const [status, code] of cases) {
      const text = problemMessage(problem(status, code));
      expect(text, code).not.toBe(generic);
      expect(text, code).not.toContain(code);
      // the Location code is the one that names the records (as the screen words it); no vendor name anywhere
      if (code !== 'field_owned_by_external_system')
        expect(text, code).not.toMatch(/\b(booking|appointment|contact|patient)s?\b/i);
      expect(text, code).not.toMatch(/unite/i);
      seen.add(text);
    }
    expect(seen.size).toBe(cases.length);
    expect(problemMessage(problem(409, 'slot_conflict'))).toBe('That slot is taken. Pick another time.');
    expect(problemMessage(problem(422, 'field_owned_by_external_system'))).toMatch(
      /another system.*change them there/i,
    );
  });

  it('a field code that arrives as a top-level code gets the same words', () => {
    expect(problemMessage(problem(400, 'slot_not_available'))).toBe(fieldMessage('slot_not_available'));
    expect(problemMessage(problem(400, 'overbooked_cannot_move'))).toBe(
      fieldMessage('overbooked_cannot_move'),
    );
  });

  it('an address refusal is a 403 that is never worded as a missing permission', () => {
    const ip = problem(403, 'ip_not_allowed');
    expect(isIpBlocked(ip)).toBe(true);
    expect(isForbidden(ip)).toBe(false);
    expect(isForbidden(problem(403, 'forbidden'))).toBe(true);
    // the sign-in policy hold is not a missing permission, and has words of its own
    expect(isForbidden(problem(403, 'second_factor_required'))).toBe(false);
    expect(problemMessage(problem(403, 'second_factor_required'))).toMatch(/second factor/);
    expect(isIpBlocked(problem(403, 'forbidden'))).toBe(false);
    // the words screens fall back to name the address, not the role
    expect(problemMessage(ip)).toMatch(/address is not on this workspace/i);
  });
});
