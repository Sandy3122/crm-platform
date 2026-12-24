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
  type ErasureHook,
  eraseContact,
  getContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  linkAttendee,
} from '../src/modules/inquiry/index.ts';
import {
  type AttentionItem,
  createUniteSyncApplier,
  UNITE_PIN_KIND,
} from '../src/modules/integration/unite-sync.ts';
import {
  assertSchedulingOwns,
  rescheduleBooking,
  scrubBookingTextOfContacts,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { type FingerprintKeys, fingerprintKeys, isErasedValue } from '../src/platform/retention/index.ts';
import {
  type ApplyInput,
  fingerprint,
  type StoredLink,
  UNASSIGNED_DOCTOR,
  type UniteAppointment,
} from '../src/platform/unite/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';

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
    // a cancelled appointment we never knew is not tracked (see the test below); CVI is a CHANGE of a known appointment
    const at = (i: number) => `2026-06-03 ${String(8 + i).padStart(2, '0')}:00`;
    await apply(
      'A',
      {
        added: codes.map((c, i) => appt(`S-${c}`, at(i), { StatusCode: c === 'CVI' ? 'AAC' : c })),
      },
      { firstLoad: true },
    );
    await apply('A', {
      changed: [
        {
          link: await link('A', 'S-CVI'),
          current: appt('S-CVI', at(codes.indexOf('CVI')), { StatusCode: 'CVI' }),
        },
      ],
    });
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

  it('a cancelled appointment we never knew is not tracked: no Contact, no booking, no link, no event, in a first load or a later poll', async () => {
    const countOf = (table: string) => count('A', table);
    const before = {
      contacts: await countOf('contact.contact'),
      bookings: await countOf('platform.booking'),
      links: await countOf('platform.booking_external_link'),
    };
    const cancelled = Array.from({ length: 30 }, (_, i) =>
      appt(`X-${i}`, '2026-06-03 09:00', { PatientPIN: `P-X${i}`, StatusCode: 'CVI' }),
    );
    const live = appt('X-live', '2026-06-03 10:00', { PatientPIN: 'P-XL' });
    await apply('A', { added: [...cancelled, live] }, { firstLoad: true });
    await apply('A', { added: cancelled }); // the next window's poll sees the same cancelled rows again
    expect(await countOf('contact.contact')).toBe(before.contacts + 1);
    expect(await countOf('platform.booking')).toBe(before.bookings + 1);
    expect(await countOf('platform.booking_external_link')).toBe(before.links + 1);
    expect(await events('A', 'booking.cancelled')).toBe(0);
    expect(attention).toEqual([]);
  });

  it('an appointment with no doctor sits on ONE resource named "Doctor not assigned"; a second such appointment reuses it', async () => {
    await apply(
      'A',
      {
        added: [
          appt('N-1', '2026-06-03 09:00', { DoctorId: UNASSIGNED_DOCTOR }),
          appt('N-2', '2026-06-03 10:00', { DoctorId: UNASSIGNED_DOCTOR }),
        ],
      },
      { firstLoad: true },
    );
    const names = await q(
      'A',
      async (db) =>
        (
          await sql<{ name: string }>`select r.name from platform.unite_doctor_map m
              join platform.bookable_resource r on r.id = m.resource_id
             where m.doctor_id = ${UNASSIGNED_DOCTOR}`.execute(db)
        ).rows,
    );
    expect(names.map((n) => n.name)).toEqual(['Doctor not assigned']);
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
    const a = appt('R-1', '2026-06-03 09:00');
    await apply('A', { added: [a] }, { firstLoad: true });
    await apply('A', { changed: [{ link: await link('A', 'R-1'), current: { ...a, StatusCode: 'CVI' } }] });
    attention.length = 0;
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

// ---- M3-08: absence, restoration and rebook linking --------------------------------------------------------------

const ictx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): InquiryCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
  origin: 'user',
});
const syncStateOf = (bookingId: string) =>
  q(
    'A',
    async (db) =>
      (
        await sql<{
          sync_state: string;
        }>`select sync_state from platform.booking_sync_state where booking_id = ${bookingId}`.execute(db)
      ).rows[0]?.sync_state,
  );
