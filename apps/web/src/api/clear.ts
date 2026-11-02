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

function clearLocal(): void {
  void queryClient.cancelQueries();
  queryClient.clear();
  for (const reset of clearables) reset();
  sessionStore.set(null);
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
    if (e.data !== 'cleared') return;
    clearLocal();
    then();
  });
}
