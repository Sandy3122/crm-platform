// M4-06 criterion 3 / M1-12 follow-up: one erased and one merged Contact in a batch of affected bookings must not stop
// the others. Tested against the REAL `deadlineTasksForStricterTemplate` (src/modules/task/commands.ts).
//
// Per-booking error isolation does not exist there today (a failing booking rejects the whole call and, because a
// database error aborts the tenant transaction, every task of the batch is lost). The criterion test below is expected
// to FAIL until the function isolates each booking (for example with a savepoint per booking); it is the M1-12 follow-up
// named in TASKS-M4 M4-06 step 4 and design decision 6. Bad bookings sit in the MIDDLE of the batch (healthy, erased,
// merged, healthy), so a stop at the first failure and a stop at the last are both caught.
//
// A bad booking (erased or merged Contact) still gets its deadline task, WITHOUT the Contact (the visit still needs its
// check), and the call returns `withoutContact` with the booking id and a fixed code (M4-06 review item 7).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  deadlineTasksForStricterTemplate,
  type TaskCtx,
  taskErasureHook,
} from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const clock = new TestClock('2026-11-21T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(Buffer.alloc(32, 9));
const ALL = new Grants(
  ['contacts.view', 'retention_hold.view', 'retention.manage', 'tasks.view', 'tasks.manage'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
});
afterAll(async () => {
  await t?.dispose();
});

const ctx = (tx: TenantTx): TaskCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'system',
});
const run = <R>(tenant: Tenant, fn: (c: TaskCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const rows = <R = Record<string, unknown>>(tenant: Tenant, q: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await q.execute(tx.db)).rows as R[]);
const loc = (tenant: Tenant) => tenant.locationIds[0] as string;
const person = (tenant: Tenant, name: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));

const booking = (tenant: Tenant, contactId: string, at: Date) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc(tenant),
        service_id: svc.id,
        starts_at: at,
        ends_at: new Date(at.getTime() + 30 * MIN),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: 'booked',
        attended_at: null,
        overbook_reason: null,
        updated_at: at,
      })
      .execute();
    return b.id;
  });

