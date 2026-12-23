// The Unite connection of a clinic in the tenant export and its restore (M12-06b; PADR-030, 046, 047): the connection without
// its credential, the Locations bound to it, the doctor and visit type maps, the items for staff and the changes sent to Unite.
//
//  - A load never makes a connection: its credential is in no file. A lost one is listed; in a move `connect-unite` makes it
//    under the id of the old clinic. What names a connection that is not here is not loaded, so a move is run again after it.
//  - An item keeps its state. An open one is what stops the reminder of a visit that is gone in Unite.
//  - A change that was still open at the export is never sent again. It is stored as `needs_attention` (that state does not stop
//    the poll) and a person gets an item: nobody knows here whether Unite has it.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import {
  type ErasedVia,
  type LoadCtx,
  type RestoreAttention,
  type RestoreSink,
  sourceOf,
  tableSink,
} from '../../platform/restore/index.ts';
import { noteWasOnUnite } from '../../platform/tenancy/unite-locations.ts';
import { openAttention } from './attention.ts';
import { type MovedUniteConnection, type UniteLink, unlinkedSince } from './moved-connection.ts';

type Row = Record<string, unknown>;

const CONNECTIONS = 'unite_connections';
const LOCATIONS = 'unite_locations';
const DOCTORS = 'unite_doctor_maps';
const VISIT_TYPES = 'unite_visit_type_maps';
const ITEMS = 'unite_attention_items';
const WRITES = 'unite_writes';

