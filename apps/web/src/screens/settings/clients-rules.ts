// The rules of registering a service client (M12-25b): what the pasted key may be, which roles a client may be given, and
// what state its keys are in. Plain functions, checked in plain node. The API checks the same things again; this is so a
// private key is stopped before it leaves the page.
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type Role = S['Role'];
export type Client = S['ServiceClient'];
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

/** The roles a person can be given: not the one made for programs. */
export const personRoles = (roles: readonly Role[]): Role[] => roles.filter((r) => !r.for_programs);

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
