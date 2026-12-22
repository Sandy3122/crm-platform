// Self-serve signup (M11-15 contract, M11-16 part C): three calls, all without a session.
//   GET  /v1/signup/options  -> the countries the server offers (ISO codes) and the hosting country
//   POST /v1/signup/start    -> 202, an e-mailed code; 400 [{field:'country', code:'not_offered'}]; 429 + Retry-After
//   POST /v1/signup/verify   -> 201 with a session like sign-in; 401 for any bad code (wrong, used or expired)
// TEMPORARY TYPES: until the M11-15 pull request merges and `schema.gen.ts` is regenerated, the three paths are typed
// here, in one place. When the generated types have them, delete `SignupPaths` and the cast in `client()`.
// The clinic name and the address are passed through to one request body each and never kept: not in the session store,
// a URL, storage or a log.
import type { Client } from 'openapi-fetch';
import { start } from './auth';
import { clearClientState } from './clear';
import { api, unwrap } from './client';

export interface SignupOptions {
  /** ISO 3166-1 alpha-2 codes of the countries signup is open in */
  countries: string[];
  /** the country the workspace's data is stored in */
  hosting_country: string;
}

export interface SignupDetails {
  email: string;
  clinic_name: string;
  country: string;
}

type Never = { query?: never; header?: never; path?: never; cookie?: never };
type Body<T> = { content: { 'application/json': T } };
type Answer<T> = { headers: { [name: string]: unknown }; content: { 'application/json': T } };
type Problem = Answer<{ code?: string; title?: string; errors?: { field: string; code: string }[] }>;
type Started = { tenant_id: string; expires_at: string; csrf_token: string };
type Unused = { put?: never; delete?: never; options?: never; head?: never; patch?: never; trace?: never };

interface SignupPaths {
  '/v1/signup/options': Unused & {
    parameters: Never;
    post?: never;
    get: { parameters: Never; requestBody?: never; responses: { 200: Answer<SignupOptions> } };
  };
  '/v1/signup/start': Unused & {
    parameters: Never;
    get?: never;
    post: {
      parameters: Never;
      requestBody: Body<SignupDetails>;
      responses: { 202: Answer<Record<string, never>>; 400: Problem; 429: Problem };
    };
  };
  '/v1/signup/verify': Unused & {
    parameters: Never;
    get?: never;
    post: {
      parameters: Never;
      requestBody: Body<SignupDetails & { code: string }>;
      responses: { 201: Answer<Started>; 401: Problem; 429: Problem };
    };
  };
}

const client = () => api() as unknown as Client<SignupPaths>;

export async function signupOptions(): Promise<SignupOptions> {
  return client().GET('/v1/signup/options').then(unwrap);
}

/** Always answers the same for a known and an unknown address (202); nothing is kept. */
export async function startSignup(details: SignupDetails): Promise<void> {
  await client().POST('/v1/signup/start', { body: details }).then(unwrap);
}

/** A good code creates the workspace and signs the administrator in; nothing from an earlier session survives. */
export async function verifySignup(details: SignupDetails, code: string): Promise<void> {
  const r = await client()
    .POST('/v1/signup/verify', { body: { ...details, code } })
    .then(unwrap);
  clearClientState();
  start(r);
}