const items = (kind?: string) =>
  q(
    'A',
    async (db) =>
      (
        await sql<{
          kind: string;
          state: string;
          resolution: string | null;
          appointment_id: string;
          booking_id: string | null;
          related_booking_id: string | null;
          due_at: Date | null;
        }>`
        select kind, state, resolution, appointment_id, booking_id, related_booking_id, due_at
          from platform.sync_attention_item ${kind ? sql`where kind = ${kind}` : sql``} order by created_at, kind`.execute(
          db,
        )
      ).rows,
  );

describe('absence (PADR-046): never inferred as a cancellation', () => {
  it('missing: the link is marked, the booking stays booked, a "missing" item holds its reminders, due an hour before the visit', async () => {
    const a = appt('Ab-1', '2026-06-03 15:00');
    await apply('A', { added: [a] }, { firstLoad: true });
    const l = await link('A', 'Ab-1');
    await apply('A', { missing: [l] });
    expect((await link('A', 'Ab-1')).syncState).toBe('missing_in_external');
    expect(await syncStateOf(l.bookingId)).toBe('missing_in_external');
    expect(await count('A', 'platform.booking', sql`status = 'booked'`)).toBe(1);
    expect(await count('A', 'platform.booking', sql`status = 'cancelled'`)).toBe(0);
    const open = await items('missing');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ state: 'open', appointment_id: 'Ab-1', booking_id: l.bookingId });
    // 15:00 in Dubai is 11:00Z; the item is due at 10:00Z
    expect(new Date(open[0]?.due_at as Date).toISOString()).toBe('2026-06-03T10:00:00.000Z');
    const { isHeldByAttention } = await import('../src/modules/integration/attention.ts');
    expect(await t.db.withTenant(A.tenantId, (tx) => isHeldByAttention(tx, l.bookingId))).toBe(true);
    // the same absence seen again adds nothing (one open item per appointment and kind)
    await apply('A', { missing: [await link('A', 'Ab-1')] });
    expect(await items('missing')).toHaveLength(1);
    expect(await events('A', 'booking.cancelled')).toBe(0);
  });

  it('a visit that is already over is due at once', async () => {
    await apply('A', { added: [appt('Ab-2', '2026-06-02 09:00')] }, { firstLoad: true }); // 05:00Z, before now (08:00Z)
    await apply('A', { missing: [await link('A', 'Ab-2')] });
    expect(new Date(((await items('missing'))[0] as { due_at: Date }).due_at).getTime()).toBe(
      clock.now().getTime(),
    );
  });

  it('confirmed by a WIDE window: nightly or sweep move it to needs-attention; a narrow window does not', async () => {
    await apply('A', { added: [appt('Ab-3', '2026-06-03 15:00')] }, { firstLoad: true });
    await apply('A', { missing: [await link('A', 'Ab-3')] });
    await apply('A', { missing: [await link('A', 'Ab-3')] }, { window: 'near' });
    expect((await link('A', 'Ab-3')).syncState).toBe('missing_in_external');
    expect(await items('needs_attention')).toHaveLength(0);
    await apply('A', { missing: [await link('A', 'Ab-3')] }, { window: 'sweep' });
    const l = await link('A', 'Ab-3');
    expect(l.syncState).toBe('needs_attention');
    expect(await syncStateOf(l.bookingId)).toBe('needs_attention');
    expect(await items('needs_attention')).toHaveLength(1);
    // still not cancelled, however long it stays gone
    await apply('A', { missing: [l] }, { window: 'nightly' });
    expect(await count('A', 'platform.booking', sql`status = 'booked'`)).toBe(1);
  });

  it('it comes back: the link is in sync again and its open items end by themselves', async () => {
    const a = appt('Ab-4', '2026-06-03 15:00');
    await apply('A', { added: [a] }, { firstLoad: true });
    await apply('A', { missing: [await link('A', 'Ab-4')] });
    await apply('A', { missing: [await link('A', 'Ab-4')] }, { window: 'nightly' });
    const gone = await link('A', 'Ab-4');
    await apply('A', { unchanged: [{ link: gone, current: a }] });
    expect((await link('A', 'Ab-4')).syncState).toBe('in_sync');
    expect(await syncStateOf(gone.bookingId)).toBe('in_sync');
    expect((await items()).map((i) => [i.kind, i.state, i.resolution]).sort()).toEqual([
      ['missing', 'resolved', 'restored'],
      ['needs_attention', 'resolved', 'restored'],
    ]);
  });

  it('a person resolves an item; another tenant cannot, and the id of a resolved item answers null', async () => {
    await apply('A', { added: [appt('Ab-5', '2026-06-03 15:00')] }, { firstLoad: true });
    await apply('A', { missing: [await link('A', 'Ab-5')] });
    const id = (
      await q(
        'A',
        async (db) =>
          (
            await sql<{ id: string }>`select id from platform.sync_attention_item`.execute(db)
          ).rows[0],
      )
    )?.id as string;
    const { resolveAttentionItem } = await import('../src/modules/integration/attention.ts');
    const by = { membershipId: uuidv7(), correlationId: uuidv7() };
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        resolveAttentionItem(tx, { clock, registry }, id, by, 'dismissed'),
      ),
    ).toBeNull();
    const done = await t.db.withTenant(A.tenantId, (tx) =>
      resolveAttentionItem(tx, { clock, registry }, id, by, 'confirmed_gone'),
    );
    expect(done).toMatchObject({ state: 'resolved', resolution: 'confirmed_gone', version: 2 });
    expect(
      await t.db.withTenant(A.tenantId, (tx) =>
        resolveAttentionItem(tx, { clock, registry }, id, by, 'dismissed'),
      ),
    ).toBeNull();
    expect(
      await t.db.withTenant(
        B.tenantId,
        async ({ db }) => (await sql`select 1 from platform.sync_attention_item`.execute(db)).rows.length,
      ),
    ).toBe(0);
  });
});

