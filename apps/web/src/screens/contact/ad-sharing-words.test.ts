// The words of the sharing panel: the record word is the business's own, and no code is ever shown (M16-11a part 2).
import { describe, expect, it } from 'vitest';
import { type AdSharing, SOURCES } from './ad-sharing-rules';
import * as words from './ad-sharing-words';

const data = (state: AdSharing['state'], reason: AdSharing['reason']): AdSharing => ({
  contact_id: '00000000-0000-4000-8000-0000000000ff',
  state,
  reason,
  history: [],
});

describe('the answer in words', () => {
  it("says each reason, with the date and source for the person's own choice", () => {
    const since = { when: '3 Dec 2026', how: words.howWords('website_form') };
    expect(words.whyWords(data('no', 'own_choice'), since)).toBe('No since 3 Dec 2026, in a website form.');
    expect(words.whyWords(data('yes', 'own_choice'), since)).toBe('Yes since 3 Dec 2026, in a website form.');
    expect(words.whyWords(data('none', null), null)).toMatch(/may be shared/);
    expect(words.whyWords(data('no', 'marketing_opt_out'), null)).toMatch(/opted out of marketing messages/);
    expect(words.whyWords(data('no', 'held'), null)).toMatch(/hold/);
  });
  it('tells every source in plain words, never as its code', () => {
    for (const s of [...SOURCES, 'other'] as const) {
      const how = words.howWords(s);
      expect(how).not.toMatch(/_/);
      expect(how.length).toBeGreaterThan(3);
    }
  });
  it("says what a button does in one sentence, using the business's word for the person", () => {
    expect(words.noSentence()).toMatch(/this contact/i);
    expect(words.noSentence()).toMatch(/until staff record a yes/);
    expect(words.yesSentence(false)).toMatch(/does not undo an opt-out from marketing messages/);
    expect(words.yesSentence(true)).toMatch(/Confirms the yes that is waiting/);
  });
  it('names the waiting yes with its source and date', () => {
    expect(words.waitingYesWords('3 Dec 2026', 'in a Meta form')).toBe(
      'A yes sent in a Meta form on 3 Dec 2026 is waiting. It does not count while the answer is no; staff confirm it by recording a yes.',
    );
  });
});
