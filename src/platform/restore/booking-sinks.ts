// The booking details (M12-06a; PADR-061, 021 step 4): resource types, the doctor, room or chair of each visit with its slot,
// and the hours and rules that decide what can be booked.
//
// The database's guard against a double booking sees slots, not visits: a visit loaded without its slot looks free. So
//  - links and slots are written in the transaction of their booking (`into`): a load that stops leaves no visit without them;
//  - a link or slot that was lost while its booking stayed comes back only when the booking is as it was in the export (same
//    version). A visit moved or cancelled since would otherwise block its old time;
//  - a slot whose time was given to another visit meanwhile is written as overbooked (restoreSlots) and listed on every run.
// Visits that Unite runs have a link and no slot, as before.

import { ERASED_TEXT } from '../booking/erasure.ts';
import { bookingDetailSources } from '../booking/export-sources.ts';
import {
  dropLapsedHolds,
  type ExportedSlot,
  lockResources,
  RESTORED_SLOT_TAKEN,
  restoreSlots,
} from '../booking/occupancy.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { erasedRootsAmong } from '../retention/index.ts';
import { changedSince } from './changed-since.ts';
import {
  type LoadCtx,
  type LoadResult,
  type Requirement,
  type RestoreAttention,
  type RestoreSink,
  sourceOf,
  tableSink,
} from './core.ts';
import { keepingOut } from './keep-out.ts';

type Row = Record<string, unknown>;
const src = (entity: string) => sourceOf(bookingDetailSources, entity);
const LOCATION = 'platform.location';
const RESOURCE = 'platform.bookable_resource';
const BOOKING = { column: 'booking_id', table: 'platform.booking' };
const LINKS = 'visit_resources';
const SLOTS = 'visit_slots';

const exported = (ctx: LoadCtx, entity: string): readonly Row[] => ctx.exportRows.get(entity) ?? [];

/** The rows of an exported entity by the value of a column. Made once per file: every batch asks, and a clinic has many visits. */
const indexes = new WeakMap<readonly Row[], Map<string, Map<string, Row[]>>>();
function exportedWith(ctx: LoadCtx, entity: string, column: string, values: ReadonlySet<string>): Row[] {
  const rows = exported(ctx, entity);
  const known = indexes.get(rows) ?? new Map<string, Map<string, Row[]>>();
  indexes.set(rows, known);
  let index = known.get(column);
  if (!index) {
    index = new Map();
    for (const row of rows) {
      const value = String(row[column]);
      const same = index.get(value);
      if (same) same.push(row);
      else index.set(value, [row]);
    }
    known.set(column, index);
  }
  return [...values].flatMap((v) => index.get(v) ?? []);
}
const NOTHING: LoadResult = { eligible: 0, inserted: 0, present: 0, changed: [] };
const listed = (code: string, ids: string[]): Record<string, RestoreAttention> =>
  ids.length > 0 ? { [code]: { count: ids.length, ids: [...new Set(ids)] } } : {};

/**
 * Hours, breaks, closures and rules. Staff change them by removing rows and adding others, so an old row is written only when
 * the doctor, room, service or Location it belongs to was not changed since the export: a Saturday the clinic closed stays
 * closed. What stays out is listed.
 */
function scheduleSink(
  entity: string,
  parent: string,
  auditType: 'booking_service' | 'bookable_resource' | 'location_schedule',
  requires: readonly Requirement[],
): RestoreSink {
  const source = src(entity);
  // the same line is here already: nothing is lost
  return keepingOut(tableSink(source, { stage: 2, skipAnyConflict: true, requires }), source, {
    async keepOut(tx, rows, ctx) {
      const changed = await changedSince(
        tx,
        ctx,
        auditType,
        rows.map((r) => String(r[parent])),
      );
      return (r) => changed.has(String(r[parent]));
    },
    attention: (_tx, out) =>
      listed(
        'schedule_changed_since',
        out.map((r) => String(r[parent])),
      ),
  });
}

const linkWriter = tableSink(src(LINKS), {
  stage: 3,
  // the visit has this doctor, room or chair already
  skipAnyConflict: true,
  requires: [BOOKING, { column: 'resource_id', table: RESOURCE }],
});

