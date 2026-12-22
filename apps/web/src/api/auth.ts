// Sign-in, sign-out and tenant switch for the staff client (PADR-071: the platform's own e-mailed code, not
// Keycloak). The e-mail address is passed through and never kept: not in the session store, the URL or storage.

import { clearClientState } from './clear';
import { api, unwrap } from './client';
import { ApiError } from './errors';
import { type ClientSession, sessionStore } from './session';

type Started = {
  tenant_id: string;
  expires_at: string;
  csrf_token: string;
  tenant_state?: 'active' | 'suspended';
  tenant_mode?: 'normal' | 'maintenance';
};
const toSession = (s: Started): ClientSession => ({
  tenantId: s.tenant_id,
  expiresAt: s.expires_at,
  csrfToken: s.csrf_token,
  ...(s.tenant_state ? { tenantState: s.tenant_state } : {}),
  ...(s.tenant_mode ? { tenantMode: s.tenant_mode } : {}),
});

/** Always succeeds the same way whether or not the address is known (the server answers 202 either way). */
export async function requestCode(email: string): Promise<void> {
  await api().POST('/v1/auth/code', { body: { email } }).then(unwrap);
}

export type SignInResult = { kind: 'signed_in' } | { kind: 'choose_tenant'; tenantIds: string[] };

export async function signIn(email: string, code: string, tenantId?: string): Promise<SignInResult> {
  const r = await api()
    .POST('/v1/auth/session', { body: { email, code, ...(tenantId ? { tenant_id: tenantId } : {}) } })
    .then(unwrap);
  if (r.status === 'choose_tenant') return { kind: 'choose_tenant', tenantIds: r.tenant_ids };
  clearClientState(); // nothing from an earlier session survives a new sign-in
  sessionStore.set(toSession(r));
  return { kind: 'signed_in' };
}

/** After a page load: is the cookie still a live session? null when it is not. */
export async function loadSession(): Promise<ClientSession | null> {
  try {
    const s = await api().GET('/v1/auth/session').then(unwrap);
    sessionStore.set(toSession(s));
    return sessionStore.get();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

/**
 * Sign in with the token from an invite link (PADR-071, M10-13b). The token is passed through to one request body and
 * never kept: not in the session store, a URL, storage or a log. Any refusal is the same 401 (ApiError), and the caller
 * shows one "link not valid" state. Like a code sign-in it clears everything from an earlier session first.
 */
export async function acceptInvite(token: string): Promise<void> {
  const r = await api().POST('/v1/auth/invite', { body: { token } }).then(unwrap);
  clearClientState(); // also tells the other tabs, as a tenant switch or a new sign-in does
  sessionStore.set(toSession(r));
}

export async function logout(): Promise<void> {
  try {
    await api().POST('/v1/auth/logout').then(unwrap);
  } finally {
    clearClientState(); // even if the server could not be reached, this device forgets everything
  }
}

/** The new session exists before the old one ends; everything from the old tenant is cleared first. */
export async function switchTenant(tenantId: string): Promise<void> {
  const r = await api()
    .POST('/v1/auth/switch', { body: { tenant_id: tenantId } })
    .then(unwrap);
  clearClientState();
  sessionStore.set(toSession(r));
}
