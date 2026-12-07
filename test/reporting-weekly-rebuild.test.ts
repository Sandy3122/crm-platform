// A6 gap (e): the nightly rebuild repairs only the last three months. A weekly FULL rebuild per tenant (Sunday 01:00 UTC)
// repairs an older month too, re-arms itself for the next week, and touches only its own tenant's rollups.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { nextWeekly, ROLLUP_REBUILD_KIND, ROLLUP_WEEKLY_KIND } from '../src/platform/reporting/index.ts';
import { armReportingSchedules, buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t?.dispose());

// Saturday 1 August 2026: the first weekly run is Sunday 2 August, 01:00 UTC
const clock = new TestClock('2026-08-01T10:00:00Z');
const { registry, bus, reporting } = buildRuntime(clock);
const OLD_MONTH = '2026-02-01'; // older than the nightly's three months (June, July, August)

const itemsOf = (tenantId: string, kind: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'state', 'not_before', 'ref_type'])
      .where('kind', '=', kind)
      .orderBy('id')
      .execute(),
  );

const drain = async () => {
  for (let i = 0; i < 50; i++) {
    let n = 0;
    for (const pool of ['b', 'd'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `weekly-${pool}`,
          concurrency: 2,
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
};

const mod = (tx: TenantTx, at: Date): InquiryCtx =>
  ({
    tx,
    clock: new TestClock(at),
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

/** One synthetic Inquiry created in the old month; returns the tenant's Location. */
async function oldInquiry(tenantId: string): Promise<string> {
  return t.db.withTenant(tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const at = new Date('2026-02-10T08:00:00Z');
    const p = await createContact(mod(tx, at) as ContactCtx, { name: 'Weekly Lead', locationId: l.id });
    await createInquiry(mod(tx, at), { contactId: p.id, locationId: l.id, patientKind: 'new' });
    return l.id;
  });
}

const oldCell = async (tenantId: string, locationId: string) =>
  t.db.withTenant(tenantId, async ({ db }) => {
    const r = await sql<{ inquiries: number; data_as_of: Date }>`
      select ("values"->>'inquiries')::int as inquiries, data_as_of from platform.rollup
      where kind = 'funnel_activity' and period = ${OLD_MONTH}::date and location_id = ${locationId}`.execute(
      db,
    );
    return r.rows[0];
  });

const breakOldCell = (tenantId: string) =>
  t.db.withTenant(tenantId, ({ db }) =>
    sql`update platform.rollup set "values" = jsonb_set("values", '{inquiries}', '99')
        where kind = 'funnel_activity' and period = ${OLD_MONTH}::date`.execute(db),
  );

describe('weekly full rebuild', () => {
  let a: string;
  let b: string;
  let locA: string;
  let locB: string;

  beforeAll(async () => {
    a = (await makeTenant(t.db, 'Weekly Clinic A', 'AE')).tenantId;
    b = (await makeTenant(t.db, 'Weekly Clinic B', 'IN')).tenantId;
    locA = await oldInquiry(a);
    locB = await oldInquiry(b);
    await drain(); // the event-driven recomputes build the old month's cells: one Inquiry each
    expect((await oldCell(a, locA))?.inquiries).toBe(1);
    expect((await oldCell(b, locB))?.inquiries).toBe(1);
  });

  it('runs at the weekly time, rebuilds a month older than three months, and only for its own tenant', async () => {
    // both tenants' old cells go wrong; only tenant A has its weekly item
    await breakOldCell(a);
    await breakOldCell(b);
    const bBefore = await oldCell(b, locB);
    const armed = await Promise.all(
      Array.from({ length: 4 }, () =>
        t.db.withTenant(a, (tx) => reporting.ensureWeeklyRebuild(tx, uuidv7())),
      ),
    );
    expect(armed.filter(Boolean)).toHaveLength(1); // one item, also when armed from many workers at once
    const weekly = await itemsOf(a, ROLLUP_WEEKLY_KIND);
    expect(weekly).toHaveLength(1);
    expect(new Date(weekly[0]?.not_before as Date).toISOString()).toBe('2026-08-02T01:00:00.000Z');

    await drain(); // not due yet: nothing is rebuilt
    expect(await itemsOf(a, ROLLUP_REBUILD_KIND)).toHaveLength(0);
    expect((await oldCell(a, locA))?.inquiries).toBe(99);

    clock.set('2026-08-02T01:00:01Z');
    await drain();
    expect((await itemsOf(a, ROLLUP_REBUILD_KIND)).map((r) => [r.state, r.ref_type])).toEqual([
      ['done', 'rebuild_all'],
    ]);
    expect((await oldCell(a, locA))?.inquiries).toBe(1); // the old wrong cell is right again
    // tenant B: no weekly item, no rebuild, and its rollup row was not touched by tenant A's run
    expect(await itemsOf(b, ROLLUP_WEEKLY_KIND)).toHaveLength(0);
    expect(await itemsOf(b, ROLLUP_REBUILD_KIND)).toHaveLength(0);
    expect(await oldCell(b, locB)).toEqual(bBefore);
  });

  it('re-arms for the next week (the same item), and a missed week is made up once, then back to Sunday', async () => {
    const weekly = await itemsOf(a, ROLLUP_WEEKLY_KIND);
    expect(weekly).toHaveLength(1);
    expect(weekly[0]?.state).toBe('ready');
    expect(new Date(weekly[0]?.not_before as Date).toISOString()).toBe('2026-08-09T01:00:00.000Z');
    expect(await t.db.withTenant(a, (tx) => reporting.ensureWeeklyRebuild(tx, uuidv7()))).toBe(false);

    // the workers were down over Sunday 9 August: the run is made up on Tuesday, then the next Sunday again
    clock.set('2026-08-11T15:00:00Z');
    await drain();
    expect((await itemsOf(a, ROLLUP_REBUILD_KIND)).length).toBe(2);
    const after = await itemsOf(a, ROLLUP_WEEKLY_KIND);
    expect(after).toHaveLength(1);
    expect(new Date(after[0]?.not_before as Date).toISOString()).toBe('2026-08-16T01:00:00.000Z');
    expect(nextWeekly(new Date('2026-08-16T01:00:00Z')).toISOString()).toBe('2026-08-23T01:00:00.000Z');
  });

  it("two tenants each keep their own weekly item: A's live item and waiting rebuild do not stop B", async () => {
    // A's weekly item is live (next Sunday) and B's old cell is still wrong from the first case
    expect((await oldCell(b, locB))?.inquiries).toBe(99);
    expect(await t.db.withTenant(b, (tx) => reporting.ensureWeeklyRebuild(tx, uuidv7()))).toBe(true);
    const weeklyB = await itemsOf(b, ROLLUP_WEEKLY_KIND);
    expect(weeklyB).toHaveLength(1);
    expect(new Date(weeklyB[0]?.not_before as Date).toISOString()).toBe('2026-08-16T01:00:00.000Z');

    clock.set('2026-08-16T01:00:01Z');
    await drain();
    expect((await itemsOf(b, ROLLUP_REBUILD_KIND)).map((r) => [r.state, r.ref_type])).toEqual([
      ['done', 'rebuild_all'],
    ]);
    expect((await oldCell(b, locB))?.inquiries).toBe(1);
    expect((await itemsOf(a, ROLLUP_REBUILD_KIND)).filter((r) => r.state === 'done')).toHaveLength(3);
  });

  it('one tenant that fails to arm neither stops the tenants after it nor fails silently', async () => {
    let calls = 0;
    const warnings: Array<[string, unknown]> = [];
    const failing = {
      ensureNightlyRebuild: async () => {
        calls++;
        if (calls === 1) throw new Error('arming failed');
        return true;
      },
      ensureWeeklyRebuild: async () => true,
    };
    const log = {
      warn: (code: string, fields: unknown) => warnings.push([code, fields]),
    } as unknown as Parameters<typeof armReportingSchedules>[2];
    const failed = await armReportingSchedules(t.db, failing, log);
    expect(failed).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2); // the tenants after the failing one were still armed
    expect(warnings).toEqual([['reporting.schedule_arm_failed', { count: 1, reason_code: 'arm_error' }]]);
  });
});
