// Self-serve signup (M11-15 contract, M11-16 part C): three calls, all without a session.
//   GET  /v1/signup/options  -> the countries the server offers (ISO codes) and the hosting country
//   POST /v1/signup/start    -> 202, an e-mailed code (works once, 10 minutes); 400 [{field:'country', code:'not_offered'}];
//                               429 + Retry-After (the address or client address asked too often, or the daily cap)
//   POST /v1/signup/verify   -> 201 with a session like sign-in; 401 for any bad code (wrong, used or expired);
//                               400 not_offered; 429 + Retry-After (failed tries, or the daily cap)
// The clinic name and the address are passed through to one request body each and never kept: not in the session store,
// a URL, storage or a log.
import { start } from './auth';
import { clearClientState } from './clear';
import { api, unwrap } from './client';
import type { components } from './schema.gen';

export type SignupOptions = components['schemas']['SignupOptions'];
export type SignupDetails = components['schemas']['SignupStartRequest'];

export async function signupOptions(): Promise<SignupOptions> {
  return api().GET('/v1/signup/options').then(unwrap);
}

/** Always answers the same for a known and an unknown address (202); nothing is kept. */
export async function startSignup(details: SignupDetails): Promise<void> {
  await api().POST('/v1/signup/start', { body: details }).then(unwrap);
}

/** A good code creates the workspace and signs the administrator in; nothing from an earlier session survives. */
export async function verifySignup(details: SignupDetails, code: string): Promise<void> {
  const r = await api()
    .POST('/v1/signup/verify', { body: { ...details, code } })
    .then(unwrap);
  clearClientState();
  start(r);
}
