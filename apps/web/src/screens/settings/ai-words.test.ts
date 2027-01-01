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

  it('Settings never sends a person to Settings, and a refused right is about changing the settings', () => {
    const words = saveRefusalWords(new ApiError({ status: 403, code: 'forbidden' }));
    expect(words).toMatch(/permission to change the AI settings/);
    const setup = new ApiError({
      status: 400,
      code: 'bad_request',
      fieldErrors: [{ field: 'ai', code: 'no_key' }],
    });
    expect(saveRefusalWords(setup)).not.toContain('Settings > AI assistant');
  });
});
