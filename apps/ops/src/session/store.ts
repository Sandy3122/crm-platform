// The signed-in operator, in memory only (PADR-102 point 8: nothing personal in browser storage). `Me` carries no
// e-mail address and no name. The CSRF token lives here too and is renewed from every answer that carries one.
import type { OpsRole } from '@ops/nav/menu';

export interface Me {
  operatorId: string;
  role: OpsRole;
  sessionExpiresAt: string;
  idleExpiresAt: string;
  stepUpValidUntil: string | null;
  csrfToken: string;
}

/** Why the sign-in page is shown, for its notice. */
export type SignInReason = 'session_ended' | 'idle' | 'signed_out' | null;

let me: Me | null = null;
let csrf: string | null = null;
let reason: SignInReason = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

export const session = {
  get: (): Me | null => me,
  set(next: Me): void {
    me = next;
    csrf = next.csrfToken;
    reason = null;
    notify();
  },
  /** Forget everything about the session: sign-out, idle sign-out, a 401. */
  clear(why: SignInReason): void {
    me = null;
    csrf = null;
    reason = why;
    notify();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  csrf: (): string | null => csrf,
  setCsrf(token: string): void {
    csrf = token;
  },
  /** Read once by the sign-in page. */
  takeReason(): SignInReason {
    const r = reason;
    reason = null;
    return r;
  },
};
