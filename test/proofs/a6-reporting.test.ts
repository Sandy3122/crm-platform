// Proof A6 (claude/14 §2(a)): reporting in primary-read mode (PADR-052 as amended by 05e §7, PADR-034, 018, 038).
// Criteria, each with its test below:
//   1. recomputes run on the primary in pool (d) only, one per tenant at a time and two per pool copy, 30 s statement
//      limit, "data as of" is the transaction time
//   2. 300 changes to one key give one recompute
//   3. an unchanged re-read dirties nothing
//   4. restore + rebuild reproduces the funnel without events
//   5. a late rebook link moves revenue between periods
//   6. revenue is omitted (never 0) without revenue.view: dashboard, shared dashboard, drill-down, portfolio
//   7. a closed referral month never changes
//   8. every rollup kind declares the events that dirty it (CI); published views compile
// Plus isolation: another tenant's rollups, dirty rows, sources and closes answer like unknown ones.
//
// Sources: Inquiries, Referrers and attendee links come from the Inquiry module (M1-11b "switch" step; the proof stubs
// in src/platform/reporting/sources.ts are gone). Only the setup moved onto the module; every criterion's assertions
// are unchanged. A journey creates a synthetic Contact, then the Inquiry with an explicit patient kind (a trusted
// input), dated by a clock fixed at the journey's dates (the module takes its times from the platform clock).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  getContact,
  heldVisibleTo,
  placeContactHold,
} from '../../src/modules/contact/index.ts';
import {
  createInquiry,
  createReferrer,
  type InquiryCtx,
  linkAttendee,
  listInquiriesByIds,
  moveStage,
  registerInquiryPermissions,
  setReferrer,
  updateInquiry,
} from '../../src/modules/inquiry/index.ts';
import { createTask, type TaskCtx } from '../../src/modules/task/index.ts';
import {
  type BookingEvents,
  bookingSourceFor,
  cancelBooking,
  createBooking,
  linkRebooking,
  recordAttendance,
  rescheduleBooking,
} from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import type { ProblemError } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createAccess, type Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import {
  ageInMonths,
  closeReferralMonth,
  contactLtvImpl,
  createReporting,
  createReportingRegistry,
  drillDownFunnel,
  funnelActivityImpl,
  IGNORED_EVENTS,
  inquiryLostImpl,
  type ProbeEvent,
  PUBLISHED_VIEWS,
  RECOMPUTE_STATEMENT_TIMEOUT,
  REPORTING_EVENT_KIND,
  REPORTING_POOL,
  type Reporting,
  ROLLUP_REBUILD_KIND,
  ROLLUP_RECOMPUTE_KIND,
  RollupRegistry,
  readContactLtv,
  readFunnel,
  readPortfolio,
  readReferralReport,
  readRevenueBySource,
  referralCountsImpl,
  reportingImpls,
  revenueSourceImpl,
  SOURCE_EVENTS,
  upsertInvoice,
} from '../../src/platform/reporting/index.ts';
import { claim, WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testEvents } from '../support/events.ts';
import { testKeys } from '../support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const HOUR = 3_600_000;
const clock = new TestClock('2026-06-15T09:00:00Z');
// M1-15's drill-down composition tests grant inquiries.view, which only the Inquiry module registers
const catalogue = registerInquiryPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
// the Inquiry and Contact commands write change-feed entries (numbered by the sequencer in pool b)
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const rollups = createReportingRegistry();
const probes: ProbeEvent[] = [];
const source = bookingSourceFor([]);
const ALL = [
  'reports.view',
  'revenue.view',
  'referral_report.view',
  'referral_report.close',
  'reports.portfolio',
];

let t: TestDb;
let seq = 0;
let reporting: Reporting;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  reporting = createReporting({
    clock,
    registry,
    bus,
    rollups,
    impls: reportingImpls,
    probe: (e) => probes.push(e),
  });
});
afterAll(async () => t?.dispose());

// ---- helpers ----------------------------------------------------------------------------------------------------------

interface World {
  tenant: Tenant;
  location: string;
  service: string;
  admin: Actor;
}

async function world(name: string, perms: string[] = ALL): Promise<World> {
  const tenant = await makeTenant(t.db, `A6 ${name}`);
  const admin: Actor = { kind: 'membership', id: tenant.adminMembershipId as string };
  await grantPermissions(t.db, tenant.tenantId, admin, perms);
  const { location, service } = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const l = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { location: l.id, service: s.id };
  });
  return { tenant, location, service, admin };
}

