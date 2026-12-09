// The ONE remembered Location (M2-10): the Location a person last chose, kept in memory only (never in the address
// or browser storage) and forgotten with the rest of the client state on tenant switch, logout and an ended
// session (registerClearable). Both the Calendar and the top-bar Location button (with more than one Location,
// M2-01 amendment 2026-12-08) read and write this one store, so picking a Location in either place moves the
// other. No screen besides Calendar filters by it yet: it is still not a tenant-wide data filter.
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