/** The reason text of a slot can be about the visit's people: when all of them are erased, only the marker comes back. */
async function withoutErasedText(
  tx: TenantTx,
  slots: readonly ExportedSlot[],
  bookingOf: ReadonlyMap<string, string>,
  ctx: LoadCtx,
): Promise<ExportedSlot[]> {
  const bookings = new Set(
    slots.filter((s) => s.overbook_reason !== null).map((s) => String(bookingOf.get(s.booking_resource_id))),
  );
  if (bookings.size === 0) return [...slots];
  const live = await sql<{ booking_id: string; contact_id: string }>`
    select booking_id, contact_id from platform.booking_attendee
     where booking_id = any(${[...bookings]}::uuid[])`.execute(tx.db);
  const people = new Map<unknown, string[]>();
  for (const a of [...live.rows, ...exportedWith(ctx, 'booking_attendees', 'booking_id', bookings)])
    people.set(a.booking_id, [...(people.get(a.booking_id) ?? []), String(a.contact_id)]);
  const erased = await erasedRootsAmong(tx, [...new Set([...people.values()].flat())]);
  return slots.map((s) => {
    const own = people.get(bookingOf.get(s.booking_resource_id)) ?? [];
    const all = own.length > 0 && own.every((id) => erased.has(id));
    return s.overbook_reason !== null && all ? { ...s, overbook_reason: ERASED_TEXT } : s;
  });
}

/** Writes the exported slots of these links, where the link is in the target and has none. */
async function writeSlots(tx: TenantTx, linkIds: ReadonlySet<string>, ctx: LoadCtx): Promise<void> {
  const wanted = exportedWith(ctx, SLOTS, 'booking_resource_id', linkIds);
  if (wanted.length === 0) return;
  const links = await sql<{ id: string; resource_id: string; booking_id: string }>`
    select id, resource_id, booking_id from platform.booking_resource
     where id = any(${wanted.map((s) => String(s.booking_resource_id))}::uuid[])`.execute(tx.db);
  const link = new Map(links.rows.map((l) => [l.id, l]));
  const slots = await withoutErasedText(
    tx,
    (wanted as unknown as ExportedSlot[]).filter(
      (s) => link.get(s.booking_resource_id)?.resource_id === s.resource_id,
    ),
    new Map(links.rows.map((l) => [l.id, l.booking_id])),
    ctx,
  );
  const resources = [...new Set(slots.map((s) => s.resource_id))];
  if (resources.length === 0) return;
  const locked = await lockResources(tx, resources);
  await dropLapsedHolds(tx, { now: () => ctx.now }, resources);
  await restoreSlots(tx, locked, slots);
}

/** The version each of these bookings had in the export. */
function exportedVersions(ctx: LoadCtx, bookingIds: ReadonlySet<string>): Map<string, number> {
  return new Map(
    exportedWith(ctx, 'bookings', 'id', bookingIds).map((b) => [String(b.id), Number(b.version)]),
  );
}

interface LinkState {
  id: string;
  booking_id: string;
  resource: boolean;
  here: boolean;
  version: number;
  /** a visit still to come */
  coming: boolean;
}

/** The exported links whose booking is in the target. */
async function linkStates(tx: TenantTx, rows: readonly Row[], ctx: LoadCtx): Promise<LinkState[]> {
  const r = await sql<LinkState>`
    select r.id, r.booking_id, b.version, b.status = 'booked' and b.ends_at > ${ctx.now} as coming,
           exists (select 1 from platform.bookable_resource p where p.id = r.resource_id) as resource,
           exists (select 1 from platform.booking_resource l where l.id = r.id) as here
      from jsonb_populate_recordset(null::platform.booking_resource, ${JSON.stringify(rows)}::jsonb) r
      join platform.booking b on b.id = r.booking_id`.execute(tx.db);
  return r.rows;
}

