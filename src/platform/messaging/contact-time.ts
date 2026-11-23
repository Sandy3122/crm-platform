// The contact-time preference (PADR-035, Build for launch; M4-10). A soft rule applied by the one send path to
// deferrable messages only: a deferrable send waits for the next preferred window; replies and transactional messages
// (booking confirmations, changes, reminders for booked visits) are never deferred.
//
// What a tenant configures, all bounded:
//   * per Location, what "morning", "afternoon" and "evening" mean (minutes after local midnight in the Location's
//     time zone; the database keeps each window inside its own bounds and at least an hour long); a Location without
//     its own rows uses DEFAULT_WINDOWS;
//   * the tenant default for a Contact with no preference of their own: a tenant parameter
//     (`messaging.contact_time_default`: 0 any time, 1 morning, 2 afternoon, 3 evening), through the one parameter
//     component (versioned, append-only).
// A Contact's own preference is kept here too (`inbound.contact_time_preference`, written by the contact module's
// route through this component); which Contacts count for a send is the contact module's answer, and the composition
// root joins the two (src/app/send-ports.ts).
//
// Which window applies when a contact point is shared by several Contacts (PADR-035 Stage 09 note: "the most
// restrictive window among those Contacts"), as decided here (M4-10):
//   * `any` restricts nothing: when every Contact allows any time, the send is not deferred;
//   * one named window among them: that window;
//   * several different named windows: the narrowest at the Location (fewest minutes), a tie going to the later one in
//     the day. The windows of a Location never overlap (`windowsInOrder`, checked when they are set), so there is no
//     time that suits everyone; the narrowest is the least intrusive choice.
// Time comes from the caller (the platform clock), never the database.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { ContactWindow } from '../db/schema.ts';
import { localDateTime, zonedToUtc } from '../locale/index.ts';
import {
  currentParameter,
  ParameterCatalogue,
  type ParameterTemplate,
  type ParameterVersion,
  setParameter,
} from '../parameters/index.ts';

export const CONTACT_WINDOWS: readonly ContactWindow[] = ['morning', 'afternoon', 'evening'];
export type ContactTimePreference = ContactWindow | 'any';
export const CONTACT_TIME_PREFERENCES: readonly ContactTimePreference[] = ['any', ...CONTACT_WINDOWS];

export interface WindowRange {
  /** minutes after local midnight, inclusive */
  readonly start: number;
  /** minutes after local midnight, exclusive */
  readonly end: number;
}
export type LocationWindows = Readonly<Record<ContactWindow, WindowRange>>;

export const DEFAULT_WINDOWS: LocationWindows = {
  morning: { start: 9 * 60, end: 12 * 60 },
  afternoon: { start: 12 * 60, end: 17 * 60 },
  evening: { start: 17 * 60, end: 20 * 60 },
};
/** The bounds each window must stay in (the same as the database's check). */
export const WINDOW_BOUNDS: LocationWindows = {
  morning: { start: 6 * 60, end: 13 * 60 },
  afternoon: { start: 11 * 60, end: 18 * 60 },
  evening: { start: 16 * 60, end: 22 * 60 },
};
export const MIN_WINDOW_MINUTES = 60;

export const CONTACT_TIME_DEFAULT_KEY = 'messaging.contact_time_default';
const CODES: readonly ContactTimePreference[] = ['any', 'morning', 'afternoon', 'evening'];
export const CONTACT_TIME_DEFAULT_TEMPLATE: ParameterTemplate = { default: 0, min: 0, max: 3 };
export const contactTimeParameters: ParameterCatalogue = new ParameterCatalogue().register({
  key: CONTACT_TIME_DEFAULT_KEY,
  platformMin: 0,
  platformMax: 3,
  unit: 'count',
});

/** Whether a window range is inside its bounds and long enough (what the database also checks). */
export function windowInBounds(w: ContactWindow, r: WindowRange): boolean {
  const b = WINDOW_BOUNDS[w];
  return (
    Number.isInteger(r.start) &&
    Number.isInteger(r.end) &&
    r.start >= b.start &&
    r.end <= b.end &&
    r.end - r.start >= MIN_WINDOW_MINUTES
  );
}

