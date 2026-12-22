// M11-16 part C: the signup rules. Plain node, no browser. Synthetic values only.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import {
  checkDetails,
  clean,
  countryOptions,
  digitsOnly,
  readStartFailure,
  readVerifyFailure,
  serverCodes,
  waitFor,
  waitWords,
} from './signup-rules';

const OFFERED = ['AE', 'IN', 'GB'];
const full = { clinic: 'Test Dental', email: 'owner@example.test', country: 'AE' };

describe('signup details', () => {
  it('complete details have no problems', () => {
    expect(checkDetails(full, OFFERED)).toEqual({});
  });
  it('names what is missing, and an address with no @ as invalid', () => {
    expect(checkDetails({ clinic: '  ', email: '', country: '' }, OFFERED)).toEqual({
      clinic: 'required',
      email: 'required',
      country: 'required',
    });
    expect(checkDetails({ ...full, email: 'owner.example.test' }, OFFERED).email).toBe('invalid');
  });
  it('a country the server did not offer does not count as chosen', () => {
    expect(checkDetails({ ...full, country: 'FR' }, OFFERED).country).toBe('required');
    expect(checkDetails(full, []).country).toBe('required');
  });
  it('sends the details trimmed and nothing else changed', () => {
    expect(clean({ clinic: ' Test Dental ', email: ' owner@example.test ', country: 'AE' })).toEqual({
      clinic_name: 'Test Dental',
      email: 'owner@example.test',
      country: 'AE',
    });
  });
});

describe('the code step', () => {
  it('keeps only the digits, at most six, so a pasted "123 456" works', () => {
    expect(digitsOnly('123 456')).toBe('123456');
    expect(digitsOnly('12a3456789')).toBe('123456');
    expect(digitsOnly('')).toBe('');
  });
  const problem = (
    status: number,
    code: string,
    extra: Partial<ConstructorParameters<typeof ApiError>[0]> = {},
  ) => new ApiError({ status, code, ...extra });
  it('reads each refusal of "send a code"', () => {
    expect(
      readStartFailure(
        problem(400, 'validation', { fieldErrors: [{ field: 'country', code: 'not_offered' }] }),
      ),
    ).toEqual({
      kind: 'not_offered',
      others: [],
    });
    // the other field errors that come with a refused country are kept, and shown on their fields
    const both = readStartFailure(
      problem(400, 'validation', {
        fieldErrors: [
          { field: 'country', code: 'not_offered' },
          { field: 'email', code: 'format' },
        ],
      }),
    );
    expect(both).toEqual({ kind: 'not_offered', others: [{ field: 'email', code: 'format' }] });
    expect(serverCodes(both).codes).toEqual({ country: 'not_offered', email: 'format' });
    expect(
      readStartFailure(problem(400, 'validation', { fieldErrors: [{ field: 'email', code: 'format' }] }))
        .kind,
    ).toBe('fields');
    expect(readStartFailure(problem(429, 'rate_limited', { retryAfter: 600 }))).toEqual({
      kind: 'rate_limited',
      retryAfterS: 600,
    });
    expect(readStartFailure(new TypeError('network')).kind).toBe('offline');
    expect(readStartFailure(problem(500, 'internal')).kind).toBe('other');
  });
  it('reads every bad code as one refusal, and a rate limit with its wait', () => {
    expect(readVerifyFailure(problem(401, 'unauthenticated'))).toEqual({ kind: 'refused' });
    expect(readVerifyFailure(problem(429, 'rate_limited'))).toEqual({
      kind: 'rate_limited',
      retryAfterS: null,
    });
    expect(
      readVerifyFailure(
        problem(400, 'validation', { fieldErrors: [{ field: 'country', code: 'not_offered' }] }),
      ),
    ).toEqual({ kind: 'not_offered' });
    expect(readVerifyFailure(new TypeError('network')).kind).toBe('offline');
  });
});

describe('when to try again', () => {
  it('counts seconds under a minute and whole minutes from then on, rounding up', () => {
    expect(waitFor(30)).toEqual({ value: 30, unit: 'second' });
    expect(waitFor(59.2)).toEqual({ value: 60, unit: 'second' });
    expect(waitFor(60)).toEqual({ value: 1, unit: 'minute' });
    expect(waitFor(601)).toEqual({ value: 11, unit: 'minute' });
    expect(waitFor(14 * 3600 + 5)).toEqual({ value: 15, unit: 'hour' }); // the daily limit lasts until the next UTC day
  });
  it('says nothing when the server gave no usable wait', () => {
    expect(waitFor(null)).toBeNull();
    expect(waitFor(0)).toBeNull();
    expect(waitFor(Number.NaN)).toBeNull();
    expect(waitWords(null, 'en')).toBeNull();
  });
  it('words it in the language asked for', () => {
    expect(waitWords(120, 'en')).toBe('2 minutes');
  });
});

describe('country names', () => {
  it('names and sorts only the codes the server sent; a bad or repeated code is dropped', () => {
    const options = countryOptions(['in', 'AE', 'AE', 'XYZ', '', 'GB'], 'en');
    expect(options.map((o) => o.id)).toEqual(['IN', 'AE', 'GB']); // India, United Arab Emirates, United Kingdom
    expect(options.find((o) => o.id === 'AE')?.label).toBe('United Arab Emirates');
  });
  it('names them in the reader’s language', () => {
    expect(countryOptions(['IN'], 'ar')[0]?.label).not.toBe('India');
  });
});
