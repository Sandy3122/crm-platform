// The rules of the service-client page (M12-25b): which roles a person may be offered and what state a client's keys are in.
// Plain functions, checked in plain node.
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type Role = S['Role'];
export type Client = S['ServiceClient'];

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
