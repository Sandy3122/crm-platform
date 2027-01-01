import { describe, expect, it } from 'vitest';
import {
  cleanShortcut,
  fileProblem,
  filterQuickReplies,
  matchPeople,
  mentionIdsIn,
  mentionTrigger,
  mergeTimeline,
  slashTrigger,
  splitMentions,
} from './notes-rules';

describe('the "@" and "/" triggers of the message box', () => {
  it('"@" opens the picker at the start of a word only, and ends at a space', () => {
    expect(mentionTrigger('hi @an', 6)).toEqual({ start: 3, query: 'an' });
    expect(mentionTrigger('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionTrigger('write to a@b.com', 16)).toBeNull();
    expect(mentionTrigger('hi @anna thanks', 15)).toBeNull();
  });
  it('"/" opens the list only at the very start, while no space has been typed', () => {
    expect(slashTrigger('/gre', 4)).toEqual({ start: 0, query: 'gre' });
    expect(slashTrigger('/', 1)).toEqual({ start: 0, query: '' });
    expect(slashTrigger('hello /x', 8)).toBeNull();
    expect(slashTrigger('/hello world', 12)).toBeNull();
  });
});

describe('mentions in a note', () => {
  const anna = { id: 'a', name: 'anna@example.com' };
  const raj = { id: 'r', name: 'raj@example.com' };
  it('only the people still named in the text are mentioned', () => {
    expect(mentionIdsIn('@anna@example.com please look', [anna, raj])).toEqual(['a']);
    expect(mentionIdsIn('please look', [anna])).toEqual([]);
  });
  it('the note text is cut into plain and mention pieces, the longest name first', () => {
    expect(splitMentions('hi @anna@example.com, ok', ['anna@example.com'])).toEqual([
      { text: 'hi ', mention: false },
      { text: '@anna@example.com', mention: true },
      { text: ', ok', mention: false },
    ]);
    expect(splitMentions('no names', [])).toEqual([{ text: 'no names', mention: false }]);
  });
  it('the picker matches by any part of the name, case-insensitive', () => {
    expect(matchPeople([anna, raj], 'RAJ').map((p) => p.id)).toEqual(['r']);
  });
});

describe('notes and messages in one thread', () => {
  const m = (at: string) => ({ at, item: `m${at}` });
  const n = (at: string) => ({ at, item: `n${at}` });
  it('puts them in time order, a message first at the same moment', () => {
    const out = mergeTimeline(
      [m('2027-01-01T10:00:00Z'), m('2027-01-01T12:00:00Z')],
      [n('2027-01-01T11:00:00Z'), n('2027-01-01T12:00:00Z')],
      false,
    );
    expect(out.map((l) => l.item)).toEqual([
      'm2027-01-01T10:00:00Z',
      'n2027-01-01T11:00:00Z',
      'm2027-01-01T12:00:00Z',
      'n2027-01-01T12:00:00Z',
    ]);
  });
  it('holds back a note older than the messages shown while earlier messages are still to load', () => {
    const out = mergeTimeline([m('2027-01-01T10:00:00Z')], [n('2027-01-01T09:00:00Z')], true);
    expect(out.map((l) => l.kind)).toEqual(['message']);
  });
});

describe('quick replies and files', () => {
  const r = (id: string, shortcut: string, body: string, location_id: string | null = null) => ({
    id,
    shortcut,
    body,
    location_id,
  });
  it('lists the replies of this Location and of all Locations, shortcut matches first', () => {
    const list = [
      r('1', 'hours', 'We open at nine'),
      r('2', 'hello', 'Hello, how can we help'),
      r('3', 'parking', 'Free hours after six', 'other'),
      r('4', 'greet', 'hello again', 'here'),
    ];
    expect(filterQuickReplies(list, '', 'here').map((x) => x.id)).toEqual(['1', '2', '4']);
    expect(filterQuickReplies(list, '/he', 'here').map((x) => x.id)).toEqual(['2', '4']);
    expect(filterQuickReplies(list, 'hours', 'here').map((x) => x.id)).toEqual(['1']);
  });
  it('a shortcut is written as the server keeps it', () => {
    expect(cleanShortcut(' /Hello ')).toBe('hello');
  });
  it('refuses an empty or too big file before any upload', () => {
    expect(fileProblem({ type: 'image/png', size: 1000 })).toBeNull();
    expect(fileProblem({ type: 'image/jpeg', size: 6 * 1024 * 1024 })).toBe('too_big');
    expect(fileProblem({ type: 'application/pdf', size: 10 * 1024 * 1024 })).toBeNull();
    expect(fileProblem({ type: 'application/pdf', size: 0 })).toBe('empty');
  });
});