describe('cancel and recreate (PADR-046 rebook linking)', () => {
  async function withInquiries(
    a: UniteAppointment,
    n: number,
    linkFirst = true,
  ): Promise<{ attendeeId: string; contactId: string; inquiries: string[] }> {
    await apply('A', { added: [a] }, { firstLoad: true });
    const l = await link('A', a.AppointmentId);
    const row = (await q(
      'A',
      async (db) =>
        (
          await sql<{
            id: string;
            contact_id: string;
          }>`select id, contact_id from platform.booking_attendee where booking_id = ${l.bookingId}`.execute(
            db,
          )
        ).rows[0],
    )) as { id: string; contact_id: string };
    const inquiries: string[] = [];
    await t.db.withTenant(A.tenantId, async (tx) => {
      await ensureInquirySetup(ictx(tx));
      for (let i = 0; i < n; i++) {
        const inq = await createInquiry(ictx(tx), { contactId: row.contact_id, locationId: seeds.A.loc1 });
        inquiries.push(inq.id);
      }
    });
    // only the first inquiry can be linked to this attendee (one link per attendee); that is the "exactly one linked" case
    if (n > 0 && linkFirst)
      await t.db.withTenant(A.tenantId, (tx) =>
        linkAttendee(ictx(tx), inquiries[0] as string, { bookingAttendeeId: row.id, method: 'exact' }),
      );
    return { attendeeId: row.id, contactId: row.contact_id, inquiries };
  }
  const cancelAndRecreate = async (
    a: UniteAppointment,
    b: UniteAppointment,
    over: Partial<ApplyInput> = {},
  ) => {
    const l = await link('A', a.AppointmentId);
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'CVI' } }], added: [b] }, over);
  };
  const rowOf = (appointmentId: string) =>
    q(
      'A',
      async (db) =>
        (
          await sql<{
            booking_id: string;
            rebooked_booking_id: string | null;
            cancel_reason: string | null;
            status: string;
          }>`
          select b.id as booking_id, b.rebooked_booking_id, b.cancel_reason, b.status from platform.booking b
            join platform.booking_external_link l on l.booking_id = b.id where l.appointment_id = ${appointmentId}`.execute(
            db,
          )
        ).rows[0],
    );

  it('one candidate, same Location and clinic, exactly one open Inquiry: linked, marked rebooked, the Inquiry follows', async () => {
    const a = appt('Rb-1', '2026-06-03 09:00', { PatientPIN: 'P-RB' });
    const w = await withInquiries(a, 1);
    const b = appt('Rb-2', '2026-06-03 11:00', { PatientPIN: 'P-RB' });
    await cancelAndRecreate(a, b);
    const old = await rowOf('Rb-1');
    const neu = await rowOf('Rb-2');
    expect(old).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'rebooked',
      rebooked_booking_id: neu?.booking_id,
    });
    expect(await events('A', 'booking.rebooked')).toBe(1);
    const linked = await q(
      'A',
      async (db) =>
        (
          await sql<{ inquiry_id: string }>`select r.inquiry_id from platform.rv_inquiry_attendee r
          join platform.booking_attendee at on at.id = r.booking_attendee_id where at.booking_id = ${neu?.booking_id}`.execute(
            db,
          )
        ).rows,
    );
    expect(linked.map((r) => r.inquiry_id)).toEqual([w.inquiries[0]]);
    expect(await items('possible_rebooking')).toHaveLength(0);
  });

  it('the cancellation event of the old booking carries origin sync (the engine holds it: see A4)', async () => {
    const a = appt('Rb-3', '2026-06-03 09:00', { PatientPIN: 'P-RB3' });
    await withInquiries(a, 1);
    await cancelAndRecreate(a, appt('Rb-4', '2026-06-03 11:00', { PatientPIN: 'P-RB3' }));
    const ev = await q(
      'A',
      async (db) =>
        (
          await sql<{
            origin: string;
          }>`select origin from platform.business_event where type = 'booking.cancelled'`.execute(db)
        ).rows,
    );
    expect(ev).toEqual([{ origin: 'sync' }]);
  });

  it('no open Inquiry: a possible rebooking for staff, nothing linked', async () => {
    const a = appt('Rb-5', '2026-06-03 09:00', { PatientPIN: 'P-RB5' });
    await withInquiries(a, 0);
    await cancelAndRecreate(a, appt('Rb-6', '2026-06-03 11:00', { PatientPIN: 'P-RB5' }));
    expect((await rowOf('Rb-5'))?.rebooked_booking_id).toBeNull();
    const pr = await items('possible_rebooking');
    expect(pr).toHaveLength(1);
    expect(pr[0]).toMatchObject({
      appointment_id: 'Rb-6',
      booking_id: (await rowOf('Rb-6'))?.booking_id,
      related_booking_id: (await rowOf('Rb-5'))?.booking_id,
    });
  });

  it('two open Inquiries for the person, one linked to the cancelled booking: the linked one follows, the other is untouched', async () => {
    const a = appt('Rb-7', '2026-06-03 09:00', { PatientPIN: 'P-RB7' });
    const w = await withInquiries(a, 2);
    await cancelAndRecreate(a, appt('Rb-8', '2026-06-03 11:00', { PatientPIN: 'P-RB7' }));
    const neu = await rowOf('Rb-8');
    expect((await rowOf('Rb-7'))?.rebooked_booking_id).toBe(neu?.booking_id);
    const linked = await q(
      'A',
      async (db) =>
        (
          await sql<{ inquiry_id: string }>`select r.inquiry_id from platform.rv_inquiry_attendee r
          join platform.booking_attendee at on at.id = r.booking_attendee_id where at.booking_id = ${neu?.booking_id}`.execute(
            db,
          )
        ).rows,
    );
    expect(linked.map((r) => r.inquiry_id)).toEqual([w.inquiries[0]]);
  });

  it('open Inquiries exist but none is linked to the cancelled booking: a possible rebooking, not a guess', async () => {
    const a = appt('Rb-7b', '2026-06-03 09:00', { PatientPIN: 'P-RB7B' });
    await withInquiries(a, 2, false);
    await cancelAndRecreate(a, appt('Rb-8b', '2026-06-03 11:00', { PatientPIN: 'P-RB7B' }));
    expect((await rowOf('Rb-7b'))?.rebooked_booking_id).toBeNull();
    expect(await items('possible_rebooking')).toHaveLength(1);
  });

  it('a new appointment 31 minutes after the cancellation was detected is not a rebooking; 29 minutes is', async () => {
    const a1 = appt('Rb-9', '2026-06-03 09:00', { PatientPIN: 'P-RB9' });
    await withInquiries(a1, 1);
    await apply('A', { changed: [{ link: await link('A', 'Rb-9'), current: { ...a1, StatusCode: 'CVI' } }] });
    clock.advance(31 * 60_000);
    await apply('A', { added: [appt('Rb-10', '2026-06-03 11:00', { PatientPIN: 'P-RB9' })] });
    expect((await rowOf('Rb-9'))?.rebooked_booking_id).toBeNull();
    expect(await items('possible_rebooking')).toHaveLength(0);
    // and within the window, in a LATER snapshot than the cancellation, it links
    const a2 = appt('Rb-11', '2026-06-04 09:00', { PatientPIN: 'P-RB11' });
    await withInquiries(a2, 1);
    await apply('A', {
      changed: [{ link: await link('A', 'Rb-11'), current: { ...a2, StatusCode: 'CVI' } }],
    });
    clock.advance(29 * 60_000);
    await apply('A', { added: [appt('Rb-12', '2026-06-04 11:00', { PatientPIN: 'P-RB11' })] });
    expect((await rowOf('Rb-11'))?.rebooked_booking_id).toBe((await rowOf('Rb-12'))?.booking_id);
  });

  it('the same PIN at another clinic is another person: only a possible rebooking, never a link', async () => {
    const a = appt('Rb-13', '2026-06-03 09:00', { PatientPIN: 'P-RB13' });
    await withInquiries(a, 1);
    const l = await link('A', 'Rb-13');
    await apply('A', { changed: [{ link: l, current: { ...a, StatusCode: 'CVI' } }] });
    await apply(
      'A',
      { added: [appt('Rb-14', '2026-06-03 11:00', { PatientPIN: 'P-RB13', ClinicId: 'C-2' })] },
      { locationId: seeds.A.loc2, clinicId: 'C-2' },
    );
    expect((await rowOf('Rb-13'))?.rebooked_booking_id).toBeNull();
    expect(await items('possible_rebooking')).toHaveLength(1);
  });

  it('a first load never links: appointments that already existed are not a move', async () => {
    const a = appt('Rb-15', '2026-06-03 09:00', { PatientPIN: 'P-RB15' });
    const b = appt('Rb-16', '2026-06-03 11:00', { PatientPIN: 'P-RB15' });
    await apply('A', { added: [a, b] }, { firstLoad: true });
    expect((await rowOf('Rb-15'))?.rebooked_booking_id).toBeNull();
    expect(await items('possible_rebooking')).toHaveLength(0);
    expect(await events('A', 'booking.rebooked')).toBe(0);
  });
});

