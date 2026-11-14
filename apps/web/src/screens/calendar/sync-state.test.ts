import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { syncHelp, syncKind, syncLabel } from './sync-state';

i18n.loadAndActivate({ locale: 'en', messages: {} });

describe('the sync badge', () => {
  it('shows nothing for in_sync, for no external link (null) and for a state it does not know', () => {
    expect(syncKind('in_sync')).toBeNull();
    expect(syncKind(null)).toBeNull();
    expect(syncKind(undefined)).toBeNull();
    expect(syncKind('something_new' as never)).toBeNull();
  });

  it('names the three states that need a word', () => {
    expect(syncKind('waiting_for_unite')).toBe('waiting_for_unite');
    expect(syncLabel('waiting_for_unite')).toBe('Saved, waiting for Unite');
    expect(syncLabel('needs_attention')).toBe('Needs attention');
    expect(syncLabel('missing_in_external')).toBe('Missing in Unite');
  });

  it('every state has help in plain words, and the record word is the tenant’s', () => {
    for (const kind of ['waiting_for_unite', 'needs_attention', 'missing_in_external'] as const) {
      expect(syncHelp(kind, 'visit').length).toBeGreaterThan(20);
    }
    expect(syncHelp('needs_attention', 'visit')).toContain('this visit');
    expect(syncHelp('missing_in_external', 'visit')).toContain('this visit');
  });
});
