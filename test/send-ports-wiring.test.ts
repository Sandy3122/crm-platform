// The production wiring of the send path (M6-06 and M6-10, independent review 2026-11-30):
//  * `registerSendPath` joins the workflow engine's `stepStillValid` to the send path (a test that only builds the send
//    path by hand cannot notice that wire missing);
//  * the staff Task for a visit that moved after its message was queued is a `deadline` Task with a due date, ONE per
//    visit and new time (a group visit is one Task), not a generic admin alert per attendee.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerSendPath, staffTaskPort } from '../src/app/send-ports.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const HOUR = 3_600_000;
const clock = new TestClock('2026-06-01T06:00:00Z');
let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(async () => t?.dispose());

describe('registerSendPath wires the workflow engine into the send path', () => {
  it('the send path asks the engine about a workflow step before it calls the provider (a run that is gone is refused)', async () => {
    const runtime = buildRuntime(clock);
    const deps = registerSendPath(runtime, {
      clock,
      logger: createLogger({ clock, destination: { write: () => true } as never }),
      metrics: new MetricsRegistry(),
    });
    expect(deps.stepStillValid, 'the wire from the send path to the engine').toBeTypeOf('function');
    const tn = await makeTenant(t.db, 'Wiring');
    const orphan = `${uuidv7()}|send|2026-06-02T08:00:00.000Z|${uuidv7()}`;
    const verdict = await t.db.withTenant(tn.tenantId, (tx) =>
      (deps.stepStillValid as NonNullable<typeof deps.stepStillValid>)(tx, { idempotencyKey: orphan }),
    );
    expect(verdict).toBe(false); // answered by the engine (fail closed), not by "no check"
    // a caller's own idempotency key is not the engine's business
    expect(
      await t.db.withTenant(tn.tenantId, (tx) =>
        (deps.stepStillValid as NonNullable<typeof deps.stepStillValid>)(tx, { idempotencyKey: 'invoice-1' }),
      ),
    ).toBe(true);
  });
});

describe('the staff Task for a visit that moved after its message was queued', () => {
  it('is ONE deadline Task per visit and new time with a due date, however many people are on the visit', async () => {
    const registry = new WorkRegistry();
    registry.register(feedSequencerKind(clock, () => registry));
    const tn = await makeTenant(t.db, 'Moved Task');
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId: tn.tenantId,
      email: `wiring-${uuidv7().slice(0, 8)}.example@example.invalid`,
    });
    const loc = tn.locationIds[0] as string;
    const startsAt = new Date(clock.now().getTime() + 5 * 24 * HOUR);
    const bookingId = await t.db.withTenant(tn.tenantId, async (tx) => {
      const service = await tx.db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
        .returning('id')
        .executeTakeFirstOrThrow();
      const res = await tx.db
        .insertInto('platform.bookable_resource')
        .values({ location_id: loc, name: 'Chair 1' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const { testEvents } = await import('./support/events.ts');
      return (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({
              tx,
              catalogue: platformPermissions(),
              actor: { kind: 'membership', id: m.membershipId },
              clock,
            }),
            events: testEvents('user'),
          },
          { locationId: loc, serviceId: service.id, startsAt, resourceIds: [res.id] },
        )
      ).id;
    });
    const port = staffTaskPort(clock, registry);
    // three attendees' attempts for the same visit
    for (let i = 0; i < 3; i++)
      await t.db.withTenant(tn.tenantId, (tx) =>
        port(tx, {
          reason: 'visit_moved',
          attemptId: uuidv7(),
          connectionId: uuidv7(),
          locationId: loc,
          bookingId,
        }),
      );
    const tasks = await t.db.withTenant(
      tn.tenantId,
      async (tx) =>
        (
          await sql<{ type_code: string; booking_id: string; due_at: Date; title: string }>`
          select type_code, booking_id, due_at, title from task.task`.execute(tx.db)
        ).rows,
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.type_code).toBe('deadline');
    expect(tasks[0]?.booking_id).toBe(bookingId);
    expect(new Date(tasks[0]?.due_at as Date).getTime()).toBe(startsAt.getTime() - 24 * HOUR);
    expect(tasks[0]?.title).toBe('visit moved: tell the patient the new time');
    // an ordinary failure keeps its own, per-attempt alert
    await t.db.withTenant(tn.tenantId, (tx) =>
      port(tx, {
        reason: 'transactional_message_failed',
        attemptId: uuidv7(),
        connectionId: uuidv7(),
        locationId: loc,
        bookingId,
      }),
    );
    const after = await t.db.withTenant(tn.tenantId, async (tx) =>
      (
        await sql<{ type_code: string }>`select type_code from task.task order by created_at`.execute(tx.db)
      ).rows.map((r) => r.type_code),
    );
    expect(after).toEqual(['deadline', 'admin_alert']);
    // M6-12: an unknown outcome asks a person to CHECK (not resend), on the visit, once per attempt
    const unknownAttempt = uuidv7();
    for (let i = 0; i < 2; i++)
      await t.db.withTenant(tn.tenantId, (tx) =>
        port(tx, {
          reason: 'transactional_outcome_unknown',
          attemptId: unknownAttempt,
          connectionId: uuidv7(),
          locationId: loc,
          bookingId,
        }),
      );
    const unknownTasks = await t.db.withTenant(
      tn.tenantId,
      async (tx) =>
        (
          await sql<{ type_code: string; booking_id: string; title: string }>`
          select type_code, booking_id, title from task.task where execution_key = ${`message_unknown:${unknownAttempt}`}`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(unknownTasks).toEqual([
      {
        type_code: 'admin_alert',
        booking_id: bookingId,
        title: 'whatsapp message may not have arrived: check with the patient',
      },
    ]);
  });
});
