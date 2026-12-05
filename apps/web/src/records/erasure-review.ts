// The lists of records to review after erasures (M8-10): `review_record_ids` from POST /v1/contacts/{id}/erasure, kept
// in this module's memory only, one group per erasure. The API cannot send a list again, and it must not reach browser
// storage or `history.state` (which the browser writes to disk), so a reload loses it; the review page says so. It holds
// record types and ids only (no names). A group goes only on its own "Done reviewing"; everything is emptied on logout
// and a tenant switch (and lock-and-switch once it exists) through registerClearable.
// `opened` remembers which records were opened from the list in this session (memory only), so a person can see how far
// they got.
import { i18n } from '@lingui/core';
import { useSyncExternalStore } from 'react';
import { registerClearable } from '@/api/clear';
import { entityLabel } from '@/nav/labels';
import { lower, num, t } from './t';

export interface ReviewRow {
  entity_type: string;
  record_id: string;
}
export interface Review {
  id: number;
  /** how many Contacts were erased (the one and any merged into it) */
  erased: number;
  /** the API cut the list at one page: more records may mention the person */
  truncated: boolean;
  /**
   * The person who erased cannot see every record the sweep could have matched (a tier permission they do not hold,
   * or a Location scope). The list is incomplete for them and somebody with the wider reach should look too.
   */
  limited: boolean;
  rows: ReviewRow[];
}
interface State {
  groups: readonly Review[];
  opened: ReadonlySet<string>;
}

const EMPTY: State = { groups: [], opened: new Set() };
let state: State = EMPTY;
let next = 1;
const listeners = new Set<() => void>();
const set = (s: State) => {
  state = s;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const rowKey = (r: ReviewRow) => `${r.entity_type}:${r.record_id}`;

export function addReview(group: Omit<Review, 'id'>): void {
  set({ ...state, groups: [...state.groups, { ...group, id: next++ }] });
}
export function removeReview(id: number): void {
  set({ ...state, groups: state.groups.filter((g) => g.id !== id) });
}
export function markOpened(row: ReviewRow): void {
  set({ ...state, opened: new Set(state.opened).add(rowKey(row)) });
}
export function clearReviews(): void {
  next = 1;
  set(EMPTY);
}
registerClearable(clearReviews);

export const useReviews = (): State =>
  useSyncExternalStore(
    subscribe,
    () => state,
    () => EMPTY,
  );

/** "{n} contacts erased" in the plural form the language needs (a catalogue may give each form). */
export function erasedWords(n: number): string {
  const form = new Intl.PluralRules(i18n.locale || undefined).select(n);
  const count = num(n);
  const contact = lower(entityLabel('contact', 'one'));
  const contacts = lower(entityLabel('contact', 'many'));
  return form === 'one'
    ? t('contacts.erase.count.one', '{count} {contact} erased', { count, contact })
    : t(`contacts.erase.count.${form}`, '{count} {contacts} erased', { count, contacts });
}