/** Morning ends before afternoon starts, and afternoon before evening (touching is fine): no two windows overlap. */
export function windowsInOrder(w: LocationWindows): boolean {
  return w.morning.end <= w.afternoon.start && w.afternoon.end <= w.evening.start;
}

/** The windows of a Location: its own rows over the defaults. */
export async function locationWindows(tx: TenantTx, locationId: string): Promise<LocationWindows> {
  const rows = await tx.db
    .selectFrom('inbound.contact_time_window')
    .select(['time_window', 'start_minute', 'end_minute'])
    .where('location_id', '=', locationId)
    .execute();
  const out: Record<ContactWindow, WindowRange> = { ...DEFAULT_WINDOWS };
  for (const r of rows) out[r.time_window] = { start: r.start_minute, end: r.end_minute };
  return out;
}

/** Set one window of a Location (bounds checked by the caller with `windowInBounds`, and by the database). */
export async function setLocationWindow(
  tx: TenantTx,
  clock: Clock,
  locationId: string,
  w: ContactWindow,
  r: WindowRange,
): Promise<void> {
  const now = clock.now();
  await tx.db
    .insertInto('inbound.contact_time_window')
    .values({
      location_id: locationId,
      time_window: w,
      start_minute: r.start,
      end_minute: r.end,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'location_id', 'time_window'])
        .doUpdateSet({ start_minute: r.start, end_minute: r.end, updated_at: now }),
    )
    .execute();
}

/** The tenant default (no version yet = `any`). */
export async function tenantDefaultPreference(tx: TenantTx): Promise<ContactTimePreference> {
  const v = await currentParameter(tx, CONTACT_TIME_DEFAULT_KEY);
  return CODES[v?.value ?? CONTACT_TIME_DEFAULT_TEMPLATE.default] ?? 'any';
}

