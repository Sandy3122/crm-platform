// A save that needs the right to read message bodies says so in plain words, on the 403 the server answers (PADR-110 audit).
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/errors';
import { saveRefusalWords } from './ai-words';

i18n.loadAndActivate({ locale: 'en', messages: {} });

describe('saving AI settings', () => {
  it('a 403 for message bodies says who can turn it on, not "forbidden"', () => {
    const e = new ApiError({
      status: 403,
      code: 'forbidden',
      fieldErrors: [{ field: 'permission', code: 'message_bodies_required' }],
    });
    const words = saveRefusalWords(e);
    expect(words).toMatch(/can read customer messages/);
    expect(words).not.toContain('message_bodies_required');
  });
});