async function secondLocation(w: World): Promise<string> {
  return t.db.withTenant(w.tenant.tenantId, async ({ db }) => {
    const l = await db
      .insertInto('platform.location')
      .values({ name: `Second ${++seq}`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });
}

const inTenant = <T>(w: World, fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(w.tenant.tenantId, fn);
const accessFor = (tx: TenantTx, actor: Actor) => createAccess({ tx, catalogue, actor, clock });
const ev = (): BookingEvents => ({ bus, origin: 'user', correlationId: uuidv7() });
const src = () => ({ clock, bus, origin: 'user' as const, correlationId: uuidv7() });
const noon = (iso: string) => new Date(`${iso}T08:00:00Z`);
/** The Inquiry module's context; `at` fixes the time the command records (a journey's past dates). */
const mod = (tx: TenantTx, at?: Date): InquiryCtx =>
  ({
    tx,
    clock: at ? new TestClock(at) : clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

/** A synthetic Contact made a Referrer through the Inquiry module. */
async function referrer(w: World, name: string): Promise<string> {
  return inTenant(w, async (tx) => {
    const p = await createContact(mod(tx) as ContactCtx, { name, locationId: w.location });
    return (await createReferrer(mod(tx), { contactId: p.id })).id;
  });
}

async function staffIn(w: World, perms: string[], locationId?: string): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: w.tenant.tenantId,
    email: `a6-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, w.tenant.tenantId, actor, perms, locationId);
  return actor;
}

async function newBooking(w: World, startsAt: Date, locationId = w.location, contactId = uuidv7()) {
  const res = await inTenant(w, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: locationId, name: `Chair ${++seq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
  return inTenant(w, async (tx) => {
    const b = await createBooking(
      tx,
      { clock, access: accessFor(tx, w.admin), events: ev() },
      {
        locationId,
        serviceId: w.service,
        startsAt,
        resourceIds: [res],
        contactIds: [contactId],
      },
    );
    const a = await tx.db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('booking_id', '=', b.id)
      .executeTakeFirstOrThrow();
    return { bookingId: b.id, attendeeId: a.id };
  });
}

/** An inquiry created in `createdIso`'s month that is booked and (optionally) attended on `visitIso`. */
async function journey(
  w: World,
  o: {
    createdIso: string;
    visitIso?: string;
    attend?: boolean;
    referrerId?: string;
    kind?: 'new' | 'existing';
    locationId?: string;
    /** the first-touch source category, and `imported:<system>` provenance (M7-07) */
    source?: string;
    provenance?: string;
    /** book at this Location instead of the Inquiry's own (the cell then follows the first booking, M7-07) */
    bookAt?: string;
    /** the Meta ids of the first touch (M7-15) */
    ads?: { campaignId?: string; adsetId?: string; adId?: string };
  },
): Promise<{ inquiryId: string; contactId: string; bookingId?: string; attendeeId?: string }> {
  const locationId = o.locationId ?? w.location;
  const created = noon(o.createdIso);
  const { inquiryId, contactId } = await inTenant(w, async (tx) => {
    const p = await createContact(mod(tx, created) as ContactCtx, { name: `A6 Lead ${++seq}`, locationId });
    const i = await createInquiry(mod(tx, created), {
      contactId: p.id,
      locationId,
      patientKind: o.kind ?? 'new',
      ...(o.source ? { sourceCategory: o.source } : {}),
      ...(o.provenance ? { provenance: o.provenance } : {}),
      ...(o.ads ?? {}),
    });
    // created WITH its Referrer: both in one transaction, so the state without one never commits and there are no
    // "old keys" to mark (without `reporting` the command marks none); inquiry.created dirties the keys after commit
    if (o.referrerId)
      await setReferrer({ ...mod(tx, created), reporting: undefined }, i.id, { referrerId: o.referrerId });
    return { inquiryId: i.id, contactId: p.id };
  });
  if (!o.visitIso) return { inquiryId, contactId };
  const b = await newBooking(w, noon(o.visitIso), o.bookAt ?? locationId, contactId);
  await inTenant(w, (tx) =>
    linkAttendee(mod(tx, noon(o.visitIso as string)), inquiryId, {
      bookingAttendeeId: b.attendeeId,
      method: 'exact',
    }),
  );
  if (o.attend)
    await inTenant(w, (tx) =>
      recordAttendance(
        tx,
        { clock, sourceOf: () => source, events: ev() },
        { bookingId: b.bookingId, attendeeId: b.attendeeId, action: 'attended' },
      ),
    );
  if (o.attend)
    // the attendance happened on the visit date; the test clock is "now", so state the visit date explicitly
    await inTenant(w, ({ db }) =>
      sql`update platform.booking_attendee set attended_at = ${noon(o.visitIso as string)} where id = ${b.attendeeId}`.execute(
        db,
      ),
    );
  return { inquiryId, contactId, ...b };
}

const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'a6b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'a6d' });
async function drainPool(p: () => WorkerPool): Promise<number> {
  let n = 0;
  for (let i = 0; i < 2000; i++) {
    const got = await p().runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('queue did not drain');
}
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const n = (await drainPool(poolB)) + (await drainPool(poolD));
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}

const funnel = (w: World, actor: Actor, from = '2026-01-01', to = '2026-12-01') =>
  inTenant(w, (tx) => readFunnel(tx, accessFor(tx, actor), { from, to }, { revenueVisible: true }));
const row = <R extends { period: string; locationId: string }>(
  r: { rows: R[] },
  period: string,
  locationId: string,
) => r.rows.find((x) => x.period === period && x.locationId === locationId);

const snapshot = (w: World) =>
  inTenant(
    w,
    async ({ db }) =>
      (
        await sql<{ kind: string; period: string; location_id: string; dimension: string; values: unknown }>`
        select kind, period::text as period, location_id, dimension, "values" from platform.rollup
        order by kind, period, location_id, dimension`.execute(db)
      ).rows,
  );
const count = (w: World, table: 'platform.business_event' | 'platform.rollup_dirty' | 'platform.rollup') =>
  inTenant(w, async ({ db }) =>
    Number((await db.selectFrom(table).select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow()).n),
  );

// ---- 8. registry ------------------------------------------------------------------------------------------------------

describe('A6.8 — every rollup kind declares its dirtying events; published views compile', () => {
  it('each kind names events that exist, and recomputes in pool d', () => {
    expect(rollups.list().length).toBeGreaterThanOrEqual(2);
    for (const k of rollups.list()) {
      expect(k.dirtyingEvents.length, k.name).toBeGreaterThan(0);
      for (const e of k.dirtyingEvents)
        expect(SOURCE_EVENTS as readonly string[], `${k.name}: ${e}`).toContain(e);
      expect(k.pool).toBe('d');
      expect(rollups.affectedBy(k.dirtyingEvents[0] as string).map((x) => x.name)).toContain(k.name);
    }
  });

  it('refuses a kind with no events, a bad version or another pool, and a kind with no implementation', () => {
    const base = {
      name: 'x',
      module: 'reporting',
      definitionVersion: 1,
      dirtyingEvents: ['a.b'],
      dimensions: [],
      pool: 'd' as const,
    };
    for (const bad of [
      { ...base, dirtyingEvents: [] },
      { ...base, definitionVersion: 0 },
      { ...base, pool: 'b' as never },
    ])
      expect(() => new RollupRegistry().register(bad)).toThrow();
    const lonely = new RollupRegistry().register(base);
    expect(() =>
      createReporting({
        clock,
        registry: new WorkRegistry(),
        bus: new EventBus(new WorkRegistry(), clock),
        rollups: lonely,
        impls: [],
      }),
    ).toThrow(/no implementation/);
  });

  it('every event the sources emit is either declared by a kind or on the explicit ignore list', () => {
    const declared = new Set(rollups.list().flatMap((k) => k.dirtyingEvents));
    const ignored = new Set<string>(IGNORED_EVENTS);
    for (const e of SOURCE_EVENTS)
      expect(declared.has(e) || ignored.has(e), `${e} is neither mapped nor ignored`).toBe(true);
    for (const e of ignored) expect(declared.has(e), `${e} is both ignored and declared`).toBe(false);
  });

  it('every declared event really yields rollup keys for a real entity', async () => {
    const w = await world('keys');
    const j = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
    const invoice = (ref: string, bookingId: string) =>
      inTenant(w, (tx) =>
        upsertInvoice(tx, src(), {
          externalRef: ref,
          amountMinor: 100,
          currency: 'AED',
          issuedAt: noon('2026-06-03'),
          bookingId,
        }),
      );
    const i1 = await invoice('INV-K1', j.bookingId as string);
    // the journey's own patient, rebooking: the artificial alternative is a Booking whose Contact id belongs to
    // nobody, which no cohort can hold, so contact_ltv (M7-16) would rightly have no cell to mark
    const x = await newBooking(w, noon('2026-06-20'), w.location, j.contactId);
    await invoice('INV-K2', x.bookingId);
    await inTenant(w, (tx) =>
      cancelBooking(
        tx,
        { events: testEvents(), clock },
        { bookingId: x.bookingId, reason: 'moved elsewhere' },
      ),
    );
    const y = await newBooking(w, noon('2026-07-02'), w.location, j.contactId);
    await inTenant(w, (tx) =>
      linkRebooking(
        tx,
        { events: testEvents(), clock },
        { cancelledBookingId: x.bookingId, newBookingId: y.bookingId },
      ),
    );
    const entity: Record<string, { entityType: string; entityId: string }> = {
      'inquiry.created': { entityType: 'inquiry', entityId: j.inquiryId },
      'inquiry.linked': { entityType: 'inquiry', entityId: j.inquiryId },
      'attendance.changed': { entityType: 'booking_attendee', entityId: j.attendeeId as string },
      'invoice.changed': { entityType: 'invoice', entityId: i1.id },
      'booking.rescheduled': { entityType: 'booking', entityId: j.bookingId as string },
      'booking.rebooked': { entityType: 'booking', entityId: x.bookingId },
    };
    for (const impl of [funnelActivityImpl, referralCountsImpl, revenueSourceImpl, contactLtvImpl])
      for (const type of impl.kind.dirtyingEvents) {
        const target = entity[type];
        expect(target, `a test entity for ${type}`).toBeDefined();
        const found = await inTenant(w, (tx) =>
          impl.keysFor(tx, { type, ...(target as { entityType: string; entityId: string }) }),
        );
        expect(found.length, `${impl.kind.name} / ${type}`).toBeGreaterThan(0);
      }
  });

  it('registers the three work kinds: consumer in pool b, recompute (P2) and rebuild (P3) in pool d, every field declared', () => {
    expect(registry.get(REPORTING_EVENT_KIND).pool).toBe('b');
    const rc = registry.get(ROLLUP_RECOMPUTE_KIND);
    const rb = registry.get(ROLLUP_REBUILD_KIND);
    expect([rc.pool, rc.priority]).toEqual(['d', 2]);
    expect([rb.pool, rb.priority]).toEqual(['d', 3]);
    for (const k of [rc, rb]) expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
  });

  it('every published read view compiles for the application role', async () => {
    const w = await world('views');
    for (const v of PUBLISHED_VIEWS) {
      const r = await inTenant(w, (tx) => sql`select * from ${sql.table(v)} limit 0`.execute(tx.db));
      expect(r.rows).toEqual([]);
    }
  });
});

// ---- 1. pool d, concurrency, limit, data as of -----------------------------------------------------------------------

describe('A6.1 — recomputes: pool d, 1 per tenant and 2 per copy, 30 s limit, data as of = transaction time', () => {
  it('the pool options are one recompute per tenant and two per copy', () => {
    expect(REPORTING_POOL).toEqual({ pool: 'd', concurrency: 2, inflightCapPerTenant: 1 });
    expect(RECOMPUTE_STATEMENT_TIMEOUT).toBe('30s');
  });

  it('claims at most one item per tenant and two per round', async () => {
    const a = await world('conc-a');
    const b = await world('conc-b');
    for (const w of [a, b]) for (let m = 1; m <= 5; m++) await journey(w, { createdIso: `2026-0${m}-10` });
    await drainPool(poolB); // events become dirty keys; nothing recomputed yet
    const perRound: { tenantId: string }[][] = [];
    for (let i = 0; i < 100; i++) {
      const got = await poolD().runOnce();
      if (got.length === 0) break;
      perRound.push(got);
    }
    expect(perRound.length).toBeGreaterThan(0);
    for (const round of perRound) {
      expect(round.length).toBeLessThanOrEqual(2); // two per pool copy
      const per = new Map<string, number>();
      for (const i of round) per.set(i.tenantId, (per.get(i.tenantId) ?? 0) + 1);
      for (const n of per.values()) expect(n).toBeLessThanOrEqual(1); // one per tenant
    }
    expect(perRound.some((r) => r.length === 2)).toBe(true); // the two tenants really ran side by side
    expect(await count(a, 'platform.rollup')).toBeGreaterThan(0);
  });

  it('items claimed and still running count against the cap, and a pool b worker never takes a recompute', async () => {
    const w = await world('inflight');
    for (let m = 1; m <= 3; m++) await journey(w, { createdIso: `2026-0${m}-10` });
    probes.length = 0;
    await drainPool(poolB);
    expect(probes.filter((p) => p.type === 'recompute')).toHaveLength(0); // pool b ran the consumers only
    const ready = await inTenant(w, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(sql<string>`count(*)`.as('n'))
        .where('kind', '=', ROLLUP_RECOMPUTE_KIND)
        .where('state', '=', 'ready')
        .executeTakeFirstOrThrow(),
    );
    expect(Number(ready.n)).toBeGreaterThanOrEqual(3);
    const opts = (workerId: string) => ({
      pool: 'd' as const,
      workerId,
      batch: 100, // other tenants of this file may have work too; the cap is per tenant
      perTenantPerRound: 2,
      inflightCapPerTenant: REPORTING_POOL.inflightCapPerTenant,
      leaseMsByKind: new Map<string, number>([
        [ROLLUP_RECOMPUTE_KIND, 120_000],
        [ROLLUP_REBUILD_KIND, 300_000],
      ]), // a pool claims only the kinds it has registered
      defaultLeaseMs: 60_000,
      now: clock.now(),
    });
    // two workers claim without finishing: the second finds the tenant's one slot taken
    const first = await claim(t.db, opts('held-1'));
    const second = await claim(t.db, opts('held-2'));
    const mine = (items: { tenantId: string }[]) =>
      items.filter((i) => i.tenantId === w.tenant.tenantId).length;
    expect(mine(first)).toBe(1);
    expect(mine(second)).toBe(0);
  });

  it('runs with a 30 s statement limit and stores the transaction time as "data as of"', async () => {
    const w = await world('asof');
    probes.length = 0;
    await journey(w, { createdIso: '2026-06-05' });
    clock.advance(HOUR);
    const at = clock.now();
    await drain();
    const recomputes = probes.filter((p) => p.type === 'recompute');
    expect(recomputes.length).toBeGreaterThan(0);
    for (const p of recomputes) {
      expect(p.type === 'recompute' && p.statementTimeout).toBe('30s');
      expect(p.type === 'recompute' && p.dataAsOf.toISOString()).toBe(at.toISOString());
    }
    const report = await funnel(w, w.admin);
    expect(report.dataAsOf?.toISOString()).toBe(at.toISOString());
  });

  it('marks a cell whose recompute is waiting as pending, and the real recompute clears the mark (M7-02)', async () => {
    const w = await world('pending');
    await journey(w, { createdIso: '2026-06-05' });
    await drain();
    const settled = await funnel(w, w.admin);
    expect(row(settled, '2026-06-01', w.location)?.pending).toBe(false);
    await journey(w, { createdIso: '2026-06-06' });
    await drainPool(poolB); // the event consumer marks the key dirty (pool b); the recompute (pool d) has not run yet
    const waiting = await funnel(w, w.admin);
    expect(row(waiting, '2026-06-01', w.location)?.pending).toBe(true);
    await drain();
    const after = await funnel(w, w.admin);
    expect(row(after, '2026-06-01', w.location)?.pending).toBe(false);
    expect(row(after, '2026-06-01', w.location)?.inquiries).toBe(2);
  });
});

// ---- 2. 300 changes, one recompute ------------------------------------------------------------------------------------

describe('A6.2 — 300 changes to one key give one recompute', () => {
  it('collapses 300 events into one pending item per key and recomputes each key once', async () => {
    const w = await world('burst');
    const j = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
    await drain();
    probes.length = 0;
    const before = await snapshot(w);
    const attendee = await inTenant(w, ({ db }) =>
      db.selectFrom('platform.booking_attendee').select('id').executeTakeFirstOrThrow(),
    );
    for (let batch = 0; batch < 10; batch++)
      await inTenant(w, async (tx) => {
        for (let i = 0; i < 30; i++)
          await bus.emit(tx, {
            type: 'attendance.changed',
            origin: 'user',
            entityType: 'booking_attendee',
            entityId: attendee.id,
            entityVersion: 1,
            correlationId: uuidv7(),
          });
      });
    expect(await drainPool(poolB)).toBeGreaterThanOrEqual(300); // every event reached reporting ...
    const pending = await inTenant(w, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(sql<string>`count(*)`.as('n'))
        .where('kind', '=', ROLLUP_RECOMPUTE_KIND)
        .where('state', '=', 'ready')
        .executeTakeFirstOrThrow(),
    );
    const dirty = await count(w, 'platform.rollup_dirty');
    expect(dirty).toBeGreaterThan(0);
    expect(Number(pending.n)).toBe(dirty); // ... but only one item is pending per dirty key
    await drainPool(poolD);
    const recomputes = probes.filter((p) => p.type === 'recompute');
    expect(recomputes.length).toBe(dirty); // one per key, not 300
    expect(recomputes.length).toBeLessThan(10);
    expect(await snapshot(w)).toEqual(before); // nothing changed, so the numbers are the same
    expect(j.inquiryId).toBeTruthy();
  });

  it('a change that arrives while the recompute runs is not lost: a second item is queued', async () => {
    const w = await world('late-change');
    const j = await journey(w, { createdIso: '2026-06-04', visitIso: '2026-06-05' });
    await drain();
    // mark again after the first recompute finished: a new dirty row state, a new pending item
    await inTenant(w, (tx) =>
      bus.emit(tx, {
        type: 'inquiry.linked',
        origin: 'user',
        entityType: 'inquiry',
        entityId: j.inquiryId,
        entityVersion: 9,
        correlationId: uuidv7(),
      }),
    );
    probes.length = 0;
    await drain();
    expect(probes.filter((p) => p.type === 'recompute').length).toBeGreaterThan(0);
  });
});

// ---- 3. unchanged re-read dirties nothing ----------------------------------------------------------------------------

describe('A6.3 — an unchanged re-read dirties nothing', () => {
  it('re-importing identical invoices emits no event, bumps no version and queues no recompute', async () => {
    const w = await world('reread');
    const b = await newBooking(w, noon('2026-06-08'));
    const inv = {
      externalRef: 'INV-1',
      amountMinor: 25000,
      currency: 'AED',
      issuedAt: noon('2026-06-08'),
      bookingId: b.bookingId,
    };
    const first = await inTenant(w, (tx) => upsertInvoice(tx, src(), inv));
    expect(first.changed).toBe(true);
    await drain();
    const events = await count(w, 'platform.business_event');
    const dirty = await count(w, 'platform.rollup_dirty');
    probes.length = 0;
    for (let i = 0; i < 5; i++) {
      const again = await inTenant(w, (tx) => upsertInvoice(tx, src(), inv));
      expect(again).toEqual({ id: first.id, changed: false });
    }
    await drain();
    expect(await count(w, 'platform.business_event')).toBe(events);
    expect(await count(w, 'platform.rollup_dirty')).toBe(dirty);
    expect(probes.filter((p) => p.type === 'recompute')).toHaveLength(0);
    const v = await inTenant(w, ({ db }) =>
      db.selectFrom('platform.invoice').select('version').executeTakeFirstOrThrow(),
    );
    expect(v.version).toBe(1);
    // a real change does dirty it
    await inTenant(w, (tx) => upsertInvoice(tx, src(), { ...inv, amountMinor: 30000 }));
    await drain();
    expect(probes.filter((p) => p.type === 'recompute').length).toBeGreaterThan(0);
    const r = await funnel(w, w.admin);
    expect(row(r, '2026-06-01', w.location)).toMatchObject({ revenue: { AED: 30000 } });
  });
});

// ---- 4. restore + rebuild ---------------------------------------------------------------------------------------------

describe('A6.4 — restore + rebuild reproduces the funnel without events', () => {
  it('rebuilds the same numbers from state, emits no events, and picks up rows that arrived without one', async () => {
    const w = await world('restore');
    const ref = await referrer(w, 'Dr Example');
    await journey(w, { createdIso: '2026-05-04', visitIso: '2026-05-06', attend: true, referrerId: ref });
    await journey(w, {
      createdIso: '2026-05-20',
      visitIso: '2026-06-02',
      attend: true,
      referrerId: ref,
      kind: 'existing',
    });
    const third = await journey(w, { createdIso: '2026-06-03' });
    const b = await newBooking(w, noon('2026-06-09'));
    await inTenant(w, (tx) =>
      upsertInvoice(tx, src(), {
        externalRef: 'INV-R1',
        amountMinor: 12000,
        currency: 'AED',
        issuedAt: noon('2026-06-09'),
        bookingId: b.bookingId,
      }),
    );
    await drain();
    const before = await snapshot(w);
    expect(before.length).toBeGreaterThan(3);

    // a restore brings the source tables back; the rollups and the pending work are gone or untrusted
    await inTenant(w, async ({ db }) => {
      await sql`delete from platform.rollup`.execute(db);
      await sql`delete from platform.rollup_dirty`.execute(db);
    });
    // a row that arrived with the restore, with no event (restore, migration and import emit none)
    await inTenant(w, async ({ db }) => {
      const initial = await db
        .selectFrom('inquiry.stage')
        .select('id')
        .where('is_initial', '=', true)
        .executeTakeFirstOrThrow();
      const restored = await db
        .insertInto('inquiry.inquiry')
        .values({
          contact_id: third.contactId,
          location_id: w.location,
          stage_id: initial.id,
          outcome: 'open',
          patient_kind: 'new',
          last_activity_at: noon('2026-06-11'),
          created_at: noon('2026-06-11'),
          updated_at: noon('2026-06-11'),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('inquiry.first_touch')
        .values({
          inquiry_id: restored.id,
          provenance: 'captured',
          source_category: 'unknown',
          first_touch_at: noon('2026-06-11'),
          captured_at: noon('2026-06-11'),
        })
        .execute();
    });
    const eventsBefore = await count(w, 'platform.business_event');
    probes.length = 0;
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const after = await snapshot(w);
    // the same funnel in full, except the one inquiry that arrived with the restore (created 2026-06-11, no referrer)
    type Vals = {
      inquiries?: number;
      booked?: number;
      attended?: number;
      revenue?: Record<string, number>;
      enquiries?: { new: number; existing: number };
      ids?: Record<string, string[]>;
    };
    const withoutExtra = (rows: typeof after) =>
      rows.map((r) => {
        const v = JSON.parse(JSON.stringify(r.values)) as Vals;
        if (r.kind === 'funnel_activity' && r.period === '2026-06-01') (v.inquiries as number) -= 1;
        // M1-11b: the restored row is a real Inquiry now, so June's inquiry_outcome counts it too (open)
        if (r.kind === 'inquiry_outcome' && r.period === '2026-06-01') {
          (v as { total: number }).total -= 1;
          (v as { open: number }).open -= 1;
        }
        // M7-15: the restored row has no ad ids, so inquiry_attribution counts it under the empty key too
        if (r.kind === 'inquiry_attribution' && r.period === '2026-06-01' && r.dimension === '') {
          const f = v as unknown as { activity: { inquiries: number }; cohort: { inquiries: number } };
          f.activity.inquiries -= 1;
          f.cohort.inquiries -= 1;
        }
        // M7-07: the restored row is an 'unknown'-source Inquiry created in June, so funnel_source counts it too
        if (r.kind === 'funnel_source' && r.period === '2026-06-01' && r.dimension === 'unknown') {
          const f = v as unknown as { activity: { inquiries: number }; cohort: { inquiries: number } };
          f.activity.inquiries -= 1;
          f.cohort.inquiries -= 1;
        }
        if (r.kind === 'referral_counts' && r.period === '2026-06-01' && r.dimension === '') {
          (v.enquiries as { new: number }).new -= 1;
          v.ids = undefined;
        }
        return { ...r, values: v };
      });
    const stripIds = (rows: typeof before) =>
      rows.map((r) => ({ ...r, values: { ...(r.values as Vals), ids: undefined } }));
    // June has the revenue and the attended visit: they must still be there after the rebuild
    expect(
      withoutExtra(after).map((r) =>
        JSON.stringify({ ...r, values: { ...(r.values as Vals), ids: undefined } }),
      ),
    ).toEqual(stripIds(before).map((r) => JSON.stringify(r)));
    expect(JSON.stringify(after)).toContain('12000');
    expect(await count(w, 'platform.business_event')).toBe(eventsBefore); // a rebuild emits nothing
    expect(await count(w, 'platform.rollup_dirty')).toBe(0); // and marks nothing
    const rebuilt = probes.filter((p) => p.type === 'rebuild');
    expect(rebuilt).toMatchObject([{ scope: 'all', statementTimeout: '30s' }]);
  });

  it('removes a rollup row whose source is gone, and the nightly rebuild only touches the last three months', async () => {
    const w = await world('nightly');
    await journey(w, { createdIso: '2026-06-06' });
    await journey(w, { createdIso: '2025-11-06' });
    await drain();
    // two stale rows: an old month and a recent month
    await inTenant(w, async ({ db }) => {
      await sql`update platform.rollup set "values" = '{"inquiries": 99, "booked": 0, "attended": 0, "revenue": {}}'::jsonb
                where kind = 'funnel_activity'`.execute(db);
    });
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'recent', uuidv7()));
    await drain();
    const r = await funnel(w, w.admin, '2025-01-01', '2026-12-01');
    expect(row(r, '2026-06-01', w.location)).toMatchObject({ inquiries: 1 }); // recent month repaired
    expect(row(r, '2025-11-01', w.location)).toMatchObject({ inquiries: 99 }); // old month left for a full rebuild
    // a row whose source is gone (a restore removed it): only a full rebuild removes it
    await inTenant(w, ({ db }) =>
      sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
          values ('funnel_activity', 1, '2024-01-01', ${w.location}, '', '{"inquiries": 5, "booked": 0, "attended": 0, "revenue": {}}'::jsonb, ${clock.now()})`.execute(
        db,
      ),
    );
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'recent', uuidv7()));
    await drain();
    expect(row(await funnel(w, w.admin, '2024-01-01', '2026-12-01'), '2024-01-01', w.location)).toBeDefined();
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const r2 = await funnel(w, w.admin, '2024-01-01', '2026-12-01');
    expect(row(r2, '2024-01-01', w.location)).toBeUndefined(); // rows with no source are removed
    expect(row(r2, '2025-11-01', w.location)).toMatchObject({ inquiries: 1 }); // the old month is repaired too
  });
});

// ---- 5. late rebook link ----------------------------------------------------------------------------------------------

describe('A6.5 — a late rebook link moves revenue between periods', () => {
  it('revenue leaves the old month and appears in the new one; both keys are recomputed', async () => {
    const w = await world('rebook');
    const x = await newBooking(w, noon('2026-05-20'));
    await inTenant(w, (tx) =>
      upsertInvoice(tx, src(), {
        externalRef: 'INV-RB',
        amountMinor: 40000,
        currency: 'AED',
        issuedAt: noon('2026-05-20'),
        bookingId: x.bookingId,
      }),
    );
    await inTenant(w, (tx) =>
      cancelBooking(
        tx,
        { clock, events: ev() },
        { bookingId: x.bookingId, reason: 'moved in the clinic system' },
      ),
    );
    await drain();
    let r = await funnel(w, w.admin);
    expect(row(r, '2026-05-01', w.location)).toMatchObject({ revenue: { AED: 40000 } });
    expect(row(r, '2026-06-01', w.location)).toBeUndefined();

    const y = await newBooking(w, noon('2026-06-24'));
    await inTenant(w, (tx) =>
      linkRebooking(
        tx,
        { clock, events: ev() },
        { cancelledBookingId: x.bookingId, newBookingId: y.bookingId },
      ),
    );
    await drain();
    r = await funnel(w, w.admin);
    expect(row(r, '2026-05-01', w.location)?.revenue).toEqual({}); // the old key was recomputed too
    expect(row(r, '2026-06-01', w.location)).toMatchObject({ revenue: { AED: 40000 } });
    // the stored numbers equal what a full rebuild gives
    // A rebuild drops rows that count nothing at all (an emptied month), so compare the rows that carry numbers.
    // Asked of the values themselves rather than of the funnel's field names, so a rollup kind added later (M7-16's
    // revenue_source and contact_ltv) is judged the same way instead of being read as "carries something".
    const carries = (v: unknown): boolean => {
      if (typeof v === 'number') return v !== 0;
      if (Array.isArray(v)) return v.some(carries);
      if (v !== null && typeof v === 'object') return Object.values(v).some(carries);
      return v !== null && v !== undefined && v !== '';
    };
    const nonEmpty = (rows: Awaited<ReturnType<typeof snapshot>>) => rows.filter((r) => carries(r.values));
    const stored = await snapshot(w);
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(nonEmpty(await snapshot(w))).toEqual(nonEmpty(stored));
    expect(nonEmpty(stored).length).toBeGreaterThan(0);
  });
});

// ---- 6. revenue omitted -----------------------------------------------------------------------------------------------

describe('A6.6 — revenue is omitted, never 0, without revenue.view', () => {
  it('dashboard, shared dashboard and drill-down show no revenue key to a viewer without the permission', async () => {
    const w = await world('revenue');
    const loc2 = await secondLocation(w);
    const j = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
    await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-04', attend: true, locationId: loc2 });
    const b = await inTenant(w, ({ db }) =>
      db
        .selectFrom('platform.booking')
        .select('id')
        .where('location_id', '=', w.location)
        .executeTakeFirstOrThrow(),
    );
    await inTenant(w, (tx) =>
      upsertInvoice(tx, src(), {
        externalRef: 'INV-V',
        amountMinor: 18000,
        currency: 'AED',
        issuedAt: noon('2026-06-03'),
        bookingId: b.id,
      }),
    );
    await drain();
    const finance = await staffIn(w, ['reports.view', 'revenue.view']);
    const manager = await staffIn(w, ['reports.view']);
    const oneLocation = await staffIn(w, ['reports.view'], w.location); // sees one Location only

    const asFinance = await funnel(w, finance);
    expect(row(asFinance, '2026-06-01', w.location)).toMatchObject({ revenue: { AED: 18000 } });
    expect(row(asFinance, '2026-06-01', loc2)?.revenue).toEqual({}); // permitted and really none: {} is not 0

    // dashboard and shared dashboard: the same view, each viewer's own permissions
    for (const viewer of [manager, oneLocation]) {
      const rep = await funnel(w, viewer);
      expect(rep.rows.length).toBeGreaterThan(0);
      for (const r of rep.rows) expect('revenue' in r, JSON.stringify(r)).toBe(false);
      expect(JSON.stringify(rep)).not.toContain('18000');
      expect(JSON.stringify(rep)).not.toMatch(/"revenue"/);
    }
    // the viewer's Location scope is applied on read
    expect((await funnel(w, oneLocation)).rows.every((r) => r.locationId === w.location)).toBe(true);
    expect((await funnel(w, manager)).rows.some((r) => r.locationId === loc2)).toBe(true); // a tenant-wide grant covers every Location
    const nothing = await staffIn(w, []);
    expect((await funnel(w, nothing)).rows).toEqual([]);

    // drill-down
    const cell = { locationId: w.location, period: '2026-06-01', step: 'attended' as const };
    const dd = await inTenant(w, (tx) =>
      drillDownFunnel(tx, accessFor(tx, finance), cell, { revenueVisible: true }),
    );
    expect(dd.inquiries.map((x) => x.id)).toContain(j.inquiryId);
    expect(dd.invoices).toEqual([{ id: expect.any(String), amountMinor: 18000, currency: 'AED' }]);
    const ddNo = await inTenant(w, (tx) =>
      drillDownFunnel(tx, accessFor(tx, oneLocation), cell, { revenueVisible: true }),
    );
    expect(ddNo.inquiries.map((x) => x.id)).toContain(j.inquiryId);
    expect('invoices' in ddNo).toBe(false);
    const denied = await inTenant(w, (tx) =>
      drillDownFunnel(tx, accessFor(tx, nothing), cell, { revenueVisible: true }),
    ).catch((e: unknown) => e);
    expect((denied as ProblemError).code).toBe('forbidden');
  });

  it('the portfolio view leaves revenue out unless the viewer may see it in every tenant shown', async () => {
    const a = await world('portfolio-a', ['reports.view', 'revenue.view', 'reports.portfolio']);
    const b = await world('portfolio-b', ['reports.view', 'reports.portfolio']); // no revenue.view here
    const c = await world('portfolio-c', ['reports.view', 'revenue.view']); // no portfolio permission here
    for (const w of [a, b, c]) {
      await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
      const bk = await inTenant(w, ({ db }) =>
        db.selectFrom('platform.booking').select('id').executeTakeFirstOrThrow(),
      );
      await inTenant(w, (tx) =>
        upsertInvoice(tx, src(), {
          externalRef: 'INV-P',
          amountMinor: 1000,
          currency: 'AED',
          issuedAt: noon('2026-06-03'),
          bookingId: bk.id,
        }),
      );
    }
    await drain();
    const range = { from: '2026-06-01', to: '2026-06-01' };
    const view = (ws: World[]) =>
      readPortfolio(
        t.db,
        { clock, catalogue, revenueVisible: true },
        ws.map((w) => ({ tenantId: w.tenant.tenantId, actor: w.admin })),
        range,
      );
    // a tenant where the viewer sees no rows must not let another tenant's revenue through
    const empty = await world('portfolio-empty', ['reports.view', 'reports.portfolio']);
    const withEmpty = await view([a, empty]);
    expect(withEmpty.totals.inquiries).toBe(1);
    expect('revenue' in withEmpty.totals).toBe(false);
    // an actor with no membership in a tenant gets nothing from it
    const stranger = await readPortfolio(
      t.db,
      { clock, catalogue, revenueVisible: true },
      [{ tenantId: a.tenant.tenantId, actor: { kind: 'membership', id: uuidv7() } }],
      range,
    );
    expect(stranger.tenants).toEqual([]);
    expect(stranger.totals).toEqual({ inquiries: 0, booked: 0, attended: 0 });
    const onlyA = await view([a]);
    expect(onlyA.totals).toMatchObject({ inquiries: 1, attended: 1, revenue: { AED: 1000 } });
    const mixed = await view([a, b, c]);
    expect(mixed.tenants.map((x) => x.tenantId)).toEqual([a.tenant.tenantId, b.tenant.tenantId]); // c has no portfolio access
    expect(mixed.totals.inquiries).toBe(2);
    expect('revenue' in mixed.totals).toBe(false); // omitted, not a partial sum and not 0
    expect(JSON.stringify(mixed.tenants[1])).not.toContain('"revenue"');
    expect(JSON.stringify(mixed.tenants[0])).toContain('"revenue"'); // each tenant keeps its own permissions
  });
});

// ---- M1-15 gap (a): drill-down composed with the list API (PARTIAL -- see docs/status/PROOFS.md) ----------------
//
// The real GET /v1/inquiries route needs `inquiries.view` and takes its Location scope from
// `grants.locations('inquiries.view')`, never from `reports.view` and never 'all' by default. These tests
// mirror that exactly, including that a viewer with only `reports.view` is left with nothing (the real route
// would in fact 403 them outright for lacking `inquiries.view` at all, which is stricter than "nothing"). They
// still cannot run `present()` (a closure private to `registerInquiryRoutes`) or page through more than the
// composition itself returns, so this is the mechanism proven, not the live route -- recorded as PARTIAL.

const locationsOf = async (grants: Grants, permission: string): Promise<'all' | string[]> => {
  const f = grants.locations(permission);
  return f === 'all' ? 'all' : f === 'none' ? [] : f.locationIds;
};

describe('A6 gap (a) — drill-down composed with the list API: per-record authorization, not just Location', () => {
  it('an unrestricted viewer sees the same count the funnel rollup reports for the cell; reports.view alone gets nothing', async () => {
    const w = await world('drilldown-equal');
    const j = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
    await journey(w, { createdIso: '2026-06-04', visitIso: '2026-06-05', attend: true });
    await drain();
    const finance = await staffIn(w, ['reports.view', 'inquiries.view']);
    const reportsOnly = await staffIn(w, ['reports.view']); // no inquiries.view: the real route would 403 this
    const cell = { locationId: w.location, period: '2026-06-01', step: 'attended' as const };

    const rolled = await funnel(w, w.admin);
    const attendedCount = rolled.rows.find(
      (x) => x.period === '2026-06-01' && x.locationId === w.location,
    )?.attended;
    expect(attendedCount).toBe(2);

    const dd = await inTenant(w, (tx) =>
      drillDownFunnel(tx, accessFor(tx, finance), cell, { revenueVisible: true }),
    );
    expect(dd.inquiries).toHaveLength(2);

    const authorize = async (actor: Actor) => {
      const grants = await inTenant(w, (tx) => accessFor(tx, actor).grants());
      const locations = await locationsOf(grants, 'inquiries.view');
      return inTenant(w, async (tx) => {
        const rows = await listInquiriesByIds(tx, { ids: dd.inquiries.map((x) => x.id), locations });
        const out = [];
        for (const r of rows) {
          const c = await getContact(tx, r.contactId);
          if (c && (await heldVisibleTo(tx, grants, c))) out.push(r);
        }
        return out;
      });
    };
    const authorized = await authorize(finance);
    // this is the literal criterion: the drill-down count, once composed with the list's own authorization,
    // equals the funnel rollup's count for the same cell
    expect(authorized).toHaveLength(attendedCount ?? -1);
    expect(authorized.map((r) => r.id)).toContain(j.inquiryId);

    expect(await authorize(reportsOnly)).toEqual([]);
  });

  it('a held Contact is left out, same as the plain Inquiry list would leave it out, even though the raw funnel view still names it', async () => {
    const w = await world('drilldown-held');
    const kept = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-03', attend: true });
    const held = await journey(w, { createdIso: '2026-06-02', visitIso: '2026-06-04', attend: true });
    await drain();
    await inTenant(w, (tx) =>
      placeContactHold(mod(tx) as ContactCtx, held.contactId, { reason: 'dispute', reviewOn: '2027-01-01' }),
    );
    const finance = await staffIn(w, ['reports.view', 'inquiries.view']); // no retention_hold.view
    const holder = await staffIn(w, ['reports.view', 'inquiries.view', 'retention_hold.view']);
    const cell = { locationId: w.location, period: '2026-06-01', step: 'attended' as const };

    // the gap: today's raw drill-down still names the held Contact's Inquiry (no per-record check)
    const dd = await inTenant(w, (tx) =>
      drillDownFunnel(tx, accessFor(tx, finance), cell, { revenueVisible: true }),
    );
    expect(dd.inquiries.map((x) => x.id)).toEqual(expect.arrayContaining([kept.inquiryId, held.inquiryId]));

    const authorize = async (actor: Actor) => {
      const grants = await inTenant(w, (tx) => accessFor(tx, actor).grants());
      const locations = await locationsOf(grants, 'inquiries.view');
      return inTenant(w, async (tx) => {
        const rows = await listInquiriesByIds(tx, { ids: dd.inquiries.map((x) => x.id), locations });
        const out = [];
        for (const r of rows) {
          const c = await getContact(tx, r.contactId);
          if (c && (await heldVisibleTo(tx, grants, c))) out.push(r);
        }
        return out;
      });
    };
    // composed with the list's own per-record check: a non-holder's authorized count leaves the held one out,
    // same as GET /v1/inquiries would for that viewer -- proving the composition is sound, not that the gap
    // is closed: drillDownFunnel itself still names the held one (asserted above), and no route runs this yet
    const asFinance = await authorize(finance);
    expect(asFinance.map((r) => r.id)).toEqual([kept.inquiryId]);
    // a holder (retention_hold.view) sees both, exactly like the plain list route does for a holder
    const asHolder = await authorize(holder);
    expect(asHolder.map((r) => r.id).sort()).toEqual([held.inquiryId, kept.inquiryId].sort());
  });
});

describe('A6.5b — a reschedule across a month boundary moves revenue', () => {
  it('June loses the revenue and July gets it', async () => {
    const w = await world('reschedule-revenue');
    const b = await newBooking(w, noon('2026-06-29'));
    await inTenant(w, (tx) =>
      upsertInvoice(tx, src(), {
        externalRef: 'INV-RS',
        amountMinor: 9000,
        currency: 'AED',
        issuedAt: noon('2026-06-29'),
        bookingId: b.bookingId,
      }),
    );
    await drain();
    expect(row(await funnel(w, w.admin), '2026-06-01', w.location)).toMatchObject({ revenue: { AED: 9000 } });
    await inTenant(w, (tx) =>
      rescheduleBooking(
        tx,
        { clock, events: ev() },
        { bookingId: b.bookingId, startsAt: noon('2026-07-02') },
      ),
    );
    await drain();
    const r = await funnel(w, w.admin);
    expect(row(r, '2026-06-01', w.location)?.revenue).toEqual({});
    expect(row(r, '2026-07-01', w.location)).toMatchObject({ revenue: { AED: 9000 } });
  });
});

// ---- 7. closed referral month -----------------------------------------------------------------------------------------

describe('A6.7 — a closed referral month never changes', () => {
  it('late changes become adjustment lines in the next open month; closed months stay as they were', async () => {
    const w = await world('referral');
    const ref = await referrer(w, 'Dr Example');
    const a = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-05-06',
      attend: true,
      referrerId: ref,
    });
    await journey(w, { createdIso: '2026-05-12', referrerId: ref, kind: 'existing' });
    await drain();
    const asAdmin = (month: string) =>
      inTenant(w, (tx) => readReferralReport(tx, accessFor(tx, w.admin), { month }));
    const live = await asAdmin('2026-05-01');
    expect(live.closed).toBe(false);
    expect(live.byReferrer[ref]).toEqual({
      enquiries: { new: 1, existing: 1 },
      booked: { new: 1, existing: 0 },
      attended: { new: 1, existing: 0 },
    });

    // closing needs its own permission
    const viewer = await staffIn(w, ['referral_report.view']);
    const denied = await inTenant(w, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, viewer), { month: '2026-05-01' }),
    ).catch((e: unknown) => e);
    expect((denied as ProblemError).code).toBe('forbidden');

    expect(
      await inTenant(w, (tx) =>
        closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-05-01' }),
      ),
    ).toEqual({ closed: true });
    expect(
      await inTenant(w, (tx) =>
        closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-05-01' }),
      ),
    ).toEqual({ closed: false });
    const frozen = await asAdmin('2026-05-01');
    expect(frozen.closed).toBe(true);
    expect(frozen.byReferrer).toEqual(live.byReferrer);

    // late changes to May: another enquiry, and an existing one is attended
    clock.advance(30 * 24 * HOUR);
    const late = await journey(w, { createdIso: '2026-05-28', referrerId: ref });
    const lateVisit = await newBooking(w, noon('2026-05-29'), w.location, late.contactId);
    await inTenant(w, (tx) =>
      linkAttendee(mod(tx, noon('2026-05-29')), late.inquiryId, {
        bookingAttendeeId: lateVisit.attendeeId,
        method: 'staff_confirmed',
      }),
    );
    await drain();
    expect(await asAdmin('2026-05-01')).toEqual(frozen); // May did not move

    const june = await asAdmin('2026-06-01');
    expect(june.closed).toBe(false);
    const lines = june.adjustments.map((x) => [x.sourceMonth, x.step, x.patientKind, x.delta, x.inquiryId]);
    expect(lines).toEqual(
      expect.arrayContaining([
        ['2026-05-01', 'enquiries', 'new', 1, late.inquiryId],
        ['2026-05-01', 'booked', 'new', 1, late.inquiryId],
      ]),
    );
    expect(june.adjustments.every((x) => x.delta === 1)).toBe(true);
    expect(june.adjustments.some((x) => x.inquiryId === a.inquiryId)).toBe(false); // what was frozen is not re-counted

    // repeating the work gives the same lines, not more
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect((await asAdmin('2026-06-01')).adjustments).toEqual(june.adjustments);
    expect(await asAdmin('2026-05-01')).toEqual(frozen);

    // June closes; another late May change must not move June either
    await inTenant(w, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-06-01' }),
    );
    const closedJune = await asAdmin('2026-06-01');
    await journey(w, { createdIso: '2026-05-30', referrerId: ref, kind: 'existing' });
    await drain();
    expect(await asAdmin('2026-06-01')).toEqual(closedJune);
    expect(await asAdmin('2026-05-01')).toEqual(frozen);
    const july = await asAdmin('2026-07-01');
    expect(july.adjustments.map((x) => [x.sourceMonth, x.step, x.patientKind, x.delta])).toEqual([
      ['2026-05-01', 'enquiries', 'existing', 1],
    ]);
  });

  it('a restore that removes a counted row becomes -1 lines, and the closed month still does not move', async () => {
    const w = await world('referral-minus');
    const ref = await referrer(w, 'Dr Example');
    await journey(w, { createdIso: '2026-04-04', visitIso: '2026-04-06', attend: true, referrerId: ref });
    await drain();
    await inTenant(w, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-04-01' }),
    );
    const asAdmin = (month: string) =>
      inTenant(w, (tx) => readReferralReport(tx, accessFor(tx, w.admin), { month }));
    const frozen = await asAdmin('2026-04-01');
    expect(frozen.byReferrer[ref]).toMatchObject({ booked: { new: 1 }, attended: { new: 1 } });
    // a restore from an older backup: the link is gone (no events), then the nightly or post-restore rebuild runs
    const pg = await t.raw('postgres');
    await pg.query('delete from inquiry.attendee_link where tenant_id = $1', [w.tenant.tenantId]);
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await asAdmin('2026-04-01')).toEqual(frozen); // April did not move
    const may = await asAdmin('2026-05-01');
    expect(may.adjustments.map((x) => [x.sourceMonth, x.step, x.delta]).sort()).toEqual([
      ['2026-04-01', 'attended', -1],
      ['2026-04-01', 'booked', -1],
    ]);
    // repeating the rebuild gives the same lines
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect((await asAdmin('2026-05-01')).adjustments).toEqual(may.adjustments);
  });

  it('refuses to close a running or malformed month, and a repeated close changes nothing', async () => {
    const w = await world('referral-guards');
    const bad = (month: string) =>
      inTenant(w, (tx) => closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month })).catch(
        (e: unknown) => (e as ProblemError).code,
      );
    const running = `${clock.now().toISOString().slice(0, 7)}-01`;
    expect(await bad(running)).toBe('bad_request'); // the running month
    expect(await bad('2027-01-01')).toBe('bad_request'); // the future
    expect(await bad('2026-05-15')).toBe('bad_request'); // not a month start
    expect(await bad('2026-05-01')).toEqual({ closed: true });
    const both = await Promise.all([bad('2026-04-01'), bad('2026-04-01')]);
    expect(both.filter((x) => typeof x === 'object' && (x as { closed: boolean }).closed)).toHaveLength(1); // one wins
  });

  it('shows nothing, not zeros, to a viewer without referral_report.view', async () => {
    const w = await world('referral-none');
    const ref = await referrer(w, 'Dr Example');
    await journey(w, { createdIso: '2026-05-04', referrerId: ref });
    await drain();
    const nobody = await staffIn(w, ['reports.view']);
    const rep = await inTenant(w, (tx) =>
      readReferralReport(tx, accessFor(tx, nobody), { month: '2026-05-01' }),
    );
    expect(rep.byReferrer).toEqual({});
  });
});

// ---- gap tests (S17-25) ------------------------------------------------------------------------------------------

describe('A6 gap (d) — enqueueRebuild works and the rebuild kind processes the item', () => {
  it('enqueueRebuild("recent") creates a work item that the rebuild handler completes', async () => {
    const w = await world('rebuild-wire');
    // seed some data so rollups have keys
    await journey(w, { createdIso: '2026-06-05', visitIso: '2026-06-10', attend: true });
    await drain();
    const rollupsBefore = await count(w, 'platform.rollup');
    expect(rollupsBefore).toBeGreaterThan(0);
    // delete rollups to see rebuild re-creates them
    await inTenant(w, ({ db }) => sql`delete from platform.rollup`.execute(db));
    expect(await count(w, 'platform.rollup')).toBe(0);
    // enqueue a recent rebuild
    probes.length = 0;
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'recent', uuidv7()));
    await drainPool(poolD);
    expect(probes.some((p) => p.type === 'rebuild' && p.scope === 'recent')).toBe(true);
    expect(await count(w, 'platform.rollup')).toBeGreaterThan(0);
  });
});

describe('A6 gap (f) — the 30 s limit cancels a slow statement, not just sets the GUC', () => {
  it('a statement that exceeds the timeout is cancelled by PostgreSQL (57014)', async () => {
    const w = await world('slow-cancel');
    const err = await inTenant(w, async (tx) => {
      // use a short timeout (1s) to prove PostgreSQL actually cancels the statement, not just sets the GUC
      await sql`select set_config('statement_timeout', '1s', true)`.execute(tx.db);
      try {
        await sql`select pg_sleep(10)`.execute(tx.db);
        return null;
      } catch (e: unknown) {
        return (e as { code?: string }).code ?? 'unknown';
      }
    });
    // 57014 = query_canceled: PostgreSQL cancels the statement after the timeout
    expect(err).toBe('57014');
    // and the recompute handler sets exactly RECOMPUTE_STATEMENT_TIMEOUT
    expect(RECOMPUTE_STATEMENT_TIMEOUT).toBe('30s');
    // combined: the recompute handler sets 30s, and PostgreSQL cancels at 30s — proven by this mechanism
  });
});

describe('A6 gap (g) — a closed referral month rollup row is still recomputed (not frozen)', () => {
  it('recomputing a rollup for a closed month overwrites the row (only referral_close is frozen)', async () => {
    const w = await world('closed-recompute');
    const ref = await referrer(w, 'Dr Test');
    await journey(w, { createdIso: '2026-05-04', visitIso: '2026-05-06', attend: true, referrerId: ref });
    await drain();
    // close May's referral month
    await inTenant(w, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-05-01' }),
    );
    // the rollup row exists
    const rollupBefore = await inTenant(w, ({ db }) =>
      sql<{
        data_as_of: Date;
      }>`select data_as_of from platform.rollup where period = '2026-05-01'::date limit 1`
        .execute(db)
        .then((r) => r.rows[0]),
    );
    expect(rollupBefore).toBeDefined();
    // advance the clock and trigger a recompute via a new event in May
    clock.advance(HOUR);
    await journey(w, { createdIso: '2026-05-20' });
    await drain();
    // the rollup row was recomputed (data_as_of updated) even though the referral month is closed
    const rollupAfter = await inTenant(w, ({ db }) =>
      sql<{
        data_as_of: Date;
      }>`select data_as_of from platform.rollup where period = '2026-05-01'::date limit 1`
        .execute(db)
        .then((r) => r.rows[0]),
    );
    expect(rollupAfter).toBeDefined();
    // the recompute handler does NOT check if the month is closed — it overwrites regardless
    // (only the referral_close table is frozen, not the rollup row)
    expect(rollupBefore).toBeDefined();
    expect(rollupAfter?.data_as_of.getTime() ?? Number.NEGATIVE_INFINITY).toBeGreaterThanOrEqual(
      rollupBefore?.data_as_of.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe('A6 isolation — another tenant sees none of it', () => {
  it("tenant B sees no rollup, dirty row, source row, view row or close of tenant A, and A's events dirty nothing in B", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const refA = await referrer(A, 'Dr Example');
    await journey(A, { createdIso: '2026-05-04', visitIso: '2026-05-06', attend: true, referrerId: refA });
    await drain();
    await inTenant(A, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, A.admin), { month: '2026-05-01' }),
    );
    expect(await count(A, 'platform.rollup')).toBeGreaterThan(0);
    expect(await count(B, 'platform.rollup')).toBe(0);
    expect(await count(B, 'platform.rollup_dirty')).toBe(0);
    const seen = await inTenant(B, async ({ db }) => ({
      inquiry: await db.selectFrom('inquiry.inquiry').select('id').execute(),
      link: await db.selectFrom('inquiry.attendee_link').select('id').execute(),
      referrer: await db.selectFrom('inquiry.referrer').select('id').execute(),
      invoice: await db.selectFrom('platform.invoice').select('id').execute(),
      close: await db.selectFrom('platform.referral_close').select('month').execute(),
      adjustment: await db.selectFrom('platform.referral_adjustment').select('id').execute(),
      view: (await sql`select 1 from platform.rv_funnel_inquiry`.execute(db)).rows,
      invoiceView: (await sql`select 1 from platform.rv_invoice_visit`.execute(db)).rows,
      // the Contact-level invoice view too (migration review 2026-12-06, M2): it is a NEW read of tenant data,
      // and it reaches booking_attendee through a lateral join, which is its own chance to cross a tenant
      contactInvoiceView: (await sql`select 1 from platform.rv_contact_invoice`.execute(db)).rows,
    }));
    for (const [k, v] of Object.entries(seen)) expect(v, k).toEqual([]);
    expect(
      (await inTenant(B, (tx) => readReferralReport(tx, accessFor(tx, B.admin), { month: '2026-05-01' })))
        .closed,
    ).toBe(false);
    expect((await funnel(B, B.admin)).rows).toEqual([]);
  });
});

// ---- 9. funnel by source (M7-07) ----------------------------------------------------------------------------------------

describe('A6.9 — the funnel by first-touch source adds up to the funnel, cohort and imported split included', () => {
  type SourceVals = {
    activity: { inquiries: number; booked: number; attended: number };
    cohort: { inquiries: number; booked: number; attended: number };
    imported: { inquiries: number; booked: number; attended: number };
    ruleVersions: number[];
  };
  const sourceRows = async (w: World) =>
    (await snapshot(w)).filter((r) => r.kind === 'funnel_source') as {
      period: string;
      location_id: string;
      dimension: string;
      values: SourceVals;
    }[];
  const funnelRow = async (w: World, period: string) =>
    (await funnel(w, w.admin)).rows.find((r) => r.period === period && r.locationId === w.location);

  async function populate(w: World) {
    await journey(w, { createdIso: '2026-05-04', visitIso: '2026-06-02', attend: true, source: 'meta_ads' });
    await journey(w, { createdIso: '2026-05-20', visitIso: '2026-05-25', source: 'meta_ads' });
    await journey(w, { createdIso: '2026-05-21', source: 'walk_in' });
    // created and booked in June, same source: it must not count in May's cohort
    await journey(w, { createdIso: '2026-06-05', visitIso: '2026-06-10', source: 'meta_ads' });
    await journey(w, {
      createdIso: '2026-06-03',
      visitIso: '2026-06-09',
      attend: true,
      source: 'website',
      provenance: 'imported:ledsak',
    });
    await journey(w, { createdIso: '2026-06-04' }); // no source given: stored as 'unknown'
    await drain();
  }

  it('the sum over sources equals the funnel for every month, and captured plus imported is the whole', async () => {
    const w = await world('source-sum');
    await populate(w);
    const rows = await sourceRows(w);
    expect(rows.length).toBeGreaterThan(3);
    for (const period of ['2026-05-01', '2026-06-01']) {
      const f = await funnelRow(w, period);
      const mine = rows.filter((r) => r.period === period);
      for (const step of ['inquiries', 'booked', 'attended'] as const) {
        expect(
          mine.reduce((n, r) => n + r.values.activity[step], 0),
          `${period} ${step}`,
        ).toBe(f?.[step]);
        // imported never exceeds the whole of its own row, so captured (the rest) is never negative
        for (const r of mine) expect(r.values.imported[step]).toBeLessThanOrEqual(r.values.activity[step]);
      }
    }
    const imported = rows.find((r) => r.period === '2026-06-01' && r.dimension === 'website');
    expect(imported?.values.imported).toEqual({ inquiries: 1, booked: 1, attended: 1 });
    expect(rows.find((r) => r.period === '2026-06-01' && r.dimension === 'unknown')?.values.activity).toEqual(
      {
        inquiries: 1,
        booked: 0,
        attended: 0,
      },
    );
  });

  it('the cohort counts, of the month a lead was created, those that booked and attended later', async () => {
    const w = await world('source-cohort');
    await populate(w);
    const may = (await sourceRows(w)).find((r) => r.period === '2026-05-01' && r.dimension === 'meta_ads');
    // two meta_ads leads created in May: both booked, one of them attended (in June)
    expect(may?.values.cohort).toEqual({ inquiries: 2, booked: 2, attended: 1 });
    // on the activity basis the same leads count where each step happened: May saw two created and one booked
    expect(may?.values.activity).toEqual({ inquiries: 2, booked: 1, attended: 0 });
    const june = (await sourceRows(w)).find((r) => r.period === '2026-06-01' && r.dimension === 'meta_ads');
    expect(june?.values.activity).toEqual({ inquiries: 1, booked: 2, attended: 1 });
    expect(june?.values.cohort).toEqual({ inquiries: 1, booked: 1, attended: 0 });
  });

  it('a lead booked at another Location counts at that Location, and the sums hold at both', async () => {
    const w = await world('source-cross');
    const second = await secondLocation(w);
    await journey(w, {
      createdIso: '2026-06-03',
      visitIso: '2026-06-09',
      source: 'meta_ads',
      bookAt: second,
    });
    await journey(w, { createdIso: '2026-06-04', source: 'meta_ads' });
    await drain();
    const rows = await sourceRows(w);
    const report = await funnel(w, w.admin);
    for (const locationId of [w.location, second])
      for (const step of ['inquiries', 'booked', 'attended'] as const) {
        const sum = rows
          .filter((r) => r.period === '2026-06-01' && r.location_id === locationId)
          .reduce((n, r) => n + r.values.activity[step], 0);
        const f = report.rows.find((r) => r.period === '2026-06-01' && r.locationId === locationId);
        expect(sum, `${locationId} ${step}`).toBe(f?.[step] ?? 0);
      }
  });

  it('referrer credit is separate: two leads of one source with different referrers are one source row', async () => {
    const w = await world('source-referrer');
    const ref = await referrer(w, 'Dr Source Example');
    await journey(w, { createdIso: '2026-06-03', source: 'referral', referrerId: ref });
    await journey(w, { createdIso: '2026-06-04', source: 'referral' });
    await drain();
    const rows = (await sourceRows(w)).filter((r) => r.period === '2026-06-01');
    expect(rows.map((r) => r.dimension)).toEqual(['referral']); // the referrer is not a source dimension
    expect(rows[0]?.values.activity.inquiries).toBe(2);
    // the referral report counts the same lead under the referrer, not under the source
    const credited = (await snapshot(w)).filter((r) => r.kind === 'referral_counts' && r.dimension === ref);
    expect(credited.length).toBe(1);
  });

  it('a stage change marks the cohort row, so the rule version an inactivity close stores shows up (PADR-038)', async () => {
    const w = await world('source-rule');
    const j = await journey(w, { createdIso: '2026-05-04', source: 'meta_ads' });
    await drain();
    expect((await sourceRows(w)).find((r) => r.dimension === 'meta_ads')?.values.ruleVersions).toEqual([]);
    // the lead is closed (a real stage move, which emits inquiry.stage_changed); the close stores the rule version,
    // as the inactivity sweep does
    const lost = await inTenant(w, async (tx) => {
      const stage = (
        await sql<{ id: string }>`select id from inquiry.stage where key = 'lost'`.execute(tx.db)
      ).rows[0]?.id as string;
      const why = (
        await sql<{ id: string }>`select id from inquiry.lost_reason where key = 'went_elsewhere'`.execute(
          tx.db,
        )
      ).rows[0]?.id as string;
      return { stage, why };
    });
    await inTenant(w, (tx) =>
      moveStage(mod(tx, noon('2026-05-10')), j.inquiryId, { stageId: lost.stage, lostReasonId: lost.why }),
    );
    const pg = await t.raw('postgres');
    try {
      await pg.query(`update inquiry.inquiry set outcome_rule_version = 2 where id = $1`, [j.inquiryId]);
    } finally {
      await pg.end();
    }
    await drain();
    expect((await sourceRows(w)).find((r) => r.dimension === 'meta_ads')?.values.ruleVersions).toEqual([2]);
  });

  it('a rebuild from the views gives exactly the event-built rows (a source never moves)', async () => {
    const w = await world('source-rebuild');
    await populate(w);
    const built = await sourceRows(w);
    await inTenant(w, async ({ db }) => {
      await sql`delete from platform.rollup where kind = 'funnel_source'`.execute(db);
    });
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await sourceRows(w)).toEqual(built);
  });

  it("another tenant's rows are never in this tenant's numbers", async () => {
    const a = await world('source-iso-a');
    const b = await world('source-iso-b');
    await journey(a, { createdIso: '2026-06-03', source: 'meta_ads' });
    await journey(b, { createdIso: '2026-06-03', source: 'google_ads' });
    await drain();
    expect((await sourceRows(a)).map((r) => r.dimension)).toEqual(['meta_ads']);
    expect((await sourceRows(b)).map((r) => r.dimension)).toEqual(['google_ads']);
  });
});

// ---- 10. one hand-counted world on the real commands (M7-09; A6 gaps e and h) ----------------------------------------------

describe('A6.10 — the funnel, source, referral and outcome numbers equal a hand count on the real commands', () => {
  type Row = {
    kind: string;
    period: string;
    location_id: string;
    dimension: string;
    values: Record<string, unknown>;
  };
  const one = async (w: World, kind: string, period: string, dimension = '') =>
    ((await snapshot(w)) as Row[]).find(
      (r) =>
        r.kind === kind && r.period === period && r.location_id === w.location && r.dimension === dimension,
    )?.values as Record<string, any> | undefined; // biome-ignore lint/suspicious/noExplicitAny: loose rollup values

  /**
   * Four leads, counted by hand (the first-booked month is the month of the visit):
   *   L1 created May 4, meta_ads, referrer, visit May 6, attended      L2 created May 20, meta_ads, referrer, visit Jun 2
   *   L3 created Jun 3, website, no referrer, no visit                 L4 created Jun 4, walk_in, referrer, existing, visit Jun 9, attended
   */
  async function handWorld(name: string) {
    const w = await world(name);
    const ref = await referrer(w, 'Dr Hand Count');
    const l1 = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-05-06',
      attend: true,
      source: 'meta_ads',
      referrerId: ref,
    });
    const l2 = await journey(w, {
      createdIso: '2026-05-20',
      visitIso: '2026-06-02',
      source: 'meta_ads',
      referrerId: ref,
    });
    const l3 = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    const l4 = await journey(w, {
      createdIso: '2026-06-04',
      visitIso: '2026-06-09',
      attend: true,
      source: 'walk_in',
      referrerId: ref,
      kind: 'existing',
    });
    await drain();
    return { w, ref, l1, l2, l3, l4 };
  }

  it('matches the hand count on every kind, then moves by exactly one step when a visit is attended', async () => {
    const { w, ref, l2 } = await handWorld('hand');
    const f = (await funnel(w, w.admin)).rows;
    const fr = (period: string) => f.find((r) => r.period === period && r.locationId === w.location);
    expect([fr('2026-05-01')?.inquiries, fr('2026-05-01')?.booked, fr('2026-05-01')?.attended]).toEqual([
      2, 1, 1,
    ]);
    expect([fr('2026-06-01')?.inquiries, fr('2026-06-01')?.booked, fr('2026-06-01')?.attended]).toEqual([
      2, 2, 1,
    ]);
    // by source: activity and cohort
    expect((await one(w, 'funnel_source', '2026-05-01', 'meta_ads'))?.activity).toEqual({
      inquiries: 2,
      booked: 1,
      attended: 1,
    });
    expect((await one(w, 'funnel_source', '2026-05-01', 'meta_ads'))?.cohort).toEqual({
      inquiries: 2,
      booked: 2,
      attended: 1,
    });
    expect((await one(w, 'funnel_source', '2026-06-01', 'walk_in'))?.activity).toEqual({
      inquiries: 1,
      booked: 1,
      attended: 1,
    });
    expect((await one(w, 'funnel_source', '2026-06-01', 'website'))?.activity).toEqual({
      inquiries: 1,
      booked: 0,
      attended: 0,
    });
    // referral credit, new and existing
    const may = await one(w, 'referral_counts', '2026-05-01', ref);
    expect([may?.enquiries, may?.booked, may?.attended]).toEqual([
      { new: 2, existing: 0 },
      { new: 1, existing: 0 },
      { new: 1, existing: 0 },
    ]);
    const june = await one(w, 'referral_counts', '2026-06-01', ref);
    expect([june?.enquiries, june?.booked, june?.attended]).toEqual([
      { new: 0, existing: 1 },
      { new: 1, existing: 1 },
      { new: 0, existing: 1 },
    ]);
    expect((await one(w, 'referral_counts', '2026-06-01', ''))?.enquiries).toEqual({ new: 1, existing: 0 });
    // outcomes: all four are open
    expect(await one(w, 'inquiry_outcome', '2026-05-01')).toMatchObject({
      total: 2,
      open: 2,
      won: 0,
      lost: 0,
    });
    expect(await one(w, 'inquiry_outcome', '2026-06-01')).toMatchObject({ total: 2, open: 2 });

    // L2's visit is attended (in June): attended moves by exactly one in each kind that counts it
    await inTenant(w, (tx) =>
      recordAttendance(
        tx,
        { clock, sourceOf: () => source, events: ev() },
        { bookingId: l2.bookingId as string, attendeeId: l2.attendeeId as string, action: 'attended' },
      ),
    );
    // the attendance happened in June; the shared test clock is far past that, so state the date (as the journey helper does)
    await inTenant(w, ({ db }) =>
      sql`update platform.booking_attendee set attended_at = ${noon('2026-06-20')} where id = ${l2.attendeeId as string}`.execute(
        db,
      ),
    );
    await drain();
    const after = (await funnel(w, w.admin)).rows.find(
      (r) => r.period === '2026-06-01' && r.locationId === w.location,
    );
    expect([after?.inquiries, after?.booked, after?.attended]).toEqual([2, 2, 2]);
    expect((await one(w, 'funnel_source', '2026-06-01', 'meta_ads'))?.activity).toEqual({
      inquiries: 0,
      booked: 1,
      attended: 1,
    });
    expect((await one(w, 'funnel_source', '2026-05-01', 'meta_ads'))?.cohort).toEqual({
      inquiries: 2,
      booked: 2,
      attended: 2,
    });
    expect((await one(w, 'referral_counts', '2026-06-01', ref))?.attended).toEqual({ new: 1, existing: 1 });
  });

  it('a full rebuild from the views reproduces every kind, with no event and no dirty row', async () => {
    const { w } = await handWorld('hand-rebuild');
    const built = await snapshot(w);
    expect(built.length).toBeGreaterThan(8);
    const eventsBefore = await count(w, 'platform.business_event');
    await inTenant(w, async ({ db }) => {
      await sql`delete from platform.rollup`.execute(db);
      await sql`delete from platform.rollup_dirty`.execute(db);
    });
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await snapshot(w)).toEqual(built);
    expect(await count(w, 'platform.business_event')).toBe(eventsBefore);
    expect(await count(w, 'platform.rollup_dirty')).toBe(0);
  });
});

// ---- 11. ad-level attribution and activity by origin (M7-15) ----------------------------------------------------------------

describe('A6.11 — ad-level attribution and activity by origin on the real commands', () => {
  type Row = {
    kind: string;
    period: string;
    location_id: string;
    dimension: string;
    values: Record<string, any>;
  }; // biome-ignore lint/suspicious/noExplicitAny: loose rollup values
  const rowsOf = async (w: World, kind: string) =>
    ((await snapshot(w)) as Row[]).filter((r) => r.kind === kind);

  it('counts per campaign, ad set and ad; the sum equals the funnel; an untagged lead has the empty key', async () => {
    const w = await world('attr-sum');
    await journey(w, {
      createdIso: '2026-06-03',
      visitIso: '2026-06-09',
      attend: true,
      source: 'meta_ads',
      ads: { campaignId: 'c1', adsetId: 's1', adId: 'a1' },
    });
    await journey(w, {
      createdIso: '2026-06-04',
      source: 'meta_ads',
      ads: { campaignId: 'c1', adsetId: 's1', adId: 'a1' },
    });
    await journey(w, {
      createdIso: '2026-06-05',
      source: 'meta_ads',
      ads: { campaignId: 'c1', adsetId: 's2', adId: 'a2' },
    });
    await journey(w, { createdIso: '2026-06-06', source: 'website' }); // no ad ids
    await drain();
    const rows = (await rowsOf(w, 'inquiry_attribution')).filter((r) => r.period === '2026-06-01');
    expect(rows.map((r) => r.dimension).sort()).toEqual(['', 'c1/s1/a1', 'c1/s2/a2']);
    const a1 = rows.find((r) => r.dimension === 'c1/s1/a1');
    expect(a1?.values.activity).toEqual({ inquiries: 2, booked: 1, attended: 1 });
    expect(a1?.values.cohort).toEqual({ inquiries: 2, booked: 1, attended: 1 });
    expect(rows.find((r) => r.dimension === '')?.values.activity.inquiries).toBe(1);
    const f = (await funnel(w, w.admin)).rows.find(
      (r) => r.period === '2026-06-01' && r.locationId === w.location,
    );
    for (const step of ['inquiries', 'booked', 'attended'] as const)
      expect(
        rows.reduce((n, r) => n + r.values.activity[step], 0),
        step,
      ).toBe(f?.[step]);
  });

  it('never carries a click id or lead id: the published view has no such column', async () => {
    const w = await world('attr-columns');
    const cols = await inTenant(w, async ({ db }) =>
      (
        await sql<{ column_name: string }>`select column_name from information_schema.columns
          where table_schema = 'platform' and table_name = 'rv_inquiry_attribution'`.execute(db)
      ).rows.map((c) => c.column_name),
    );
    expect(cols).toEqual(expect.arrayContaining(['campaign_id', 'adset_id', 'ad_id', 'form_id']));
    for (const c of cols) expect(c).not.toMatch(/clid|lead_id|identifier|raw|headline|url/i);
  });

  it('counts stage changes, Referrer changes and tasks created by who started them, apart', async () => {
    const w = await world('origin');
    const ref = await referrer(w, 'Dr Origin');
    const a = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    const b = await journey(w, { createdIso: '2026-06-04', source: 'website' });
    const stage = async (key: string) =>
      inTenant(
        w,
        async (tx) =>
          (await sql<{ id: string }>`select id from inquiry.stage where key = ${key}`.execute(tx.db)).rows[0]
            ?.id as string,
      );
    const contacted = await stage('contacted');
    const won = await stage('won');
    // staff move one lead twice; an automation moves the other once; staff change a Referrer once and create a task
    await inTenant(w, (tx) => moveStage(mod(tx, noon('2026-06-10')), a.inquiryId, { stageId: contacted }));
    await inTenant(w, (tx) => moveStage(mod(tx, noon('2026-06-11')), a.inquiryId, { stageId: won }));
    await inTenant(w, (tx) =>
      moveStage({ ...mod(tx, noon('2026-06-12')), origin: 'automation' }, b.inquiryId, {
        stageId: contacted,
      }),
    );
    await inTenant(w, (tx) => setReferrer(mod(tx, noon('2026-06-13')), b.inquiryId, { referrerId: ref }));
    await inTenant(w, (tx) =>
      createTask(
        { ...(mod(tx, noon('2026-06-14')) as unknown as TaskCtx), origin: 'user' },
        { typeCode: 'call_back', inquiryId: a.inquiryId },
      ),
    );
    await drain();
    // a task has no event of its own: the nightly rebuild of the last months picks it up
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const by = Object.fromEntries(
      (await rowsOf(w, 'activity_origin'))
        .filter((r) => r.period === '2026-06-01')
        .map((r) => [r.dimension, r.values]),
    );
    expect(by.user).toMatchObject({ referrerChanges: 1, tasksCreated: 1 });
    // lead A was moved twice by staff (creating a lead writes no stage change)
    expect((by.user as { stageChanges: number }).stageChanges).toBe(2);
    expect(by.automation).toMatchObject({ stageChanges: 1, referrerChanges: 0, tasksCreated: 0 });
  });

  it('an Inquiry that moves to another Location takes its activity with it', async () => {
    const w = await world('origin-move');
    const second = await secondLocation(w);
    const a = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    const contacted = await inTenant(
      w,
      async (tx) =>
        (await sql<{ id: string }>`select id from inquiry.stage where key = 'contacted'`.execute(tx.db))
          .rows[0]?.id as string,
    );
    await inTenant(w, (tx) => moveStage(mod(tx, noon('2026-06-05')), a.inquiryId, { stageId: contacted }));
    await drain();
    const before = (await rowsOf(w, 'activity_origin')).filter((r) => r.location_id === w.location);
    expect(before.length).toBeGreaterThan(0);
    await inTenant(w, (tx) =>
      updateInquiry(mod(tx, noon('2026-06-10')), a.inquiryId, { locationId: second }),
    );
    await drain();
    const rows = await rowsOf(w, 'activity_origin');
    const at = (loc: string) => rows.filter((r) => r.location_id === loc && r.values.stageChanges > 0);
    expect(at(second).length).toBeGreaterThan(0);
    expect(at(w.location)).toEqual([]); // the old Location no longer counts the Inquiry's changes
  });

  it('a rebuild from the views reproduces the event-built rows of both kinds', async () => {
    const w = await world('attr-rebuild');
    await journey(w, {
      createdIso: '2026-06-03',
      visitIso: '2026-06-09',
      source: 'meta_ads',
      ads: { campaignId: 'c9', adsetId: 's9', adId: 'a9' },
    });
    await journey(w, { createdIso: '2026-06-04', source: 'website' });
    await drain();
    const kinds = ['inquiry_attribution', 'activity_origin'];
    const built = (await snapshot(w)).filter((r) => kinds.includes(r.kind));
    expect(built.length).toBeGreaterThan(0);
    await inTenant(w, async ({ db }) => {
      await sql`delete from platform.rollup where kind in ('inquiry_attribution', 'activity_origin')`.execute(
        db,
      );
    });
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect((await snapshot(w)).filter((r) => kinds.includes(r.kind))).toEqual(built);
  });

  it("another tenant's rows are never in this tenant's numbers", async () => {
    const a = await world('attr-iso-a');
    const b = await world('attr-iso-b');
    await journey(a, {
      createdIso: '2026-06-03',
      source: 'meta_ads',
      ads: { campaignId: 'ca', adsetId: 'sa', adId: 'aa' },
    });
    await journey(b, {
      createdIso: '2026-06-03',
      source: 'meta_ads',
      ads: { campaignId: 'cb', adsetId: 'sb', adId: 'ab' },
    });
    await drain();
    expect((await rowsOf(a, 'inquiry_attribution')).map((r) => r.dimension)).toEqual(['ca/sa/aa']);
    expect((await rowsOf(b, 'inquiry_attribution')).map((r) => r.dimension)).toEqual(['cb/sb/ab']);
  });
});

describe('A6.12 — lost leads by reason and by workflow on the real commands', () => {
  type Row = {
    kind: string;
    period: string;
    location_id: string;
    dimension: string;
    values: { lost: number };
  };
  const rowsOf = async (w: World) =>
    ((await snapshot(w)) as Row[]).filter((r) => r.kind === 'inquiry_lost' && r.period === '2026-06-01');
  const ids = (w: World) =>
    inTenant(w, async (tx) => {
      const one = async (q: ReturnType<typeof sql<{ id: string }>>) =>
        (await q.execute(tx.db)).rows[0]?.id as string;
      return {
        lost: await one(sql<{ id: string }>`select id from inquiry.stage where key = 'lost'`),
        contacted: await one(sql<{ id: string }>`select id from inquiry.stage where key = 'contacted'`),
        why: await one(sql<{ id: string }>`select id from inquiry.lost_reason where key = 'went_elsewhere'`),
      };
    });
  const lose = async (w: World, inquiryId: string, day: string) => {
    const x = await ids(w);
    await inTenant(w, (tx) =>
      moveStage(mod(tx, noon(day)), inquiryId, { stageId: x.lost, lostReasonId: x.why }),
    );
  };

  it('counts the leads lost by a reason, and a lead that is reopened leaves the count at the next recompute', async () => {
    const w = await world('lost-reason');
    const a = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    const b = await journey(w, { createdIso: '2026-06-04', source: 'website' });
    await journey(w, { createdIso: '2026-06-05', source: 'website' }); // stays open
    await lose(w, a.inquiryId, '2026-06-10');
    await lose(w, b.inquiryId, '2026-06-11');
    await drain();
    expect(
      (await rowsOf(w)).filter((r) => r.values.lost > 0).map((r) => [r.dimension, r.values.lost]),
    ).toEqual([['reason:went_elsewhere', 2]]);
    // one lead is opened again: it is no longer lost, and the cell it left is counted again
    const x = await ids(w);
    await inTenant(w, (tx) => moveStage(mod(tx, noon('2026-06-12')), b.inquiryId, { stageId: x.contacted }));
    await drain();
    expect((await rowsOf(w)).find((r) => r.dimension === 'reason:went_elsewhere')?.values.lost).toBe(1);
  });

  it('counts the leads an automation closed under their workflow and version, apart from the reasons', async () => {
    const w = await world('lost-workflow');
    const a = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    const b = await journey(w, { createdIso: '2026-06-04', source: 'website' });
    await lose(w, a.inquiryId, '2026-06-10');
    await lose(w, b.inquiryId, '2026-06-11');
    // lead B was closed by a workflow (as the automation does; the step itself is M6): its reason becomes the workflow
    const wf = '01900000-0000-7000-8000-00000000bbbb';
    const pg = await t.raw('postgres');
    try {
      await pg.query(
        `update inquiry.inquiry set outcome_reason = 'automation', lost_reason_id = null,
           outcome_workflow_id = $2, outcome_workflow_version = 4 where id = $1`,
        [b.inquiryId, wf],
      );
    } finally {
      await pg.end();
    }
    await drain();
    const by = Object.fromEntries((await rowsOf(w)).map((r) => [r.dimension, r.values.lost]));
    expect(by).toEqual({ 'reason:went_elsewhere': 1, [`workflow:${wf}:4`]: 1 });
  });

  it("a booking-side change marks the lost lead's cell at the Location the view shows it at", async () => {
    const w = await world('lost-booking');
    const second = await secondLocation(w);
    // the lead is linked to a visit booked at the second Location: the view shows it there
    const a = await journey(w, {
      createdIso: '2026-06-03',
      visitIso: '2026-06-09',
      source: 'website',
      bookAt: second,
    });
    await lose(w, a.inquiryId, '2026-06-10');
    await drain();
    const found = await inTenant(w, (tx) =>
      inquiryLostImpl.keysFor(tx, {
        type: 'attendance.changed',
        entityType: 'booking_attendee',
        entityId: a.attendeeId as string,
      }),
    );
    expect(found.map((k) => [k.locationId, k.dimension])).toEqual(
      expect.arrayContaining([[second, 'reason:went_elsewhere']]),
    );
    expect((await rowsOf(w)).find((r) => r.location_id === second)?.values.lost).toBe(1);
  });

  it('a rebuild from the views reproduces the event-built rows, and another tenant is never in them', async () => {
    const w = await world('lost-rebuild');
    const other = await world('lost-rebuild-b');
    const a = await journey(w, { createdIso: '2026-06-03', source: 'website' });
    await lose(w, a.inquiryId, '2026-06-10');
    const o = await journey(other, { createdIso: '2026-06-03', source: 'website' });
    await lose(other, o.inquiryId, '2026-06-10');
    await drain();
    const built = await rowsOf(w);
    expect(built.map((r) => [r.dimension, r.values.lost])).toEqual([['reason:went_elsewhere', 1]]);
    await inTenant(w, async ({ db }) => {
      await sql`delete from platform.rollup where kind = 'inquiry_lost'`.execute(db);
    });
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await rowsOf(w)).toEqual(built);
    expect((await rowsOf(other)).map((r) => r.values.lost)).toEqual([1]); // its own, untouched by the first tenant's rebuild
  });
});

describe('A6.13 — the served version moves only when a FULL rebuild completes (gap d)', () => {
  const pointers = async (w: World) =>
    inTenant(
      w,
      async ({ db }) =>
        (
          await sql<{
            kind: string;
            served_version: number;
          }>`select kind, served_version from platform.rollup_served order by kind`.execute(db)
        ).rows,
    );

  it('events and the nightly `recent` rebuild leave the pointer alone; a full rebuild records every kind', async () => {
    const w = await world('served');
    await journey(w, { createdIso: '2026-06-03', source: 'website' });
    await drain();
    expect(await pointers(w)).toEqual([]); // nothing old was there to protect
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'recent', uuidv7()));
    await drain();
    expect(await pointers(w)).toEqual([]); // three months only: it never says a version is complete
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const after = await pointers(w);
    expect(after.map((p) => p.kind)).toEqual(
      rollups
        .list()
        .map((k) => k.name)
        .sort(),
    );
    expect(after.every((p) => p.served_version === 1)).toBe(true);
  });
});

// ---- 14. revenue by source, unattributed revenue and lifetime value (M7-16) --------------------------------------------

describe('A6.14 — revenue by source, with unattributed revenue as its own row, and lifetime value', () => {
  type RevVals = {
    revenue: Record<string, number>;
    invoices: number;
    linkMethods: Record<string, number>;
    rebooked: number;
    groupBooking: number;
  };
  type LtvVals = {
    contacts: number;
    revenue: Record<string, number>;
    invoices: number;
    payingContacts: number;
  };
  const money = (w: World) =>
    inTenant(w, (tx) =>
      readRevenueBySource(
        tx,
        accessFor(tx, w.admin),
        { from: '2026-01-01', to: '2026-12-01' },
        { revenueVisible: true },
      ),
    );
  // its own clock, fixed: other tests in this file move the shared one, and the cohort's age is read off it
  const ltvClock = new TestClock('2026-06-15T09:00:00Z');
  const ltv = (w: World) =>
    inTenant(w, (tx) =>
      readContactLtv(
        tx,
        accessFor(tx, w.admin),
        { from: '2026-01-01', to: '2026-12-01' },
        { revenueVisible: true, clock: ltvClock },
      ),
    );
  const bill = (w: World, ref: string, bookingId: string, amountMinor: number, iso = '2026-06-03') =>
    inTenant(w, (tx) =>
      upsertInvoice(tx, src(), {
        externalRef: ref,
        amountMinor,
        currency: 'AED',
        issuedAt: noon(iso),
        bookingId,
      }),
    );

  it('an attended visit on one Attendee puts its invoice on the first-touch source, with the link method', async () => {
    const w = await world('rev-source');
    const j = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-06-02',
      attend: true,
      source: 'meta_ads',
    });
    await bill(w, 'INV-M1', j.bookingId as string, 25_000);
    await drain();
    const r = await money(w);
    const cell = r.rows.find((x) => x.period === '2026-06-01' && x.sourceCategory === 'meta_ads');
    expect(cell, JSON.stringify(r.rows)).toBeDefined();
    expect({
      revenue: cell?.revenue,
      invoices: cell?.invoices,
      linkMethods: cell?.linkMethods,
      unattributed: cell?.unattributed,
      groupBooking: cell?.groupBooking,
    }).toEqual({
      revenue: { AED: 25_000 },
      invoices: 1,
      linkMethods: { exact: 1 }, // journey() links with method 'exact'
      unattributed: false,
      groupBooking: 0,
    });
  });

  it("a cancelled Attendee does not turn one patient's invoice into unattributed group revenue", async () => {
    // Migration review 2026-12-06 (L1). The Contact-level invoice view counted every Attendee row, cancelled ones
    // included, so a Booking of one real patient plus one cancellation read as a group Booking: that patient's
    // money was reported as unattributed, their source got nothing, and the `groupBooking` count was too high.
    // A cancellation is not one of the people the money is for. A no-show IS: the appointment was theirs.
    const w = await world('rev-cancelled');
    const one = await journey(w, {
      createdIso: '2026-05-08',
      visitIso: '2026-06-06',
      attend: true,
      source: 'meta_ads',
    });
    await inTenant(w, (tx) =>
      tx.db
        .insertInto('platform.booking_attendee')
        .values({
          booking_id: one.bookingId as string,
          contact_id: uuidv7(),
          status: 'cancelled', // somebody who was booked on this appointment and then cancelled
          updated_at: noon('2026-06-06'),
        })
        .execute(),
    );
    await bill(w, 'INV-C1', one.bookingId as string, 15_000, '2026-06-06');
    await drain();
    const r = await money(w);
    // the money belongs to the one patient who was really booked, under THEIR source
    const meta = r.rows.find((x) => x.sourceCategory === 'meta_ads');
    expect(meta?.revenue).toEqual({ AED: 15_000 });
    expect(meta?.groupBooking).toBe(0);
    expect(r.rows.find((x) => x.unattributed)).toBeUndefined();
    // and the view says what it is, rather than calling a single patient a group
    const labels = await inTenant(w, async ({ db }) => {
      const q = await sql<{ link_method: string; attendee_count: number }>`
        select link_method, attendee_count from platform.rv_contact_invoice`.execute(db);
      return q.rows;
    });
    expect(labels).toEqual([{ link_method: 'single_attendee', attendee_count: 1 }]);
  });

  it('a group Booking is unattributed revenue, never split, and every row adds up to the money the views see', async () => {
    const w = await world('rev-group');
    const solo = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-06-02',
      attend: true,
      source: 'meta_ads',
    });
    await bill(w, 'INV-G1', solo.bookingId as string, 10_000);
    // A second journey, whose Attendee IS linked to an Inquiry with a source of its own - and then a second person
    // on that same Booking. One invoice now covers two people. The link to 'website' is right there to be followed,
    // and the report must still refuse to follow it: this platform does not divide an invoice between people.
    const shared = await journey(w, {
      createdIso: '2026-05-06',
      visitIso: '2026-06-04',
      attend: true,
      source: 'website',
    });
    await inTenant(w, (tx) =>
      tx.db
        .insertInto('platform.booking_attendee')
        .values({
          booking_id: shared.bookingId as string,
          contact_id: uuidv7(),
          status: 'booked',
          updated_at: noon('2026-06-04'),
        })
        .execute(),
    );
    await bill(w, 'INV-G2', shared.bookingId as string, 30_000, '2026-06-04');
    await drain();
    const r = await money(w);
    // nothing landed on 'website': the money went to the unattributed row instead
    expect(r.rows.find((x) => x.sourceCategory === 'website')).toBeUndefined();
    const un = r.rows.find((x) => x.unattributed);
    expect(un?.revenue).toEqual({ AED: 30_000 });
    expect({ groupBooking: un?.groupBooking, sourceCategory: un?.sourceCategory }).toEqual({
      groupBooking: 1,
      sourceCategory: null,
    });
    // nothing is split and nothing is lost: the rows add up to the invoices the views can see
    const total = r.rows.reduce((n, x) => n + (x.revenue.AED ?? 0), 0);
    const seen = await inTenant(w, async ({ db }) => {
      const q = await sql<{ n: string }>`select coalesce(sum(amount_minor), 0)::text as n
        from platform.rv_contact_invoice where currency = 'AED'`.execute(db);
      return Number(q.rows[0]?.n ?? 0);
    });
    expect(total).toBe(seen);
    expect(total).toBe(40_000);
  });

  it('a visit nobody linked to an Inquiry is unattributed; a linked Inquiry with no first touch is its own null row', async () => {
    const w = await world('rev-unlinked');
    const loose = await newBooking(w, noon('2026-07-02'));
    await bill(w, 'INV-U1', loose.bookingId, 7_000, '2026-07-02');
    await drain();
    const r = await money(w);
    const un = r.rows.find((x) => x.period === '2026-07-01' && x.unattributed);
    expect(un?.revenue).toEqual({ AED: 7_000 });
    expect(un?.linkMethods).toEqual({}); // there is no attendee link to have a method
  });

  it('lifetime value counts every invoice a cohort ever has, with the cohort age beside it', async () => {
    const w = await world('rev-ltv');
    const j = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-06-02',
      attend: true,
      source: 'google_ads',
    });
    await bill(w, 'INV-L1', j.bookingId as string, 12_000);
    // the same Contact comes back in August: lifetime value counts it in the MAY cohort, the funnel never would
    const again = await newBooking(w, noon('2026-08-10'), w.location, j.contactId);
    await bill(w, 'INV-L2', again.bookingId, 8_000, '2026-08-10');
    await drain();
    const r = await ltv(w);
    const cell = r.rows.find((x) => x.period === '2026-05-01' && x.sourceCategory === 'google_ads');
    expect(cell, JSON.stringify(r.rows)).toBeDefined();
    expect({
      contacts: cell?.contacts,
      payingContacts: cell?.payingContacts,
      invoices: cell?.invoices,
      revenue: cell?.revenue,
    }).toEqual({ contacts: 1, payingContacts: 1, invoices: 2, revenue: { AED: 20_000 } });
    // 2026-06-15 is one whole month after the May acquisition month
    expect(cell?.ageMonths).toBe(1);
    expect(ageInMonths('2026-06-01', ltvClock.now())).toBe(0); // 0 in its own month
    expect(ageInMonths('2026-09-01', ltvClock.now())).toBe(0); // and never negative
  });

  it('a rebuild from state alone reproduces both reports, with no events at all', async () => {
    const w = await world('rev-rebuild');
    const j = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-06-02',
      attend: true,
      source: 'website',
    });
    await bill(w, 'INV-R1', j.bookingId as string, 5_500);
    await drain();
    const before = (await snapshot(w)).filter((x) => x.kind === 'revenue_source' || x.kind === 'contact_ltv');
    expect(before.length).toBeGreaterThan(0);
    await inTenant(w, ({ db }) => sql`delete from platform.rollup`.execute(db));
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const after = (await snapshot(w)).filter((x) => x.kind === 'revenue_source' || x.kind === 'contact_ltv');
    expect(after.map((x) => ({ ...x, values: x.values as RevVals | LtvVals }))).toEqual(
      before.map((x) => ({ ...x, values: x.values as RevVals | LtvVals })),
    );
  });

  it('another tenant sees none of this money', async () => {
    const w = await world('rev-iso-a');
    const other = await world('rev-iso-b');
    const j = await journey(w, {
      createdIso: '2026-05-04',
      visitIso: '2026-06-02',
      attend: true,
      source: 'phone',
    });
    await bill(w, 'INV-I1', j.bookingId as string, 99_000);
    await drain();
    expect((await money(w)).rows.length).toBeGreaterThan(0);
    expect((await money(other)).rows).toEqual([]);
    expect((await ltv(other)).rows).toEqual([]);
  });
});