export const integrationExportSources: readonly ExportSource[] = [
  tableSource({
    entity: CONNECTIONS,
    table: 'platform.unite_connection',
    columns: [
      'id',
      'name',
      'environment',
      'state',
      'fallback_service_id',
      'sync_mode',
      'sync_times',
      'sync_days',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: LOCATIONS,
    table: 'platform.location_booking_connection',
    columns: [
      'id',
      'location_id',
      'provider',
      'state',
      'unite_connection_id',
      'external_clinic_id',
      'finance_clinic_id',
      'created_at',
    ],
  }),
  tableSource({
    entity: DOCTORS,
    table: 'platform.unite_doctor_map',
    columns: ['id', 'unite_connection_id', 'doctor_id', 'external_name', 'resource_id', 'created_at'],
  }),
  tableSource({
    entity: VISIT_TYPES,
    table: 'platform.unite_visit_type_map',
    columns: ['id', 'unite_connection_id', 'raw_value', 'service_id', 'first_seen_at', 'updated_at'],
  }),
  tableSource({
    entity: ITEMS,
    table: 'platform.sync_attention_item',
    columns: [
      'id',
      'unite_connection_id',
      'location_id',
      'kind',
      'appointment_id',
      'booking_id',
      'related_booking_id',
      'state',
      'resolution',
      'due_at',
      'created_at',
      'updated_at',
      'resolved_at',
      'resolved_by',
      'version',
    ],
  }),
  tableSource({
    entity: WRITES,
    table: 'platform.external_operation',
    columns: [
      'id',
      'unite_connection_id',
      'booking_id',
      'appointment_key',
      'kind',
      'state',
      'attempts',
      'change',
      'error_code',
      'correlation_id',
      'created_at',
      'updated_at',
      'last_attempt_at',
      'version',
    ],
  }),
];

const src = (entity: string) => sourceOf(integrationExportSources, entity);

/** The links to Unite in an export, by connection, of the visits that are here and that Unite would still list. */
export async function uniteLinksOf(
  tx: TenantTx,
  exportRows: ReadonlyMap<string, readonly Row[]>,
  now: Date,
): Promise<Map<string, UniteLink[]>> {
  const recent = new Set<unknown>(
    (
      await tx.db
        .selectFrom('platform.booking')
        .select('id')
        .where('ends_at', '>', unlinkedSince(now))
        .execute()
    ).map((b) => b.id),
  );
  const people = new Map<unknown, string[]>();
  for (const a of exportRows.get('booking_attendees') ?? [])
    if (recent.has(a.booking_id))
      people.set(a.booking_id, [...(people.get(a.booking_id) ?? []), String(a.contact_id)]);
  const out = new Map<string, UniteLink[]>();
  for (const l of exportRows.get('booking_external_links') ?? []) {
    if (!recent.has(l.booking_id)) continue;
    const of = out.get(String(l.unite_connection_id)) ?? [];
    of.push({
      booking_id: String(l.booking_id),
      appointment_id: String(l.appointment_id),
      people: people.get(l.booking_id) ?? [],
      late: false,
    });
    out.set(String(l.unite_connection_id), of);
  }
  return out;
}

/**
 * After a restore in place: the connections and Locations of the export that are lost here, to be made again under their old ids
 * (`connect-unite`). A Location whose row is still here was unbound by the clinic, and one that is served by another connection
 * now stays there. `replaced`: a lost connection none of whose Locations is waiting for it any more: made again it would serve nothing.
 */
export async function uniteConnectionsLost(
  tx: TenantTx,
  exportRows: ReadonlyMap<string, readonly Row[]>,
  now: Date,
): Promise<{ lost: MovedUniteConnection[]; replaced: string[] }> {
  const here = await connectionsHere(tx);
  const bound = await tx.db
    .selectFrom('platform.location_booking_connection')
    .select(['id', 'location_id', 'unite_connection_id', 'state'])
    .execute();
  const ids = new Set(bound.map((b) => b.id));
  const servedBy = new Map(
    bound.flatMap((b) => (b.state === 'active' ? [[b.location_id, b.unite_connection_id] as const] : [])),
  );
  const active = (exportRows.get(LOCATIONS) ?? []).filter((l) => l.state === 'active');
  const waiting = active.filter((l) => {
    const now = servedBy.get(String(l.location_id));
    return now === undefined
      ? !ids.has(String(l.id))
      : now === l.unite_connection_id && !ids.has(String(l.id));
  });
  const links = await uniteLinksOf(tx, exportRows, now);
  const replaced: string[] = [];
  const lost = (exportRows.get(CONNECTIONS) ?? []).flatMap((c): MovedUniteConnection[] => {
    const bindings = waiting.flatMap((l) =>
      l.unite_connection_id === c.id && typeof l.external_clinic_id === 'string'
        ? [
            {
              locationId: String(l.location_id),
              clinicId: l.external_clinic_id,
              financeClinicId: (l.finance_clinic_id as string | null) ?? null,
            },
          ]
        : [],
    );
    if (bindings.length === 0) {
      if (here.has(c.id) || c.state !== 'active') return [];
      if (active.some((l) => l.unite_connection_id === c.id)) {
        replaced.push(String(c.id));
        return [];
      }
    }
    return [
      {
        id: String(c.id),
        name: String(c.name),
        environment: c.environment as MovedUniteConnection['environment'],
        state: c.state as MovedUniteConnection['state'],
        paused: false,
        fallbackServiceId: (c.fallback_service_id as string | null) ?? null,
        sync: {
          mode: c.sync_mode as MovedUniteConnection['sync']['mode'],
          times: c.sync_times as string[],
          days: c.sync_days as number[],
        },
        bindings,
        links: links.get(String(c.id)) ?? [],
      },
    ];
  });
  return { lost, replaced };
}
const CONNECTION = { column: 'unite_connection_id', table: 'platform.unite_connection' };
const BOOKING = { column: 'booking_id', table: 'platform.booking' };
/** as for a visit's link to Unite: when one of the visit's people is erased, nothing about its appointment comes back */
const OF_THE_VISIT: ErasedVia = {
  column: 'booking_id',
  entity: 'booking_attendees',
  parentColumn: 'booking_id',
  personColumn: 'contact_id',
  when: 'any',
};

const listed = (code: string, ids: readonly unknown[]): Record<string, RestoreAttention> =>
  ids.length > 0
    ? {
        [code]: {
          count: ids.length,
          ids: [...new Set(ids.filter((id): id is string => typeof id === 'string'))],
        },
      }
    : {};

const connectionsHere = async (tx: TenantTx): Promise<Set<unknown>> =>
  new Set((await tx.db.selectFrom('platform.unite_connection').select('id').execute()).map((c) => c.id));

/** Never written, only compared: in place a lost row is listed; a move says `reconnect`. */
function comparedOnly(
  entity: string,
  code: string,
  /** what the list shows of a row; also what another active row can stand in for */
  shown: 'id' | 'location_id',
  /** what is written down about the active rows that are lost here, also those another row serves */
  note: (tx: TenantTx, lost: readonly Row[], ctx: LoadCtx) => Promise<void> = async () => undefined,
): RestoreSink {
  const { table, columns } = src(entity);
  return {
    entity,
    stage: 1,
    erasedRefs: [],
    inPlaceOnly: true,
    moveReason: 'reconnect',
    ...(columns ? { columns } : {}),
    async load(tx, rows, ctx) {
      const r = await sql<{ id: string }>`
        select id from ${sql.table(table as string)} where id = any(${rows.map((x) => String(x.id))}::uuid[])`.execute(
        tx.db,
      );
      const here = new Set<unknown>(r.rows.map((x) => x.id));
      // a Location that was bound again since is served, under the id of the new row
      const now = await sql<{ v: string }>`
        select ${sql.ref(shown)} as v from ${sql.table(table as string)} where state = 'active'`.execute(
        tx.db,
      );
      const served = new Set<unknown>(now.rows.map((x) => x.v));
      // one that was switched off does nothing, so nobody misses it
      const lost = rows.filter((x) => !here.has(x.id) && x.state === 'active');
      await note(tx, lost, ctx);
      return {
        eligible: rows.length,
        inserted: 0,
        present: here.size,
        changed: [],
        attention: listed(
          code,
          lost.filter((x) => !served.has(x[shown])).map((x) => x[shown]),
        ),
      };
    },
  };
}

const itemWriter = tableSink(src(ITEMS), {
  stage: 4,
  // the same thing is open here already under another id
  skipAnyConflict: true,
  requires: [CONNECTION, { column: 'location_id', table: 'platform.location' }, BOOKING],
  clearOnMove: ['resolved_by'],
  feed: 'sync_attention_item',
  erasedVia: OF_THE_VISIT,
});

const NOT_LOADED = 'unite_items_not_loaded';

const itemSink: RestoreSink = {
  ...itemWriter,
  async load(tx, rows, ctx) {
    if (rows.length === 0) return itemWriter.load(tx, rows, ctx);
    const related = rows.map((r) => r.related_booking_id).filter((id) => typeof id === 'string');
    const known = await sql<{ id: string }>`
      select id from platform.booking where id = any(${related}::uuid[])`.execute(tx.db);
    const visits = new Set<unknown>(known.rows.map((b) => b.id));
    // the second visit it names is not here: the item still says what staff must look at
    const loaded = await itemWriter.load(
      tx,
      rows.map((r) => (visits.has(r.related_booking_id) ? r : { ...r, related_booking_id: null })),
      ctx,
    );
    const here = await connectionsHere(tx);
    const without = rows.filter((r) => r.state === 'open' && !here.has(r.unite_connection_id));
    return {
      ...loaded,
      attention: listed(
        NOT_LOADED,
        without.map((r) => r.booking_id),
      ),
    };
  },
};

const OPEN_STATES = ['pending', 'submitting', 'outcome_unknown'];
const isOpen = (r: Row) => OPEN_STATES.includes(String(r.state));
/** the code of a change that was open at the export and that this load settled */
const SETTLED = 'restored_open';

const writeWriter = tableSink(src(WRITES), {
  stage: 4,
  // only the id can collide: one open change for each visit is a rule for open ones, and nothing is loaded as open
  skipAnyConflict: true,
  requires: [CONNECTION, BOOKING],
  erasedVia: OF_THE_VISIT,
});

const writeSink: RestoreSink = {
  ...writeWriter,
  async load(tx, rows, ctx) {
    // also of a visit whose patient was erased since: that row is not loaded, but the live one is still here and would be sent
    const all = [...rows, ...(ctx.erasedRows ?? [])];
    if (all.length === 0) return writeWriter.load(tx, rows, ctx);
    const open = all.filter(isOpen).map((r) => String(r.id));
    // still open here too: its work item waits for the reopening and would send it, over whatever the load brought back
    const live = await sql<{ id: string }>`
      update platform.external_operation
         set state = 'needs_attention', error_code = ${SETTLED}, updated_at = ${ctx.now}, version = version + 1
       where id = any(${open}::uuid[]) and state = any(${OPEN_STATES}::text[])
      returning id`.execute(tx.db);
    const loaded = await writeWriter.load(
      tx,
      rows.map((r) =>
        isOpen(r)
          ? {
              ...r,
              state: 'needs_attention',
              error_code: SETTLED,
              updated_at: ctx.now.toISOString(),
              version: Number(r.version) + 1,
            }
          : r,
      ),
      ctx,
    );
    const wasOpen = new Set(open);
    await tellStaff(
      tx,
      [...live.rows.map((r) => r.id), ...(loaded.ids ?? []).filter((id) => wasOpen.has(id))],
      ctx,
    );
    const here = await connectionsHere(tx);
    const lost = await withoutVisit(tx, rows.filter(isOpen));
    return {
      ...loaded,
      attention: {
        ...listed('unite_writes_open', await notLookedAt(tx, open)),
        ...listed(
          'unite_writes_without_visit',
          lost.map((r) => r.booking_id),
        ),
        ...listed(
          NOT_LOADED,
          rows
            .filter((r) => isOpen(r) && !here.has(r.unite_connection_id) && !lost.includes(r))
            .map((r) => r.booking_id),
        ),
      },
    };
  },
};

/** One item for each change, as the write itself opens when it does not know the result. It also holds the visit's reminder. */
async function tellStaff(tx: TenantTx, ids: readonly string[], ctx: LoadCtx): Promise<void> {
  if (ids.length === 0) return;
  const r = await sql<{
    connection: string;
    booking: string;
    location: string;
    appointment: string;
  }>`
    select o.unite_connection_id as connection, o.booking_id as booking, b.location_id as location,
           coalesce(l.appointment_id, left(o.appointment_key, 100)) as appointment
      from platform.external_operation o
      join platform.booking b on b.id = o.booking_id
      left join platform.booking_external_link l
        on l.booking_id = o.booking_id and l.unite_connection_id = o.unite_connection_id
     where o.id = any(${[...ids]}::uuid[]) order by o.id`.execute(tx.db);
  const clock: Clock = { now: () => ctx.now };
  for (const w of r.rows)
    await openAttention(
      tx,
      { clock, registry: ctx.registry, origin: 'restore' },
      {
        connectionId: w.connection,
        locationId: w.location,
        kind: 'operation_unknown',
        appointmentId: w.appointment,
        bookingId: w.booking,
      },
      ctx.correlationId,
    );
}

/** Open changes whose visit is not here: no item can name them, and Unite may have the appointment all the same. */
async function withoutVisit(tx: TenantTx, rows: readonly Row[]): Promise<Row[]> {
  const r = await sql<{ id: string }>`
    select w.id from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as w(id uuid, booking_id uuid)
     where not exists (select 1 from platform.booking b where b.id = w.booking_id)
       and not exists (select 1 from platform.external_operation o
                        where o.id = w.id and o.error_code is distinct from ${SETTLED})`.execute(tx.db);
  const ids = new Set<unknown>(r.rows.map((x) => x.id));
  return rows.filter((x) => ids.has(x.id));
}

/** The visits of settled changes whose item is still open: from what is in the database, so a second run says the same. */
async function notLookedAt(tx: TenantTx, ids: readonly string[]): Promise<string[]> {
  const r = await sql<{ booking_id: string }>`
    select o.booking_id from platform.external_operation o
     where o.id = any(${[...ids]}::uuid[]) and o.state = 'needs_attention' and o.error_code = ${SETTLED}
       and exists (select 1 from platform.sync_attention_item i
                    where i.booking_id = o.booking_id and i.unite_connection_id = o.unite_connection_id
                      and i.kind = 'operation_unknown' and i.state = 'open')
     order by o.id`.execute(tx.db);
  return r.rows.map((x) => x.booking_id);
}

export const integrationRestoreSinks: readonly RestoreSink[] = [
  comparedOnly(CONNECTIONS, 'unite_connection_missing', 'id'),
  // the opening asks about these Locations, and their visits go on the call list, until they are connected (M12-02c)
  comparedOnly(LOCATIONS, 'unite_location_missing', 'location_id', (tx, lost, ctx) =>
    noteWasOnUnite(
      tx,
      lost.map((x) => String(x.location_id)),
      ctx.correlationId,
    ),
  ),
  // the clinic's own choice of today wins: a doctor, a Resource or a visit type has one row
  tableSink(src(DOCTORS), {
    stage: 2,
    skipAnyConflict: true,
    requires: [CONNECTION, { column: 'resource_id', table: 'platform.bookable_resource' }],
  }),
  tableSink(src(VISIT_TYPES), {
    stage: 2,
    skipAnyConflict: true,
    requires: [CONNECTION, { column: 'service_id', table: 'platform.booking_service' }],
  }),
  itemSink,
  writeSink,
];
