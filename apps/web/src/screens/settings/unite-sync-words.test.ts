import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { notHealthyWords } from './unite-sync-words';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

describe('Sync now refused as not healthy', () => {
  it('says to resume a paused connection', () => {
    expect(notHealthyWords(false)).toBe('Resume the connection first.');
  });
  it('says to replace the credentials first when the sign-in was refused', () => {
    expect(notHealthyWords(true)).toBe('Replace the credentials, then resume the connection.');
  });
});
