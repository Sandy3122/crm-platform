// The rules of the service-client page (M12-25b, M12-25c): what the pasted key may be, which roles a client or a person may be
// offered, the rows of "Change roles", and what state a client's keys are in. Plain functions, checked in plain node. The
// API checks the same things again; this is so a private key is stopped before it leaves the page.
import type { components } from '@/api/schema.gen';
import { type AssignmentRow, NO_PLACE, type SentAssignment, TENANT, toAssignments } from './team-rules';

type S = components['schemas'];
export type Role = S['Role'];
export type Client = S['ServiceClient'];
export type Grant = S['ServiceClientGrant'];
export type PublicJwk = S['PublicJwk'];

/** The members of a key that only its owner holds. A key with any of them is never sent. */
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
const KEY_TYPES = ['EC', 'OKP', 'RSA'];

export type KeyCheck =
  | { ok: true; jwk: PublicJwk }
  | { ok: false; why: 'empty' | 'json' | 'list' | 'private' | 'type' };

/** The text of the key field: one public key in JSON form (RFC 7517). */
export function checkKey(text: string): KeyCheck {
  if (!text.trim()) return { ok: false, why: 'empty' };
  let jwk: unknown;
  try {
    jwk = JSON.parse(text);
  } catch {
    return { ok: false, why: 'json' };
  }
  if (jwk === null || typeof jwk !== 'object' || Array.isArray(jwk)) return { ok: false, why: 'json' };
  const key = jwk as Record<string, unknown>;
  if (Array.isArray(key.keys)) return { ok: false, why: 'list' };
  if (PRIVATE_MEMBERS.some((m) => m in key)) return { ok: false, why: 'private' };
  if (typeof key.kty !== 'string' || !KEY_TYPES.includes(key.kty)) return { ok: false, why: 'type' };
  return { ok: true, jwk: key as PublicJwk };
}

/** The roles a client can be given, the one made for programs first. The API still decides what the caller may give. */
export const clientRoles = (roles: readonly Role[]): Role[] =>
  roles.filter((r) => r.client_allowed).sort((a, b) => Number(b.for_programs) - Number(a.for_programs));

/** A date or time put into a sentence: isolated, so on a right-to-left screen its digits and script stay in one piece (M12-25b-F1). */
export const isolate = (text: string): string => `\u2068${text}\u2069`;

/**
 * The editor rows for a client's roles, or null when a grant has a scope this screen cannot show (a client holds only the
 * whole workspace or one Location, so anything else is never guessed as one of them).
 */
export function rowsOfGrants(grants: readonly Grant[]): AssignmentRow[] | null {
  const rows: AssignmentRow[] = [];
  for (const [i, g] of grants.entries()) {
    const scope = g.scope_type as string;
    if (scope === 'tenant') rows.push({ uid: `saved-${i}`, role: g.role_id, where: TENANT });
    else if (scope === 'location' && g.location_id)
      rows.push({ uid: `saved-${i}`, role: g.role_id, where: g.location_id });
    else return null;
  }
  return rows;
}

export type ClientAssignment = Exclude<SentAssignment, { scope_type: 'treating_doctor' }>;

/** The body of the change: the complete new set, or the first problem (a role with no place is never put anywhere). */
export function grantsBody(
  rows: AssignmentRow[],
): { body: ClientAssignment[] } | { problem: 'pick' | 'twice' } | { problem: 'place'; uid: string } {
  if (rows.some((r) => r.where === 'treating_doctor')) return { problem: 'pick' };
  const made = toAssignments(rows);
  return 'body' in made ? { body: made.body as ClientAssignment[] } : made;
}

/**
 * Does the new set give the client more than it has? True when it keeps only Locations now and the new set holds a role for
 * the whole workspace, or a Location it did not hold the role at: the screen says so in plain words before saving.
 */
export function widens(before: readonly AssignmentRow[], after: readonly AssignmentRow[]): boolean {
  const had = new Set(before.map((r) => `${r.role}|${r.where}`));
  const limited = before.length > 0 && before.every((r) => r.where !== TENANT);
  return after.some(
    (r) => r.where !== NO_PLACE && !had.has(`${r.role}|${r.where}`) && (limited || r.where === TENANT),
  );
}

/** The roles a person can be given: not the one made for programs, unless the person holds it already (so it can be seen and taken off). */
export const personRoles = (roles: readonly Role[], held: readonly string[] = []): Role[] =>
  roles.filter((r) => !r.for_programs || held.includes(r.id));

/** `one`: a single key; `overlap`: the replaced key still works until `previous_key_expires_at`. */
export const keyState = (
  c: Pick<Client, 'public_key_thumbprint' | 'previous_key_thumbprint' | 'previous_key_expires_at'>,
  now: number,
) =>
  !c.public_key_thumbprint
    ? 'none'
    : c.previous_key_thumbprint && c.previous_key_expires_at && Date.parse(c.previous_key_expires_at) > now
      ? 'overlap'
      : 'one';

/** The `If-Match` value: the API's `etag` field is the bare value, the header needs it quoted. */
export const quoted = (c: Pick<Client, 'etag'>): string => `"${c.etag}"`;
