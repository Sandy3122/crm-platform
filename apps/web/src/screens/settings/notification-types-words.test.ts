// The pure words of the Standard messages screen (M6-18): the timing, the bounds, the state and what is still
// missing before a message can be switched on. Plain node: no DOM, no network, no database.
import { describe, expect, it } from 'vitest';
import {
  blockers,
  boundsWords,
  duplicateWords,
  languageWords,
  refusalWords,
  stateTone,
  stateWord,
  timingWords,
  typeName,
  typePurpose,
  whenLine,
} from './notification-types-words';

describe('naming the five messages', () => {
  it('names each one and says what it is for', () => {
    expect(typeName('reminder')).toBe('Reminder before the booking');
    expect(typePurpose('cancellation_notice')).toContain('cancelled');
  });
  it('a code nobody knows is still readable', () => {
    expect(typeName('some_new_type')).toBe('some new type');
    expect(typePurpose('some_new_type')).toBe('');
  });
});

describe('the timing', () => {
  it('says a message with no wait as "as soon as it happens"', () => {
    expect(timingWords({ anchored: false, offset_minutes: 0 })).toBe('As soon as it happens');
  });
  it('says a wait in whole units, singular and plural', () => {
    expect(timingWords({ anchored: true, offset_minutes: -1440 })).toBe('1 day before the booking starts');
    expect(timingWords({ anchored: true, offset_minutes: -2880 })).toBe('2 days before the booking starts');
    expect(timingWords({ anchored: true, offset_minutes: -180 })).toBe('3 hours before the booking starts');
    expect(timingWords({ anchored: true, offset_minutes: -30 })).toBe('30 minutes before the booking starts');
  });
});

describe('lines that do not repeat each other', () => {
  it('prints the timing line only for a message that waits', () => {
    expect(whenLine({ anchored: true, offset_minutes: -1440 })).toBe('1 day before the booking starts');
    // the purpose of a notice already says "as soon as", so there is no second line for it
    expect(whenLine({ anchored: false, offset_minutes: 0 })).toBeNull();
    expect(typePurpose('reschedule_notice')).toContain('as soon as');
    expect(typePurpose('reminder')).not.toMatch(/before|as soon as/i);
  });
  it('says a count of people in the right plural', () => {
    expect(duplicateWords(1)).toBe('Staff reported 1 person who got this message twice.');
    expect(duplicateWords(2)).toBe('Staff reported 2 people who got this message twice.');
  });
  it('says a language by its name, and keeps a code it does not know', () => {
    expect(languageWords('en')).toBe('English');
    expect(languageWords('en_US')).toBe('American English');
    expect(languageWords('')).toBe('');
  });
});

describe('the bounds', () => {
  it('says a fixed message cannot be moved', () => {
    expect(boundsWords({ min: 0, max: 0 })).toContain('fixed');
  });
  it('says the range in whole units, never "1 hours"', () => {
    expect(boundsWords({ min: -10_080, max: -60 })).toBe(
      'Choose between 7 days and 1 hour before the booking starts.',
    );
    expect(boundsWords({ min: -720, max: -30 })).toBe(
      'Choose between 12 hours and 30 minutes before the booking starts.',
    );
  });
});

describe('the state and what is missing', () => {
  it('tells apart off, on and turned off', () => {
    expect(stateWord({ enabled: true, switched_off_at: null })).toBe('On');
    expect(stateWord({ enabled: false, switched_off_at: null })).toBe('Off');
    expect(stateWord({ enabled: false, switched_off_at: '2026-12-03T00:00:00Z' })).toBe('Turned off');
    expect(stateTone({ enabled: true, switched_off_at: null })).toBe('success');
    expect(stateTone({ enabled: false, switched_off_at: '2026-12-03T00:00:00Z' })).toBe('warning');
  });

  it('lists every blocker, and nothing once the two are done', () => {
    expect(blockers({ template_name: null, old_sender_off_at: null })).toHaveLength(2);
    expect(blockers({ template_name: 'test_visit_reminder', old_sender_off_at: null })).toEqual([
      'Old sender not confirmed',
    ]);
    expect(blockers({ template_name: null, old_sender_off_at: '2026-12-01T00:00:00Z' })).toEqual([
      'Template missing',
    ]);
    expect(
      blockers({ template_name: 'test_visit_reminder', old_sender_off_at: '2026-12-01T00:00:00Z' }),
    ).toEqual([]);
  });
});

describe('refusals', () => {
  it('says the ones this screen knows, and leaves the rest to the shared words', () => {
    expect(refusalWords({ status: 422, code: 'out_of_bounds' })).toContain(
      'outside what this message allows',
    );
    expect(refusalWords({ status: 400 })).toContain('must be set, approved');
    expect(refusalWords({ status: 403 })).toContain('do not have permission');
    expect(refusalWords({ status: 404 })).toContain('already be in that state');
    expect(refusalWords({ status: 500 })).toBeNull();
  });
});
