// The first question of the console: is there a session? GET /me once at start (and again from Try again).
import { OpsError } from '@ops/api/client';
import { auth } from '@ops/api/ops';
import { session } from '@ops/session/store';

export type BootState = 'checking' | 'ready' | 'error';

let state: BootState = 'checking';
const listeners = new Set<() => void>();
const set = (next: BootState) => {
  state = next;
  for (const l of listeners) l();
};

export const boot = {
  get: (): BootState => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async run(): Promise<void> {
    set('checking');
    try {
      session.set(await auth.me());
      set('ready');
    } catch (e) {
      // 401: not signed in, which is an answer, not a failure (the layout sends the person to sign-in)
      set(e instanceof OpsError && e.status === 401 ? 'ready' : 'error');
    }
  },
};
