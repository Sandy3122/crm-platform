// M1-18c1: every refusal a form can meet is shown in words that say what happened and how to fix it, and an
// unknown code (the API may add codes later) falls back to a safe generic message, never the raw code.
// Plain node: relative imports only.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError, apiErrorFrom, fieldMessage, problemMessage } from './errors';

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
