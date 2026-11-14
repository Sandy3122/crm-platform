// The pure rules of the Unite connection settings (M3-12), without React or words so they run in plain node
// (unite-rules.test.ts). The page (unite.tsx) puts words on them through the i18n layer.
//
// - How a connection's health is told apart (healthy, sign-in refused, paused, turned off).
// - How the server's field codes for bind, unbind and create are lifted to codes of their own. `live_bookings_exist`
//   means one thing when connecting a Location (bookings made in Scheduling) and the opposite when disconnecting
//   it (bookings from Unite still ahead), and the shared field messages cannot tell the two apart.
// - Small checks the forms make before anything is sent. A credential is never part of any result here.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `?connection=` value is an id and nothing else: anything else is ignored and the list is shown. */
export const isConnectionId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

export type HealthKind = 'healthy' | 'failing' | 'paused' | 'off';

/** `unhealthy` is set only by an authentication failure (src/platform/unite/watch.ts), so "failing" says sign-in refused. */
export function healthKind(c: {
  health: 'healthy' | 'unhealthy' | 'paused';
  state: 'active' | 'disabled';
}): HealthKind {
  if (c.state === 'disabled') return 'off';
  if (c.health === 'unhealthy') return 'failing';
  return c.health === 'paused' ? 'paused' : 'healthy';
}

/** Which of Pause and Resume to offer: Pause while it runs or fails, Resume while it is paused or failing. */
export function healthActions(kind: HealthKind): { pause: boolean; resume: boolean } {
  if (kind === 'off') return { pause: false, resume: false };
  return { pause: kind !== 'paused', resume: kind !== 'healthy' };
}

export type Op = 'create' | 'rotate' | 'bind' | 'unbind' | 'pause' | 'resume' | 'map';

/** A server field code, by action, and the code it is lifted to. */
const LIFT: Partial<Record<Op, Record<string, string>>> = {
  create: { already_exists: 'unite_name_in_use' },
  bind: { live_bookings_exist: 'unite_bind_live_bookings', already_bound: 'unite_already_bound' },
  unbind: { live_bookings_exist: 'unite_unbind_bookings_ahead' },
};

/**
 * A refused answer's body with the known field code lifted to the body's `code` and the field errors dropped, so the
 * screen words it for the action it came from. Any other body is returned as it is. The body is never read for
 * anything but codes: no value is copied out of it.
 */
export function liftRefusal(op: Op, body: unknown): unknown {
  const table = LIFT[op];
  if (!table || !body || typeof body !== 'object') return body;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return body;
  for (const e of errors) {
    const code =
      typeof (e as { code?: unknown })?.code === 'string' ? table[(e as { code: string }).code] : undefined;
    if (code) return { ...(body as object), code, errors: [] };
  }
  return body;
}

export type Check = 'required' | 'tooLong' | null;

/** A required text: empty after trimming is `required`, over `max` characters is `tooLong`. */
export function checkText(value: string, max: number): Check {
  const text = value.trim();
  if (text.length === 0) return 'required';
  return text.length > max ? 'tooLong' : null;
}

export const LIMITS = { name: 120, credential: 500, clinicId: 100 } as const;

/** The Locations a connection can still be bound to here: every Location that is not already bound on it. */
export function freeLocations<L extends { id: string }>(all: readonly L[], boundIds: readonly string[]): L[] {
  const taken = new Set(boundIds);
  return all.filter((l) => !taken.has(l.id));
}

/** The services a visit type may be mapped to: the connection's own fallback service is left out (that is "not mapped"). */
export function mappableServices<S extends { id: string }>(
  all: readonly S[],
  fallbackId: string | null,
): S[] {
  return all.filter((s) => s.id !== fallbackId);
}

/** The Locations first, in the order the API gave the bindings, then the first Location of the tenant: where a time is read. */
export function placeLocationId(boundLocationIds: readonly string[]): string | undefined {
  return boundLocationIds[0];
}
