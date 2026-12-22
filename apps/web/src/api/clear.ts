// The one place the client forgets what it held (PADR-070 §7, DESIGN_SYSTEM.md). Two things can happen, and they
// are not the same thing:
//   - clearClientState(): logout, tenant switch, a session that ended (401) and, later, lock-and-switch. It empties
//     the query cache, the session and every registered in-memory store (drafts register here), and tells the other
//     open tabs to do the same — they share the cookie, so after a switch or logout their screens belong to nobody.
//   - forgetCachedRecords(): a Contact was erased. The session and the drafts stay, but every cached answer goes and
//     the screens that are on display read again, in this tab and the others.
// Both tell the other tabs over one BroadcastChannel, with two messages; nothing in a message carries data.
import { dismiss as dismissToasts } from '@/components/ui/toast-store';
import { policyHold } from './hold';
import { queryClient } from './query';
import { sessionStore } from './session';

const CHANNEL = 'crm-client-state';
const clearables = new Set<() => void>();

/** In-memory stores (form drafts, recent record ids) register their reset here. */
export function registerClearable(reset: () => void): () => void {
  clearables.add(reset);
  return () => clearables.delete(reset);
}

/** Sign-out and tenant switch: the whole cache goes and the app leaves for the sign-in screen. */
function forgetAnswers(): void {
  void queryClient.cancelQueries();
  queryClient.clear();
}

function clearLocal(): void {
  forgetAnswers();
  for (const reset of clearables) reset();
  dismissToasts(); // a notice may carry a record's words: none outlives the session
  sessionStore.set(null);
  policyHold.clear();
}

/**
 * A Contact was erased, in THIS tab or another one. An erased person's name can be in any cached answer, not only
 * in theirs: the Leads list, a conversation thread, a booking's people, a search page, a report's drill-down.
 *
 * Why this is not `queryClient.clear()` (UI review, 2026-12-06, proved in a browser): `clear()` empties the cache
 * but tells no screen that is already on display. A second tab showing the Leads list went on showing the erased
 * person's name and phone number 2.5 s after the erasure, and read the list again only when somebody navigated
 * away and back — so the cache was empty and the name was still on the screen. Window focus did not help either,
 * because a removed query is no longer in the cache that a focus refetch walks.
 *
 * So: drop every answer nobody is looking at, cancel what the screens on display still have in flight, and ask
 * those screens to read again. A screen keeps its current data until the fresh answer arrives, which is why this is not
 * `resetQueries()`: that puts screens back to "pending" and unmounts the sheets drawn inside them, losing what
 * somebody was in the middle of typing. The erased Contact's own screen gets its 410 and says the record was
 * erased.
 */
async function forgetErasedRecords(): Promise<void> {
  // The three steps are in this order on purpose.
  // 1. Drop every answer nobody is looking at. Removing a query destroys it, so a read still in flight for a
  //    screen that is not on display is cancelled by this line too: no separate cancel needed.
  queryClient.removeQueries({ type: 'inactive' });
  // 2. Cancel what the screens ON DISPLAY have in flight. A read that left BEFORE the erasure can still come back
  //    carrying the erased person, and it would land on the screen after our refetch - and then nothing would ever
  //    read again, because the answer is fresh for staleTime. So this step is not optional; without it the second
  //    test in clear.test.ts fails with the erased name on screen. `cancelQueries` reverts each query to the data
  //    it already had, so no screen blanks and no sheet drawn inside one is unmounted.
  await queryClient.cancelQueries({ type: 'active' });
  // 3. Now ask the screens on display to read again. They keep showing what they have until the answer arrives.
  await queryClient.refetchQueries({ type: 'active' });
  // The two awaits are what make the returned promise mean "the screens now have answers without the erased
  // person". They are not what makes the cancel take effect - `cancelQueries` aborts each read before it returns -
  // so dropping them does not reintroduce the bug above; it only makes this function's promise resolve early.
}

/**
 * A Contact was erased in this tab: forget the records here and tell the other tabs to do the same.
 *
 * The session stays: an erasure is not a sign-out. The registered in-memory stores stay too, on purpose: one of them
 * is the review list the erase screen has just filled and is about to show (ids only, no names), and the rest hold
 * what a person is in the middle of typing, which is not the erased record's stored data.
 */
export function forgetCachedRecords(): Promise<void> {
  // The other tabs are told first: they have their own screens to clean up, and the message must not wait behind
  // this tab's reads. The returned promise is for the tests and for anyone who needs to know the reads are done;
  // the erase screen does not await it, so the person is not kept waiting on a refetch.
  getChannel()?.postMessage('records-erased');
  return forgetErasedRecords();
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
    // another tab erased somebody: forget the records here too, but stay signed in and stay on this screen.
    // This is the tab the browser proof caught still showing the erased person, so it must refetch, not just drop.
    if (e.data === 'records-erased') {
      void forgetErasedRecords();
      return;
    }
    if (e.data !== 'cleared') return;
    clearLocal();
    then();
  });
}