/** A new version of the tenant default (append-only; a parameter change emits no business event). */
export async function setTenantDefaultPreference(
  tx: TenantTx,
  clock: Clock,
  value: ContactTimePreference,
  membershipId: string | null,
): Promise<ParameterVersion> {
  // one change at a time per tenant and key (the primary key refuses a lost race anyway)
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ${CONTACT_TIME_DEFAULT_KEY}, 0))`.execute(
    tx.db,
  );
  return setParameter(tx, clock, contactTimeParameters, {
    key: CONTACT_TIME_DEFAULT_KEY,
    value: CODES.indexOf(value),
    mode: 'forward',
    template: CONTACT_TIME_DEFAULT_TEMPLATE,
    setByMembership: membershipId,
  });
}

/** The window that applies to the given preferences (one per Contact of the recipient), or undefined for any time. */
export function pickWindow(
  prefs: readonly ContactTimePreference[],
  windows: LocationWindows,
): ContactWindow | undefined {
  const named = [...new Set(prefs.filter((p): p is ContactWindow => p !== 'any'))];
  if (named.length === 0) return undefined;
  return named.sort((a, b) => {
    const la = windows[a].end - windows[a].start;
    const lb = windows[b].end - windows[b].start;
    return la !== lb ? la - lb : windows[b].start - windows[a].start;
  })[0];
}

/**
 * The earliest instant at or after `now` inside the window at the Location: `now` itself when it is inside, otherwise
 * the window's next start (today or the next day), in the Location's time zone (daylight saving through the zone).
 */
export function nextWindowStart(now: Date, timeZone: string, w: WindowRange): Date {
  const local = localDateTime(now, timeZone);
  if (local.minutes >= w.start && local.minutes < w.end) return now;
  const startOn = (y: number, m: number, d: number) =>
    zonedToUtc(y, m, d, Math.floor(w.start / 60), w.start % 60, timeZone);
  if (local.minutes < w.start) return startOn(local.year, local.month, local.day);
  const next = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  return startOn(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

/** The earliest send time of a deferrable message to recipients with these preferences, at this Location. */
export async function earliestByPreference(
  tx: TenantTx,
  a: { locationId: string; prefs: readonly ContactTimePreference[]; now: Date },
): Promise<Date> {
  const loc = await tx.db
    .selectFrom('platform.location')
    .select('time_zone')
    .where('id', '=', a.locationId)
    .executeTakeFirst();
  // "expected record not found" is an error (PADR-019): the send path resolved this Location already
  if (!loc) throw new Error('contact_time: location_missing');
  const windows = await locationWindows(tx, a.locationId);
  const w = pickWindow(a.prefs, windows);
  return w === undefined ? a.now : nextWindowStart(a.now, loc.time_zone, windows[w]);
}

// ---------------------------------------------------------------------------------------------------------------------
// A Contact's own preference (`inbound.contact_time_preference`; the contact module's routes write it through here)

export interface ContactTimeRecord {
  readonly contactId: string;
  /** the Contact's own preference, or undefined when they follow the tenant default */
  readonly preference: ContactTimePreference | undefined;
  readonly updatedBy: string | null;
  readonly updatedAt: Date | null;
}

export async function getContactTimePreference(tx: TenantTx, contactId: string): Promise<ContactTimeRecord> {
  const r = await tx.db
    .selectFrom('inbound.contact_time_preference')
    .select(['time_window', 'updated_by_membership', 'updated_at'])
    .where('contact_id', '=', contactId)
    .executeTakeFirst();
  return {
    contactId,
    preference: r?.time_window,
    updatedBy: r?.updated_by_membership ?? null,
    updatedAt: r?.updated_at ?? null,
  };
}

/** Set the Contact's own preference, or clear it (`null`: follow the tenant default). The caller checked the Contact. */
export async function setContactTimePreference(
  tx: TenantTx,
  clock: Clock,
  contactId: string,
  preference: ContactTimePreference | null,
  membershipId: string | null,
): Promise<ContactTimeRecord> {
  if (preference === null) {
    await tx.db.deleteFrom('inbound.contact_time_preference').where('contact_id', '=', contactId).execute();
    return { contactId, preference: undefined, updatedBy: null, updatedAt: null };
  }
  const now = clock.now();
  await tx.db
    .insertInto('inbound.contact_time_preference')
    .values({
      contact_id: contactId,
      time_window: preference,
      updated_by_membership: membershipId,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'contact_id'])
        .doUpdateSet({ time_window: preference, updated_by_membership: membershipId, updated_at: now }),
    )
    .execute();
  return { contactId, preference, updatedBy: membershipId, updatedAt: now };
}

/** The own preference of each Contact (undefined for one without), in the order given. */
export async function preferencesOf(
  tx: TenantTx,
  contactIds: readonly string[],
): Promise<(ContactTimePreference | undefined)[]> {
  if (contactIds.length === 0) return [];
  const rows = await tx.db
    .selectFrom('inbound.contact_time_preference')
    .select(['contact_id', 'time_window'])
    .where('contact_id', 'in', [...contactIds])
    .execute();
  const by = new Map(rows.map((r) => [r.contact_id, r.time_window]));
  return contactIds.map((id) => by.get(id));
}

/** Erasure (M4-10 review M1): the erased Contacts' own preferences go; answers how many rows were deleted. */
export async function deleteContactTimePreferences(
  tx: TenantTx,
  contactIds: readonly string[],
): Promise<number> {
  if (contactIds.length === 0) return 0;
  const r = await tx.db
    .deleteFrom('inbound.contact_time_preference')
    .where('contact_id', 'in', [...contactIds])
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/**
 * Merge: the loser's preference moves to the survivor when the survivor has none of its own (the survivor's own choice
 * wins); the loser's row is deleted either way. Answers 1 when a preference was moved.
 */
export async function moveContactTimePreference(
  tx: TenantTx,
  clock: Clock,
  loserId: string,
  survivorId: string,
): Promise<number> {
  const loser = await tx.db
    .selectFrom('inbound.contact_time_preference')
    .select(['time_window', 'updated_by_membership'])
    .where('contact_id', '=', loserId)
    .executeTakeFirst();
  if (!loser) return 0;
  const moved = await tx.db
    .insertInto('inbound.contact_time_preference')
    .values({
      contact_id: survivorId,
      time_window: loser.time_window,
      updated_by_membership: loser.updated_by_membership,
      updated_at: clock.now(),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'contact_id']).doNothing())
    .returning('contact_id')
    .executeTakeFirst();
  await tx.db.deleteFrom('inbound.contact_time_preference').where('contact_id', '=', loserId).execute();
  return moved ? 1 : 0;
}