const visitResourceSink: RestoreSink = {
  entity: LINKS,
  stage: 3,
  erasedRefs: [],
  columns: linkWriter.columns as readonly string[],
  into: { column: 'booking_id', entity: 'bookings' },
  async loadInto(tx, bookingIds, ctx) {
    await linkWriter.load(tx, exportedWith(ctx, LINKS, 'booking_id', new Set(bookingIds)), ctx);
  },
  async load(tx, rows, ctx) {
    if (rows.length === 0) return NOTHING;
    const states = await linkStates(tx, rows, ctx);
    const ours = new Set(ctx.inserted.get('bookings') ?? []);
    const then = exportedVersions(ctx, new Set(states.map((s) => s.booking_id)));
    const lost = new Set(
      states.filter((s) => !s.here && s.resource && then.get(s.booking_id) === s.version).map((s) => s.id),
    );
    const back = await linkWriter.load(
      tx,
      rows.filter((l) => lost.has(String(l.id))),
      ctx,
    );
    const written = new Set(back.ids ?? []);
    // in this transaction too: a link that came back is never without its slot
    await writeSlots(tx, written, ctx);
    const here = states.filter((s) => s.here);
    return {
      // a link whose booking, doctor or room is not here counts as missing a reference
      eligible: states.filter((s) => s.here || s.resource).length,
      inserted: here.filter((s) => ours.has(s.booking_id)).length + written.size,
      present: here.filter((s) => !ours.has(s.booking_id)).length,
      changed: [],
      ids: [...written],
      attention: listed(
        'booking_slot_not_restored',
        states.filter((s) => s.coming && !s.here && !written.has(s.id)).map((s) => s.booking_id),
      ),
    };
  },
};

interface SlotState extends Omit<LinkState, 'resource' | 'id'> {
  link_id: string;
  /** the slot does not hold the time of the visit: it was moved or cancelled while the export was being written */
  other_time: boolean;
  /** RESTORED_SLOT_TAKEN is on it, and it still counts */
  taken: boolean;
}

/** The exported slots whose link is in the target. */
async function slotStates(tx: TenantTx, rows: readonly Row[], ctx: LoadCtx): Promise<SlotState[]> {
  const r = await sql<SlotState>`
    select l.id as link_id, l.booking_id, b.version, b.status = 'booked' and b.ends_at > ${ctx.now} as coming,
           h.id is not null as here,
           h.id is not null and not (h.active and h.occupied @> tstzrange(b.starts_at, b.ends_at, '[)')) as other_time,
           coalesce(h.active and h.overbook_reason = ${RESTORED_SLOT_TAKEN}, false) as taken
      from jsonb_populate_recordset(null::platform.resource_occupancy, ${JSON.stringify(rows)}::jsonb) r
      join platform.booking_resource l on l.id = r.booking_resource_id and l.resource_id = r.resource_id
      join platform.booking b on b.id = l.booking_id
      left join platform.resource_occupancy h on h.booking_resource_id = l.id`.execute(tx.db);
  return r.rows;
}

const visitSlotSink: RestoreSink = {
  entity: SLOTS,
  stage: 3,
  erasedRefs: [],
  columns: src(SLOTS).columns as readonly string[],
  // the slot names its booking through the link; the links of the same bookings are written just before (order of the names)
  into: { column: 'booking_resource_id', entity: 'bookings' },
  async loadInto(tx, bookingIds, ctx) {
    const links = exportedWith(ctx, LINKS, 'booking_id', new Set(bookingIds));
    await writeSlots(tx, new Set(links.map((l) => String(l.id))), ctx);
  },
  async load(tx, rows, ctx) {
    if (rows.length === 0) return NOTHING;
    const before = await slotStates(tx, rows, ctx);
    const then = exportedVersions(ctx, new Set(before.map((s) => s.booking_id)));
    const lost = before.filter((s) => !s.here && then.get(s.booking_id) === s.version);
    await writeSlots(tx, new Set(lost.map((s) => s.link_id)), ctx);
    const now = lost.length > 0 ? await slotStates(tx, rows, ctx) : before;
    const ourBookings = new Set(ctx.inserted.get('bookings') ?? []);
    const ourLinks = new Set([...(ctx.inserted.get(LINKS) ?? []), ...lost.map((s) => s.link_id)]);
    const here = now.filter((s) => s.here);
    const inserted = here.filter((s) => ourBookings.has(s.booking_id) || ourLinks.has(s.link_id)).length;
    return {
      eligible: now.length,
      inserted,
      present: here.length - inserted,
      changed: [],
      attention: {
        ...listed(
          'booking_slot_taken',
          now.filter((s) => s.taken).map((s) => s.booking_id),
        ),
        ...listed(
          'booking_slot_not_restored',
          now.filter((s) => s.coming && (!s.here || s.other_time)).map((s) => s.booking_id),
        ),
      },
    };
  },
};

