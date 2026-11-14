// M3-07: the Unite sync applier on real PostgreSQL (PADR-046, 027, 037, 079). A snapshot change becomes Scheduling
// writes through the sync entry: first load (origin import, NO business events), later polls (origin sync, with
// events), the PADR-027 status map, the PIN as the only way to a Contact, doctors and VisitTypes that never block,
// erasure and merge of the External Reference. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  type AttentionItem,
  createUniteSyncApplier,
  UNITE_PIN_KIND,
} from '../src/modules/integration/unite-sync.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import {
  type ApplyInput,
  fingerprint,
  type StoredLink,
  type UniteAppointment,
} from '../src/platform/unite/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-06-02T08:00:00Z');
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let registry: WorkRegistry;
let attention: AttentionItem[];
const keys = fingerprintKeys(randomBytes(32));
const seeds = {
  A: { connection: '', service: '', loc1: '', loc2: '' },
  B: { connection: '', service: '', loc1: '' },
};

const appt = (id: string, start: string, over: Partial<UniteAppointment> = {}): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: `P-${id}`,
  PatientName: `Patient ${id}`,
  PatientMobile: '',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});

const applier = () => {
  const bus = new EventBus(registry, clock);
  return createUniteSyncApplier({
    clock,
    registry,
    bus,
    onAttention: async (_tx, item) => void attention.push(item),
  });
};
const connectionRef = (id: string) => ({ id, environment: 'sandbox' as const, credentialRef: 'sec_x' });

type Side = 'A' | 'B';
const tenantOf = (s: Side) => (s === 'A' ? A : B);

async function apply(
  side: Side,
  change: Partial<ApplyInput['change']>,
  over: Partial<ApplyInput> = {},
): Promise<void> {
  const s = seeds[side];
  await t.db.withTenant(tenantOf(side).tenantId, (tx) =>
    applier().apply(tx, {
      connection: connectionRef(s.connection),
      locationId: s.loc1,
      timeZone: 'Asia/Dubai',
      clinicId: 'C-1',
      window: 'near',
      firstLoad: false,
      now: clock.now(),
      change: { added: [], changed: [], unchanged: [], missing: [], ...change },
      ...over,
    }),
  );
}

const q = <T>(
  side: Side,
  fn: (db: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]['db']) => Promise<T>,
) => t.db.withTenant(tenantOf(side).tenantId, ({ db }) => fn(db));

async function link(side: Side, appointmentId: string): Promise<StoredLink> {
  const r = await q(
    side,
    async (db) =>
      (
        await sql<{
          id: string;
          booking_id: string;
          clinic_id: string;
          fingerprint: string;
          raw_status: string;
          sync_state: StoredLink['syncState'];
        }>`select id, booking_id, clinic_id, fingerprint, raw_status, sync_state
           from platform.booking_external_link where appointment_id = ${appointmentId}`.execute(db)
      ).rows[0],
  );
  if (!r) throw new Error(`no link for ${appointmentId}`);
  return {
    linkId: r.id,
    bookingId: r.booking_id,
    appointmentId,
    clinicId: r.clinic_id,
    fingerprint: r.fingerprint,
    rawStatus: r.raw_status,
    syncState: r.sync_state,
  };
}
const count = (side: Side, table: string, where = sql`true`) =>
  q(side, async (db) =>
    Number(
      (await sql<{ n: number }>`select count(*)::int as n from ${sql.raw(table)} where ${where}`.execute(db))
        .rows[0]?.n,
    ),
  );
const events = (side: Side, type: string) => count(side, 'platform.business_event', sql`type = ${type}`);

