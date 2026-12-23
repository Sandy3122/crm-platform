// The Unite connection of a moved clinic (M12-02e; PADR-021, 061, 079): made in the new tenant with the id, name, services and
// sync times of the old one, because the links between visits and Unite name the connection by its id. Operator only
// (tools/ops/move-connections.ts); the routes never choose an id. The credential is a new secret of the new tenant.
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { activeBindingsOf, bindLocation, type IntegrationCtx } from './connections.ts';

export interface MovedUniteConnection {
  id: string;
  name: string;
  environment: 'sandbox' | 'production';
  state: 'active' | 'disabled';
  paused: boolean;
  fallbackServiceId: string | null;
  sync: { mode: 'continuous' | 'scheduled' | 'manual'; times: string[]; days: number[] };
  bindings: { locationId: string; clinicId: string; financeClinicId: string | null }[];
  /** its visits that Unite would still list: each that can be tied here must be, before a Location is bound */
  links: UniteLink[];
}
export interface UniteLink {
  booking_id: string;
  appointment_id: string;
  /** the people of the visit in the export */
  people: string[];
  /** it is in the old clinic only since the export, so no load brings it */
  late: boolean;
}

/** Unite is read 30 days back (windows.ts), by the days of the Location: one more, so none is missed. */
export const unlinkedSince = (now: Date): Date => new Date(now.getTime() - 32 * 86_400_000);

/** Every Unite connection of the old clinic with its bound Locations and the links it has now, never its credential reference. */
export async function uniteConnectionsToMove(tx: TenantTx, now: Date): Promise<MovedUniteConnection[]> {
  const rows = await tx.db
    .selectFrom('platform.unite_connection')
    .select([
      'id',
      'name',
      'environment',
      'state',
      'health',
      'fallback_service_id',
      'sync_mode',
      'sync_times',
      'sync_days',
    ])
    .orderBy('id')
    .execute();
  const out: MovedUniteConnection[] = [];
  for (const r of rows)
    out.push({
      id: r.id,
      name: r.name,
      environment: r.environment,
      state: r.state,
      paused: r.health === 'paused',
      fallbackServiceId: r.fallback_service_id,
      sync: { mode: r.sync_mode, times: r.sync_times, days: r.sync_days },
      bindings: (await activeBindingsOf(tx, r.id)).flatMap((b) =>
        b.external_clinic_id === null
          ? []
          : [
              {
                locationId: b.location_id,
                clinicId: b.external_clinic_id,
                financeClinicId: b.finance_clinic_id,
              },
            ],
      ),
      links: (
        await tx.db
          .selectFrom('platform.booking_external_link as l')
          .innerJoin('platform.booking as b', 'b.id', 'l.booking_id')
          .select(['l.booking_id', 'l.appointment_id'])
          .where('l.unite_connection_id', '=', r.id)
          .where('b.ends_at', '>', unlinkedSince(now))
          .execute()
      ).map((l) => ({ ...l, people: [], late: true })),
    });
  return out;
}

/** False: the connection's fallback service is not in this tenant yet (the load brings it). Writes nothing then. */
export async function createMovedConnection(
  c: IntegrationCtx,
  m: MovedUniteConnection,
  credentialRef: string,
): Promise<boolean> {
  if (m.fallbackServiceId !== null) {
    const service = await c.tx.db
      .selectFrom('platform.booking_service')
      .select('id')
      .where('id', '=', m.fallbackServiceId)
      .executeTakeFirst();
    if (!service) return false;
  }
  // one that was made by hand since the loss keeps the name; the clinic can rename both later
  const taken = new Set(
    (await c.tx.db.selectFrom('platform.unite_connection').select('name').execute()).map((r) => r.name),
  );
  let name = m.name;
  for (let n = 2; taken.has(name); n++) name = `${m.name.slice(0, 80)} (${n})`;
  const row = await c.tx.db
    .insertInto('platform.unite_connection')
    .values({
      id: m.id,
      name,
      environment: m.environment,
      state: m.state,
      health: m.paused ? 'paused' : 'healthy',
      credential_ref: credentialRef,
      fallback_service_id: m.fallbackServiceId,
      sync_mode: m.sync.mode,
      sync_times: m.sync.times,
      sync_days: m.sync.days,
      updated_at: c.clock.now(),
    })
    .returning(['id', 'version'])
    .executeTakeFirstOrThrow();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'unite_connection',
    entityId: row.id,
    entityVersion: row.version,
    op: 'created',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'integration.unite.connection_moved',
    entityType: 'unite_connection',
    entityId: row.id,
    data: { version: row.version },
  });
  return true;
}

