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

export type Op =
  | 'create'
  | 'rotate'
  | 'bind'
  | 'unbind'
  | 'pause'
  | 'resume'
  | 'map'
  | 'schedule'
  | 'syncNow';

/** A server field code, by action, and the code it is lifted to. */
const LIFT: Partial<Record<Op, Record<string, string>>> = {
  create: { already_exists: 'unite_name_in_use' },
  bind: { live_bookings_exist: 'unite_bind_live_bookings', already_bound: 'unite_already_bound' },
  unbind: { live_bookings_exist: 'unite_unbind_bookings_ahead' },
  syncNow: {
    not_healthy: 'unite_sync_not_healthy',
    no_locations: 'unite_sync_no_locations',
    sync_too_soon: 'unite_sync_too_soon',
  },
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

export const LIMITS = { name: 120, credential: 500, token: 4000, clinicId: 100 } as const;

/** An optional text: empty is fine, only over `max` characters is `tooLong`. */
export function checkOptional(value: string, max: number): Check {
  return value.trim().length > max ? 'tooLong' : null;
}

/**
 * The credential part of a create or replace body. The first token is optional and write-only like the key: it goes
 * in only when something was typed, so an empty field adds no field to the request. Nothing here is ever logged.
 */
export function credentialBody(v: { appId: string; appKey: string; initialToken: string }) {
  const token = v.initialToken.trim();
  return {
    app_id: v.appId.trim(),
    app_key: v.appKey.trim(),
    ...(token ? { initial_token: token } : {}),
  };
}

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

/* ---- When to sync (M3-19) ---- */

export type SyncMode = 'continuous' | 'scheduled' | 'manual';

/** Monday first, as the calendar's week (calendar-math.ts `weekDays`). The numbers are ISO weekdays. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const MAX_TIMES = 8;

/** What a connection says about its sync, with the defaults for the fields an older answer leaves out. */
export function syncOf(c: {
  sync_mode?: SyncMode | undefined;
  sync_times?: readonly string[] | undefined;
  sync_days?: readonly number[] | undefined;
}): { mode: SyncMode; times: string[]; days: number[] } {
  const days = c.sync_days && c.sync_days.length > 0 ? [...c.sync_days] : [...WEEKDAYS];
  return {
    mode: c.sync_mode ?? 'continuous',
    times: sortTimes(c.sync_times ?? []),
    days: [...new Set(days)].sort((a, b) => a - b),
  };
}

/** One typed time as `HH:MM` (24 hour): `8:30`, `08:30` and `0830` are accepted. Anything else is null. */
export function normalizeTime(text: string): string | null {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${m[2]}`;
}

/** Times in order of the day, each once. `HH:MM` sorts as text. */
export function sortTimes(times: readonly string[]): string[] {
  return [...new Set(times)].sort();
}

export type TimeCheck = 'required' | 'invalid' | 'duplicate';

/** One check per typed row (null: fine). A repeated time is flagged on its later rows, so the first one stays clean. */
export function checkTimes(rows: readonly string[]): (TimeCheck | null)[] {
  const seen = new Set<string>();
  return rows.map((text) => {
    if (text.trim() === '') return 'required';
    const time = normalizeTime(text);
    if (time === null) return 'invalid';
    if (seen.has(time)) return 'duplicate';
    seen.add(time);
    return null;
  });
}

export type ScheduleInput = { mode: SyncMode; rows: readonly string[]; days: readonly number[] };

/** What stops a Save, before anything is sent. Only a scheduled connection needs times and days. */
export function checkSchedule(input: ScheduleInput): {
  rows: (TimeCheck | null)[];
  times: 'required' | 'too_many' | null;
  days: 'required' | null;
} {
  if (input.mode !== 'scheduled') return { rows: [], times: null, days: null };
  return {
    rows: checkTimes(input.rows),
    times: input.rows.length === 0 ? 'required' : input.rows.length > MAX_TIMES ? 'too_many' : null,
    days: input.days.length === 0 ? 'required' : null,
  };
}

export const scheduleIsClean = (c: ReturnType<typeof checkSchedule>): boolean =>
  c.times === null && c.days === null && c.rows.every((r) => r === null);

/** The request body: times and days go in only for a scheduled connection, sorted and without repeats. */
export function scheduleBody(
  input: ScheduleInput,
): { mode: 'continuous' | 'manual' } | { mode: 'scheduled'; times: string[]; days: number[] } {
  if (input.mode !== 'scheduled') return { mode: input.mode };
  const times = sortTimes(input.rows.map(normalizeTime).filter((t): t is string => t !== null));
  const days = [...new Set(input.days)].sort((a, b) => a - b);
  return { mode: 'scheduled', times, days };
}

/** The shape of the "how it syncs" line, without words: the page words it. `everyDay` is true when all seven days are set. */
export function summaryOf(
  c: Parameters<typeof syncOf>[0],
):
  | { kind: 'continuous' }
  | { kind: 'manual' }
  | { kind: 'scheduled'; times: string[]; days: number[]; everyDay: boolean } {
  const s = syncOf(c);
  if (s.mode === 'continuous') return { kind: 'continuous' };
  if (s.mode === 'manual') return { kind: 'manual' };
  return { kind: 'scheduled', times: s.times, days: s.days, everyDay: s.days.length === WEEKDAYS.length };
}

/** A consecutive run of weekdays (Monday to Friday) as its first and last day, else null. */
export function weekdayRun(days: readonly number[]): { from: number; to: number } | null {
  const first = days[0];
  const last = days[days.length - 1];
  if (first === undefined || last === undefined || days.length < 3) return null;
  return last - first === days.length - 1 ? { from: first, to: last } : null;
}

/** The field codes of a refused answer (field and code only, never a value), by field. Any other body gives nothing. */
export function refusedCodes(body: unknown): Record<string, string> {
  const errors = body && typeof body === 'object' ? (body as { errors?: unknown }).errors : undefined;
  const out: Record<string, string> = {};
  if (!Array.isArray(errors)) return out;
  for (const e of errors) {
    const { field, code } = (e ?? {}) as { field?: unknown; code?: unknown };
    if (typeof field === 'string' && typeof code === 'string' && !(field in out)) out[field] = code;
  }
  return out;
}

/**
 * Whether the form differs from what is saved. A time that cannot be read stays as typed (so it counts as a change),
 * and the times and days of a connection that is not scheduled do not matter.
 */
export function scheduleChanged(input: ScheduleInput, saved: ReturnType<typeof syncOf>): boolean {
  if (input.mode !== saved.mode) return true;
  if (input.mode !== 'scheduled') return false;
  const times = input.rows.map((r) => normalizeTime(r) ?? r.trim()).sort();
  const days = [...input.days].sort((a, b) => a - b);
  return times.join(',') !== [...saved.times].sort().join(',') || days.join(',') !== saved.days.join(',');
}

/** Why Sync now cannot work yet, or null when it can: the state of the connection, then whether a Location is bound. */
export function syncBlock(
  kind: HealthKind,
  boundLocations: number,
): 'paused' | 'failing' | 'off' | 'noLocation' | null {
  if (kind !== 'healthy') return kind;
  return boundLocations === 0 ? 'noLocation' : null;
}
