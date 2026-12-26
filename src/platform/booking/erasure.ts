// Contact erasure and the free text of bookings (M2 audit F2). Staff type three texts about visits: the attendee's
// overbook reason (about that person), and the booking's cancel reason and slot overbook reason (about the booking).
//  - the erased person's own attendee reason is always replaced by the marker;
//  - the booking's two texts are replaced only when EVERY attendee row of the booking (any status) is an erased
//    Contact, counting Contacts erased earlier: while someone else is still on the booking the text stays;
//  - a booking with no attendee rows names no Contact and is left alone.
//  - M12-06b-F1: the visit type text that Unite sent (on the visit's link and in the clinic's visit type map) follows the
//    booking's rule: it goes when every attendee of the visit is erased, and the map's text goes when no visit of a person who
//    is not erased still carries it (see scrubUnusedVisitTypes).
// Only the text changes (flags, statuses and versions stay), so the table CHECKs hold. Callers take this BEFORE the
// service-relationship lock of the same Contacts (see the lock order below). Runs in the erasure's tenant
// transaction; no log lines, and the counts go into the one audit row of the erasure hooks.
import { createHmac, hkdfSync } from 'node:crypto';
import { isProductionEnv } from '../config/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { FingerprintKeys } from '../retention/index.ts';
import { scrubOccupancyReasons } from './occupancy.ts';

export const ERASED_TEXT = 'erased';

/** Which of these Contact ids are erased. Supplied by the composition root (the Contact module owns the status). */
export type ErasedAmong = (contactIds: string[]) => Promise<Set<string>>;

