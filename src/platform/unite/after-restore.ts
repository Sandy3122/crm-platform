// The polls after a restore or a move (M12-02b). A Location that was not compared with Unite before its clinic reopened still
// holds the visits of the export: its first poll would tell the workflows about every difference, and a patient would get a
// second message about a cancellation. So that poll applies QUIETLY: origin `restore`, no business event, and the changes are
// listed for staff. No operator has to remember this, and nothing marks a Location as "quiet": it is quiet until it is proven
// compared, so a crash, a failed read or a paused connection leaves it quiet.
//
// It holds for a Location a load wrote Unite visits into (`unite.restore_loaded`), not for one connected later. When that one row
// is lost, the change feed still says which visits a load wrote, for the 30 days it keeps (M12-02c).
//
// Proof is an audit row written in the transaction that applied the answer. It must be from the last load into the Location
// or later: by the count of loads begun, by the stay in maintenance, and by the time Unite was asked.
//  * a complete read before the reopening (`unite.restore_read`) covers every window;
//  * a window's own quiet poll (`unite.restore_poll`) covers that window for the range it read. The ranges move on by a day:
//    until a wide window (nightly or sweep) was applied quietly too, a new day's range is applied quietly once more, because
//    its last day may hold a visit no window has compared yet.
// Audit rows can be lost in the disaster, or come back with an export. So the rows must agree with the tenant's own row (its last
// restore) and with each other; when they do not, every Location is quiet until it has a proof from now.
// A tenant that nothing was ever loaded into: one read that answers so, and the poll is as it always was.
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { OPENING, REOPENING } from '../tenancy/connection-gap.ts';
import { lastRestoreStay, loadSpans, loadsBegun } from '../tenancy/restore-marker.ts';
import { UNITE_RESTORE_READ } from '../tenancy/unite-locations.ts';
import type { WindowKind } from './windows.ts';

export const UNITE_RESTORE_POLL = 'unite.restore_poll';
const UNITE_RESTORE_LOADED = 'unite.restore_loaded';
const UNITE_RESTORE_QUIET = 'unite.restore_quiet';

interface PolledWindow {
  locationId: string;
  window: WindowKind;
  range: { from: string; to: string };
}
const day = (local: string): string => local.slice(0, 10);

interface Proof {
  action: string;
  window: WindowKind | null;
  from: string | null;
  to: string | null;
}

/**
 * Whether visits from Unite are at this Location exactly as a load wrote them. One that changed since may have come from another
 * Location, so it says nothing about this one.
 */
async function holdsLoadedVisits(tx: TenantTx, locationId: string): Promise<boolean> {
  // asked at every poll of a Location without the row: so only the entries between the start and the end of each load are read
  for (const { from, to } of await loadSpans(tx)) {
    const r = await sql`
      select 1 from platform.change_entry c
        join platform.booking b on b.id = c.entity_id and b.version = c.entity_version
       where c.id > ${from}::uuid and c.id < ${to}::uuid
         and c.entity_type = 'booking' and c.origin = 'restore' and b.location_id = ${locationId}
         and exists (select 1 from platform.booking_external_link l where l.booking_id = b.id)
       limit 1`.execute(tx.db);
    if (r.rows.length > 0) return true;
  }
  return false;
}