let round = 0;
/** A fresh pair of tenants for every test: nothing a test leaves behind can reach the next one. */
async function freshTenants(): Promise<void> {
  round++;
  A = await makeTenant(t.db, `Sync A ${round}`, 'AE');
  B = await makeTenant(t.db, `Sync B ${round}`, 'AE');
  for (const [side, tn] of [
    ['A', A],
    ['B', B],
  ] as const) {
    const s = seeds[side];
    s.loc1 = tn.locationIds[0] as string;
    await t.db.withTenant(tn.tenantId, async ({ db }) => {
      s.service = (
        await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
          values ('Unmapped visit type', 30) returning id`.execute(db)
      ).rows[0]?.id as string;
      s.connection = (
        await sql<{
          id: string;
        }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
          values ('Sync connection', 'sec_unite_connection_00000000000000000000000000000000', ${s.service}) returning id`.execute(
          db,
        )
      ).rows[0]?.id as string;
    });
  }
  seeds.A.loc2 = (
    await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await sql<{
            id: string;
          }>`insert into platform.location (name, country_code, time_zone, phone_country)
          values ('Second', 'AE', 'Asia/Dubai', 'AE') returning id`.execute(db)
        ).rows[0],
    )
  )?.id as string;
}

beforeAll(async () => {
  t = await createTestDb();
  registry = new WorkRegistry();
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
});
afterAll(async () => {
  await t?.dispose();
});
beforeEach(async () => {
  attention = [];
  await freshTenants();
});

describe('first load: existing appointments arrive as data, not as news', () => {
  it('200 appointments: 200 bookings, 0 booking.created events, change entries with origin import', async () => {
    const day = (i: number) => `2026-06-${String(2 + (i % 12)).padStart(2, '0')}`;
    const rows = Array.from({ length: 200 }, (_, i) =>
      appt(`F-${i}`, `${day(i)} ${String(8 + (i % 9)).padStart(2, '0')}:00`, {
        // five of them overlap for one doctor at one time: Unite allows it, the exclusion constraint would not
        DoctorId: i < 5 ? 'D-OVERLAP' : `D-${i % 4}`,
        ...(i < 5 ? { StartTime: '2026-06-02 10:00', EndTime: '2026-06-02 10:30' } : {}),
        PatientMobile: i % 7 === 0 ? `+97150${String(1000000 + i).slice(1)}` : '',
      }),
    );
    await apply('A', { added: rows }, { firstLoad: true });
    expect(await count('A', 'platform.booking')).toBe(200);
    expect(await count('A', 'platform.booking_external_link')).toBe(200);
    expect(await count('A', 'platform.booking_attendee')).toBe(200);
    expect(await events('A', 'booking.created')).toBe(0);
    expect(await count('A', 'platform.business_event')).toBe(0);
    const origins = await q(
      'A',
      async (db) =>
        (
          await sql<{
            origin: string;
            n: number;
          }>`select origin, count(*)::int as n from platform.change_entry
          where entity_type = 'booking' group by origin`.execute(db)
        ).rows,
    );
    expect(origins).toEqual([{ origin: 'import', n: 200 }]);
    // a Contact per PIN with its reference; no occupancy rows for an external Location
    expect(await count('A', 'contact.external_ref')).toBe(200);
    expect(await count('A', 'platform.resource_occupancy')).toBe(0);
    // doctors became resources, the VisitType value was seen and uses the fallback service
    expect(await count('A', 'platform.unite_doctor_map')).toBe(5);
    expect(
      await count('A', 'platform.unite_visit_type_map', sql`raw_value = 'Check-up' and service_id is null`),
    ).toBe(1);
    expect(await count('A', 'platform.booking', sql`service_id <> ${seeds.A.service}`)).toBe(0);
    // times come from Unite, converted from the Location's clock (Dubai is UTC+4)
    const one = await q(
      'A',
      async (db) =>
        (
          await sql<{ starts_at: Date; ends_at: Date; capacity: number }>`
          select b.starts_at, b.ends_at, b.capacity from platform.booking b
            join platform.booking_external_link l on l.booking_id = b.id where l.appointment_id = 'F-100'`.execute(
            db,
          )
        ).rows[0],
    );
    expect(new Date(one?.starts_at as Date).toISOString()).toBe('2026-06-06T05:00:00.000Z'); // 09:00 in Dubai (UTC+4)
    expect(one?.capacity).toBe(1);
  });

  it('after the first load, a new appointment is news: exactly one booking.created, origin sync', async () => {
    await apply('A', { added: [appt('N-1', '2026-06-03 09:00')] }, { firstLoad: true });
    expect(await events('A', 'booking.created')).toBe(0);
    await apply('A', { added: [appt('N-2', '2026-06-03 10:00')] }, { firstLoad: false });
    expect(await events('A', 'booking.created')).toBe(1);
    const ev = await q(
      'A',
      async (db) =>
        (
          await sql<{
            origin: string;
          }>`select origin from platform.business_event where type = 'booking.created'`.execute(db)
        ).rows,
    );
    expect(ev).toEqual([{ origin: 'sync' }]);
    const origins = await q(
      'A',
      async (db) =>
        (
          await sql<{ origin: string }>`select c.origin from platform.change_entry c
          join platform.booking_external_link l on l.booking_id = c.entity_id::uuid where l.appointment_id = 'N-2'`.execute(
            db,
          )
        ).rows,
    );
    expect(origins.map((o) => o.origin)).toEqual(['sync']);
  });
});

