// The words of an AI refusal (M15-IX group C): a gateway code is said in plain words, a missing setup sends the person to an admin,
// a server that is on an older schema is "not available yet", and a raw code is never shown.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/errors';
import { aiCode, aiNeedsSetup, aiRefusalWords } from './ai-words';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const refused = (code: string) =>
  new ApiError({ status: 400, code: 'bad_request', fieldErrors: [{ field: 'ai', code }] });

describe('AI refusals in words', () => {
  it('reads the gateway code from the field "ai" only', () => {
    expect(aiCode(refused('no_key'))).toBe('no_key');
    expect(
      aiCode(
        new ApiError({
          status: 400,
          code: 'bad_request',
          fieldErrors: [{ field: 'text', code: 'required' }],
        }),
      ),
    ).toBeNull();
    expect(aiCode(new Error('x'))).toBeNull();
  });

  it('a missing key or a switched-off job says what to do and where', () => {
    for (const code of ['no_key', 'job_off', 'business_off', 'platform_off', 'no_job_config']) {
      expect(aiNeedsSetup(refused(code))).toBe(true);
      const words = aiRefusalWords(refused(code));
      expect(words).toContain('Settings > AI assistant');
      expect(words).not.toContain(code);
    }
  });

  it('a vendor failure is not a setup problem and shows no code', () => {
    for (const code of ['timeout', 'vendor_error', 'rate_limited', 'blocked', 'something_new']) {
      expect(aiNeedsSetup(refused(code))).toBe(false);
      expect(aiRefusalWords(refused(code))).not.toContain(code);
    }
  });

  it('503 is "not available yet" and 403 says the person cannot use it here', () => {
    expect(aiRefusalWords(new ApiError({ status: 503, code: 'schema_out_of_range' }))).toMatch(
      /not available yet/,
    );
    expect(aiRefusalWords(new ApiError({ status: 403, code: 'forbidden' }))).toMatch(/cannot use AI help/);
  });
});