/** What proves that a Location was compared since the last load into it; null: nothing has to be proven. */
async function proofsOf(
  tx: TenantTx,
  locationId: string,
): Promise<{ loads: number; proofs: Proof[] } | null> {
  const s = await loadsBegun(tx);
  if (s.loads === 0 && s.agree) return null;
  const last = await sql<{ restores: number; mode_changes: number; loaded_at: string }>`
    select (data ->> 'restores')::int as restores, (data ->> 'mode_changes')::int as mode_changes,
           data ->> 'loaded_at' as loaded_at
      from platform.audit_log
     where entity_type = 'location' and entity_id = ${locationId} and action = ${UNITE_RESTORE_LOADED}
       and data ->> 'tenant' = ${tx.tenantId}
     order by 1 desc, 2 desc limit 1`.execute(tx.db);
  const loaded = last.rows[0];
  if (s.agree && !loaded && !(await holdsLoadedVisits(tx, locationId))) return null;
  let since = { restores: s.loads, stay: s.modeChanges, at: s.lastRestoreAt };
  if (s.agree)
    since = loaded
      ? { restores: loaded.restores, stay: loaded.mode_changes, at: new Date(loaded.loaded_at) }
      : // the row is lost, the rows about the loads are not: a proof since the last of them counts
        { ...since, stay: (await lastRestoreStay(tx)) ?? s.modeChanges };
  const r = await sql<Proof>`
    select action, data ->> 'window' as window, data ->> 'from' as from, data ->> 'to' as to
      from platform.audit_log
     where entity_type = 'location' and entity_id = ${locationId}
       and action in (${UNITE_RESTORE_READ}, ${UNITE_RESTORE_POLL})
       and data ->> 'result' = 'complete' and data ->> 'tenant' = ${tx.tenantId}
       and (data ->> 'restores')::int between ${since.restores} and ${s.loads}
       and (data ->> 'mode_changes')::int between ${since.stay} and ${s.modeChanges}
       and (data ->> 'asked_at')::timestamptz >= coalesce(${since.at}::timestamptz, '-infinity')`.execute(
    tx.db,
  );
  return { loads: s.loads, proofs: r.rows };
}
const isWide = (p: Proof): boolean => p.window === 'nightly' || p.window === 'sweep';

/** How many loads began, when this poll must apply quietly; null: an ordinary poll. Call it in the applying transaction. */
export async function quietAfterRestore(tx: TenantTx, w: PolledWindow): Promise<number | null> {
  const p = await proofsOf(tx, w.locationId);
  if (!p || p.proofs.some((x) => x.action === UNITE_RESTORE_READ)) return null;
  const own = p.proofs.filter((x) => x.window === w.window);
  const covered =
    own.length > 0 &&
    (p.proofs.some(isWide) || own.some((x) => x.from === day(w.range.from) && x.to === day(w.range.to)));
  return covered ? null : p.loads;
}

/** A nightly window comes round once a day, a little later each time: it gets a second day. */
const WIDE_GRACE_MS = 24 * 60 * 60_000;
export const QUIET_ALERT_AFTER_MS = 24 * 60 * 60_000;

/**
 * For the watch of a connection, which stands still in maintenance, and for `quietWithoutWatch`: the Locations that are still quiet
 * a day after the reopening, each once per load and reopening. The first look after the reopening is remembered as an audit row, so the
 * day is measured with one clock.
 */
export async function quietTooLong(
  tx: TenantTx,
  locationIds: readonly string[],
  now: Date,
): Promise<{ locationId: string; hours: number }[]> {
  const late: { locationId: string; hours: number }[] = [];
  for (const locationId of locationIds) {
    const p = await proofsOf(tx, locationId);
    if (!p || p.proofs.some((x) => x.action === UNITE_RESTORE_READ)) continue;
    const short = (['near', 'recent', 'far'] as const).every((k) => p.proofs.some((x) => x.window === k));
    const wide = p.proofs.some(isWide);
    if (short && wide) continue;
    const t = await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow();
    const seen = await sql<{ result: string; since: string }>`
      select data ->> 'result' as result, data ->> 'since' as since from platform.audit_log
       where entity_type = 'location' and entity_id = ${locationId} and action = ${UNITE_RESTORE_QUIET}
         and data ->> 'tenant' = ${tx.tenantId} and data ->> 'restores' = ${String(p.loads)}
         and data ->> 'mode_changes' = ${String(t.mode_changes)}`.execute(tx.db);
    const note = (result: 'seen' | 'alerted', since: Date) =>
      audit(tx, {
        actorType: 'system',
        actorId: null,
        action: UNITE_RESTORE_QUIET,
        entityType: 'location',
        entityId: locationId,
        correlationId: uuidv7(),
        data: {
          tenant: tx.tenantId,
          mode_changes: t.mode_changes,
          restores: p.loads,
          result,
          since: since.toISOString(),
        },
      });
    const first = seen.rows[0];
    if (!first) await note('seen', now);
    if (!first || seen.rows.some((x) => x.result === 'alerted')) continue;
    const since = new Date(first.since);
    const quietMs = now.getTime() - since.getTime();
    if (quietMs < QUIET_ALERT_AFTER_MS + (short ? WIDE_GRACE_MS : 0)) continue;
    await note('alerted', since);
    late.push({ locationId, hours: Math.floor(quietMs / 3_600_000) });
  }
  return late;
}

