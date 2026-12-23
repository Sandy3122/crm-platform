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

/** The members of a key that only its owner holds (the API's list as well). Text with any of them, at any depth, is never sent. */
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'r', 't'];
/**
 * What is sent: the required public members of the three accepted key kinds, and only these. The API keeps nothing else
 * (no `kid`, `alg` or `use`), so nothing else leaves the page. A member must be base64url of a size that fits the kind.
 */
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const PUBLIC_KINDS = {
  EC: { fixed: { crv: 'P-256' }, sized: { x: [43, 43], y: [43, 43] } }, // a P-256 coordinate: 32 bytes
  OKP: { fixed: { crv: 'Ed25519' }, sized: { x: [43, 43] } }, // an Ed25519 key: 32 bytes
  RSA: { fixed: {}, sized: { n: [1, 1368], e: [2, 8] } }, // the modulus is measured in bits below; the exponent is short
} as const satisfies Record<
  string,
  { fixed: Record<string, string>; sized: Record<string, readonly [number, number]> }
>;
/** Any private-key block of any label, spacing or dash count (RSA, EC, OpenSSH, SSH2, encrypted, PGP, plain), also an END line alone, and the PuTTY file header. */
const PRIVATE_TEXT = /BEGIN[^\n]*PRIVATE\s+KEY|PRIVATE\s+KEY[^\n]*-{3,}|PuTTY-User-Key-File/i;
/** A member name of a private key written as text that is NOT valid JSON (single quotes, none): the parsed walk cannot see it. */
const PRIVATE_NAME = new RegExp(`(?<![A-Za-z0-9_$])["']?(?:${PRIVATE_MEMBERS.join('|')})["']?\\s*:`);
/** The RSA sizes accepted: 2048 to 8192 bits. */
export const RSA_BITS = { least: 2048, most: 8192 } as const;
const ANY_BLOCK = /-{3,}\s*BEGIN/i;

export type KeyCheck =
  | { ok: true; jwk: PublicJwk }
  | { ok: false; why: 'empty' | 'json' | 'list' | 'pem' | 'private' | 'size' | 'type' };

/** Is there a member of a private key anywhere inside this value, in objects and in lists, at any depth? (No recursion: depth cannot overflow the stack.) */
function holdsPrivate(root: unknown): boolean {
  const todo: unknown[] = [root];
  while (todo.length > 0) {
    const value = todo.pop();
    if (value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      todo.push(...value);
      continue;
    }
    for (const [name, inner] of Object.entries(value)) {
      if (PRIVATE_MEMBERS.includes(name)) return true;
      todo.push(inner);
    }
  }
  return false;
}

/** The size in bits of a base64url number, a leading zero byte not counted (a modulus may carry one). */
function bitsOf(b64url: string): number {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  if (b64.length % 4 === 1) return 0;
  const bytes = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  let i = 0;
  while (i < bytes.length && bytes.charCodeAt(i) === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + Math.floor(Math.log2(bytes.charCodeAt(i))) + 1;
}

/** Does a 'start', an unclear answer or a clear one keep the fields locked? A clear answer is the only thing that unlocks them. */
export type Attempt = 'start' | 'unclear' | 'clear';
export const lockedAfter = (was: boolean, attempt: Attempt): boolean =>
  attempt === 'unclear' ? true : attempt === 'clear' ? false : was;
/** An answer that tells nothing about whether the thing was made: a server failure, or "still being handled". */
export const unclearAnswer = (status: number, code?: string): boolean =>
  status >= 500 || code === 'request_in_progress';

/**
 * The text of the key field: one public key in JSON form (RFC 7517). Anything that is or holds a private key, in any form
 * and wherever it stands in the text, is `private` (the field is cleared and nothing is sent). What is sent is only the
 * required public members of the key's own kind, each of a size that fits it.
 */
export function checkKey(text: string): KeyCheck {
  if (!text.trim()) return { ok: false, why: 'empty' };
  try {
    return check(text);
  } catch {
    // text that no parser or walk can handle (an absurd depth): not a key, nothing is sent
    return { ok: false, why: 'json' };
  }
}

function check(text: string): KeyCheck {
  if (PRIVATE_TEXT.test(text)) return { ok: false, why: 'private' };
  if (ANY_BLOCK.test(text)) return { ok: false, why: 'pem' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not valid JSON, so there is no parsed key to walk: the loose look at the text decides
    return { ok: false, why: PRIVATE_NAME.test(text) ? 'private' : 'json' };
  }
  // valid JSON: the walk through the parsed key decides, not the text (a `kid` such as "client-k:1" is no private member).
  // JSON.parse keeps one value for a repeated name, but the name stays, so {"d":"x","d":null} is still found.
  if (holdsPrivate(parsed)) return { ok: false, why: 'private' };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { ok: false, why: 'json' };
  const key = parsed as Record<string, unknown>;
  if (Array.isArray(key.keys)) return { ok: false, why: 'list' };
  const kind = typeof key.kty === 'string' && Object.hasOwn(PUBLIC_KINDS, key.kty) ? key.kty : null;
  if (!kind) return { ok: false, why: 'type' };
  const { fixed, sized } = PUBLIC_KINDS[kind as keyof typeof PUBLIC_KINDS] as {
    fixed: Record<string, string>;
    sized: Record<string, readonly [number, number]>;
  };
  const jwk: Record<string, string> = { kty: kind };
  for (const [m, want] of Object.entries(fixed)) {
    if (key[m] !== want) return { ok: false, why: 'type' };
    jwk[m] = want;
  }
  for (const [m, [least, most]] of Object.entries(sized)) {
    const v = key[m];
    if (typeof v !== 'string' || !BASE64URL.test(v) || v.length < least || v.length > most)
      return { ok: false, why: 'json' };
    jwk[m] = v;
  }
  if (kind === 'RSA') {
    const bits = bitsOf(jwk.n as string);
    if (bits < RSA_BITS.least || bits > RSA_BITS.most) return { ok: false, why: 'size' };
  }
  return { ok: true, jwk: jwk as unknown as PublicJwk };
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
