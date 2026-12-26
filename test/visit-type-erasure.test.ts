// M12-06b-F1: the visit type text that Unite sends is free text and can name a person. After an erasure it must be nowhere in
// the business's data: not on the visit's link, not in the clinic's visit type map, not in a change kept for Unite, not in what
// an export reads. A text that another person who is not erased still uses stays, and goes with the last one; two erasures at
// the same moment do not leave it behind; a restore of an export from before the erasure does not bring it back. Another
// business's rows are never touched.
// Synthetic data only: invented texts, PINs and names. Time from the TestClock.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EXPORT_SOURCES, registerTenantRestore } from '../src/app/tenant-export.ts';
import {
  type ContactCtx,
  contactErasureKind,
  type ErasureHook,
  eraseContact,
  getContact,
} from '../src/modules/contact/index.ts';
import { createUniteSyncApplier } from '../src/modules/integration/unite-sync.ts';
import { erasedVisitTypeText, scrubBookingTextOfContacts } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { platformRestoreSinks } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import type { ApplyInput, UniteAppointment } from '../src/platform/unite/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-26T08:00:00Z');
let t: TestDb;
let registry: WorkRegistry;
const keys = fingerprintKeys(randomBytes(32));
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface Side {
  tenant: Tenant;
  connection: string;
  loc: string;
}
let A: Side;
let B: Side;

const appt = (id: string, start: string, visitType: string): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: `P-${id}`,
  PatientName: `Invented Person ${id}`,
  PatientMobile: '',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: visitType,
});

