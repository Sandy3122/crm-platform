// How a booking stands against Unite, in words (M3-13). The API gives every booking a `sync_state`: null for a booking
// with no external link (a Scheduling booking), `in_sync` when nothing is wrong, and three states that need a word.
// Only those three show a badge: `in_sync` and null show nothing. Plain node (relative imports only), unit tested
// (sync-state.test.ts). The record word is passed in, because a tenant can rename it (words.ts).
import { t } from '../../records/t';

export type SyncState = 'waiting_for_unite' | 'needs_attention' | 'missing_in_external' | 'in_sync' | null;
export type SyncKind = 'waiting_for_unite' | 'needs_attention' | 'missing_in_external';

/** The state that shows a badge, or null when nothing is shown (in sync, no link, or a state this client does not know). */
export function syncKind(state: SyncState | undefined): SyncKind | null {
  return state === 'waiting_for_unite' || state === 'needs_attention' || state === 'missing_in_external'
    ? state
    : null;
}

/** The badge text. */
export function syncLabel(kind: SyncKind): string {
  switch (kind) {
    case 'waiting_for_unite':
      return t('calendar.sync.waiting', 'Saved, waiting for Unite');
    case 'needs_attention':
      return t('calendar.sync.needsAttention', 'Needs attention');
    case 'missing_in_external':
      return t('calendar.sync.missing', 'Missing in Unite');
  }
}

/** One or two plain sentences: what it means and what to do. `booking` is the tenant's word, in lower case. */
export function syncHelp(kind: SyncKind, booking: string): string {
  switch (kind) {
    case 'waiting_for_unite':
      return t(
        'calendar.sync.waiting.help',
        'This change is saved here and is on its way to Unite. Tell the person only once Unite has confirmed it.',
      );
    case 'needs_attention':
      return t(
        'calendar.sync.needsAttention.help',
        'Unite and the CRM disagree about this {booking}. Check it and decide what to do.',
        { booking },
      );
    case 'missing_in_external':
      return t(
        'calendar.sync.missing.help',
        'Unite did not list this {booking} the last time it was read. Check it in Unite, then decide what to do.',
        { booking },
      );
  }
}

/** Where to decide, for the two states that need a person: said in words when the person cannot open the queue. */
export const askManagerWords = (): string =>
  t('calendar.sync.askManager', 'Ask a manager to check it under Needs attention.');
export const openQueueWords = (): string => t('calendar.sync.openQueue', 'Open Needs attention');
