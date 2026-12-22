// M3-09: external writes to Unite on real PostgreSQL (PADR-047, 005, 006): operation records, `submitting` before the
// call, reconcile before any resend, the three-outcome rule, one operation at a time per appointment, writes outrank
// polls. The simulator stands in for Unite. Synthetic data only.
import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addContactPoint,
  addExternalRef,
  type ContactCtx,
  createContact,
} from '../src/modules/contact/index.ts';
import { openAttention } from '../src/modules/integration/attention.ts';
import { patientOf } from '../src/modules/integration/unite-patient.ts';
import {
  createUniteSyncApplier,
  mirrorAppliedWrite,
  UNITE_PIN_KIND,
} from '../src/modules/integration/unite-sync.ts';
import { createExternalBooking } from '../src/platform/booking/external.ts';
import { type Clock, TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  hasOpenWrite,
  matchesCreated,
  OperationInFlight,
  requestExternalWrite,
  simulatedUniteApi,
  UNITE_WRITE_KIND,
  type UniteApi,
  type UniteAppointment,
  UniteAuthError,
  UniteSimulator,
  uniteWriteKind,
  type WriteDeps,
} from '../src/platform/unite/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const START = '2026-06-02T08:00:00Z';
const clock = new (class implements Clock {
  #c = new TestClock(START);
  now(): Date {
    return this.#c.now();
  }
  advance(ms: number): void {
    this.#c.advance(ms);
  }
  set(iso: string): void {
    this.#c = new TestClock(iso);
  }
})();

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let registry: WorkRegistry;
let sim: UniteSimulator;
let apiCalls: string[];
let attentionKinds: string[];
const s = { connection: '', service: '', loc: '' };
const SECRET_NAME = 'Quillon Writewell';
const SECRET_PIN = 'PIN-W-7001';
const SECRET_MOBILE = '+971501119999';

const countingApi = (): UniteApi => {
  const inner = simulatedUniteApi(sim);
  return new Proxy(inner, {
    get(target, prop: keyof UniteApi) {
      const fn = target[prop] as (...a: unknown[]) => unknown;
      return (...args: unknown[]) => {
        apiCalls.push(String(prop));
        return fn(...args);
      };
    },
  });
};
const writeDeps: WriteDeps = {
  clock,
  apiFor: () => countingApi(),
  patientOf,
  openAttention: async (tx, item) => {
    attentionKinds.push(item.kind);
    await openAttention(tx, { clock, registry }, item);
  },
  pacerGapMs: 0,
  writesEnabled: true,
};
// The retry delay is random from 0 ms up. This clock stands still, so a delay of exactly 0 would run the retry at once
// and count one failure too many: never 0 here.
const random = (max: number) => Math.max(1, randomInt(max));
const pool = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'm3-09', concurrency: 1, random });
const runDue = async () => {
  const done: unknown[] = [];
  for (let i = 0; i < 30; i++) {
    const got = await pool().runOnce();
    if (got.length === 0) return done;
    done.push(...got);
  }
  return done;
};
const q = <T>(fn: (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) => Promise<T>) =>
  t.db.withTenant(A.tenantId, ({ db }) => fn(db));
const cctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'sync',
});

const appt = (id: string, start: string, over: Partial<UniteAppointment> = {}): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: `P-${id}`,
  PatientName: 'Patient Existing',
  PatientMobile: '',
  StartTime: start,
  EndTime: start.replace(/:00$/, ':30'),
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});

/** An appointment that exists in Unite and in the CRM with its link (as the poll leaves it). */
async function existing(a: UniteAppointment): Promise<{ bookingId: string; linkId: string }> {
  sim.seed('C-1', [a]);
  const applier = createUniteSyncApplier({ clock, registry, bus: new EventBus(registry, clock) });
  await t.db.withTenant(A.tenantId, (tx) =>
    applier.apply(tx, {
      connection: { id: s.connection, environment: 'sandbox', credentialRef: 'sec_x' },
      locationId: s.loc,
      timeZone: 'Asia/Dubai',
      clinicId: 'C-1',
      window: 'near',
      firstLoad: true,
      now: clock.now(),
      change: { added: [a], changed: [], unchanged: [], missing: [] },
    }),
  );
  const r = await q(
    async (db) =>
      (
        await sql<{
          booking_id: string;
          id: string;
        }>`select booking_id, id from platform.booking_external_link where appointment_id = ${a.AppointmentId}`.execute(
          db,
        )
      ).rows[0],
  );
  return { bookingId: r?.booking_id as string, linkId: r?.id as string };
}

const opRow = (id?: string) =>
  q(
    async (db) =>
      (
        await sql<{
          id: string;
          state: string;
          attempts: number;
          error_code: string | null;
          change: Record<string, unknown>;
          kind: string;
        }>`
        select id, state, attempts, error_code, change, kind from platform.external_operation
         ${id ? sql`where id = ${id}` : sql``} order by created_at desc limit 1`.execute(db)
      ).rows[0],
  );
const linkOf = (appointmentId: string) =>
  q(
    async (db) =>
      (
        await sql<{ fingerprint: string; raw_status: string; raw_start: string; sync_state: string }>`
        select fingerprint, raw_status, raw_start, sync_state from platform.booking_external_link where appointment_id = ${appointmentId}`.execute(
          db,
        )
      ).rows[0],
  );
const request = (
  bookingId: string,
  appointmentKey: string,
  kind: 'create' | 'reschedule' | 'cancel' | 'status_update',
  change = {},
) =>
  t.db.withTenant(A.tenantId, (tx) =>
    requestExternalWrite(tx, registry, clock, {
      connectionId: s.connection,
      bookingId,
      appointmentKey,
      kind,
      change,
    }),
  );