export interface BoundLocation {
  outcome: MovedBinding;
  /**
   * `live_bookings_exist`: the visits that hold it back. `bound`, `already_bound`: visits that no load can tie to Unite, so they can come
   * a second time.
   */
  visits: string[];
}
export type MovedBinding =
  | 'bound'
  | 'already_bound'
  | 'location_missing'
  | 'live_bookings_exist'
  /** another Location here has this Unite clinic */
  | 'clinic_taken';

/**
 * The visits of this Location that are here without the link they had. `loads`: the same move or restore, run again, brings the link. It
 * never does for a visit whose people did not all come (one was erased: absent in a new clinic, emptied in place), for one without anybody,
 * and for one that got its link after the export. An appointment that is tied to another visit here is not meant: it comes once.
 */
async function untied(
  tx: TenantTx,
  connectionId: string,
  locationId: string,
  links: readonly UniteLink[],
): Promise<{ id: string; loads: boolean }[]> {
  if (links.length === 0) return [];
  const r = await sql<{ id: string; loads: boolean }>`
    select k.id,
           not x.late
           and exists (select 1 from platform.booking_attendee a where a.booking_id = k.id)
           and not exists (select 1 from platform.booking_attendee a join contact.contact p on p.id = a.contact_id
                            where a.booking_id = k.id and p.status = 'erased')
           and not exists (select 1 from jsonb_array_elements_text(x.people) as was(id)
                            where not exists (select 1 from contact.contact p
                                               where p.id = was.id::uuid and p.status <> 'erased')) as loads
      from jsonb_to_recordset(${JSON.stringify(links)}::jsonb)
             as x(booking_id uuid, appointment_id text, people jsonb, late boolean)
      join platform.booking k on k.id = x.booking_id and k.location_id = ${locationId}
     where not exists (select 1 from platform.booking_external_link l
                        where l.unite_connection_id = ${connectionId}
                          and (l.booking_id = x.booking_id or l.appointment_id = x.appointment_id))
     order by k.id`.execute(tx.db);
  return r.rows;
}

/** What `bindLocation` counts, by id. */
const aheadWithoutLink = async (c: IntegrationCtx, connectionId: string, locationId: string) =>
  (
    await sql<{ id: string }>`
      select k.id from platform.booking k
       where k.location_id = ${locationId} and k.status = 'booked' and k.ends_at > ${c.clock.now()}
         and not exists (select 1 from platform.booking_external_link l
                          where l.booking_id = k.id and l.unite_connection_id = ${connectionId})
       order by k.id`.execute(c.tx.db)
  ).rows.map((r) => r.id);

/**
 * Binds one Location as it was bound in the old clinic. `live_bookings_exist`: its visits are here without their links to Unite,
 * so binding it now would load every one of them a second time, the visits of the last 30 days too. The same move or restore, run
 * again, loads the links.
 */
export async function bindMovedLocation(
  c: IntegrationCtx,
  connectionId: string,
  b: MovedUniteConnection['bindings'][number],
  links: MovedUniteConnection['links'],
): Promise<BoundLocation> {
  const location = await c.tx.db
    .selectFrom('platform.location')
    .select('id')
    .where('id', '=', b.locationId)
    .forUpdate()
    .executeTakeFirst();
  if (!location) return { outcome: 'location_missing', visits: [] };
  await c.tx.db
    .selectFrom('platform.unite_connection')
    .select('id')
    .where('id', '=', connectionId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const without = await untied(c.tx, connectionId, b.locationId, links);
  const canComeTwice = without.filter((v) => !v.loads).map((v) => v.id);
  if ((await activeBindingsOf(c.tx, connectionId)).some((x) => x.location_id === b.locationId))
    return { outcome: 'already_bound', visits: canComeTwice };
  const toLoad = without.filter((v) => v.loads).map((v) => v.id);
  if (toLoad.length > 0) return { outcome: 'live_bookings_exist', visits: toLoad };
  try {
    await bindLocation(c, connectionId, {
      locationId: b.locationId,
      externalClinicId: b.clinicId,
      ...(b.financeClinicId !== null ? { financeClinicId: b.financeClinicId } : {}),
    });
    return { outcome: 'bound', visits: canComeTwice };
  } catch (e) {
    // thrown before anything is written
    const code = e instanceof ProblemError ? e.extra?.errors?.[0] : undefined;
    if (code?.code === 'live_bookings_exist')
      return {
        outcome: 'live_bookings_exist',
        visits: await aheadWithoutLink(c, connectionId, b.locationId),
      };
    if (code?.code === 'already_bound' && code.field === 'external_clinic_id')
      return { outcome: 'clinic_taken', visits: [] };
    throw e;
  }
}
