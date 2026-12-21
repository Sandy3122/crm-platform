// The sign-in policy hold (M10-19). While a session does not satisfy the workspace's sign-in policy, the API answers
// every request but a few with 403 `second_factor_required`. This is the one place the client remembers that it is
// held, so ONE dialog (components/layout/policy-hold-dialog.tsx) asks the person to confirm it is them, instead of
// every screen showing its own broken state. In memory only: a reload starts clean and the first read answers again.
let held = false;
const listeners = new Set<() => void>();

const set = (next: boolean): void => {
  if (held === next) return;
  held = next;
  for (const listener of listeners) listener();
};

export const policyHold = {
  get: (): boolean => held,
  raise: (): void => set(true),
  clear: (): void => set(false),
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
