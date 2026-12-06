// M6-04a: the attendee-level cancellation reason (A4 gap (i); PADR-027 Stage 06, 05b:266-275). The reason travels as a
// short code on the Booking Attendee: `patient` or `clinic` (set by staff), `rebooked` (set only by the platform, when a
// cancelled booking is linked to the booking that replaced it). Unite sends no reason, so a Unite cancellation stays
// null: the platform never invents one. These tests drive the booking commands and the Unite door on real PostgreSQL.
// The route and contract side is in booking-api.test.ts; the effect on a patient's message is in A4.(i).
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  createExternalBooking,
  type ExternalBookingState,
  updateExternalBooking,
} from '../src/platform/booking/external.ts';
import {
  addAttendee,
  cancelBooking,
  createBooking,
  linkRebooking,
  recordAttendance,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-02T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const catalogue = platformPermissions();
const staffId = uuidv7();
const HOUR = 3_600_000;

let t: TestDb;
let A: Tenant;
let locA: string;
let svcA: string;
let dayN = 0;

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staffId, correlationId: uuidv7() },
  origin: 'user',
});
const inTenant = <R>(tenant: Tenant, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, fn);
const deps = (tx: TenantTx) => ({
  clock,
  access: createAccess({ tx, catalogue, actor: { kind: 'membership', id: staffId }, clock }),
  events: testEvents(),
});
const attendDeps = () => ({ clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: testEvents() });

const person = (name: string) =>
  inTenant(A, (tx) => createContact(ctx(tx), { name, locationId: locA })).then((c) => c.id);
