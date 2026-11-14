// The ONE remembered Location (M2-10): the Location a person last chose, kept in memory only (never in the address
// or browser storage) and forgotten with the rest of the client state on tenant switch, logout and an ended
// session (registerClearable). Today only the Calendar writes it; the top-bar Location button is information only
// (M2-01) and does not choose, so there is one control and one store. If the top bar ever becomes a selector it
// reads and writes this same store.
import { useSyncExternalStore } from 'react';
import { registerClearable } from '@/api/clear';

let chosen: string | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};

registerClearable(() => {
  chosen = null;
  emit();
});

export const getChosenLocation = (): string | null => chosen;

export function chooseLocation(id: string | null): void {
  if (id === chosen) return;
  chosen = id;
  emit();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The Location id last chosen (or null), re-read when it changes. It may name a Location the caller can no longer see: check it against the list. */
export function useChosenLocation(): string | null {
  return useSyncExternalStore(subscribe, getChosenLocation, getChosenLocation);
}