/**
 * The worker's hourly call for each runnable tenant (M12-02c, criterion 14): the same for Locations no watch looks at, because their
 * Unite connection is switched off or gone. Only those with a visit from Unite still to come, and not one the operator opened as
 * a calendar of our own (`not_on_unite` in the row of the opening).
 */
export async function quietWithoutWatch(
  tx: TenantTx,
  now: Date,
): Promise<{ locationId: string; hours: number }[]> {
  const stay = await lastRestoreStay(tx);
  if (stay === null) return [];
  const r = await sql<{ id: string }>`
    select l.id from platform.location l join platform.tenant t on t.id = l.tenant_id
     where t.mode = 'normal'
       and not exists (select 1 from platform.location_booking_connection b
                         join platform.unite_connection c on c.id = b.unite_connection_id
                        where b.location_id = l.id and b.state = 'active' and c.state = 'active')
       and exists (select 1 from platform.booking k join platform.booking_external_link x on x.booking_id = k.id
                    where k.location_id = l.id and k.status = 'booked' and k.ends_at > ${now})
       and not exists (select 1 from platform.audit_log a
                        where a.entity_type = 'tenant' and a.entity_id = ${tx.tenantId}
                          and a.action in (${OPENING}, ${REOPENING}) and (a.data ->> 'mode_changes')::int >= ${stay}
                          and a.data -> 'not_on_unite' ? l.id::text)
     order by l.id`.execute(tx.db);
  return quietTooLong(
    tx,
    r.rows.map((l) => l.id),
    now,
  );
}

/**
 * After a batch of a restore that wrote visits (or their links to Unite), in its transaction: the Locations whose visits
 * Unite can contradict. Visits with a link, or at a Location that is on Unite.
 */
export async function recordVisitsLoaded(
  tx: TenantTx,
  mark: { restores: number; modeChanges: number },
  bookingIds: readonly string[],
  at: Date,
  correlationId: string,
): Promise<void> {
  const r = await sql<{ id: string }>`
    select distinct k.location_id as id from platform.booking k
     where k.id = any(${[...bookingIds]}::uuid[])
       and (exists (select 1 from platform.booking_external_link l where l.booking_id = k.id)
            or exists (select 1 from platform.location_booking_connection b
                        where b.location_id = k.location_id and b.state = 'active' and b.unite_connection_id is not null))
       and not exists (select 1 from platform.audit_log a
                        where a.entity_type = 'location' and a.entity_id = k.location_id
                          and a.action = ${UNITE_RESTORE_LOADED} and a.data ->> 'tenant' = ${tx.tenantId}
                          and a.data ->> 'restores' = ${String(mark.restores)}
                          and a.data ->> 'mode_changes' = ${String(mark.modeChanges)})`.execute(tx.db);
  for (const { id } of r.rows)
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: UNITE_RESTORE_LOADED,
      entityType: 'location',
      entityId: id,
      correlationId,
      data: {
        tenant: tx.tenantId,
        mode_changes: mark.modeChanges,
        restores: mark.restores,
        loaded_at: at.toISOString(),
      },
    });
}

/** The proof of a quiet poll, and what the staff list finds its changes by (the correlation id). */
export async function recordQuietPoll(
  tx: TenantTx,
  w: PolledWindow & { restores: number; correlationId: string; askedAt: Date; appointments: number },
): Promise<void> {
  const t = await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow();
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: UNITE_RESTORE_POLL,
    entityType: 'location',
    entityId: w.locationId,
    correlationId: w.correlationId,
    data: {
      tenant: tx.tenantId,
      mode_changes: t.mode_changes,
      restores: w.restores,
      result: 'complete',
      window: w.window,
      from: day(w.range.from),
      to: day(w.range.to),
      asked_at: w.askedAt.toISOString(),
      n_appointments: w.appointments,
    },
  });
}