beforeAll(async () => {
  t = await createTestDb();
  registry = new WorkRegistry();
  registry.register(feedSequencerKind(clock, () => registry));
  writeDeps.mirror = mirrorAppliedWrite({ clock, registry, bus: new EventBus(registry, clock) });
  registry.register(uniteWriteKind(writeDeps));
});
afterAll(async () => {
  await t?.dispose();
});

let round = 0;
beforeEach(async () => {
  clock.set(START);
  sim = new UniteSimulator();
  apiCalls = [];
  attentionKinds = [];
  round++;
  A = await makeTenant(t.db, `Write A ${round}`, 'AE');
  s.loc = A.locationIds[0] as string;
  await q(async (db) => {
    s.service = (
      await sql<{
        id: string;
      }>`insert into platform.booking_service (name, duration_minutes) values ('Unmapped visit type', 30) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
    s.connection = (
      await sql<{
        id: string;
      }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
        values ('Write connection', 'sec_unite_connection_00000000000000000000000000000000', ${s.service}) returning id`.execute(
        db,
      )
    ).rows[0]?.id as string;
    await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
              values (${s.loc}, 'unite', ${s.connection}, 'C-1')`.execute(db);
  });
});

describe('the work kind', () => {
  it('declares every PADR-049 field: pool a, priority above polls, ordering key per appointment, lease above timeout', () => {
    const k = registry.get(UNITE_WRITE_KIND);
    expect(k).toMatchObject({
      pool: 'a',
      priority: 0,
      orderingKey: 'required',
      deadLetterOwner: 'clinic_needs_attention',
    });
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.expiry.kind).toBe('never');
  });
});

describe('cancel (PADR-047: attended or gone is never cancelled)', () => {
  it('a cancel is sent after a fresh read, confirmed by a re-read, and the link follows', async () => {
    const a = appt('W-1', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    const { operationId } = await request(bookingId, 'W-1', 'cancel');
    expect((await opRow(operationId))?.state).toBe('pending');
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.getAppointment('W-1')?.StatusCode).toBe('CVI');
    expect((await linkOf('W-1'))?.raw_status).toBe('CVI');
    expect(sim.writes.filter((w) => w.startsWith('status:'))).toHaveLength(1);
  });

  it('an attended visit is NOT cancelled: nothing is sent, a person decides (conflict item)', async () => {
    const a = appt('W-2', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.updateAppointmentStatus('W-2', 'APH'); // the clinic marked the visit honoured meanwhile
    sim.writes.length = 0;
    const { operationId } = await request(bookingId, 'W-2', 'cancel');
    await runDue();
    expect(await opRow(operationId)).toMatchObject({
      state: 'needs_attention',
      error_code: 'already_attended',
    });
    expect(sim.writes).toEqual([]);
    expect(sim.getAppointment('W-2')?.StatusCode).toBe('APH');
    expect(attentionKinds).toEqual(['operation_conflict']);
  });

  it('an appointment that is gone is not cancelled either', async () => {
    const a = appt('W-3', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.deleteAppointment('W-3');
    const { operationId } = await request(bookingId, 'W-3', 'cancel');
    await runDue();
    expect(await opRow(operationId)).toMatchObject({ state: 'needs_attention', error_code: 'gone' });
    expect(sim.writes).toEqual([]);
  });

  it('a cancel whose answer was lost: the re-read finds CVI, so it is applied (one write, never two)', async () => {
    const a = appt('W-4', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.injectWriteFault('timeout_after_apply');
    const { operationId } = await request(bookingId, 'W-4', 'cancel');
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.writes.filter((w) => w.startsWith('status:'))).toHaveLength(1);
  });

  it('a cancel that timed out BEFORE it was applied is retried once after the re-read shows the old status', async () => {
    const a = appt('W-5', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.injectWriteFault('timeout');
    const { operationId } = await request(bookingId, 'W-5', 'cancel');
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.writes.filter((w) => w.startsWith('status:'))).toHaveLength(2); // the lost one and the single retry
    expect(sim.getAppointment('W-5')?.StatusCode).toBe('CVI');
  });
});

describe('reschedule (fresh read, three outcomes, no blind retry)', () => {
  const when = '2026-06-03 11:00';
  const change = { start: '2026-06-03T07:00:00.000Z', end: '2026-06-03T07:30:00.000Z' }; // 11:00 to 11:30 in Dubai

  it('the happy path: fresh read, write, re-read confirms; the link carries the new values', async () => {
    const a = appt('R-1', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    const { operationId } = await request(bookingId, 'R-1', 'reschedule', change);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.getAppointment('R-1')).toMatchObject({ StartTime: when, EndTime: '2026-06-03 11:30' });
    expect(sim.writes.filter((w) => w.startsWith('reschedule:'))).toHaveLength(1);
    expect((await linkOf('R-1'))?.fingerprint).not.toBe('');
  });

  it('a front-desk edit between the CRM read and the write: NOTHING is sent, a conflict item is opened', async () => {
    const a = appt('R-2', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.editAppointment('R-2', { DoctorId: 'D-OTHER' }); // someone changed the doctor in Unite
    const { operationId } = await request(bookingId, 'R-2', 'reschedule', change);
    await runDue();
    expect(await opRow(operationId)).toMatchObject({
      state: 'needs_attention',
      error_code: 'concurrent_edit',
    });
    expect(sim.writes).toEqual([]);
    expect(attentionKinds).toEqual(['operation_conflict']);
  });

  it('a lost answer after the write landed: the re-read shows the new values, so applied (one write)', async () => {
    const a = appt('R-3', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.injectWriteFault('timeout_after_apply');
    const { operationId } = await request(bookingId, 'R-3', 'reschedule', change);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.writes.filter((w) => w.startsWith('reschedule:'))).toHaveLength(1);
  });

  it('a timeout before anything was applied (old values): one retry, then applied', async () => {
    const a = appt('R-4', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.injectWriteFault('timeout');
    const { operationId } = await request(bookingId, 'R-4', 'reschedule', change);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.getAppointment('R-4')?.StartTime).toBe(when);
  });

  it('a timeout after which SOMETHING ELSE changed (an edit lands during the outage): needs attention, no second write', async () => {
    const a = appt('R-5', '2026-06-03 09:00');
    const { bookingId } = await existing(a);
    sim.injectWriteFault('timeout', () => sim.editAppointment('R-5', { DoctorId: 'D-OTHER' }));
    const { operationId } = await request(bookingId, 'R-5', 'reschedule', change);
    await runDue();
    expect(await opRow(operationId)).toMatchObject({
      state: 'needs_attention',
      error_code: 'concurrent_edit',
    });
    expect(sim.writes.filter((w) => w.startsWith('reschedule:'))).toHaveLength(1);
  });

  it('the full triple is sent, so the vendor "full update" behaviour cannot blank the doctor', async () => {
    sim.setMode({ cancelledBehaviour: 'cvi', updateBehaviour: 'full' });
    const a = appt('R-6', '2026-06-03 09:00', { DoctorId: 'D-KEEP' });
    const { bookingId } = await existing(a);
    const { operationId } = await request(bookingId, 'R-6', 'reschedule', change);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(sim.getAppointment('R-6')?.DoctorId).toBe('D-KEEP');
  });
});

/**
 * The EMR already holds the patient a CRM Contact came from: same PIN, name and mobile. A real create carries no PIN
 * (the EMR matches on name and mobile), so a create for this Contact lands on this patient.
 */
async function knowPatient(tx: Parameters<typeof cctx>[0], contactId: string, pin: string): Promise<void> {
  await addContactPoint(cctx(tx), contactId, { kind: 'phone', value: SECRET_MOBILE, primary: true });
  sim.seedPatients([
    { PIN: pin, ClinicId: 'C-1', Name: SECRET_NAME, Mobile: SECRET_MOBILE, DateOfBirth: null },
  ]);
}

describe('create (PADR-005: submitting before the call, reconcile before any resend)', () => {
  async function crmBooking(): Promise<{ bookingId: string; contactId: string }> {
    return t.db.withTenant(A.tenantId, async (tx) => {
      const contact = await createContact(cctx(tx), { name: SECRET_NAME, locationId: s.loc });
      await addExternalRef(cctx(tx), contact.id, {
        connectionId: s.connection,
        kind: UNITE_PIN_KIND,
        scope: 'C-1',
        value: SECRET_PIN,
      });
      await knowPatient(tx, contact.id, SECRET_PIN);
      const resource = (
        await sql<{
          id: string;
        }>`insert into platform.bookable_resource (name) values ('Doctor D-1') returning id`.execute(tx.db)
      ).rows[0]?.id as string;
      const made = await createExternalBooking(
        tx,
        { clock },
        {
          locationId: s.loc,
          serviceId: s.service,
          resourceId: resource,
          startsAt: new Date('2026-06-04T06:00:00Z'),
          endsAt: new Date('2026-06-04T06:30:00Z'),
          bookingStatus: 'booked',
          attendeeStatus: 'booked',
        },
        contact.id,
      );
      return { bookingId: made.bookingId, contactId: contact.id };
    });
  }
  const createChange = (contactId: string) => ({
    contact_id: contactId,
    doctor_id: 'D-1',
    visit_type: 'Check-up',
    start: '2026-06-04T06:00:00.000Z',
    end: '2026-06-04T06:30:00.000Z',
  });
  const created = () => sim.writes.filter((w) => w.startsWith('create:'));

  it('creates in Unite, reads it back, links the booking; the operation and the work item hold no personal data', async () => {
    const { bookingId, contactId } = await crmBooking();
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
    await runDue();
    const op = await opRow(operationId);
    expect(op).toMatchObject({ state: 'applied_in_external', attempts: 1 });
    const inUnite = (
      await simulatedUniteApi(sim).getAllAppointments('C-1', '2026-06-04 00:00', '2026-06-04 23:59')
    )[0];
    expect(inUnite).toMatchObject({
      PatientPIN: SECRET_PIN,
      PatientName: SECRET_NAME,
      StartTime: '2026-06-04 10:00',
      DoctorId: 'D-1',
    });
    const link = await q(
      async (db) =>
        (
          await sql<{
            appointment_id: string;
          }>`select appointment_id from platform.booking_external_link where booking_id = ${bookingId}`.execute(
            db,
          )
        ).rows[0],
    );
    expect(link?.appointment_id).toBe(inUnite?.AppointmentId);
    // nothing of the person in the operation row or the work item
    const all = await t.raw('postgres').then((r) =>
      r.query(`select (select string_agg(o::text, ' ') from platform.external_operation o) as ops,
                      (select string_agg(w::text, ' ') from platform.work_item w where kind = 'unite.write') as items`),
    );
    const text = `${all.rows[0].ops} ${all.rows[0].items}`;
    for (const secret of [SECRET_NAME, SECRET_PIN, SECRET_MOBILE, 'Quillon'])
      expect(text).not.toContain(secret);
  });

  it('a timeout AFTER the create landed: reconcile finds it by clinic, doctor, start and patient; never a second create', async () => {
    const { bookingId, contactId } = await crmBooking();
    sim.injectWriteFault('timeout_after_apply');
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
    await runDue();
    expect((await opRow(operationId))?.state).toBe('outcome_unknown'); // waiting for the next near search
    clock.advance(6 * 60_000);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(created()).toHaveLength(1);
  });

  it('a timeout BEFORE the create landed: not found twice, then ONE retry, then applied (two creates in all, one appointment)', async () => {
    const { bookingId, contactId } = await crmBooking();
    sim.injectWriteFault('timeout');
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
    await runDue();
    expect((await opRow(operationId))?.state).toBe('outcome_unknown');
    clock.advance(6 * 60_000);
    await runDue(); // first search: not found
    expect((await opRow(operationId))?.state).toBe('outcome_unknown');
    clock.advance(6 * 60_000);
    await runDue(); // second search: not found; the single retry runs and lands
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(created()).toHaveLength(2);
    expect(
      await simulatedUniteApi(sim).getAllAppointments('C-1', '2026-06-04 00:00', '2026-06-04 23:59'),
    ).toHaveLength(1);
  });

  it('a retry that is lost again and not found: needs attention (an unknown-outcome item), never a third create', async () => {
    const { bookingId, contactId } = await crmBooking();
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
    sim.injectWriteFault('timeout');
    await runDue();
    for (let i = 0; i < 2; i++) {
      clock.advance(6 * 60_000);
      if (i === 1) sim.injectWriteFault('timeout'); // the retry is lost as well
      await runDue();
    }
    for (let i = 0; i < 3; i++) {
      clock.advance(6 * 60_000);
      await runDue();
    }
    expect(await opRow(operationId)).toMatchObject({
      state: 'needs_attention',
      error_code: 'outcome_unknown',
    });
    expect(created().length).toBeLessThanOrEqual(2);
    expect(attentionKinds).toEqual(['operation_unknown']);
  });

  it('a worker that died after committing `submitting` (the create landed): the next attempt reconciles, no second create', async () => {
    const { bookingId, contactId } = await crmBooking();
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
    // the world after the crash: the appointment exists in Unite, the operation says `submitting`
    sim.seed('C-1', [
      appt('U-LANDED', '2026-06-04 10:00', {
        PatientPIN: SECRET_PIN,
        PatientName: SECRET_NAME,
        PatientMobile: '',
        ClinicId: 'C-1',
      }),
    ]);
    await q((db) =>
      sql`update platform.external_operation set state = 'submitting', attempts = 1 where id = ${operationId}`.execute(
        db,
      ),
    );
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    expect(created()).toHaveLength(0);
  });
});

describe('one operation at a time, and what outranks what', () => {
  it('a second operation on the same appointment is refused while the first is open (A9 case 18); after it finishes another may start', async () => {
    const { bookingId } = await existing(appt('O-1', '2026-06-03 09:00'));
    const first = await request(bookingId, 'O-1', 'cancel');
    await expect(
      request(bookingId, 'O-1', 'reschedule', {
        start: '2026-06-03T07:00:00.000Z',
        end: '2026-06-03T07:30:00.000Z',
      }),
    ).rejects.toBeInstanceOf(OperationInFlight);
    await runDue();
    expect((await opRow(first.operationId))?.state).toBe('applied_in_external');
    await expect(request(bookingId, 'O-1', 'status_update', { status_code: 'ACF' })).resolves.toBeDefined();
  });

  it('the database enforces it too: two active rows for one appointment cannot exist', async () => {
    const { bookingId } = await existing(appt('O-2', '2026-06-03 09:00'));
    await request(bookingId, 'O-2', 'cancel');
    const dup = q((db) =>
      sql`insert into platform.external_operation (unite_connection_id, booking_id, appointment_key, kind, correlation_id)
          values (${s.connection}, ${bookingId}, 'O-2', 'reschedule', ${uuidv7()})`.execute(db),
    );
    await expect(dup).rejects.toThrow(/duplicate key|unique/);
  });

  it('writes outrank polls: while any write of the connection is open the poll is told to yield', async () => {
    const { bookingId } = await existing(appt('O-3', '2026-06-03 09:00'));
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection))).toBe(false);
    await request(bookingId, 'O-3', 'cancel');
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection))).toBe(true);
    await runDue();
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection))).toBe(false);
  });

  it('an unhealthy connection holds the write (pending, nothing sent); the write goes when it is healthy again', async () => {
    const { bookingId } = await existing(appt('O-4', '2026-06-03 09:00'));
    await q((db) =>
      sql`update platform.unite_connection set health = 'unhealthy' where id = ${s.connection}`.execute(db),
    );
    const { operationId } = await request(bookingId, 'O-4', 'cancel');
    await runDue();
    expect((await opRow(operationId))?.state).toBe('pending');
    expect(sim.writes).toEqual([]);
    await q((db) =>
      sql`update platform.unite_connection set health = 'healthy' where id = ${s.connection}`.execute(db),
    );
    clock.advance(6 * 60_000);
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
  });

  it('an unbound Location abandons the operation instead of writing to a system that no longer owns it', async () => {
    const { bookingId } = await existing(appt('O-5', '2026-06-03 09:00'));
    const { operationId } = await request(bookingId, 'O-5', 'cancel');
    await q((db) =>
      sql`update platform.location_booking_connection set state = 'disabled' where unite_connection_id = ${s.connection}`.execute(
        db,
      ),
    );
    await runDue();
    expect(await opRow(operationId)).toMatchObject({ state: 'abandoned', error_code: 'unbound' });
    expect(sim.writes).toEqual([]);
  });

  it('a credential that is refused during the write: the operation stays pending, the connection becomes unhealthy', async () => {
    const { bookingId } = await existing(appt('O-6', '2026-06-03 09:00'));
    sim.invalidateRefresh();
    sim.injectWriteFault('auth_failure');
    const { operationId } = await request(bookingId, 'O-6', 'cancel');
    await runDue();
    expect((await opRow(operationId))?.state).toBe('pending');
    const health = await q(
      async (db) =>
        (
          await sql<{
            health: string;
          }>`select health from platform.unite_connection where id = ${s.connection}`.execute(db)
        ).rows[0]?.health,
    );
    expect(health).toBe('unhealthy');
  });
});

describe('what the sync state shows', () => {
  it('"waiting for Unite" while the write is open, "in sync" once it is applied, "needs attention" when a person must decide', async () => {
    const stateOf = (id: string) =>
      q(
        async (db) =>
          (
            await sql<{
              sync_state: string;
            }>`select sync_state from platform.booking_sync_state where booking_id = ${id}`.execute(db)
          ).rows[0]?.sync_state,
      );
    const one = await existing(appt('V-1', '2026-06-03 09:00'));
    expect(await stateOf(one.bookingId)).toBe('in_sync');
    await request(one.bookingId, 'V-1', 'cancel');
    expect(await stateOf(one.bookingId)).toBe('waiting_for_unite');
    await runDue();
    expect(await stateOf(one.bookingId)).toBe('in_sync');
    const two = await existing(appt('V-2', '2026-06-03 10:00'));
    sim.updateAppointmentStatus('V-2', 'APH');
    await request(two.bookingId, 'V-2', 'cancel');
    await runDue();
    expect(await stateOf(two.bookingId)).toBe('needs_attention');
  });
});

describe('what a confirmed write does to the CRM booking (review: the two calendars must agree)', () => {
  const bookingOf = (id: string) =>
    q(
      async (db) =>
        (
          await sql<{
            starts_at: Date;
            status: string;
            version: number;
          }>`select starts_at, status, version from platform.booking where id = ${id}`.execute(db)
        ).rows[0],
    );
  const eventsOf = (type: string) =>
    q(async (db) =>
      Number(
        (
          await sql<{
            n: number;
          }>`select count(*)::int as n from platform.business_event where type = ${type}`.execute(db)
        ).rows[0]?.n,
      ),
    );

  it('a reschedule that Unite confirmed moves the CRM booking too, once (one event), and the poll then sees no change', async () => {
    const { bookingId } = await existing(appt('M-1', '2026-06-03 09:00'));
    const before = await bookingOf(bookingId);
    const { operationId } = await request(bookingId, 'M-1', 'reschedule', {
      start: '2026-06-03T07:00:00.000Z',
      end: '2026-06-03T07:30:00.000Z',
    });
    await runDue();
    expect((await opRow(operationId))?.state).toBe('applied_in_external');
    const after = await bookingOf(bookingId);
    expect(new Date(after?.starts_at as Date).toISOString()).toBe('2026-06-03T07:00:00.000Z');
    expect(after?.version).toBe((before?.version as number) + 1);
    expect(await eventsOf('booking.rescheduled')).toBe(1);
  });

  it('a cancel that Unite confirmed cancels the CRM booking (one event)', async () => {
    const { bookingId } = await existing(appt('M-2', '2026-06-03 09:00'));
    await request(bookingId, 'M-2', 'cancel');
    await runDue();
    expect((await bookingOf(bookingId))?.status).toBe('cancelled');
    expect(await eventsOf('booking.cancelled')).toBe(1);
  });

  it('a write that needs a person leaves the CRM booking exactly as it was', async () => {
    const { bookingId } = await existing(appt('M-3', '2026-06-03 09:00'));
    const before = await bookingOf(bookingId);
    sim.editAppointment('M-3', { DoctorId: 'D-OTHER' }); // a front-desk edit: the write is a conflict
    await request(bookingId, 'M-3', 'reschedule', {
      start: '2026-06-03T07:00:00.000Z',
      end: '2026-06-03T07:30:00.000Z',
    });
    await runDue();
    expect(await bookingOf(bookingId)).toEqual(before);
  });
});

describe('review fixes: reschedule across days, acknowledged creates, stuck writes', () => {
  it('a move of more than a day lands on the new day and is still judged applied (also after a lost answer)', async () => {
    for (const lost of [false, true]) {
      const id = `MD-${lost ? 2 : 1}`;
      const { bookingId } = await existing(appt(id, '2026-06-03 09:00'));
      if (lost) sim.injectWriteFault('timeout_after_apply');
      const { operationId } = await request(bookingId, id, 'reschedule', {
        start: '2026-06-10T07:00:00.000Z', // a week later
        end: '2026-06-10T07:30:00.000Z',
      });
      await runDue();
      expect((await opRow(operationId))?.state, `lost=${lost}`).toBe('applied_in_external');
      expect(sim.getAppointment(id)?.StartTime).toBe('2026-06-10 11:00');
    }
  });

  async function crmBookingFor(pin: string): Promise<{ bookingId: string; contactId: string }> {
    return t.db.withTenant(A.tenantId, async (tx) => {
      const contact = await createContact(cctx(tx), { name: SECRET_NAME, locationId: s.loc });
      await addExternalRef(cctx(tx), contact.id, {
        connectionId: s.connection,
        kind: UNITE_PIN_KIND,
        scope: 'C-1',
        value: pin,
      });
      await knowPatient(tx, contact.id, pin);
      const resource = (
        await sql<{
          id: string;
        }>`insert into platform.bookable_resource (name) values (${`Doctor ${pin}`}) returning id`.execute(
          tx.db,
        )
      ).rows[0]?.id as string;
      const made = await createExternalBooking(
        tx,
        { clock },
        {
          locationId: s.loc,
          serviceId: s.service,
          resourceId: resource,
          startsAt: new Date('2026-06-04T06:00:00Z'),
          endsAt: new Date('2026-06-04T06:30:00Z'),
          bookingStatus: 'booked',
          attendeeStatus: 'booked',
        },
        contact.id,
      );
      return { bookingId: made.bookingId, contactId: contact.id };
    });
  }
  const createChange = (contactId: string) => ({
    contact_id: contactId,
    doctor_id: 'D-1',
    visit_type: 'Check-up',
    start: '2026-06-04T06:00:00.000Z',
    end: '2026-06-04T06:30:00.000Z',
  });
  const created = () => sim.writes.filter((w) => w.startsWith('create:'));

  it('Unite ACCEPTED the create but the read-back misses it: the id is kept, the create is reconciled by it and is NEVER sent again', async () => {
    const { bookingId, contactId } = await crmBookingFor('PIN-ACK');
    const inner = simulatedUniteApi(sim);
    let hide = 2; // the list leaves the new appointment out of the first two reads (a slow list)
    const slowList = (): UniteApi => ({
      ...inner,
      getAllAppointments: async (...a) => {
        const rows = await inner.getAllAppointments(...a);
        if (hide > 0) {
          hide--;
          return rows.filter((r) => r.PatientPIN !== 'PIN-ACK');
        }
        return rows;
      },
    });
    const original = writeDeps.apiFor;
    writeDeps.apiFor = slowList;
    try {
      const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
      await runDue();
      let op = await opRow(operationId);
      expect(op?.state).toBe('outcome_unknown');
      expect(op?.change.appointment_id).toMatch(/^U-/); // kept at once
      for (let i = 0; i < 4 && op?.state !== 'applied_in_external'; i++) {
        clock.advance(6 * 60_000);
        await runDue();
        op = await opRow(operationId);
      }
      expect(op?.state).toBe('applied_in_external');
      expect(created()).toHaveLength(1);
    } finally {
      writeDeps.apiFor = original;
    }
  });

  it('acknowledged but never visible: a person decides after two searches, and still only ONE create was sent', async () => {
    const { bookingId, contactId } = await crmBookingFor('PIN-NEVER');
    const inner = simulatedUniteApi(sim);
    const original = writeDeps.apiFor;
    writeDeps.apiFor = () => ({
      ...inner,
      getAllAppointments: async (...a) =>
        (await inner.getAllAppointments(...a)).filter((r) => r.PatientPIN !== 'PIN-NEVER'),
    });
    try {
      const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
      for (let i = 0; i < 5; i++) {
        await runDue();
        clock.advance(6 * 60_000);
      }
      await runDue();
      expect(await opRow(operationId)).toMatchObject({
        state: 'needs_attention',
        error_code: 'outcome_unknown',
      });
      expect(created()).toHaveLength(1);
    } finally {
      writeDeps.apiFor = original;
    }
  });

  it('a lost answer whose list leaves out or reformats the mobile and name is still found by the PIN: no second create', async () => {
    const { bookingId, contactId } = await crmBookingFor('PIN-LOOSE');
    const inner = simulatedUniteApi(sim);
    const original = writeDeps.apiFor;
    writeDeps.apiFor = () => ({
      ...inner,
      getAllAppointments: async (...a) =>
        (await inner.getAllAppointments(...a)).map((r) => ({
          ...r,
          PatientMobile: '',
          PatientName: r.PatientName.toUpperCase(),
        })),
    });
    try {
      sim.injectWriteFault('timeout_after_apply');
      const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
      await runDue();
      clock.advance(6 * 60_000);
      await runDue();
      expect((await opRow(operationId))?.state).toBe('applied_in_external');
      expect(created()).toHaveLength(1);
    } finally {
      writeDeps.apiFor = original;
    }
  });

  it('a write that keeps failing unexpectedly ends as needs attention on the last attempt: the poll is released, a person is told', async () => {
    const { bookingId } = await existing(appt('DL-1', '2026-06-03 09:00'));
    const original = writeDeps.apiFor;
    writeDeps.apiFor = () => {
      throw new Error('something nobody expected');
    };
    try {
      const { operationId } = await request(bookingId, 'DL-1', 'cancel');
      for (let i = 0; i < 12; i++) {
        await runDue();
        clock.advance(6 * 60_000);
      }
      expect(await opRow(operationId)).toMatchObject({
        state: 'needs_attention',
        error_code: 'unexpected_error',
      });
      expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection))).toBe(false);
      expect(attentionKinds).toContain('operation_unknown');
    } finally {
      writeDeps.apiFor = original;
    }
  });

  it("the poll yields only to writes at its OWN Location: one clinic's write does not stall the other clinics", async () => {
    const other = await q(
      async (db) =>
        (
          await sql<{
            id: string;
          }>`insert into platform.location (name, country_code, time_zone, phone_country)
          values ('Other clinic', 'AE', 'Asia/Dubai', 'AE') returning id`.execute(db)
        ).rows[0]?.id as string,
    );
    const { bookingId } = await existing(appt('SC-1', '2026-06-03 09:00'));
    await request(bookingId, 'SC-1', 'cancel');
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection, s.loc))).toBe(true);
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection, other))).toBe(false);
    expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection))).toBe(true);
  });
});

describe('audit fixes: auth after a sent write, finished operations, error counting', () => {
  async function crmBookingFor(pin: string): Promise<{ bookingId: string; contactId: string }> {
    return t.db.withTenant(A.tenantId, async (tx) => {
      const contact = await createContact(cctx(tx), { name: SECRET_NAME, locationId: s.loc });
      await addExternalRef(cctx(tx), contact.id, {
        connectionId: s.connection,
        kind: UNITE_PIN_KIND,
        scope: 'C-1',
        value: pin,
      });
      await knowPatient(tx, contact.id, pin);
      const resource = (
        await sql<{
          id: string;
        }>`insert into platform.bookable_resource (name) values ('Doctor D-1') returning id`.execute(tx.db)
      ).rows[0]?.id as string;
      const made = await createExternalBooking(
        tx,
        { clock },
        {
          locationId: s.loc,
          serviceId: s.service,
          resourceId: resource,
          startsAt: new Date('2026-06-04T06:00:00Z'),
          endsAt: new Date('2026-06-04T06:30:00Z'),
          bookingStatus: 'booked',
          attendeeStatus: 'booked',
        },
        contact.id,
      );
      return { bookingId: made.bookingId, contactId: contact.id };
    });
  }
  const createChange = (contactId: string) => ({
    contact_id: contactId,
    doctor_id: 'D-1',
    visit_type: 'Check-up',
    start: '2026-06-04T06:00:00.000Z',
    end: '2026-06-04T06:30:00.000Z',
  });
  const healthy = () =>
    q((db) =>
      sql`update platform.unite_connection set health = 'healthy' where id = ${s.connection}`.execute(db),
    );

  it('a credential refused on the READ-BACK of an acknowledged create: the operation is an unknown outcome, never pending, and the create is never sent again', async () => {
    const { bookingId, contactId } = await crmBookingFor('PIN-AUTH-ACK');
    const inner = simulatedUniteApi(sim);
    let created = false;
    let refuse = true;
    const flaky = (): UniteApi => ({
      ...inner,
      createAppointment: async (...a) => {
        const id = await inner.createAppointment(...a);
        created = true;
        return id;
      },
      getAllAppointments: async (...a) => {
        if (created && refuse) {
          refuse = false;
          throw new UniteAuthError(401);
        }
        return inner.getAllAppointments(...a);
      },
    });
    const original = writeDeps.apiFor;
    writeDeps.apiFor = flaky;
    try {
      const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', createChange(contactId));
      await runDue();
      const op = await opRow(operationId);
      expect(op?.state).toBe('outcome_unknown');
      expect(op?.change.appointment_id).toMatch(/^U-/);
      await healthy();
      for (let i = 0; i < 4 && (await opRow(operationId))?.state !== 'applied_in_external'; i++) {
        clock.advance(6 * 60_000);
        await runDue();
      }
      expect((await opRow(operationId))?.state).toBe('applied_in_external');
      expect(sim.writes.filter((w) => w.startsWith('create:'))).toHaveLength(1);
    } finally {
      writeDeps.apiFor = original;
    }
  });

  it('an operation a person already took over is not written again: nothing is sent and its state stays', async () => {
    const { bookingId } = await existing(appt('FIN-1', '2026-06-03 09:00'));
    const { operationId } = await request(bookingId, 'FIN-1', 'cancel');
    const inner = simulatedUniteApi(sim);
    const original = writeDeps.apiFor;
    writeDeps.apiFor = () => ({
      ...inner,
      getAllAppointments: async (...a) => {
        // while the runner reads, the operation is finished by someone else
        await q((db) =>
          sql`update platform.external_operation set state = 'needs_attention', error_code = 'by_person' where id = ${operationId}`.execute(
            db,
          ),
        );
        return inner.getAllAppointments(...a);
      },
    });
    try {
      await runDue();
    } finally {
      writeDeps.apiFor = original;
    }
    expect(sim.writes).toEqual([]);
    expect(await opRow(operationId)).toMatchObject({ state: 'needs_attention', error_code: 'by_person' });
  });

  it('a finished operation is never overwritten: a late "applied" from a stale runner changes nothing', async () => {
    const { bookingId } = await existing(appt('FIN-2', '2026-06-03 09:00'));
    const { operationId } = await request(bookingId, 'FIN-2', 'cancel');
    const inner = simulatedUniteApi(sim);
    const original = writeDeps.apiFor;
    let once = true;
    writeDeps.apiFor = () => ({
      ...inner,
      updateAppointmentStatus: async (...a) => {
        await inner.updateAppointmentStatus(...a);
        if (once) {
          once = false;
          // the write landed, but a person closed the operation before the runner could record it
          await q((db) =>
            sql`update platform.external_operation set state = 'needs_attention', error_code = 'by_person' where id = ${operationId}`.execute(
              db,
            ),
          );
        }
      },
    });
    try {
      await runDue();
    } finally {
      writeDeps.apiFor = original;
    }
    expect(await opRow(operationId)).toMatchObject({ state: 'needs_attention', error_code: 'by_person' });
  });

  it('unexpected failures are counted on the operation itself', async () => {
    const { bookingId } = await existing(appt('CNT-1', '2026-06-03 09:00'));
    const original = writeDeps.apiFor;
    writeDeps.apiFor = () => {
      throw new Error('something nobody expected');
    };
    try {
      const { operationId } = await request(bookingId, 'CNT-1', 'cancel');
      await runDue();
      expect((await opRow(operationId))?.change.errors).toBe(1);
      clock.advance(6 * 60_000);
      await runDue();
      expect((await opRow(operationId))?.change.errors).toBe(2);
      expect((await opRow(operationId))?.state).toBe('pending');
    } finally {
      writeDeps.apiFor = original;
    }
  });
});

describe('one active operation per booking (review)', () => {
  it('a write keyed by the real appointment id is refused while a create of the same booking is still open', async () => {
    const { bookingId } = await existing(appt('OB-1', '2026-06-03 09:00'));
    await request(bookingId, `new:${bookingId}`, 'create', { contact_id: uuidv7(), doctor_id: 'D-1' });
    await expect(request(bookingId, 'OB-1', 'cancel')).rejects.toBeInstanceOf(OperationInFlight);
  });
});

async function crmBookingForSwitch(): Promise<{ bookingId: string; contactId: string }> {
  return t.db.withTenant(A.tenantId, async (tx) => {
    const contact = await createContact(cctx(tx), { name: SECRET_NAME, locationId: s.loc });
    await addExternalRef(cctx(tx), contact.id, {
      connectionId: s.connection,
      kind: UNITE_PIN_KIND,
      scope: 'C-1',
      value: 'PIN-SWITCH',
    });
    await knowPatient(tx, contact.id, 'PIN-SWITCH');
    const resource = (
      await sql<{
        id: string;
      }>`insert into platform.bookable_resource (name) values ('Doctor switch') returning id`.execute(tx.db)
    ).rows[0]?.id as string;
    const made = await createExternalBooking(
      tx,
      { clock },
      {
        locationId: s.loc,
        serviceId: s.service,
        resourceId: resource,
        startsAt: new Date('2026-06-04T06:00:00Z'),
        endsAt: new Date('2026-06-04T06:30:00Z'),
        bookingStatus: 'booked',
        attendeeStatus: 'booked',
      },
      contact.id,
    );
    return { bookingId: made.bookingId, contactId: contact.id };
  });
}

describe('the live-write switch: off until the owner has agreed a live write test with Unite', () => {
  it('with the switch off a requested write is never sent: it goes to a person at once, nothing is called, the poll is not held', async () => {
    const { bookingId, contactId } = await crmBookingForSwitch();
    writeDeps.writesEnabled = false;
    try {
      const callsBefore = sim.writes.length;
      const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', {
        contact_id: contactId,
        doctor_id: 'D-1',
        visit_type: 'Check-up',
        start: '2026-06-04T06:00:00.000Z',
        end: '2026-06-04T06:30:00.000Z',
      });
      await runDue();
      expect(await opRow(operationId)).toMatchObject({
        state: 'needs_attention',
        error_code: 'writes_not_enabled',
      });
      expect(sim.writes.length).toBe(callsBefore); // nothing reached the simulator, so nothing would reach Unite
      expect(attentionKinds).toContain('operation_conflict');
      // a finished operation no longer holds the poll back
      expect(await t.db.withTenant(A.tenantId, (tx) => hasOpenWrite(tx, s.connection, s.loc))).toBe(false);
    } finally {
      writeDeps.writesEnabled = true;
    }
  });
});

describe('review fixes of M3-18', () => {
  const base = {
    AppointmentId: 'X-1',
    ClinicId: 'C-1',
    DoctorId: 'D-1',
    PatientPIN: 'P-1',
    PatientName: 'Ada Test',
    PatientMobile: '+971500000001',
    StartTime: '2026-06-04 10:00',
    EndTime: '2026-06-04 10:30',
    StatusCode: 'AAC',
    VisitType: '',
  };
  const me = { pin: 'P-1', mobile: '+971500000001' };

  it('a CANCELLED appointment of the same slot and person is never "the one we just created"', () => {
    expect(matchesCreated(base, 'C-1', 'D-1', '2026-06-04 10:00', me)).toBe(true);
    expect(matchesCreated({ ...base, StatusCode: 'CVI' }, 'C-1', 'D-1', '2026-06-04 10:00', me)).toBe(false);
    // by the duplicate patient's mobile too
    expect(
      matchesCreated({ ...base, PatientPIN: 'P-9', StatusCode: 'CVI' }, 'C-1', 'D-1', '2026-06-04 10:00', me),
    ).toBe(false);
  });

  it('the switch turned off while an operation was already past pending: a person is told the OUTCOME may be unknown, not "conflict"', async () => {
    const { bookingId, contactId } = await crmBookingForSwitch();
    const { operationId } = await request(bookingId, `new:${bookingId}`, 'create', {
      contact_id: contactId,
      doctor_id: 'D-1',
      visit_type: 'Check-up',
      start: '2026-06-04T06:00:00.000Z',
      end: '2026-06-04T06:30:00.000Z',
    });
    const root = await t.raw('postgres');
    await root.query(`update platform.external_operation set state = 'outcome_unknown' where id = $1`, [
      operationId,
    ]);
    writeDeps.writesEnabled = false;
    try {
      await runDue();
      expect(await opRow(operationId)).toMatchObject({
        state: 'needs_attention',
        error_code: 'writes_not_enabled',
      });
      expect(attentionKinds).toEqual(['operation_unknown']);
    } finally {
      writeDeps.writesEnabled = true;
    }
  });
});