async function side(label: string): Promise<Side> {
  const tenant = await makeTenant(t.db, label, 'AE');
  const connection = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const service = (
      await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
        values ('Unmapped visit type', 30) returning id`.execute(db)
    ).rows[0]?.id as string;
    return (
      await sql<{
        id: string;
      }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
        values ('Sync connection', 'sec_unite_connection_00000000000000000000000000000000', ${service}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
  });
  return { tenant, connection, loc: tenant.locationIds[0] as string };
}

const applyIn = (tx: TenantTx, s: Side, added: UniteAppointment[]) =>
  createUniteSyncApplier({
    clock,
    registry,
    bus: new EventBus(registry, clock),
    keys,
    onAttention: async () => undefined,
  }).apply(tx, {
    connection: { id: s.connection, environment: 'sandbox', credentialRef: 'sec_x' },
    locationId: s.loc,
    timeZone: 'Asia/Dubai',
    clinicId: 'C-1',
    window: 'near',
    firstLoad: false,
    now: clock.now(),
    change: { added, changed: [], unchanged: [], missing: [] },
  } as ApplyInput);
async function apply(s: Side, added: UniteAppointment[]): Promise<void> {
  await t.db.withTenant(s.tenant.tenantId, (tx) => applyIn(tx, s, added));
}

const personOf = async (s: Side, appointmentId: string): Promise<{ contactId: string; bookingId: string }> =>
  t.db.withTenant(s.tenant.tenantId, async ({ db }) => {
    const r = (
      await sql<{ contact_id: string; booking_id: string }>`
        select a.contact_id, l.booking_id from platform.booking_external_link l
          join platform.booking_attendee a on a.booking_id = l.booking_id
         where l.appointment_id = ${appointmentId}`.execute(db)
    ).rows[0];
    if (!r) throw new Error(`no visit ${appointmentId}`);
    return { contactId: r.contact_id, bookingId: r.booking_id };
  });

const cctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const grants = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
/** the composition root's booking erasure hook (src/app/compose.ts), as the running API wires it */
const bookingHook: ErasureHook = async (c, e) =>
  scrubBookingTextOfContacts(
    c.tx,
    e.erasedIds,
    async (ids) => {
      const erased = new Set<string>();
      for (const id of ids) if ((await getContact(c.tx, id))?.status === 'erased') erased.add(id);
      return erased;
    },
    keys,
  );
const eraseIn = (tx: TenantTx, contactId: string) =>
  eraseContact(cctx(tx), contactId, { keys, grants, hooks: [bookingHook] });
const erase = (s: Side, contactId: string) =>
  t.db.withTenant(s.tenant.tenantId, (tx) => eraseIn(tx, contactId));

/** Every row of every table of this business, read past row level security: the tables and columns that hold the text. */
async function whereIs(s: Side, text: string): Promise<string[]> {
  const pg = await t.raw('postgres');
  const cols = await pg.query<{ s: string; t: string; c: string }>(
    `select c.table_schema as s, c.table_name as t, c.column_name as c
       from information_schema.columns c
       join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name
      where tb.table_type = 'BASE TABLE'
        and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')
        and exists (select 1 from information_schema.columns k
                     where k.table_schema = c.table_schema and k.table_name = c.table_name and k.column_name = 'tenant_id')`,
  );
  const hits: string[] = [];
  for (const x of cols.rows) {
    const r = await pg.query<{ n: number }>(
      `select count(*)::int as n from "${x.s}"."${x.t}" where tenant_id = $1 and strpos("${x.c}"::text, $2) > 0`,
      [s.tenant.tenantId, text],
    );
    if ((r.rows[0]?.n ?? 0) > 0) hits.push(`${x.s}.${x.t}.${x.c}`);
  }
  return hits;
}

/** What an export of this business made now would write: every source's rows, read as the export reads them. */
async function exportHolds(s: Side, text: string): Promise<string[]> {
  return t.db.withTenant(s.tenant.tenantId, async (tx) => {
    const hits: string[] = [];
    for (const src of EXPORT_SOURCES) {
      let after: string | null = null;
      for (;;) {
        const page = await src.read(tx, { after, limit: 1000 });
        if (page.some((r) => JSON.stringify(r.row).includes(text))) hits.push(src.entity);
        if (page.length < 1000) break;
        after = (page[page.length - 1] as { cursor: string }).cursor;
      }
    }
    return hits;
  });
}

const mapText = (s: Side, id: string) =>
  t.db.withTenant(
    s.tenant.tenantId,
    async ({ db }) =>
      (
        await sql<{
          raw_value: string;
        }>`select raw_value from platform.unite_visit_type_map where id = ${id}`.execute(db)
      ).rows[0]?.raw_value,
  );
const mapIdOf = (s: Side, text: string) =>
  t.db.withTenant(
    s.tenant.tenantId,
    async ({ db }) =>
      (
        await sql<{ id: string }>`select id from platform.unite_visit_type_map
          where unite_connection_id = ${s.connection} and raw_value = ${text}`.execute(db)
      ).rows[0]?.id as string,
  );

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  registry = new WorkRegistry();
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  registerTenantRestore(keys);
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});
let round = 0;
beforeEach(async () => {
  round++;
  A = await side(`F1 A ${round}`);
  B = await side(`F1 B ${round}`);
});

describe('M12-06b-F1: the visit type text from Unite goes with the erased person', () => {
  it("the erased person's own text is gone from every table and from the export; another business keeps the same text", async () => {
    const TEXT = `Okapi Vermilion ${randomBytes(3).toString('hex')}`; // as if staff had typed a person's name there
    await apply(A, [
      appt('F1-1', '2026-12-28 09:00', `  ${TEXT} `),
      appt('F1-2', '2026-12-28 10:00', 'Check-up'),
    ]);
    await apply(B, [appt('F1-1', '2026-12-28 09:00', TEXT)]);
    const p = await personOf(A, 'F1-1');
    // a change kept for Unite that names the visit type
    await t.db.withTenant(A.tenant.tenantId, ({ db }) =>
      sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, state, change, correlation_id)
          values (${A.connection}, ${p.bookingId}, 'F1-1', 'reschedule', 'applied_in_external',
                  ${JSON.stringify({ visit_type: TEXT, start: '2026-12-28T05:00:00Z' })}::jsonb, ${uuidv7()})`.execute(
        db,
      ),
    );
    // the control: before the erasure the text is on the link, in the map, in the change and in the export
    expect(await whereIs(A, TEXT)).toEqual(
      expect.arrayContaining([
        'platform.booking_external_link.visit_type_raw',
        'platform.unite_visit_type_map.raw_value',
        'platform.external_operation.change',
      ]),
    );
    expect(await exportHolds(A, TEXT)).toContain('unite_visit_type_maps');

    await erase(A, p.contactId);

    expect(await whereIs(A, TEXT), 'nowhere in the business').toEqual([]);
    expect(await exportHolds(A, TEXT), 'nowhere in an export made after the erasure').toEqual([]);
    // the row and its mapping stay; the other visit's text stays; the change keeps its other fields
    const mapId = await mapIdOf(A, 'Check-up');
    expect(await mapText(A, mapId)).toBe('Check-up');
    const left = await t.db.withTenant(A.tenant.tenantId, async ({ db }) => ({
      maps: (
        await sql<{
          raw_value: string;
        }>`select raw_value from platform.unite_visit_type_map order by raw_value`.execute(db)
      ).rows.map((r) => r.raw_value),
      change: (
        await sql<{
          change: Record<string, unknown>;
        }>`select change from platform.external_operation`.execute(db)
      ).rows[0]?.change,
    }));
    expect(left.maps).toHaveLength(2);
    expect(left.maps[1]).toBe(erasedVisitTypeText(keys, A.tenant.tenantId, TEXT));
    expect(left.change).toEqual({ start: '2026-12-28T05:00:00Z' });
    // another business: untouched
    expect(await whereIs(B, TEXT)).toEqual(
      expect.arrayContaining([
        'platform.booking_external_link.visit_type_raw',
        'platform.unite_visit_type_map.raw_value',
      ]),
    );
  });

  it('a text another person still uses stays; it goes with the last one', async () => {
    const TEXT = `Quokka Saffron ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-3', '2026-12-28 09:00', TEXT), appt('F1-4', '2026-12-28 11:00', TEXT)]);
    const first = await personOf(A, 'F1-3');
    const second = await personOf(A, 'F1-4');
    const mapId = await mapIdOf(A, TEXT);
    await erase(A, first.contactId);
    expect(await mapText(A, mapId), 'the second person still has a visit of this type').toBe(TEXT);
    expect(await whereIs(A, TEXT)).toEqual(
      expect.arrayContaining([
        'platform.booking_external_link.visit_type_raw',
        'platform.unite_visit_type_map.raw_value',
      ]),
    );
    await erase(A, second.contactId);
    expect(await mapText(A, mapId)).toBe(erasedVisitTypeText(keys, A.tenant.tenantId, TEXT));
    expect(await whereIs(A, TEXT)).toEqual([]);
    expect(await exportHolds(A, TEXT)).toEqual([]);
  });

  it('two erasures of the last two people at the same moment do not leave the text behind', async () => {
    const TEXT = `Pangolin Teal ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-5', '2026-12-28 09:00', TEXT), appt('F1-6', '2026-12-28 11:00', TEXT)]);
    const first = await personOf(A, 'F1-5');
    const second = await personOf(A, 'F1-6');
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let firstDone: () => void = () => undefined;
    const firstErased = new Promise<void>((r) => {
      firstDone = r;
    });
    // the first erasure is done but not committed while the second one runs
    const one = t.db.withTenant(A.tenant.tenantId, async (tx) => {
      await eraseIn(tx, first.contactId);
      firstDone();
      await held;
    });
    await firstErased;
    const two = erase(A, second.contactId);
    await new Promise((r) => setTimeout(r, 300));
    release();
    await Promise.all([one, two]);
    expect(await whereIs(A, TEXT)).toEqual([]);
  });

  it('a restore of an export from before the erasure does not bring the text back, unless a person not erased uses it', async () => {
    const TEXT = `Tapir Ochre ${randomBytes(3).toString('hex')}`;
    const SHARED = `Tapir Shared ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-7', '2026-12-28 09:00', TEXT), appt('F1-8', '2026-12-28 10:00', SHARED)]);
    await apply(B, [appt('F1-7', '2026-12-28 09:00', TEXT)]);
    const p = await personOf(A, 'F1-7');
    // the export, made before the erasure: the person's link and attendee rows
    const exported = await t.db.withTenant(A.tenant.tenantId, async (tx) => {
      const of = (entity: string) => EXPORT_SOURCES.find((x) => x.entity === entity);
      const links = (await of('booking_external_links')?.read(tx, { after: null, limit: 1000 })) ?? [];
      const seats = (await of('booking_attendees')?.read(tx, { after: null, limit: 1000 })) ?? [];
      return { links: links.map((r) => r.row), seats: seats.map((r) => r.row) };
    });
    const textMap = await mapIdOf(A, TEXT);
    const sharedMap = await mapIdOf(A, SHARED);
    await erase(A, p.contactId);
    // the restore loaded the map rows of that export again (stage 2, before the links), with their texts
    const pg = await t.raw('postgres');
    await pg.query('update platform.unite_visit_type_map set raw_value = $1 where id = $2', [TEXT, textMap]);
    // in the export, another visit of a person who is NOT erased carries SHARED, and so does the erased person's link
    const erasedLink = exported.links.find((l) => l.appointment_id === 'F1-7') as Record<string, unknown>;
    const ctx = {
      move: false,
      inserted: new Map(),
      exportRows: new Map<string, Record<string, unknown>[]>([
        ['booking_external_links', exported.links],
        ['booking_attendees', exported.seats],
      ]),
      now: clock.now(),
      correlationId: uuidv7(),
      registry,
      erasedRows: [erasedLink, { ...erasedLink, id: uuidv7(), visit_type_raw: SHARED }],
    };
    const sink = platformRestoreSinks.find((x) => x.entity === 'booking_external_links');
    if (!sink) throw new Error('no link sink');
    await t.db.withTenant(A.tenant.tenantId, (tx) => sink.load(tx, [], ctx as never));
    expect(await mapText(A, textMap)).toBe(erasedVisitTypeText(keys, A.tenant.tenantId, TEXT));
    expect(await mapText(A, sharedMap), 'a person who is not erased still has a visit of this type').toBe(
      SHARED,
    );
    expect(await whereIs(A, TEXT)).toEqual([]);
    // another business: untouched
    expect(await whereIs(B, TEXT)).toContain('platform.unite_visit_type_map.raw_value');
  });

  it("the staff's mapping survives the erasure: a new visit of another person with the same text gets the same service, no second row", async () => {
    const TEXT = `Numbat Indigo ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-20', '2026-12-28 09:00', TEXT)]);
    const mapId = await mapIdOf(A, TEXT);
    const mapped = await t.db.withTenant(A.tenant.tenantId, async ({ db }) => {
      const id = (
        await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
          values ('Mapped service', 30) returning id`.execute(db)
      ).rows[0]?.id as string;
      await sql`update platform.unite_visit_type_map set service_id = ${id} where id = ${mapId}`.execute(db);
      return id;
    });
    await erase(A, (await personOf(A, 'F1-20')).contactId);
    const marker = erasedVisitTypeText(keys, A.tenant.tenantId, TEXT);
    expect(await mapText(A, mapId)).toBe(marker);
    // a Unite text that looks exactly like the erased row never gets its service
    await apply(A, [appt('F1-21', '2026-12-29 09:00', marker)]);
    // the next visit with the text, of another person
    await apply(A, [appt('F1-22', '2026-12-29 10:00', ` ${TEXT}`)]);
    const serviceOf = (id: string) =>
      t.db.withTenant(
        A.tenant.tenantId,
        async ({ db }) =>
          (
            await sql<{ service_id: string }>`select b.service_id from platform.booking b
              join platform.booking_external_link l on l.booking_id = b.id where l.appointment_id = ${id}`.execute(
              db,
            )
          ).rows[0]?.service_id,
      );
    expect(await serviceOf('F1-22')).toBe(mapped);
    expect(await serviceOf('F1-21')).not.toBe(mapped);
    expect(await mapText(A, mapId), 'the row has its text back').toBe(TEXT);
    const rows = await t.db.withTenant(
      A.tenant.tenantId,
      async ({ db }) =>
        (
          await sql<{ n: number }>`select count(*)::int as n from platform.unite_visit_type_map
            where raw_value = ${TEXT}`.execute(db)
        ).rows[0]?.n,
    );
    expect(rows).toBe(1);
    // another business with the same text: its own row, unmapped, untouched by A's erasure
    await apply(B, [appt('F1-22', '2026-12-29 10:00', TEXT)]);
    expect(await mapText(B, await mapIdOf(B, TEXT))).toBe(TEXT);
  });

  it('two syncs at once after the erasure: both visits get the mapped service and one row has the text back', async () => {
    const TEXT = `Dugong Amber ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-30', '2026-12-28 09:00', TEXT)]);
    const mapId = await mapIdOf(A, TEXT);
    const mapped = await t.db.withTenant(A.tenant.tenantId, async ({ db }) => {
      const id = (
        await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
          values ('Mapped service two', 30) returning id`.execute(db)
      ).rows[0]?.id as string;
      await sql`update platform.unite_visit_type_map set service_id = ${id} where id = ${mapId}`.execute(db);
      return id;
    });
    await erase(A, (await personOf(A, 'F1-30')).contactId);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let firstDone: () => void = () => undefined;
    const firstApplied = new Promise<void>((r) => {
      firstDone = r;
    });
    const one = t.db.withTenant(A.tenant.tenantId, async (tx) => {
      await applyIn(tx, A, [appt('F1-31', '2026-12-29 09:00', TEXT)]);
      firstDone();
      await held;
    });
    await firstApplied;
    const two = apply(A, [appt('F1-32', '2026-12-29 11:00', TEXT)]);
    await new Promise((r) => setTimeout(r, 300));
    release();
    await Promise.all([one, two]);
    const got = await t.db.withTenant(A.tenant.tenantId, async ({ db }) => ({
      services: (
        await sql<{ service_id: string }>`select b.service_id from platform.booking b
          join platform.booking_external_link l on l.booking_id = b.id
         where l.appointment_id in ('F1-31', 'F1-32')`.execute(db)
      ).rows.map((r) => r.service_id),
      rows: (
        await sql<{ raw_value: string }>`select raw_value from platform.unite_visit_type_map
          where raw_value = ${TEXT} or id = ${mapId}`.execute(db)
      ).rows.map((r) => r.raw_value),
    }));
    expect(got.services).toEqual([mapped, mapped]);
    expect(got.rows).toEqual([TEXT]);
  });

  it('restore in small batches, in either order, ends the same; a visit with a second person not erased keeps its text', async () => {
    const TEXT = `Kinkajou Slate ${randomBytes(3).toString('hex')}`;
    await apply(A, [appt('F1-40', '2026-12-28 09:00', TEXT), appt('F1-41', '2026-12-28 10:00', TEXT)]);
    const p1 = await personOf(A, 'F1-40');
    const p2 = await personOf(A, 'F1-41');
    const exported = await t.db.withTenant(A.tenant.tenantId, async (tx) => {
      const of = (entity: string) => EXPORT_SOURCES.find((x) => x.entity === entity);
      const links = (await of('booking_external_links')?.read(tx, { after: null, limit: 1000 })) ?? [];
      const seats = (await of('booking_attendees')?.read(tx, { after: null, limit: 1000 })) ?? [];
      return { links: links.map((r) => r.row), seats: seats.map((r) => r.row) };
    });
    const l1 = exported.links.find((l) => l.appointment_id === 'F1-40') as Record<string, unknown>;
    const l2 = exported.links.find((l) => l.appointment_id === 'F1-41') as Record<string, unknown>;
    const mapId = await mapIdOf(A, TEXT);
    // p1 is erased here; p2 only "in the old clinic" (a move): not in this ledger, and their link was not loaded
    await erase(A, p1.contactId);
    const pg = await t.raw('postgres');
    const sink = platformRestoreSinks.find((x) => x.entity === 'booking_external_links');
    if (!sink) throw new Error('no link sink');
    const run = async (
      batches: Record<string, unknown>[][],
      seats = exported.seats,
      links = exported.links,
    ) => {
      await pg.query('update platform.unite_visit_type_map set raw_value = $1 where id = $2', [TEXT, mapId]);
      await pg.query(
        'update platform.booking_external_link set visit_type_raw = null where booking_id = $1',
        [p2.bookingId],
      );
      const exportRows = new Map<string, Record<string, unknown>[]>([
        ['booking_external_links', links],
        ['booking_attendees', seats],
      ]);
      const seen: (string | undefined)[] = [];
      for (const erasedRows of batches) {
        await t.db.withTenant(A.tenant.tenantId, (tx) =>
          sink.load(tx, [], {
            move: true,
            inserted: new Map(),
            exportRows,
            now: clock.now(),
            correlationId: uuidv7(),
            registry,
            erasedRows,
          } as never),
        );
        seen.push(await mapText(A, mapId));
      }
      return seen;
    };
    const marker = erasedVisitTypeText(keys, A.tenant.tenantId, TEXT);
    // batch of one: p1's link first, then p2's; and the other way round
    expect(await run([[l1], [l2]])).toEqual([TEXT, marker]);
    expect((await run([[l2], [l1]])).at(-1)).toBe(marker);
    // a visit of two people: p1 erased, a second person who is not erased: the text is theirs and stays (the live rule)
    const second = [...exported.seats, { booking_id: l1.booking_id, contact_id: uuidv7() }];
    expect((await run([[l1]], second, [l1])).at(-1)).toBe(TEXT);
    // the control: the same visit with p1 alone, nothing else using the text: it goes
    expect((await run([[l1]], exported.seats, [l1])).at(-1)).toBe(marker);
  });
});
