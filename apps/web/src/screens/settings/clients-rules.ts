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

/** The members of a key that only its owner holds. Text with any of them, at any depth, is never sent. */
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
/** The public members of each key type that are sent, and only these (RFC 7517 and 8037), with the descriptive ones. */
const PUBLIC_MEMBERS: Record<string, readonly string[]> = {
  EC: ['kty', 'crv', 'x', 'y'],
  OKP: ['kty', 'crv', 'x'],
  RSA: ['kty', 'n', 'e'],
};
const DESCRIPTIVE_MEMBERS = ['kid', 'alg', 'use'];
/** Any private-key block of any label (RSA, EC, OpenSSH, encrypted, PGP, plain) and the PuTTY file header. */
const PRIVATE_TEXT = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File/i;
/** A member name of a private key written as JSON text, wherever it stands (also in text that is not valid JSON). */
const PRIVATE_NAME = new RegExp(`"(?:${PRIVATE_MEMBERS.join('|')})"\\s*:`);

export type KeyCheck =
  | { ok: true; jwk: PublicJwk }
  | { ok: false; why: 'empty' | 'json' | 'list' | 'pem' | 'private' | 'type' };

/** Is there a member of a private key anywhere inside this value, in objects and in lists, at any depth? */
function holdsPrivate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsPrivate);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([name, inner]) => PRIVATE_MEMBERS.includes(name) || holdsPrivate(inner));
}

/**
 * The text of the key field: one public key in JSON form (RFC 7517). Anything that is or holds a private key, in any form
 * and wherever it stands in the text, is `private` (the field is cleared and nothing is sent). What is sent is only the
 * public members of the key's own type.
 */
export function checkKey(text: string): KeyCheck {
  if (!text.trim()) return { ok: false, why: 'empty' };
  if (PRIVATE_TEXT.test(text) || PRIVATE_NAME.test(text)) return { ok: false, why: 'private' };
  if (text.includes('-----BEGIN')) return { ok: false, why: 'pem' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, why: 'json' };
  }
  if (holdsPrivate(parsed)) return { ok: false, why: 'private' };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, why: 'json' };
  const key = parsed as Record<string, unknown>;
  if (Array.isArray(key.keys)) return { ok: false, why: 'list' };
  const members = typeof key.kty === 'string' ? PUBLIC_MEMBERS[key.kty] : undefined;
  if (!members) return { ok: false, why: 'type' };
  const jwk: Record<string, unknown> = {};
  for (const m of members) {
    if (typeof key[m] !== 'string') return { ok: false, why: 'json' };
    jwk[m] = key[m];
  }
  for (const m of DESCRIPTIVE_MEMBERS) if (typeof key[m] === 'string') jwk[m] = key[m];
  return { ok: true, jwk: jwk as PublicJwk };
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

/** The same roles in the same places, whatever the order (the rows' own ids do not count). */
export function sameRows(a: readonly AssignmentRow[], b: readonly AssignmentRow[]): boolean {
  const key = (r: AssignmentRow) => `${r.role}|${r.where}`;
  const left = new Set(a.map(key));
  const right = new Set(b.map(key));
  return left.size === right.size && [...left].every((k) => right.has(k));
}

/**
 * Does the new set give the client more than it has? True when it holds a role in a place the client does not hold it in now
 * (a new role, or a role in a new place), and that is not the first role of a client that has none, unless that first role is
 * for the whole workspace. The screen says so in plain words before saving.
 */
export function widens(before: readonly AssignmentRow[], after: readonly AssignmentRow[]): boolean {
  const had = new Set(before.map((r) => `${r.role}|${r.where}`));
  return after.some(
    (r) =>
      r.where !== NO_PLACE && !had.has(`${r.role}|${r.where}`) && (before.length > 0 || r.where === TENANT),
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