describe('the PADR-027 status map', () => {
  const rowOf = (side: Side, id: string) =>
    q(
      side,
      async (db) =>
        (
          await sql<{
            b_status: string;
            a_status: string;
            attended_at: Date | null;
            cancel_reason: string | null;
          }>`
          select b.status as b_status, a.status as a_status, a.attended_at, b.cancel_reason
            from platform.booking b join platform.booking_attendee a on a.booking_id = b.id
            join platform.booking_external_link l on l.booking_id = b.id where l.appointment_id = ${id}`.execute(
            db,
          )
        ).rows[0],
    );

  it('each code lands on its attendee and booking status; the raw code is kept', async () => {
    const codes = ['AAC', 'YTC', 'CNR', 'ACF', 'APH', 'NSW', 'CVI'];
    await apply(
      'A',
      {
        added: codes.map((c, i) =>
          appt(`S-${c}`, `2026-06-03 ${String(8 + i).padStart(2, '0')}:00`, { StatusCode: c }),
        ),
      },
      { firstLoad: true },
    );
    const want: Record<string, [string, string]> = {
      AAC: ['booked', 'booked'],
      YTC: ['booked', 'booked'],
      CNR: ['booked', 'booked'],
      ACF: ['booked', 'confirmed'],
      APH: ['booked', 'attended'],
      NSW: ['booked', 'no_show'],
      CVI: ['cancelled', 'cancelled'],
    };
    for (const c of codes) {
      const r = await rowOf('A', `S-${c}`);
      expect([c, r?.b_status, r?.a_status]).toEqual([c, ...(want[c] as [string, string])]);
      expect(r?.attended_at !== null).toBe(c === 'APH');
      expect(r?.cancel_reason).toBe(c === 'CVI' ? 'cancelled_in_external_system' : null);
      expect((await link('A', `S-${c}`)).rawStatus).toBe(c);
    }
    expect(attention).toEqual([]);
  });

  it('a later status change moves the booking and fires the right events', async () => {
    const a = appt('M-1', '2026-06-03 09:00');
    await apply('A', { added: [a] }, { firstLoad: true });
    const l = await link('A', 'M-1');
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'APH' } }] });
    expect((await rowOf('A', 'M-1'))?.a_status).toBe('attended');
    expect(await events('A', 'attendance.changed')).toBe(1);
    const l2 = await link('A', 'M-1');
    await apply('A', { changed: [{ link: l2, current: { ...a, StatusCode: 'CVI' } }] });
    const r = await rowOf('A', 'M-1');
    expect([r?.b_status, r?.a_status]).toEqual(['cancelled', 'cancelled']);
    expect(await events('A', 'booking.cancelled')).toBe(1);
    // the visit had been attended: Unite cancelling it afterwards is accepted and looked at (PADR-027)
    expect(attention.map((x) => x.kind)).toEqual(['attendance_reverted']);
  });

  it('an unknown code keeps the last status and goes to the attention sink (never guessed)', async () => {
    const a = appt('U-1', '2026-06-03 09:00', { StatusCode: 'ACF' });
    await apply('A', { added: [a] }, { firstLoad: true });
    const l = await link('A', 'U-1');
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'XYZ_UNKNOWN_99' } }] });
    const r = await rowOf('A', 'U-1');
    expect([r?.b_status, r?.a_status]).toEqual(['booked', 'confirmed']);
    expect((await link('A', 'U-1')).rawStatus).toBe('XYZ_UNKNOWN_99');
    expect(attention.map((x) => x.kind)).toEqual(['unknown_status']);
    // a brand new appointment with an unknown code starts as booked and is flagged
    await apply(
      'A',
      { added: [appt('U-2', '2026-06-03 10:00', { StatusCode: 'WHAT' })] },
      { firstLoad: true },
    );
    expect((await rowOf('A', 'U-2'))?.a_status).toBe('booked');
    expect(attention.map((x) => x.kind)).toEqual(['unknown_status', 'unknown_status']);
  });

  it('a cancelled visit that Unite shows again (reopened) is accepted and flagged', async () => {
    const a = appt('R-1', '2026-06-03 09:00', { StatusCode: 'CVI' });
    await apply('A', { added: [a] }, { firstLoad: true });
    const l = await link('A', 'R-1');
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'AAC' } }] });
    expect((await rowOf('A', 'R-1'))?.b_status).toBe('booked');
    expect(attention.map((x) => x.kind)).toContain('reopened');
  });
});