export async function scrubBookingTextOfContacts(
  tx: TenantTx,
  contactIds: string[],
  erasedAmong: ErasedAmong,
  /** the erasure fingerprint keys: an erased visit type text keeps a keyed hash, so the next visit with it finds its service */
  keys?: FingerprintKeys,
): Promise<Record<string, number>> {
  if (contactIds.length === 0) return {};
  // Lock order (migration-reviewer finding): the booking commands lock the Booking, then its rows, then the
  // per-Contact relationship lock. Erasure holds the Contact row already; it locks the person's Bookings here, in id
  // order, BEFORE any booking row and before the relationship lock (the composition root calls this hook first), so
  // the two orders agree. It also serialises two erasures of people on one booking: the second waits, then reads the
  // attendees again (READ COMMITTED) and sees the first one's erased Contact.
  await sql`
    select id from platform.booking
    where id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
    order by id for update`.execute(tx.db);
  const seats = await sql`
    update platform.booking_attendee set overbook_reason = ${ERASED_TEXT}
    where contact_id = any(${contactIds}::uuid[]) and overbook_reason is not null
      and overbook_reason <> ${ERASED_TEXT}`.execute(tx.db);

  const rows = await tx.db
    .selectFrom('platform.booking_attendee as a')
    .innerJoin('platform.booking_attendee as o', 'o.booking_id', 'a.booking_id')
    .select(['a.booking_id', 'o.contact_id'])
    .where('a.contact_id', 'in', contactIds)
    .execute();
  const erasing = new Set(contactIds);
  const others = [...new Set(rows.map((r) => r.contact_id).filter((id) => !erasing.has(id)))];
  const erased = others.length > 0 ? await erasedAmong(others) : new Set<string>();
  const kept = new Set<string>();
  for (const r of rows) if (!erasing.has(r.contact_id) && !erased.has(r.contact_id)) kept.add(r.booking_id);
  const bookingIds = [...new Set(rows.map((r) => r.booking_id))].filter((id) => !kept.has(id));

  let cancelled = 0;
  if (bookingIds.length > 0) {
    const r = await sql`
      update platform.booking set cancel_reason = ${ERASED_TEXT}
      where id = any(${bookingIds}::uuid[]) and cancel_reason is not null
        and cancel_reason <> ${ERASED_TEXT}`.execute(tx.db);
    cancelled = Number(r.numAffectedRows ?? 0);
  }
  // M12-06b-F1: the visit type texts of these visits, and their rows in the visit type map, locked BEFORE the links change, in id
  // order. Two erasures of the last two people with one text then run one after the other: the second sees the first one's
  // link without its text and removes the map's text (unlocked, each would still see the other's link and keep it).
  const texts =
    bookingIds.length === 0
      ? []
      : (
          await sql<{ connection_id: string; text: string }>`
            select distinct unite_connection_id as connection_id, visit_type_raw as text from platform.booking_external_link
             where booking_id = any(${bookingIds}::uuid[]) and visit_type_raw is not null`.execute(tx.db)
        ).rows.map((r) => ({ connectionId: r.connection_id, text: r.text }));
  const visitTypes = await lockVisitTypeTexts(tx, texts);
  // The external link's fingerprint hashes the person's Unite PIN with data that stays in clear on the same row (the
  // time, the doctor, the status): with the PIN as the only unknown it could be guessed back. It is overwritten with a
  // constant; the poll then skips these links (their Contact is erased). The raw visit type goes when every attendee of the
  // visit is erased (the rule of the cancel reason above): while another person is on the visit it is that person's too.
  const links = await sql`
    update platform.booking_external_link
       set fingerprint = ${ERASED_TEXT},
           visit_type_raw = case when booking_id = any(${bookingIds}::uuid[]) then null else visit_type_raw end
    where booking_id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
      and (fingerprint <> ${ERASED_TEXT} or (booking_id = any(${bookingIds}::uuid[]) and visit_type_raw is not null))`.execute(
    tx.db,
  );
  // a change to Unite that is still kept for these visits names the visit type too (no code fills it today)
  const changes =
    bookingIds.length === 0
      ? 0
      : Number(
          (
            await sql`
              update platform.external_operation set change = change - 'visit_type'
               where booking_id = any(${bookingIds}::uuid[]) and change ? 'visit_type'`.execute(tx.db)
          ).numAffectedRows ?? 0,
        );
  // the same hash sits on the write records of these bookings (the fresh read before a write): overwritten the same way
  const ops = await sql`
    update platform.external_operation set fresh_fingerprint = ${ERASED_TEXT}
    where booking_id in (select booking_id from platform.booking_attendee where contact_id = any(${contactIds}::uuid[]))
      and fresh_fingerprint is distinct from ${ERASED_TEXT}`.execute(tx.db);
  return {
    visit_type_texts: await scrubUnusedVisitTypes(tx, visitTypes, keys),
    external_operation_visit_types: changes,
    external_operation_fingerprints: Number(ops.numAffectedRows ?? 0),
    external_link_fingerprints: Number(links.numAffectedRows ?? 0),
    booking_seat_reasons: Number(seats.numAffectedRows ?? 0),
    booking_cancel_reasons: cancelled,
    booking_slot_reasons: await scrubOccupancyReasons(tx, bookingIds, ERASED_TEXT),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// M12-06b-F1: the visit type map (`platform.unite_visit_type_map`). Its key is the text exactly as Unite sent it, trimmed (the
// sync's #serviceFor), and staff map it to a service. Free text can name a person, so after an erasure a text that no visit of a
// person who is not erased still carries is replaced by `erased:<keyed hash of the text>`. The hash is an HMAC with a key of the
// business (HKDF of its erasure fingerprint key, with its own label: never comparable with any other hash), so the next visit
// with the same text, of another person, finds the row again, gets its text back and keeps the staff's mapping (unite-sync.ts).
// The row and its service stay. After a move to a new tenant id the hash differs: such a visit gets the fallback service until
// staff map it again. Without a key (development only; production refuses) the row id stands in for the hash.
// ---------------------------------------------------------------------------------------------------------------------

/** A visit type text as a link holds it (`visit_type_raw`), with the connection it came through. */
export interface VisitTypeText {
  connectionId: string;
  text: string;
}

/** The map's key for a link's text: trimmed as the sync does; an empty text maps to `(none)`, which names nobody. */
const mapKeyOf = (text: string): string | null => {
  const k = text.trim().slice(0, 200);
  return k.length > 0 ? k : null;
};
/** One string for a connection and a key (a NUL cannot be in either). */
export const visitTypeKey = (connectionId: string, text: string): string | null => {
  const k = mapKeyOf(text);
  return k === null ? null : `${connectionId}\u0000${k}`;
};

/** A map row whose text an erasure replaced (a keyed hash, or a row id without a key). Never matched by its plain text. */
export const isErasedVisitType = (raw: string): boolean =>
  /^erased:(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(raw);

const hashKeys = new WeakMap<FingerprintKeys, Map<string, Buffer>>();
function hashKeyOf(keys: FingerprintKeys, tenantId: string, version: number): Buffer {
  const known = hashKeys.get(keys) ?? new Map<string, Buffer>();
  hashKeys.set(keys, known);
  const id = `${version}:${tenantId}`;
  let k = known.get(id);
  if (!k) {
    k = Buffer.from(
      hkdfSync('sha256', keys.forTenant(tenantId, version), 'crm.visit_type_erased.v1', tenantId, 32),
    );
    known.set(id, k);
  }
  return k;
}
/** The text an erasure leaves for a visit type of this business (`text` is the map's key: trimmed, at most 200). */
export const erasedVisitTypeText = (
  keys: FingerprintKeys,
  tenantId: string,
  text: string,
  version: number = keys.current,
): string =>
  `erased:${createHmac('sha256', hashKeyOf(keys, tenantId, version))
    .update(text, 'utf8')
    .digest('hex')}`;
/** Every form it can have here: one per configured key version, current first (a rotated root keeps finding older rows). */
export const erasedVisitTypeTexts = (keys: FingerprintKeys, tenantId: string, text: string): string[] =>
  keys.versions.map((v) => erasedVisitTypeText(keys, tenantId, text, v));

export interface LockedVisitType {
  id: string;
  unite_connection_id: string;
  raw_value: string;
}

/** Locks the map rows of these texts, in id order (two erasures then wait for each other). */
export async function lockVisitTypeTexts(
  tx: TenantTx,
  texts: readonly VisitTypeText[],
): Promise<LockedVisitType[]> {
  const pairs = new Map<string, { c: string; v: string }>();
  for (const t of texts) {
    const k = visitTypeKey(t.connectionId, t.text);
    if (k !== null) pairs.set(k, { c: t.connectionId, v: mapKeyOf(t.text) as string });
  }
  if (pairs.size === 0) return [];
  const r = await sql<LockedVisitType>`
    select m.id, m.unite_connection_id, m.raw_value from platform.unite_visit_type_map m
      join jsonb_to_recordset(${JSON.stringify([...pairs.values()])}::jsonb) as x(c uuid, v text)
        on m.unite_connection_id = x.c and m.raw_value = x.v
     order by m.id
       for update of m`.execute(tx.db);
  return r.rows.filter((m) => !isErasedVisitType(m.raw_value));
}

// the whitespace JavaScript's trim() removes (the sync trims with it), for PostgreSQL's regular expressions
const WS = '[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const TRIM = `^${WS}+|${WS}+$`;

/**
 * Replaces the text of each locked map row that no link still carries (a link keeps its text only while a person on its visit is
 * not erased). `inUse`: keys (`visitTypeKey`) the caller knows to be in use elsewhere (the restore: exported visits not loaded
 * yet). Returns how many texts were replaced.
 */
export async function scrubUnusedVisitTypes(
  tx: TenantTx,
  locked: readonly LockedVisitType[],
  keys: FingerprintKeys | undefined,
  inUse: ReadonlySet<string> = new Set(),
): Promise<number> {
  const ids = locked
    .filter((m) => !inUse.has(visitTypeKey(m.unite_connection_id, m.raw_value) ?? ''))
    .map((m) => m.id);
  if (ids.length === 0) return 0;
  // the rows are locked: what no link carries now stays so until this transaction ends
  const unused = await sql<LockedVisitType>`
    select m.id, m.unite_connection_id, m.raw_value from platform.unite_visit_type_map m
     where m.id = any(${ids}::uuid[])
       and not exists (
         select 1 from platform.booking_external_link l
          where l.unite_connection_id = m.unite_connection_id and l.visit_type_raw is not null
            and strpos(l.visit_type_raw, m.raw_value) > 0
            and left(regexp_replace(l.visit_type_raw, ${TRIM}, '', 'g'), 200) = m.raw_value)
     order by m.id`.execute(tx.db);
  if (unused.rows.length === 0) return 0;
  if (!keys && isProductionEnv()) throw new Error('no fingerprint key configured; erasure refused');
  const wanted = unused.rows.map((m) => ({
    id: m.id,
    c: m.unite_connection_id,
    v: keys ? erasedVisitTypeText(keys, tx.tenantId, m.raw_value) : `${ERASED_TEXT}:${m.id}`,
  }));
  // the same text erased before and seen again under a row of its own (made without a key): that row keeps the hash, this one
  // takes its id, so the unique rule of the connection holds and the text goes all the same
  const taken = await sql<{ c: string; v: string }>`
    select unite_connection_id as c, raw_value as v from platform.unite_visit_type_map
     where raw_value = any(${wanted.map((w) => w.v)}::text[])`.execute(tx.db);
  const clash = new Set(taken.rows.map((x) => `${x.c}|${x.v}`));
  const list = wanted.map((w) => (clash.has(`${w.c}|${w.v}`) ? { ...w, v: `${ERASED_TEXT}:${w.id}` } : w));
  const r = await sql`
    update platform.unite_visit_type_map m set raw_value = x.v
      from jsonb_to_recordset(${JSON.stringify(list)}::jsonb) as x(id uuid, v text)
     where m.id = x.id`.execute(tx.db);
  return Number(r.numAffectedRows ?? 0);
}
