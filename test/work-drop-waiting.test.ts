// M5-04 isolation audit, low item 3: `dropWaiting` (src/platform/work/index.ts) and `endSweep`
// (src/platform/inbound/sweep.ts) drop ONLY the caller tenant's waiting item of that kind with that dedupe key: another
// tenant's item, another kind's item with the same dedupe key and a claimed item are left alone. Real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { endSweep, INBOUND_SWEEP_KIND, scheduleSweep } from '../src/platform/inbound/sweep.ts';
import {
  enqueueQuestionRead,
  notConnectedResolver,
  READ_FORM_QUESTIONS_KIND,
  registerLeadSweep,
} from '../src/platform/leadads/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { dropWaiting } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-01-15T08:00:00Z');
const registry = buildRuntime(clock).registry;
registerLeadSweep(registry, { clock, resolve: notConnectedResolver });
let t: TestDb;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Drop Waiting A', 'AE');
  B = await makeTenant(t.db, 'Drop Waiting B', 'IN');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const itemsOf = (tn: Tenant, kind: string, dedupeKey: string) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'state', 'last_error_code'])
      .where('kind', '=', kind)
      .where('dedupe_key', '=', dedupeKey)
      .orderBy('id')
      .execute(),
  );

describe('endSweep and dropWaiting drop only what they name', () => {
  it("another tenant's item, another kind's item and a claimed item stay; the waiting one is dropped", async () => {
    // the same route id string in both tenants (ids are only unique per tenant here; the dedupe key is the same)
    const routeId = uuidv7();
    const key = `sweep:${routeId}`;
    // A: one claimed sweep item (a run in progress) and, beside it, a waiting one
    await t.db.withTenant(A.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
    const raw = await t.raw('postgres');
    try {
      await raw.query(
        `update platform.work_item set state = 'claimed', claimed_by = 'w-test', claimed_at = now(),
                lease_until = now() + interval '5 minutes', attempt = 1
          where kind = $1 and dedupe_key = $2 and tenant_id = $3`,
        [INBOUND_SWEEP_KIND, key, A.tenantId],
      );
    } finally {
      await raw.end();
    }
    await t.db.withTenant(A.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));
    // A: another kind with the very same dedupe key
    const raw2 = await t.raw('postgres');
    try {
      await raw2.query(
        `insert into platform.work_item (tenant_id, kind, pool, priority, dedupe_key, not_before, correlation_id)
         values ($1, $2, 'b', 3, $3, now(), $4)`,
        [A.tenantId, READ_FORM_QUESTIONS_KIND, key, uuidv7()],
      );
    } finally {
      await raw2.end();
    }
    // B: its own waiting sweep item with the same key
    await t.db.withTenant(B.tenantId, (tx) => scheduleSweep(tx, registry, clock, routeId, uuidv7()));

    const dropped = await t.db.withTenant(A.tenantId, async (tx) => {
      await endSweep(tx, clock, routeId);
      return dropWaiting(tx, clock, {
        kind: INBOUND_SWEEP_KIND,
        dedupeKey: key,
        reason: 'route_not_sweepable',
      });
    });
    expect(dropped).toBe(0); // endSweep already dropped the one waiting item; nothing is left to drop

    const aSweeps = await itemsOf(A, INBOUND_SWEEP_KIND, key);
    expect(aSweeps.map((i) => [i.state, i.last_error_code])).toEqual([
      ['claimed', null],
      ['dropped', 'route_not_sweepable'],
    ]);
    expect((await itemsOf(A, READ_FORM_QUESTIONS_KIND, key)).map((i) => i.state)).toEqual(['ready']);
    expect((await itemsOf(B, INBOUND_SWEEP_KIND, key)).map((i) => i.state)).toEqual(['ready']);
  });

  it('answers how many it dropped, and nothing for a key with no waiting item', async () => {
    const routeId = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) => enqueueQuestionRead(tx, registry, clock, routeId, uuidv7()));
    const n = await t.db.withTenant(A.tenantId, (tx) =>
      dropWaiting(tx, clock, {
        kind: READ_FORM_QUESTIONS_KIND,
        dedupeKey: `questions:${routeId}`,
        reason: 'test',
      }),
    );
    expect(n).toBe(1);
    const again = await t.db.withTenant(A.tenantId, (tx) =>
      dropWaiting(tx, clock, {
        kind: READ_FORM_QUESTIONS_KIND,
        dedupeKey: `questions:${routeId}`,
        reason: 'test',
      }),
    );
    expect(again).toBe(0);
  });
});