describe('audit fixes (M3-05 to M3-07 isolation audit)', () => {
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

  it('M3: a booking that came from Unite cannot be moved by the Scheduling reschedule command (no occupancy rows)', async () => {
    await apply('A', { added: [appt('Au-1', '2026-06-03 09:00')] }, { firstLoad: true });
    const l = await link('A', 'Au-1');
    const err = await t.db
      .withTenant(A.tenantId, (tx) =>
        rescheduleBooking(
          tx,
          { clock, events: testEvents('user') },
          { bookingId: l.bookingId, startsAt: new Date('2026-06-04T09:00:00Z') },
        ),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProblemError);
    expect((err as ProblemError).code).toBe('bad_request');
    expect(JSON.stringify((err as { extensions?: unknown }).extensions ?? err)).toContain(
      'external_booking_cannot_move',
    );
    // untouched
    const b = await q(
      'A',
      async (db) =>
        (
          await sql<{
            starts_at: Date;
          }>`select starts_at from platform.booking where id = ${l.bookingId}`.execute(db)
        ).rows[0],
    );
    expect(new Date(b?.starts_at as Date).toISOString()).toBe('2026-06-03T05:00:00.000Z');
  });

  it('M2: a booking command that has passed the ownership check holds the Location, so a bind waits for it (nowait fails)', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let signalLocked!: () => void;
    const locked = new Promise<void>((r) => {
      signalLocked = r;
    });
    const first = t.db.withTenant(A.tenantId, async (tx) => {
      await assertSchedulingOwns(tx, seeds.A.loc1);
      signalLocked();
      await hold;
    });
    await locked;
    let second: string | undefined;
    try {
      second = await t.db
        .withTenant(A.tenantId, (tx) =>
          sql`select id from platform.location where id = ${seeds.A.loc1} for update nowait`.execute(tx.db),
        )
        .then(
          () => 'got the lock',
          (e: { code?: string }) => e.code,
        );
    } finally {
      release();
      await first;
    }
    expect(second).toBe('55P03'); // lock not available: the bind (FOR UPDATE) must wait for the booking
    // once the booking transaction is over, the bind's lock is free again
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`select id from platform.location where id = ${seeds.A.loc1} for update nowait`.execute(tx.db),
    );
  });

  it("M4: an erasure overwrites the link's PIN-derived fingerprint and raw visit type, and the poll leaves it so", async () => {
    const a = appt('Au-2', '2026-06-03 09:00', { PatientPIN: 'P-AU2', VisitType: 'Wisdom tooth' });
    await apply('A', { added: [a] });
    const l = await link('A', 'Au-2');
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
    // the composition root's booking erasure hook (src/app/compose.ts), as the running API wires it
    await q('A', (db) =>
      sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, state, fresh_fingerprint, correlation_id)
          values (${seeds.A.connection}, ${l.bookingId}, 'Au-2', 'cancel', 'applied_in_external', 'abcdef0123456789', ${uuidv7()})`.execute(
        db,
      ),
    );
    const bookingHook: ErasureHook = async (c, e) =>
      scrubBookingTextOfContacts(c.tx, e.erasedIds, async (ids) => {
        const erased = new Set<string>();
        for (const id of ids) if ((await getContact(c.tx, id))?.status === 'erased') erased.add(id);
        return erased;
      });
    await t.db.withTenant(A.tenantId, (tx) =>
      eraseContact(cctx(tx), contactId, { keys, grants, hooks: [bookingHook] }),
    );
    const after = await q(
      'A',
      async (db) =>
        (
          await sql<{
            fingerprint: string;
            visit_type_raw: string | null;
          }>`select fingerprint, visit_type_raw from platform.booking_external_link where appointment_id = 'Au-2'`.execute(
            db,
          )
        ).rows[0],
    );
    expect(after).toEqual({ fingerprint: 'erased', visit_type_raw: null });
    const op = await q(
      'A',
      async (db) =>
        (
          await sql<{
            fresh_fingerprint: string;
          }>`select fresh_fingerprint from platform.external_operation where appointment_key = 'Au-2'`.execute(
            db,
          )
        ).rows[0],
    );
    expect(op?.fresh_fingerprint).toBe('erased');
    // the next poll sees "changed" (the fingerprint differs), skips it (the person is erased) and writes nothing back
    await apply('A', { changed: [{ link: await link('A', 'Au-2'), current: a }] });
    const still = await q(
      'A',
      async (db) =>
        (
          await sql<{
            fingerprint: string;
            visit_type_raw: string | null;
          }>`select fingerprint, visit_type_raw from platform.booking_external_link where appointment_id = 'Au-2'`.execute(
            db,
          )
        ).rows[0],
    );
    expect(still).toEqual({ fingerprint: 'erased', visit_type_raw: null });
  });
});

// Pre-M9 hotfix (docs/build/TASKS-M9-HOTFIX.md): a Unite appointment with no PIN match must not bring an ERASED person
// back. The erasure ledger (PADR-029/042) is asked, through the one helper imports use (isErasedValue), before a new
// Contact is created; an erased phone raises an `erased_patient` attention item and writes nothing.
describe('an erased patient stays erased through the Unite sync (no PIN match)', () => {
  const ERASED_PHONE = '+971500009001';
  const OTHER_PHONE = '+971500009002';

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

  let unchecked: { tenantId: string; connectionId: string; count: number }[] = [];

  /** The applier as the running API wires it when the tenant has fingerprint keys (`keys` set) or not (undefined). */
  async function applyWithKeys(
    side: Side,
    withKeys: FingerprintKeys | undefined,
    change: Partial<ApplyInput['change']>,
    over: Partial<ApplyInput> = {},
  ): Promise<void> {
    const s = seeds[side];
    const bus = new EventBus(registry, clock);
    const a = createUniteSyncApplier({
      clock,
      registry,
      bus,
      keys: withKeys,
      onAttention: async (_tx, item) => void attention.push(item),
      unchecked: (i) => void unchecked.push(i),
    });
    await t.db.withTenant(tenantOf(side).tenantId, (tx) =>
      a.apply(tx, {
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

  /** A person arrives from Unite with a phone, then is erased (the fingerprint of the phone lands in the ledger). */
  async function arriveAndErase(side: Side, id: string, phone: string): Promise<void> {
    await applyWithKeys(side, keys, {
      added: [
        appt(id, '2026-06-03 08:00', {
          PatientPIN: `P-${id}`,
          PatientName: `Erased ${id}`,
          PatientMobile: phone,
        }),
      ],
    });
    const l = await link(side, id);
    const contactId = (
      await q(
        side,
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
    await t.db.withTenant(tenantOf(side).tenantId, (tx) =>
      eraseContact(cctx(tx), contactId, { keys, grants }),
    );
    expect(await count(side, 'contact.contact', sql`status = 'erased'`)).toBe(1);
    // the fixture itself: the ledger now answers for this phone in this tenant (so a red below is the sync's, not the setup's)
    expect(
      await t.db.withTenant(tenantOf(side).tenantId, (tx) => isErasedValue(tx, keys, 'phone', phone)),
    ).toBe(true);
    attention = []; // only what the NEXT poll raises is under test
  }

  const returning = (id: string, phone: string) =>
    appt(id, '2026-06-04 09:00', {
      PatientPIN: `P-NEW-${id}`,
      PatientName: `Returning ${id}`,
      PatientMobile: phone,
    });

  it.each([
    ['a later poll', false],
    ['a first load', true],
  ])(
    'an erased patient phone on an appointment with no PIN match raises erased_patient and creates no Contact, booking or link (%s)',
    async (_label, firstLoad) => {
      await arriveAndErase('A', 'Er-1', ERASED_PHONE);
      const before = {
        contacts: await count('A', 'contact.contact'),
        refs: await count('A', 'contact.external_ref'),
        points: await count('A', 'contact.contact_point'),
        bookings: await count('A', 'platform.booking'),
        links: await count('A', 'platform.booking_external_link'),
        attendees: await count('A', 'platform.booking_attendee'),
        events: await events('A', 'booking.created'),
      };
      await applyWithKeys('A', keys, { added: [returning('Er-2', ERASED_PHONE)] }, { firstLoad });
      expect(attention.map((x) => x.kind)).toEqual(['erased_patient']);
      expect(attention[0]).toMatchObject({
        connectionId: seeds.A.connection,
        locationId: seeds.A.loc1,
        appointmentId: 'Er-2',
      });
      expect(await count('A', 'contact.contact', sql`name = 'Returning Er-2'`)).toBe(0);
      expect(await count('A', 'contact.contact')).toBe(before.contacts);
      expect(await count('A', 'contact.external_ref')).toBe(before.refs);
      expect(await count('A', 'contact.contact_point')).toBe(before.points);
      expect(await count('A', 'platform.booking')).toBe(before.bookings);
      expect(await count('A', 'platform.booking_external_link')).toBe(before.links);
      expect(await count('A', 'platform.booking_attendee')).toBe(before.attendees);
      expect(await events('A', 'booking.created')).toBe(before.events);
      expect(await count('A', 'platform.booking_external_link', sql`appointment_id = 'Er-2'`)).toBe(0);
      // and the same appointment on the next poll is held back again (still unlinked, so still "new" to the sync)
      await applyWithKeys('A', keys, { added: [returning('Er-2', ERASED_PHONE)] });
      expect(attention.map((x) => x.kind)).toEqual(['erased_patient', 'erased_patient']);
      expect(await count('A', 'contact.contact', sql`name = 'Returning Er-2'`)).toBe(0);
    },
  );

  it('regression: an unmatched appointment whose phone was never erased still creates its Contact, reference, phone and booking', async () => {
    await arriveAndErase('A', 'Er-3', ERASED_PHONE); // an erasure exists in the tenant, for a DIFFERENT phone
    await applyWithKeys('A', keys, { added: [returning('Ok-1', OTHER_PHONE)] });
    expect(attention).toEqual([]);
    expect(await count('A', 'contact.contact', sql`name = 'Returning Ok-1' and status = 'active'`)).toBe(1);
    expect(await count('A', 'contact.external_ref', sql`value = 'P-NEW-Ok-1'`)).toBe(1);
    expect(await count('A', 'contact.contact_point', sql`kind = 'phone' and value = ${OTHER_PHONE}`)).toBe(1);
    expect(await count('A', 'platform.booking_external_link', sql`appointment_id = 'Ok-1'`)).toBe(1);
  });

  it('regression: with keys wired, an appointment with an empty or unparseable mobile is unaffected (Contact and booking arrive)', async () => {
    await arriveAndErase('A', 'Er-4', ERASED_PHONE);
    await applyWithKeys('A', keys, {
      added: [returning('Em-1', ''), returning('Em-2', 'not a phone')],
    });
    expect(attention).toEqual([]);
    expect(await count('A', 'contact.contact', sql`name in ('Returning Em-1', 'Returning Em-2')`)).toBe(2);
    expect(await count('A', 'platform.booking_external_link', sql`appointment_id in ('Em-1', 'Em-2')`)).toBe(
      2,
    );
  });

  it('no erasure key: a clinic that erased somebody gets no new patient, and it is said; known visits go on; the next poll with the key takes them in', async () => {
    await applyWithKeys('A', keys, { added: [appt('Nk-0', '2026-06-05 08:00', { PatientPIN: 'P-Nk-0' })] });
    await arriveAndErase('A', 'Er-5', ERASED_PHONE);
    const added = [returning('Nk-1', ERASED_PHONE), returning('Nk-2', OTHER_PHONE)];
    const names = sql`name in ('Returning Nk-1', 'Returning Nk-2')`;
    const known = await link('A', 'Nk-0');
    const moved = appt('Nk-0', '2026-06-05 10:00', { PatientPIN: 'P-Nk-0' });
    const refs = await count('A', 'contact.external_ref');
    unchecked = [];
    await applyWithKeys('A', undefined, { added, changed: [{ link: known, current: moved }] });
    expect(await count('A', 'contact.contact', names)).toBe(0);
    expect(await count('A', 'contact.external_ref')).toBe(refs);
    expect(await count('A', 'platform.booking_external_link', sql`appointment_id in ('Nk-1', 'Nk-2')`)).toBe(
      0,
    );
    expect(unchecked).toEqual([
      { tenantId: tenantOf('A').tenantId, connectionId: seeds.A.connection, count: 2 },
    ]);
    expect((await link('A', 'Nk-0')).fingerprint).not.toBe(known.fingerprint);
    // a first load is refused as a whole: later its old visits would come as news
    await expect(applyWithKeys('A', undefined, { added }, { firstLoad: true })).rejects.toMatchObject({
      code: 'fingerprint_key_missing',
    });

    await applyWithKeys('A', keys, { added });
    expect(attention.map((x) => [x.kind, x.appointmentId])).toEqual([['erased_patient', 'Nk-1']]);
    expect(await count('A', 'contact.contact', names)).toBe(1);
  });

  it('no erasure key, and nobody was ever erased in the clinic: new patients arrive as before', async () => {
    unchecked = [];
    const { tenantId } = tenantOf('B');
    const erased = await t.db.withTenant(tenantId, (tx) =>
      tx.db.selectFrom('platform.erasure_ledger').select('id').execute(),
    );
    expect(erased).toEqual([]);
    await applyWithKeys('B', undefined, { added: [returning('Fo-1', ERASED_PHONE)] });
    expect(await count('B', 'contact.contact', sql`name = 'Returning Fo-1' and status = 'active'`)).toBe(1);
    expect(unchecked).toEqual([]);
  });

  it('isolation: tenant A erased the phone; the same phone on an unmatched appointment of tenant B still creates its Contact, and A is still held', async () => {
    await arriveAndErase('A', 'Is-1', ERASED_PHONE);
    // tenant B has never erased anyone: the same number is simply a new patient there
    await applyWithKeys('B', keys, { added: [returning('Is-2', ERASED_PHONE)] });
    expect(attention).toEqual([]);
    expect(await count('B', 'contact.contact', sql`name = 'Returning Is-2' and status = 'active'`)).toBe(1);
    expect(await count('B', 'platform.booking_external_link', sql`appointment_id = 'Is-2'`)).toBe(1);
    // and it did not become B's erasure: tenant A's ledger still answers for A (not seeing nothing)
    await applyWithKeys('A', keys, { added: [returning('Is-3', ERASED_PHONE)] });
    expect(attention.map((x) => [x.kind, x.appointmentId])).toEqual([['erased_patient', 'Is-3']]);
    expect(await count('A', 'contact.contact', sql`name = 'Returning Is-3'`)).toBe(0);
    // the other direction: B erases the phone of its own patient; A's regular patients are not touched by it
    await arriveAndErase('B', 'Is-4', OTHER_PHONE);
    await applyWithKeys('A', keys, { added: [returning('Is-5', OTHER_PHONE)] });
    expect(attention).toEqual([]);
    expect(await count('A', 'contact.contact', sql`name = 'Returning Is-5' and status = 'active'`)).toBe(1);
  });
});