/**
 * The doctors, rooms and chairs. One whose type is not here stays out: an export of format 1 to 4 holds no types. The files are
 * read one after the other (this one first), so a type that is gone by then would do the same. Listed, never in silence.
 */
export const listingLostTypes = (base: RestoreSink): RestoreSink => ({
  ...base,
  async load(tx, rows, ctx) {
    const loaded = await base.load(tx, rows, ctx);
    const typed = rows.filter((r) => typeof r.resource_type_id === 'string');
    if (typed.length === 0) return loaded;
    const r = await sql<{ id: string }>`
      select r.id from jsonb_populate_recordset(null::platform.bookable_resource, ${JSON.stringify(typed)}::jsonb) r
       where not exists (select 1 from platform.resource_type p where p.id = r.resource_type_id)
         and not exists (select 1 from platform.bookable_resource h where h.id = r.id)
       order by 1`.execute(tx.db);
    const lost = listed(
      'resource_type_missing',
      r.rows.map((x) => x.id),
    );
    return { ...loaded, attention: { ...loaded.attention, ...lost } };
  },
});

/**
 * The visits. An export of format 1 to 4 holds no slots, so a visit it brings back has none and its time looks free: listed. Not
 * a visit that Unite runs and that still has its doctor: those never have a slot here.
 */
export const listingWithoutSlot = (base: RestoreSink): RestoreSink => ({
  ...base,
  async load(tx, rows, ctx) {
    const loaded = await base.load(tx, rows, ctx);
    if (rows.length === 0 || ctx.exportRows.has(SLOTS)) return loaded;
    const ids = new Set(rows.map((r) => String(r.id)));
    const unite = exportedWith(ctx, 'booking_external_links', 'booking_id', ids).map((l) => l.booking_id);
    const r = await sql<{ id: string }>`
      select b.id from platform.booking b
       where b.id = any(${[...ids]}::uuid[]) and b.status = 'booked' and b.ends_at > ${ctx.now}
         and not exists (select 1 from platform.booking_resource l
                           join platform.resource_occupancy o on o.booking_resource_id = l.id and o.active
                          where l.booking_id = b.id)
         and not (exists (select 1 from platform.booking_resource l where l.booking_id = b.id)
                  and (b.id = any(${unite}::uuid[])
                       or exists (select 1 from platform.booking_external_link x where x.booking_id = b.id)))
       order by 1`.execute(tx.db);
    const without = listed(
      'visit_without_slot',
      r.rows.map((x) => x.id),
    );
    return { ...loaded, attention: { ...loaded.attention, ...without } };
  },
});

export const bookingDetailSinks: readonly RestoreSink[] = [
  // before the doctors, rooms and chairs (stage 1), which name their type
  // same name: the kind that is here stays, and what named the other one is listed
  tableSink(src('resource_types'), { stage: 0, skipAnyConflict: true, feed: 'resource_type' }),
  visitResourceSink,
  visitSlotSink,
  scheduleSink('service_eligibility', 'service_id', 'booking_service', [
    { column: 'service_id', table: 'platform.booking_service' },
    { column: 'resource_type_id', table: 'platform.resource_type' },
    { column: 'resource_id', table: RESOURCE },
  ]),
  scheduleSink('resource_working_hours', 'resource_id', 'bookable_resource', [
    { column: 'resource_id', table: RESOURCE },
    { column: 'location_id', table: LOCATION },
  ]),
  scheduleSink('resource_breaks', 'resource_id', 'bookable_resource', [
    { column: 'resource_id', table: RESOURCE },
  ]),
  scheduleSink('resource_time_off', 'resource_id', 'bookable_resource', [
    { column: 'resource_id', table: RESOURCE },
  ]),
  ...['location_opening_hours', 'location_closures', 'location_booking_rules'].map((entity) =>
    scheduleSink(entity, 'location_id', 'location_schedule', [{ column: 'location_id', table: LOCATION }]),
  ),
];
