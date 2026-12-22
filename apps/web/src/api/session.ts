// The signed-in session as the client knows it: tenant, overall expiry and the CSRF token. Memory only — never
// localStorage, sessionStorage or IndexedDB (PADR-070 §7). After a page load it is read again from
// GET /v1/auth/session; the session secret itself stays in the HttpOnly cookie.
import { useSyncExternalStore } from 'react';

export interface ClientSession {
  tenantId: string;
  expiresAt: string;
  csrfToken: string;
  /** the workspace's standing, when the server said (GET /v1/auth/session): see standing.ts */
  tenantState?: 'active' | 'suspended';
  tenantMode?: 'normal' | 'maintenance';
  /** which of the two came from a refused change (standing.ts), not from the session read: only those may be cleared */
  fromRefusal?: ('state' | 'mode')[];
}

let current: ClientSession | null = null;
const listeners = new Set<() => void>();

export const sessionStore = {
  get: (): ClientSession | null => current,
  set(next: ClientSession | null): void {
    current = next;
    for (const l of listeners) l();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useSession(): ClientSession | null {
  return useSyncExternalStore(sessionStore.subscribe, sessionStore.get, sessionStore.get);
}

/**
 * Why the person is on the sign-in screen and where they were (S7). Memory only, like the session; the path
 * holds IDs only (route params are IDs, see route-params.test.ts) and never a query string.
 */
export type SignInReason = 'session_ended' | 'signed_out_elsewhere';
let reason: SignInReason | null = null;
let returnTo: string | null = null;

export const signInContext = {
  set(next: { reason?: SignInReason | null; returnTo?: string | null }): void {
    if (next.reason !== undefined) reason = next.reason;
    if (next.returnTo !== undefined)
      returnTo = next.returnTo && next.returnTo !== '/sign-in' ? next.returnTo : null;
  },
  /** read once: the notice and the return path are used by one sign-in only */
  take(): { reason: SignInReason | null; returnTo: string | null } {
    const out = { reason, returnTo };
    reason = null;
    returnTo = null;
    return out;
  },
  peekReason: (): SignInReason | null => reason,
};
