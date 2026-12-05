// The one place the client forgets what it held (PADR-070 §7, DESIGN_SYSTEM.md): logout, tenant switch, a
// session that ended (401) and, later, lock-and-switch all call clearClientState(). It empties the query cache,
// the session and every registered in-memory store (drafts register here), and tells the other open tabs to
// do the same — they share the cookie, so after a switch or logout their screens belong to nobody.
import { queryClient } from './query';
import { sessionStore } from './session';

const CHANNEL = 'crm-client-state';
const clearables = new Set<() => void>();

/** In-memory stores (form drafts, recent record ids) register their reset here. */
export function registerClearable(reset: () => void): () => void {
  clearables.add(reset);
  return () => clearables.delete(reset);
}

function forgetAnswers(): void {
  void queryClient.cancelQueries();
  queryClient.clear();
}

function clearLocal(): void {
  forgetAnswers();
  for (const reset of clearables) reset();
  sessionStore.set(null);
}

/**
 * A Contact was erased (M8-12 review, low: the erase screen dropped only the `['contacts', id]` answers). An erased
 * person's name can be in any cached answer, not only in theirs: the Leads list, a conversation thread, a booking's
 * people, a search page, a report's drill-down. So every cached answer goes, in this tab and in the others — another
 * tab may be showing the person right now — and the screens read again from the API, which no longer has them.
 *
 * The session stays: an erasure is not a sign-out. The registered in-memory stores stay too, on purpose: one of them
 * is the review list the erase screen has just filled and is about to show (ids only, no names), and the rest hold
 * what a person is in the middle of typing, which is not the erased record's stored data.
 */
export function forgetCachedRecords(): void {
  forgetAnswers();
  getChannel()?.postMessage('records-erased');
}

let channel: BroadcastChannel | null = null;
const getChannel = (): BroadcastChannel | null => {
  if (typeof BroadcastChannel === 'undefined') return null;
  channel ??= new BroadcastChannel(CHANNEL);
  return channel;
};

/** Clears this tab and asks the others to clear (the message carries no data). */
export function clearClientState(): void {
  clearLocal();
  getChannel()?.postMessage('cleared');
}

/** In main.tsx: when another tab clears, clear here and run `then` (go to sign-in). */
export function listenForClears(then: () => void): void {
  getChannel()?.addEventListener('message', (e) => {
    // another tab erased somebody: drop the cached answers here too, but stay signed in and stay on this screen
    if (e.data === 'records-erased') {
      forgetAnswers();
      return;
    }
    if (e.data !== 'cleared') return;
    clearLocal();
    then();
  });
}
