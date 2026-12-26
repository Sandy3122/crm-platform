// The words of the sharing panel: the record word is the business's own, and no code is ever shown (M16-11a part 2).
import { describe, expect, it } from 'vitest';
import { type AdSharing, SOURCES } from './ad-sharing-rules';
import * as words from './ad-sharing-words';

const data = (state: AdSharing['state'], reason: AdSharing['reason']): AdSharing => ({
  contact_id: '00000000-0000-4000-8000-0000000000ff',
  state,
  reason,
  history: [],
  can_record: true,
});

describe('the answer in words', () => {
  it("says each reason, with the date and source for the person's own choice", () => {
    const since = { when: 'Mar 5, 2030, 13:30', how: words.howWords('staff') };
    expect(words.whyWords(data('no', 'own_choice'), since)).toBe(
      'No, recorded by staff on Mar 5, 2030, 13:30.',
    );
    expect(words.whyWords(data('yes', 'own_choice'), since)).toBe(
      'Yes, recorded by staff on Mar 5, 2030, 13:30.',
    );
    expect(words.whyWords(data('none', null), null)).toMatch(/may be told/);
  });
  it('says an opt-out and a hold each in one sentence', () => {
    expect(words.whyWords(data('no', 'marketing_opt_out'), null)).toBe(
      'A phone or e-mail of this contact is opted out of marketing messages, so nothing is shared.',
    );
    expect(words.whyWords(data('no', 'held'), null)).toBe(
      'This record is under a hold. Nothing is shared while the hold lasts.',
    );
  });
  it("does not call a removed phone or e-mail the person's own, and never makes up who recorded an answer", () => {
    const kept = {
      id: '00000000-0000-4000-8000-0000000000fe',
      choice: 'no' as const,
      source: 'point_removed',
      recorded_at: '2030-03-05T09:30:00.000Z',
      confirmed: true,
    };
    expect(words.whyWords({ ...data('no', 'marketing_opt_out'), history: [kept] }, null)).toBe(
      'A phone or e-mail with an opt-out was removed from this contact. The opt-out still counts, so nothing is shared.',
    );
    expect(words.whyWords(data('no', 'own_choice'), null)).toBe('No, recorded earlier.');
  });
  it('tells every source in plain words, never as its code', () => {
    for (const s of [...SOURCES, 'other'] as const) {
      const how = words.howWords(s);
      expect(how).not.toMatch(/_/);
      expect(how.length).toBeGreaterThan(3);
    }
  });
  it("says what a button does in one sentence, using the business's word for the person", () => {
    expect(words.noSentence()).toBe(
      'Nothing more about this contact goes to ad platforms, including anything still waiting to go.',
    );
    expect(words.yesSentence('held')).toBe('Records the contact’s yes. It counts once the hold ends.');
    expect(words.yesSentence('opt_out')).toBe(
      'Records the contact’s yes. It counts once the opt-out from marketing messages ends.',
    );
    expect(words.yesSentence('removed_point')).toMatch(
      /lifts the opt-out kept from a phone or e-mail that was removed/,
    );
    expect(words.yesSentence('confirming')).toMatch(/Confirms the yes that is waiting/);
    expect(words.yesSentence('plain')).toMatch(/does not undo an opt-out from marketing messages/);
  });
  it("asks the question and describes the section with the business's own words", () => {
    expect(words.question()).toBe('May ad platforms be told?');
    expect(words.description()).toBe(
      'Whether ad platforms such as Meta and Google may be told what came of this contact’s lead, for example that they booked. No messages or notes are sent.',
    );
    expect(words.savedToast('no')).toBe('Recorded: no');
    expect(words.historySummary(2)).toBe('All records (2)');
  });
  it('names the waiting yes with its source and date', () => {
    expect(words.waitingYesWords('Mar 7, 2030', 'in a Meta form')).toBe(
      'A yes sent in a Meta form on Mar 7, 2030 is waiting. It does not count while the answer is no; staff confirm it by recording a yes.',
    );
  });
});