describe('what Unite moves, the booking follows', () => {
  it('a new time is a reschedule (event), a new doctor changes the resource, a VisitType maps to its service', async () => {
    const a = appt('C-1', '2026-06-03 09:00');
    await apply('A', { added: [a] }, { firstLoad: true });
    const mapped = await q(
      'A',
      async (db) =>
        (
          await sql<{ id: string }>`insert into platform.booking_service (name, duration_minutes)
          values ('Cleaning', 45) returning id`.execute(db)
        ).rows[0]?.id,
    );
    await q('A', (db) =>
      sql`update platform.unite_visit_type_map set service_id = ${mapped} where raw_value = 'Check-up'`.execute(
        db,
      ),
    );
    const l = await link('A', 'C-1');
    await apply('A', {
      changed: [
        {
          link: l,
          current: { ...a, StartTime: '2026-06-03 11:00', EndTime: '2026-06-03 11:45', DoctorId: 'D-2' },
        },
      ],
    });
    const r = await q(
      'A',
      async (db) =>
        (
          await sql<{
            starts_at: Date;
            ends_at: Date;
            service_id: string;
            resource: string;
            version: number;
          }>`
          select b.starts_at, b.ends_at, b.service_id, b.version,
                 (select m.doctor_id from platform.booking_resource br join platform.unite_doctor_map m on m.resource_id = br.resource_id
                   where br.booking_id = b.id) as resource
            from platform.booking b where b.id = ${l.bookingId}`.execute(db)
        ).rows[0],
    );
    expect(new Date(r?.starts_at as Date).toISOString()).toBe('2026-06-03T07:00:00.000Z');
    expect(new Date(r?.ends_at as Date).toISOString()).toBe('2026-06-03T07:45:00.000Z');
    expect(r?.service_id).toBe(mapped);
    expect(r?.resource).toBe('D-2');
    expect(r?.version).toBe(2);
    expect(await events('A', 'booking.rescheduled')).toBe(1);
    // the same state again changes nothing: no new version, no event (the no-op rule)
    const l2 = await link('A', 'C-1');
    await apply('A', {
      changed: [
        {
          link: l2,
          current: { ...a, StartTime: '2026-06-03 11:00', EndTime: '2026-06-03 11:45', DoctorId: 'D-2' },
        },
      ],
    });
    expect(await events('A', 'booking.rescheduled')).toBe(1);
    expect(await count('A', 'platform.booking', sql`version = 2`)).toBe(1);
  });

  it('unchanged appointments only move last_seen_at; a missing one is left alone (never cancelled)', async () => {
    const a = appt('K-1', '2026-06-03 09:00');
    const b = appt('K-2', '2026-06-03 10:00');
    await apply('A', { added: [a, b] }, { firstLoad: true });
    const la = await link('A', 'K-1');
    const lb = await link('A', 'K-2');
    clock.advance(10 * 60_000);
    await apply('A', { unchanged: [{ link: la, current: a }], missing: [lb] });
    const seen = await q(
      'A',
      async (db) =>
        (
          await sql<{
            appointment_id: string;
            last_seen_at: Date;
          }>`select appointment_id, last_seen_at from platform.booking_external_link`.execute(db)
        ).rows,
    );
    const byId = new Map(seen.map((r) => [r.appointment_id, new Date(r.last_seen_at).getTime()]));
    expect(byId.get('K-1')).toBe(clock.now().getTime());
    expect(byId.get('K-2')).toBeLessThan(clock.now().getTime());
    expect(await count('A', 'platform.booking', sql`status = 'booked'`)).toBe(2);
  });

  it('an unparseable time, or no PIN, writes nothing and is flagged', async () => {
    await apply(
      'A',
      {
        added: [
          appt('B-1', 'NOT-A-DATE', { EndTime: 'NOT-A-DATE' }),
          appt('B-2', '2026-06-03 09:00', { EndTime: '2026-06-03 08:00' }),
          appt('B-3', '2026-06-03 09:00', { PatientPIN: '  ' }),
        ],
      },
      { firstLoad: true },
    );
    expect(await count('A', 'platform.booking')).toBe(0);
    expect(attention.map((x) => x.kind)).toEqual(['bad_time', 'bad_time', 'no_pin']);
  });
});