const chair = () =>
  inTenant(A, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: locA, name: `Chair ${++dayN}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
/** a booking on its own chair and its own day, so no test depends on another */
async function book(contactIds: string[]): Promise<string> {
  const resourceId = await chair();
  const startsAt = new Date(Date.UTC(2026, 10, 10 + dayN, 10, 0, 0));
  return inTenant(A, (tx) =>
    createBooking(tx, deps(tx), {
      locationId: locA,
      serviceId: svcA,
      startsAt,
      resourceIds: [resourceId],
      contactIds,
    }),
  ).then((b) => b.id);
}
const attendeeOf = (bookingId: string, contactId: string) =>
  inTenant(A, async ({ db }) => {
    const r = await db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('booking_id', '=', bookingId)
      .where('contact_id', '=', contactId)
      .executeTakeFirstOrThrow();
    return r.id;
  });
/** the new column is read with raw SQL so this file does not depend on the Kysely type of the column */
const seatOf = (attendeeId: string) =>
  inTenant(A, async (tx) => {
    const r = await sql<{ status: string; code: string | null }>`
      select status, cancel_reason_code as code from platform.booking_attendee where id = ${attendeeId}`.execute(
      tx.db,
    );
    return r.rows[0] as { status: string; code: string | null };
  });
const bookingStatus = (bookingId: string) =>
  inTenant(
    A,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking')
          .select('status')
          .where('id', '=', bookingId)
          .executeTakeFirstOrThrow()
      ).status,
  );
const seatCancel = (bookingId: string, attendeeId: string, reasonCode?: string) =>
  inTenant(A, (tx) =>
    recordAttendance(tx, attendDeps(), {
      bookingId,
      attendeeId,
      action: 'cancel',
      ...(reasonCode === undefined ? {} : { reasonCode }),
    } as never),
  );
const wholeCancel = (bookingId: string, reasonCode?: string) =>
  inTenant(A, (tx) =>
    cancelBooking(tx, deps(tx), {
      bookingId,
      reason: 'patient asked',
      ...(reasonCode === undefined ? {} : { reasonCode }),
    } as never),
  );

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Reason A', 'AE');
  locA = A.locationIds[0] as string;
  svcA = await inTenant(A, async ({ db }) => {
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: 'Checkup', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return s.id;
  });
});
afterAll(async () => t?.dispose());

describe('a seat given up from a visit that goes on (recordAttendance)', () => {
  it('stores the code on that attendee only; the booking stays booked and the other seat has none', async () => {
    const [p1, p2] = [await person('Reason One'), await person('Reason Two')] as [string, string];
    const b = await book([p1, p2]);
    const [a1, a2] = [await attendeeOf(b, p1), await attendeeOf(b, p2)] as [string, string];
    await seatCancel(b, a1, 'clinic');
    expect(await seatOf(a1)).toEqual({ status: 'cancelled', code: 'clinic' });
    expect(await seatOf(a2)).toEqual({ status: 'booked', code: null });
    expect(await bookingStatus(b)).toBe('booked');
  });

  it('a seat cancelled without a code stays null: "not recorded" is allowed, nothing is guessed', async () => {
    const [p1, p2] = [await person('Reason Three'), await person('Reason Four')] as [string, string];
    const b = await book([p1, p2]);
    const a1 = await attendeeOf(b, p1);
    await seatCancel(b, a1);
    expect(await seatOf(a1)).toEqual({ status: 'cancelled', code: null });
  });

  it('a caller cannot set `rebooked` (only the platform does), nor any other value; nothing is stored', async () => {
    const [p1, p2] = [await person('Reason Five'), await person('Reason Six')] as [string, string];
    const b = await book([p1, p2]);
    const a1 = await attendeeOf(b, p1);
    for (const bad of ['rebooked', 'whim', '']) {
      await expect(seatCancel(b, a1, bad), `code "${bad}"`).rejects.toMatchObject({ code: 'bad_request' });
      await expect(wholeCancel(b, bad), `whole cancel, code "${bad}"`).rejects.toMatchObject({
        code: 'bad_request',
      });
    }
    expect(await seatOf(a1)).toEqual({ status: 'booked', code: null });
    expect(await bookingStatus(b)).toBe('booked');
  });

  it('putting the person back in the visit clears the old code (the table allows a code on a cancelled seat only)', async () => {
    const [p1, p2] = [await person('Reason Seven'), await person('Reason Eight')] as [string, string];
    const b = await book([p1, p2]);
    const a1 = await attendeeOf(b, p1);
    await seatCancel(b, a1, 'patient');
    await inTenant(A, (tx) => addAttendee(tx, deps(tx), { bookingId: b, contactId: p1 }));
    expect(await seatOf(a1)).toEqual({ status: 'booked', code: null });
  });
});

describe('the whole booking cancelled (cancelBooking)', () => {
  it('the code goes to every seat this cancel cancels; a seat already cancelled keeps its own code', async () => {
    const [p1, p2, p3] = [
      await person('Reason Nine'),
      await person('Reason Ten'),
      await person('Reason Eleven'),
    ] as [string, string, string];
    const b = await book([p1, p2, p3]);
    const [a1, a2, a3] = [await attendeeOf(b, p1), await attendeeOf(b, p2), await attendeeOf(b, p3)] as [
      string,
      string,
      string,
    ];
    await seatCancel(b, a1, 'patient'); // gave up earlier, for their own reason
    await wholeCancel(b, 'clinic'); // then the clinic called the visit off
    expect(await seatOf(a1)).toEqual({ status: 'cancelled', code: 'patient' });
    expect(await seatOf(a2)).toEqual({ status: 'cancelled', code: 'clinic' });
    expect(await seatOf(a3)).toEqual({ status: 'cancelled', code: 'clinic' });
  });

  it('a seat that attended keeps attended and no code; a cancel with no code leaves null', async () => {
    const [p1, p2] = [await person('Reason Twelve'), await person('Reason Thirteen')] as [string, string];
    const b = await book([p1, p2]);
    const [a1, a2] = [await attendeeOf(b, p1), await attendeeOf(b, p2)] as [string, string];
    await inTenant(A, (tx) =>
      recordAttendance(tx, attendDeps(), { bookingId: b, attendeeId: a1, action: 'attended' }),
    );
    await wholeCancel(b, 'patient');
    expect(await seatOf(a1)).toEqual({ status: 'attended', code: null });
    expect(await seatOf(a2)).toEqual({ status: 'cancelled', code: 'patient' });
    const b2 = await book([await person('Reason Fourteen')]);
    await wholeCancel(b2);
    const only = await inTenant(A, async ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('id')
        .where('booking_id', '=', b2)
        .executeTakeFirstOrThrow(),
    );
    expect(await seatOf(only.id)).toEqual({ status: 'cancelled', code: null });
  });
});

describe('a cancelled booking linked to the one that replaced it (linkRebooking)', () => {
  it('stamps `rebooked` only on the attendee who moved; one who did not keeps their own code', async () => {
    const [moved, stayed] = [await person('Reason Moved'), await person('Reason Stayed')] as [string, string];
    const old = await book([moved, stayed]);
    const [aMoved, aStayed] = [await attendeeOf(old, moved), await attendeeOf(old, stayed)] as [
      string,
      string,
    ];
    await seatCancel(old, aStayed, 'patient'); // gave up the seat and is not part of the new visit
    await wholeCancel(old, 'clinic');
    const neu = await book([moved]);
    await inTenant(A, (tx) =>
      linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: old, newBookingId: neu }),
    );
    expect(await seatOf(aMoved)).toEqual({ status: 'cancelled', code: 'rebooked' });
    expect(await seatOf(aStayed)).toEqual({ status: 'cancelled', code: 'patient' });
  });

  it('a link that is refused (the old booking is still booked) stamps nothing', async () => {
    const p = await person('Reason Early');
    const old = await book([p]);
    const neu = await book([p]);
    await expect(
      inTenant(A, (tx) =>
        linkRebooking(tx, { events: testEvents(), clock }, { cancelledBookingId: old, newBookingId: neu }),
      ),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(await seatOf(await attendeeOf(old, p))).toEqual({ status: 'booked', code: null });
  });
});

describe('the table itself', () => {
  it('refuses a code outside the list and accepts a listed one (no rule ties the code to the seat status: readers do)', async () => {
    const [p1, p2] = [await person('Reason Table One'), await person('Reason Table Two')] as [string, string];
    const b = await book([p1, p2]);
    const a2 = await attendeeOf(b, p2);
    const owner = await t.raw('postgres');
    await seatCancel(b, a2, 'patient');
    await expect(
      owner.query(`update platform.booking_attendee set cancel_reason_code = 'whim' where id = $1`, [a2]),
    ).rejects.toThrow(/check/i);
    // the control: a listed code is accepted
    await owner.query(`update platform.booking_attendee set cancel_reason_code = 'clinic' where id = $1`, [
      a2,
    ]);
    expect(await seatOf(a2)).toEqual({ status: 'cancelled', code: 'clinic' });
  });
});

describe('Unite (the external system) sends no reason', () => {
  async function external(label: string, state: Partial<ExternalBookingState> = {}) {
    const contactId = await person(label);
    const resourceId = await chair();
    const startsAt = new Date(Date.UTC(2026, 11, 1 + dayN, 9, 0, 0));
    const base: ExternalBookingState = {
      locationId: locA,
      serviceId: svcA,
      resourceId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR / 2),
      bookingStatus: 'booked',
      attendeeStatus: 'booked',
      ...state,
    };
    const made = await inTenant(A, (tx) => createExternalBooking(tx, { clock }, base, contactId));
    return { ...made, base };
  }
  const cancelledState = (base: ExternalBookingState): ExternalBookingState => ({
    ...base,
    bookingStatus: 'cancelled',
    attendeeStatus: 'cancelled',
  });

  it('a cancellation that arrives from Unite (new, or an update) leaves the code null', async () => {
    const fresh = await external('Reason Unite New', {
      bookingStatus: 'cancelled',
      attendeeStatus: 'cancelled',
    });
    expect(await seatOf(fresh.attendeeId)).toEqual({ status: 'cancelled', code: null });
    const later = await external('Reason Unite Later');
    await inTenant(A, (tx) =>
      updateExternalBooking(tx, { clock }, later.bookingId, cancelledState(later.base)),
    );
    expect(await seatOf(later.attendeeId)).toEqual({ status: 'cancelled', code: null });
  });

  it('a reinstatement in Unite clears the code, and the sync batch goes on (the table check never stops it)', async () => {
    const x = await external('Reason Unite Back');
    await inTenant(A, (tx) => updateExternalBooking(tx, { clock }, x.bookingId, cancelledState(x.base)));
    // a reason a person recorded on the cancelled seat (written directly: no real path records one on a
    // Unite-sourced seat yet), so the reinstatement has something to clear
    const owner = await t.raw('postgres');
    await owner.query(`update platform.booking_attendee set cancel_reason_code = 'patient' where id = $1`, [
      x.attendeeId,
    ]);
    const res = await inTenant(A, (tx) => updateExternalBooking(tx, { clock }, x.bookingId, x.base));
    expect(res.changed).toBe(true);
    expect(await seatOf(x.attendeeId)).toEqual({ status: 'booked', code: null });
    expect(await bookingStatus(x.bookingId)).toBe('booked');
  });
});
