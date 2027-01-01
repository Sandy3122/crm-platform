import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { insertAt, windowChipText } from './composer-text';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

describe('the inbox composer helpers', () => {
  it('the window chip shows whole hours, then whole minutes, then under a minute, then Window closed', () => {
    expect(windowChipText(true, 22 * 60 + 59)).toBe('22h');
    expect(windowChipText(true, 60)).toBe('1h');
    expect(windowChipText(true, 59.9)).toBe('59m');
    expect(windowChipText(true, 45)).toBe('45m');
    expect(windowChipText(true, 0.5)).toBe('<1m');
    expect(windowChipText(true, 0)).toBe('<1m');
    expect(windowChipText(false, 300)).toBe('Window closed');
  });

  it('an emoji goes in at the caret or in place of the selection, and the caret lands after it', () => {
    expect(insertAt('Hello there', 5, 5, '👋')).toEqual({ value: 'Hello👋 there', caret: 7 });
    expect(insertAt('Hello there', 6, 11, '🙂')).toEqual({ value: 'Hello 🙂', caret: 8 });
    expect(insertAt('', 0, 0, '👍')).toEqual({ value: '👍', caret: 2 });
    // a stale position past the end (the text was shortened) goes to the end
    expect(insertAt('Hi', 9, 9, '🎉')).toEqual({ value: 'Hi🎉', caret: 4 });
  });
});