describe('the PIN is the only way to a Contact', () => {
  it('one PIN at one clinic is one Contact; the same PIN at another clinic is another; a shared phone never merges', async () => {
    const mobile = '+971501112222';
    await apply('A', {
      added: [
        appt('X-1', '2026-06-03 09:00', { PatientPIN: 'P-SAME', PatientMobile: mobile }),
        appt('X-2', '2026-06-04 09:00', { PatientPIN: 'P-SAME', PatientMobile: mobile }),
        appt('X-3', '2026-06-05 09:00', { PatientPIN: 'P-OTHER', PatientMobile: mobile }),
      ],
    });
    const contactsOf = async () =>
      q(
        'A',
        async (db) =>
          (
            await sql<{ appointment_id: string; contact_id: string }>`
            select l.appointment_id, a.contact_id from platform.booking_external_link l
              join platform.booking_attendee a on a.booking_id = l.booking_id order by l.appointment_id`.execute(
              db,
            )
          ).rows,
      );
    const rows = await contactsOf();
    expect(rows[0]?.contact_id).toBe(rows[1]?.contact_id); // the same PIN
    expect(rows[2]?.contact_id).not.toBe(rows[0]?.contact_id); // the same phone, another PIN
    // the same PIN at another clinic of the connection (a second Location, clinic C-2): another person
    await apply(
      'A',
      { added: [appt('X-4', '2026-06-06 09:00', { PatientPIN: 'P-SAME', ClinicId: 'C-2' })] },
      { locationId: seeds.A.loc2, clinicId: 'C-2' },
    );
    const all = await contactsOf();
    expect(new Set(all.map((r) => r.contact_id)).size).toBe(3);
    expect(await count('A', 'contact.external_ref', sql`value = 'P-SAME'`)).toBe(2);
    expect(await count('A', 'contact.external_ref', sql`kind = ${UNITE_PIN_KIND}`)).toBe(3);
  });

  it('the Contact is findable by the PIN (plain and with its clinic) in the search layer', async () => {
    await apply('A', {
      added: [appt('Q-1', '2026-06-03 09:00', { PatientPIN: 'P-4711', PatientName: 'Quentin Sync' })],
    });
    const refs = await q(
      'A',
      async (db) =>
        (
          await sql<{
            external_refs: string[];
          }>`select external_refs from platform.search_entry where entity_type = 'contact'`.execute(db)
        ).rows,
    );
    expect(refs.flatMap((r) => r.external_refs).sort()).toEqual(['C-1:P-4711', 'P-4711']);
  });

  it('a PIN of tenant B never reaches tenant A: each tenant has its own Contact and reference', async () => {
    await apply('A', { added: [appt('T-1', '2026-06-03 09:00', { PatientPIN: 'P-SHARED' })] });
    await apply('B', { added: [appt('T-1', '2026-06-03 09:00', { PatientPIN: 'P-SHARED' })] });
    expect(await count('A', 'contact.external_ref', sql`value = 'P-SHARED'`)).toBe(1);
    expect(await count('B', 'contact.external_ref', sql`value = 'P-SHARED'`)).toBe(1);
    const a = await q(
      'A',
      async (db) =>
        (await sql<{ id: string }>`select contact_id as id from contact.external_ref`.execute(db)).rows,
    );
    const b = await q(
      'B',
      async (db) =>
        (await sql<{ id: string }>`select contact_id as id from contact.external_ref`.execute(db)).rows,
    );
    expect(a.some((x) => b.some((y) => y.id === x.id))).toBe(false);
  });

  it('a mobile that is not a phone number is simply not kept; the Contact and the booking still arrive', async () => {
    await apply('A', { added: [appt('V-1', '2026-06-03 09:00', { PatientMobile: 'not a phone' })] });
    expect(await count('A', 'platform.booking')).toBe(1);
    expect(await count('A', 'contact.contact_point')).toBe(0);
  });
});

