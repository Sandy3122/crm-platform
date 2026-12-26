// The one authenticator prompt (step-up, PADR-102 point 5). The fetch client asks; the dialog answers. Requests that
// need it at the same time share one prompt and one answer.
type Resolve = (done: boolean) => void;

let pending: { promise: Promise<boolean>; resolve: Resolve } | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

export const stepUp = {
  /** Open the prompt (or join the open one). True after a good code, false when it was closed without one. */
  request(): Promise<boolean> {
    if (pending) return pending.promise;
    let resolve: Resolve = () => undefined;
    const promise = new Promise<boolean>((r) => {
      resolve = r;
    });
    pending = { promise, resolve };
    notify();
    return promise;
  },
  isOpen: (): boolean => pending !== null,
  /** The dialog closes the prompt with its answer. */
  settle(done: boolean): void {
    const p = pending;
    pending = null;
    notify();
    p?.resolve(done);
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