describe('M4-06 criterion: one erased and one merged Contact in a batch do not stop the others (M1-12 follow-up, fails today by design)', () => {
  it('M1-12 follow-up: healthy, erased, merged, healthy bookings: both healthy ones get their deadline task, one admin alert exists, the call does not reject', async () => {
    const tenant = await makeTenant(t.db, 'Batch Isolation One');
    const startsAt = (n: number) => new Date(clock.now().getTime() + (n + 2) * DAY);
    const first = await person(tenant, 'Batch Healthy Alder');
    const gone = await person(tenant, 'Batch Erased Birch');
    const dup = await person(tenant, 'Batch Merged Cedar');
    const survivor = await person(tenant, 'Batch Survivor Dogwood');
    const last = await person(tenant, 'Batch Healthy Elm');
    // bookings are made in this order, so their ids sort healthy, erased, merged, healthy
    const bFirst = await booking(tenant, first.id, startsAt(1));
    const bGone = await booking(tenant, gone.id, startsAt(2));
    const bDup = await booking(tenant, dup.id, startsAt(3));
    const bLast = await booking(tenant, last.id, startsAt(4));
    await run(tenant, (c) =>
      eraseContact(c as ContactCtx, gone.id, { keys, grants: ALL, hooks: [taskErasureHook] }),
    );
    const m = await run(tenant, (c) =>
      proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: survivor.id }),
    );
    await run(tenant, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [] }));

    const templateId = uuidv7();
    const outcome = await run(tenant, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId,
        becameStricter: true,
        metaCategory: 'MARKETING',
        bookings: [
          { bookingId: bFirst, contactId: first.id, startsAt: startsAt(1), locationId: loc(tenant) },
          { bookingId: bGone, contactId: gone.id, startsAt: startsAt(2), locationId: loc(tenant) },
          { bookingId: bDup, contactId: dup.id, startsAt: startsAt(3), locationId: loc(tenant) },
          { bookingId: bLast, contactId: last.id, startsAt: startsAt(4), locationId: loc(tenant) },
        ],
      }),
    ).then(
      (r) => ({ resolved: true as const, r }),
      (e: unknown) => ({ resolved: false as const, message: (e as Error).message }),
    );

    // read back after commit, in a separate transaction: a rejected or aborted batch leaves nothing
    const deadlines = await rows<{ booking_id: string; contact_id: string | null }>(
      tenant,
      sql`select booking_id, contact_id from task.task where type_code = 'deadline'`,
    );
    const alerts = await rows(tenant, sql`select id from task.task where type_code = 'admin_alert'`);
    expect(alerts).toHaveLength(1);
    expect(deadlines.map((d) => d.booking_id)).toEqual(expect.arrayContaining([bFirst, bLast]));
    expect(deadlines.find((d) => d.booking_id === bFirst)?.contact_id).toBe(first.id);
    expect(deadlines.find((d) => d.booking_id === bLast)?.contact_id).toBe(last.id);
    // nothing is attached to the erased Contact
    expect(deadlines.filter((d) => d.contact_id === gone.id)).toEqual([]);
    expect(outcome.resolved).toBe(true);
    if (!outcome.resolved) return;
    // the erased and the merged bookings still get a task, without a Contact (never the erased or merged one)
    for (const b of [bGone, bDup]) {
      const mine = deadlines.filter((d) => d.booking_id === b);
      expect(mine, b).toHaveLength(1);
      expect(mine[0]?.contact_id).toBeNull();
    }
    expect(deadlines.filter((d) => d.contact_id === dup.id)).toEqual([]);
    expect(deadlines).toHaveLength(4);
    // and the call says which bookings lost their Contact and why, with codes only
    expect([...outcome.r.withoutContact].sort((x, y) => x.bookingId.localeCompare(y.bookingId))).toEqual(
      [
        { bookingId: bGone, code: 'contact_erased' },
        { bookingId: bDup, code: 'contact_merged' },
      ].sort((x, y) => x.bookingId.localeCompare(y.bookingId)),
    );
    expect(outcome.r.tasks).toHaveLength(4);
  });

  it('control: a batch of healthy Contacts returns an empty withoutContact', async () => {
    const tenant = await makeTenant(t.db, 'Batch Isolation Empty');
    const p = await person(tenant, 'Batch Empty Larch');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const bk = await booking(tenant, p.id, at);
    const out = await run(tenant, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId: uuidv7(),
        becameStricter: true,
        metaCategory: 'MARKETING',
        bookings: [{ bookingId: bk, contactId: p.id, startsAt: at, locationId: loc(tenant) }],
      }),
    );
    expect(out.withoutContact).toEqual([]);
  });

  it('control: the same batch with only healthy Contacts makes every task (the failure above is the bad Contacts, not the batch)', async () => {
    const tenant = await makeTenant(t.db, 'Batch Isolation Two');
    const a = await person(tenant, 'Batch Control Fir');
    const b = await person(tenant, 'Batch Control Gum');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const ba = await booking(tenant, a.id, at);
    const bb = await booking(tenant, b.id, at);
    await run(tenant, (c) =>
      deadlineTasksForStricterTemplate(c, {
        templateId: uuidv7(),
        becameStricter: true,
        metaCategory: 'MARKETING',
        bookings: [
          { bookingId: ba, contactId: a.id, startsAt: at, locationId: loc(tenant) },
          { bookingId: bb, contactId: b.id, startsAt: at, locationId: loc(tenant) },
        ],
      }),
    );
    const deadlines = await rows<{ booking_id: string }>(
      tenant,
      sql`select booking_id from task.task where type_code = 'deadline'`,
    );
    expect(deadlines.map((d) => d.booking_id).sort()).toEqual([ba, bb].sort());
  });

  it('isolation: tenant B is unaffected by a batch in tenant A and keeps its own tasks', async () => {
    const a = await makeTenant(t.db, 'Batch Isolation A');
    const b = await makeTenant(t.db, 'Batch Isolation B');
    const pa = await person(a, 'Batch Iso Hazel');
    const pb = await person(b, 'Batch Iso Juniper');
    const at = new Date(clock.now().getTime() + 3 * DAY);
    const ba = await booking(a, pa.id, at);
    const bb = await booking(b, pb.id, at);
    for (const [tenant, p, bk] of [
      [a, pa, ba],
      [b, pb, bb],
    ] as const)
      await run(tenant, (c) =>
        deadlineTasksForStricterTemplate(c, {
          templateId: uuidv7(),
          becameStricter: true,
          metaCategory: 'MARKETING',
          bookings: [{ bookingId: bk, contactId: p.id, startsAt: at, locationId: loc(tenant) }],
        }),
      );
    const ta = await rows<{ booking_id: string }>(
      a,
      sql`select booking_id from task.task where type_code = 'deadline'`,
    );
    const tb = await rows<{ booking_id: string }>(
      b,
      sql`select booking_id from task.task where type_code = 'deadline'`,
    );
    expect(ta.map((x) => x.booking_id)).toEqual([ba]);
    expect(tb.map((x) => x.booking_id)).toEqual([bb]);
  });
});