describe('erasure and merge follow the External Reference', () => {
  const cctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ContactCtx => ({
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

  it('an erasure deletes the PIN reference and the search row; a later poll does not bring the person back', async () => {
    const a = appt('E-1', '2026-06-03 09:00', { PatientPIN: 'P-ERASE', PatientName: 'Erasa Sync' });
    await apply('A', { added: [a] });
    const l = await link('A', 'E-1');
    const contactId = (
      await q(
        'A',
        async (db) =>
          (
            await sql<{
              id: string;
            }>`select contact_id as id from platform.booking_attendee where booking_id = ${l.bookingId}`.execute(
              db,
            )
          ).rows[0],
      )
    )?.id as string;
    await t.db.withTenant(A.tenantId, (tx) => eraseContact(cctx(tx), contactId, { keys, grants }));
    expect(await count('A', 'contact.external_ref')).toBe(0);
    expect(await count('A', 'platform.search_entry', sql`record_id = ${contactId}`)).toBe(0);
    // Unite still has the appointment and now reports a change: the booking follows nothing about the person
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'APH' } }] });
    expect(await count('A', 'contact.external_ref')).toBe(0);
    expect(await count('A', 'contact.contact', sql`name = 'Erasa Sync'`)).toBe(0);
    expect(await count('A', 'platform.booking_attendee', sql`status = 'attended'`)).toBe(0);
  });

  it('a merge moves the reference to the survivor, and the survivor is found by the PIN', async () => {
    await apply('A', {
      added: [
        appt('G-1', '2026-06-03 09:00', { PatientPIN: 'P-LOSER', PatientName: 'Merge Loser' }),
        appt('G-2', '2026-06-04 09:00', { PatientPIN: 'P-KEEP', PatientName: 'Merge Keeper' }),
      ],
    });
    const idOf = async (appointmentId: string) =>
      (
        await q(
          'A',
          async (db) =>
            (
              await sql<{ id: string }>`select a.contact_id as id from platform.booking_attendee a
              join platform.booking_external_link l on l.booking_id = a.booking_id where l.appointment_id = ${appointmentId}`.execute(
                db,
              )
            ).rows[0],
        )
      )?.id as string;
    const loser = await idOf('G-1');
    const survivor = await idOf('G-2');
    const req = await t.db.withTenant(A.tenantId, (tx) =>
      proposeMerge(cctx(tx), { loserId: loser, survivorId: survivor }),
    );
    await t.db.withTenant(A.tenantId, (tx) => confirmMerge(cctx(tx), req.id, {}));
    const refs = await q(
      'A',
      async (db) =>
        (
          await sql<{
            value: string;
            contact_id: string;
          }>`select value, contact_id from contact.external_ref order by value`.execute(db)
        ).rows,
    );
    expect(refs).toEqual([
      { value: 'P-KEEP', contact_id: survivor },
      { value: 'P-LOSER', contact_id: survivor },
    ]);
    // a new appointment of the loser's PIN lands on the survivor
    await apply('A', { added: [appt('G-3', '2026-06-05 09:00', { PatientPIN: 'P-LOSER' })] });
    expect(await idOf('G-3')).toBe(survivor);
    const found = await q(
      'A',
      async (db) =>
        (
          await sql<{
            external_refs: string[];
          }>`select external_refs from platform.search_entry where record_id = ${survivor}`.execute(db)
        ).rows,
    );
    expect(found[0]?.external_refs.sort()).toEqual(['C-1:P-KEEP', 'C-1:P-LOSER', 'P-KEEP', 'P-LOSER']);
  });
});

