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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BookingEvents,
  bookingSourceFor,
  cancelBooking,
  createBooking,
  linkRebooking,
  recordAttendance,
} from '../../src/platform/booking/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import type { ProblemError } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../../src/platform/policy/index.ts';
import {
  closeReferralMonth,
  createInquiry,
  createReferrer,
  createReporting,
  createReportingRegistry,
  drillDownFunnel,
  linkInquiry,
  type ProbeEvent,
  PUBLISHED_VIEWS,
  RECOMPUTE_STATEMENT_TIMEOUT,
  REPORTING_EVENT_KIND,
  REPORTING_POOL,
  type Reporting,
  ROLLUP_REBUILD_KIND,
  ROLLUP_RECOMPUTE_KIND,
  RollupRegistry,
  readFunnel,
  readPortfolio,
  readReferralReport,
  reportingImpls,
  SOURCE_EVENTS,
  upsertInvoice,
} from '../../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const HOUR = 3_600_000;
const clock = new TestClock('2026-06-15T09:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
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

async function staffIn(w: World, perms: string[], locationId?: string): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: w.tenant.tenantId,
    email: `a6-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, w.tenant.tenantId, actor, perms, locationId);
  return actor;
}

async function newBooking(w: World, startsAt: Date, locationId = w.location) {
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
        contactIds: [uuidv7()],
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
  },
) {
  const locationId = o.locationId ?? w.location;
  const inquiryId = await inTenant(w, (tx) =>
    createInquiry(tx, src(), {
      locationId,
      ...(o.referrerId ? { referrerId: o.referrerId } : {}),
      patientKind: o.kind ?? 'new',
      createdAt: noon(o.createdIso),
    }),
  );
  if (!o.visitIso) return { inquiryId };
  const b = await newBooking(w, noon(o.visitIso), locationId);
  await inTenant(w, (tx) =>
    linkInquiry(tx, src(), {
      inquiryId,
      attendeeId: b.attendeeId,
      method: 'exact',
      linkedAt: noon(o.visitIso as string),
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
  return { inquiryId, ...b };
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
  inTenant(w, (tx) => readFunnel(tx, accessFor(tx, actor), { from, to }));
const row = (r: { rows: { period: string; locationId: string }[] }, period: string, locationId: string) =>
  r.rows.find((x) => x.period === period && x.locationId === locationId);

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
    const ref = await inTenant(w, (tx) => createReferrer(tx, src(), { name: 'Dr Example' }));
    await journey(w, { createdIso: '2026-05-04', visitIso: '2026-05-06', attend: true, referrerId: ref });
    await journey(w, {
      createdIso: '2026-05-20',
      visitIso: '2026-06-02',
      attend: true,
      referrerId: ref,
      kind: 'existing',
    });
    await journey(w, { createdIso: '2026-06-03' });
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
    await inTenant(w, ({ db }) =>
      db
        .insertInto('platform.inquiry')
        .values({ location_id: w.location, patient_kind: 'new', created_at: noon('2026-06-11') })
        .execute(),
    );
    const eventsBefore = await count(w, 'platform.business_event');
    probes.length = 0;
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    const after = await snapshot(w);
    // the same funnel, plus the row that came with the restore (June now has one more inquiry)
    const june = after.find((r) => r.kind === 'funnel_activity' && r.period === '2026-06-01');
    const juneBefore = before.find((r) => r.kind === 'funnel_activity' && r.period === '2026-06-01');
    const inquiriesOf = (r: { values: unknown } | undefined) =>
      ((r?.values ?? { inquiries: 0 }) as { inquiries: number }).inquiries;
    expect(inquiriesOf(june)).toBe(inquiriesOf(juneBefore) + 1);
    const strip = (rows: typeof before) =>
      rows.filter(
        (r) =>
          !(r.kind === 'funnel_activity' && r.period === '2026-06-01') &&
          !(r.kind === 'referral_counts' && r.dimension === ''),
      );
    expect(strip(after)).toEqual(strip(before));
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
    expect(row(r, '2026-05-01', w.location)).toMatchObject({ revenue: {} }); // the old key was recomputed too
    expect(row(r, '2026-06-01', w.location)).toMatchObject({ revenue: { AED: 40000 } });
    // the stored numbers equal what a full rebuild gives
    // a rebuild drops rows that count nothing at all (an emptied month), so compare the rows that carry numbers
    const nonEmpty = (rows: Awaited<ReturnType<typeof snapshot>>) =>
      rows.filter(
        (r) => JSON.stringify(r.values).replace(/[0\s"{}:,]|inquiries|booked|attended|revenue/g, '') !== '',
      );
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
    expect(row(asFinance, '2026-06-01', loc2)).toMatchObject({ revenue: {} }); // permitted and really none: {} is not 0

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
    const dd = await inTenant(w, (tx) => drillDownFunnel(tx, accessFor(tx, finance), cell));
    expect(dd.inquiries.map((x) => x.id)).toContain(j.inquiryId);
    expect(dd.invoices).toEqual([{ id: expect.any(String), amountMinor: 18000, currency: 'AED' }]);
    const ddNo = await inTenant(w, (tx) => drillDownFunnel(tx, accessFor(tx, oneLocation), cell));
    expect(ddNo.inquiries.map((x) => x.id)).toContain(j.inquiryId);
    expect('invoices' in ddNo).toBe(false);
    const denied = await inTenant(w, (tx) => drillDownFunnel(tx, accessFor(tx, nothing), cell)).catch(
      (e: unknown) => e,
    );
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
        { clock, catalogue },
        ws.map((w) => ({ tenantId: w.tenant.tenantId, actor: w.admin })),
        range,
      );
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

// ---- 7. closed referral month -----------------------------------------------------------------------------------------

describe('A6.7 — a closed referral month never changes', () => {
  it('late changes become adjustment lines in the next open month; closed months stay as they were', async () => {
    const w = await world('referral');
    const ref = await inTenant(w, (tx) => createReferrer(tx, src(), { name: 'Dr Example' }));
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
    const lateVisit = await newBooking(w, noon('2026-05-29'));
    await inTenant(w, (tx) =>
      linkInquiry(tx, src(), {
        inquiryId: late.inquiryId,
        attendeeId: lateVisit.attendeeId,
        method: 'staff_confirmed',
        linkedAt: noon('2026-05-29'),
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

  it('shows nothing, not zeros, to a viewer without referral_report.view', async () => {
    const w = await world('referral-none');
    const ref = await inTenant(w, (tx) => createReferrer(tx, src(), { name: 'Dr Example' }));
    await journey(w, { createdIso: '2026-05-04', referrerId: ref });
    await drain();
    const nobody = await staffIn(w, ['reports.view']);
    const rep = await inTenant(w, (tx) =>
      readReferralReport(tx, accessFor(tx, nobody), { month: '2026-05-01' }),
    );
    expect(rep.byReferrer).toEqual({});
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe('A6 isolation — another tenant sees none of it', () => {
  it("tenant B sees no rollup, dirty row, source row, view row or close of tenant A, and A's events dirty nothing in B", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const refA = await inTenant(A, (tx) => createReferrer(tx, src(), { name: 'Dr Example' }));
    await journey(A, { createdIso: '2026-05-04', visitIso: '2026-05-06', attend: true, referrerId: refA });
    await drain();
    await inTenant(A, (tx) =>
      closeReferralMonth(tx, { clock }, accessFor(tx, A.admin), { month: '2026-05-01' }),
    );
    expect(await count(A, 'platform.rollup')).toBeGreaterThan(0);
    expect(await count(B, 'platform.rollup')).toBe(0);
    expect(await count(B, 'platform.rollup_dirty')).toBe(0);
    const seen = await inTenant(B, async ({ db }) => ({
      inquiry: await db.selectFrom('platform.inquiry').select('id').execute(),
      link: await db.selectFrom('platform.inquiry_link').select('id').execute(),
      referrer: await db.selectFrom('platform.referrer').select('id').execute(),
      invoice: await db.selectFrom('platform.invoice').select('id').execute(),
      close: await db.selectFrom('platform.referral_close').select('month').execute(),
      adjustment: await db.selectFrom('platform.referral_adjustment').select('id').execute(),
      view: (await sql`select 1 from platform.rv_funnel_inquiry`.execute(db)).rows,
      invoiceView: (await sql`select 1 from platform.rv_invoice_visit`.execute(db)).rows,
    }));
    for (const [k, v] of Object.entries(seen)) expect(v, k).toEqual([]);
    expect(
      (await inTenant(B, (tx) => readReferralReport(tx, accessFor(tx, B.admin), { month: '2026-05-01' })))
        .closed,
    ).toBe(false);
    expect((await funnel(B, B.admin)).rows).toEqual([]);
  });
});