describe('the sync entry has one door', () => {
  it('only the Unite sync applier imports src/platform/booking/external.ts', () => {
    const ROOT = path.resolve(import.meta.dirname, '..');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = path.join(dir, n);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
      });
    const importers = walk(path.join(ROOT, 'src'))
      .filter((f) => /from\s+['"][^'"]*booking\/external(\.ts)?['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    expect(importers).toEqual(['src/modules/integration/unite-sync.ts']);
    // and nothing else writes occupancy rows for an external booking: the sync entry names no occupancy function
    const code = readFileSync(path.join(ROOT, 'src/platform/booking/external.ts'), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(code).not.toMatch(/occupy\(|occupancy\.ts|resource_occupancy/);
  });

  it('a fingerprint is stored with each link and matches the snapshot hash (so the next poll sees "unchanged")', async () => {
    const a = appt('H-1', '2026-06-03 09:00');
    await apply('A', { added: [a] });
    expect((await link('A', 'H-1')).fingerprint).toBe(fingerprint(a));
  });

  it('a booking resource that holds occupancy rows cannot be moved (the database refuses); an external one can', async () => {
    const root = await t.raw('postgres');
    const tenant = A.tenantId;
    const one = async (text: string, params: unknown[]) =>
      (await root.query(text, params)).rows[0] as { id: string };
    const r1 = (
      await one(
        `insert into platform.bookable_resource (tenant_id, name) values ($1, 'Chair A') returning id`,
        [tenant],
      )
    ).id;
    const r2 = (
      await one(
        `insert into platform.bookable_resource (tenant_id, name) values ($1, 'Chair B') returning id`,
        [tenant],
      )
    ).id;
    const booking = (
      await one(
        `insert into platform.booking (tenant_id, location_id, service_id, starts_at, ends_at, capacity)
         values ($1, $2, $3, '2026-06-09T09:00:00Z', '2026-06-09T09:30:00Z', 1) returning id`,
        [tenant, seeds.A.loc1, seeds.A.service],
      )
    ).id;
    const linkRow = (
      await one(
        `insert into platform.booking_resource (tenant_id, booking_id, resource_id) values ($1, $2, $3) returning id`,
        [tenant, booking, r1],
      )
    ).id;
    await root.query(
      `insert into platform.resource_occupancy (tenant_id, resource_id, kind, booking_resource_id, occupied)
       values ($1, $2, 'booking', $3, tstzrange('2026-06-09T09:00:00Z', '2026-06-09T09:30:00Z'))`,
      [tenant, r1, linkRow],
    );
    const move = (id: string, to: string) =>
      q('A', (db) =>
        sql`update platform.booking_resource set resource_id = ${to} where id = ${id}`.execute(db),
      );
    await expect(move(linkRow, r2)).rejects.toThrow(/cannot be moved/);
    // an external booking's link has no occupancy rows: it moves
    const ext = appt('Z-1', '2026-06-03 09:00');
    await apply('A', { added: [ext] });
    const l = await link('A', ext.AppointmentId);
    const extLink = (
      await q(
        'A',
        async (db) =>
          (
            await sql<{
              id: string;
            }>`select id from platform.booking_resource where booking_id = ${l.bookingId}`.execute(db)
          ).rows[0],
      )
    )?.id as string;
    await move(extLink, r2);
    expect(
      (
        await q(
          'A',
          async (db) =>
            (
              await sql<{
                resource_id: string;
              }>`select resource_id from platform.booking_resource where id = ${extLink}`.execute(db)
            ).rows[0],
        )
      )?.resource_id,
    ).toBe(r2);
  });
});
