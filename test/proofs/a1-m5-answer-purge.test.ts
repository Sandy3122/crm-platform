// Proof A1 (tenant isolation), M5 gap 6: the retention purge of website-form answers that never became a Contact
// (`inbound.purge_hosted_answers`, src/platform/inbound/hosted-purge.ts) runs inside the work item's tenant and can
// delete only that tenant's rows of `inbound.hosted_submission`. Written before the code, from the decision (answers
// 30 days, warning from day 23, no migration: crm_app already has select, insert and delete on the table).
//
//   1. A's run deletes A's old answers and leaves B's identical old answers; B reads its own rows (the test cannot pass
//      by seeing nothing); then B's own run deletes B's and leaves A's younger row;
//   2. the alert of a run names the item's tenant only, with a count;
//   3. row level security: the application role with no tenant context sees no row and deletes none, while the
//      postgres role proves the rows exist; with A's context it cannot delete B's row by its id;
//   4. the purge needs no wider grant: the application role still cannot update the table (so a "fix" that widened the
//      grant to make the purge work would fail here), and a second tenant's work item is invisible to the first.
// Synthetic data only. The platform clock (2031) is far from the database's own `now()`, so a purge written with `now()`
// in SQL deletes nothing and fails 1.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  HOSTED_ANSWERS_PURGE_KIND,
  registerHostedAnswersPurge,
  scheduleHostedAnswersPurge,
} from '../../src/platform/inbound/hosted-purge.ts';
import { createHostedForm } from '../../src/platform/inbound/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const DAY = 86_400_000;
const clock = new TestClock('2031-09-01T08:00:00Z');
const MARK = 'Synthetic Isolation Person Yankee';

let t: TestDb;
let A: Tenant;
let B: Tenant;
let formA: string;
let formB: string;
let pool: WorkerPool;
let registry: WorkRegistry;
const alerts: { event: string; tenantId: string; count: number }[] = [];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Answer Purge A', 'AE');
  B = await makeTenant(t.db, 'Answer Purge B', 'IN');
  const form = (tn: Tenant) =>
    t.db.withTenant(tn.tenantId, (tx) =>
      createHostedForm(tx, {
        formKey: `purge-a1-${uuidv7()}`,
        allowedOrigins: ['https://clinic.example.com'],
      }),
    );
  formA = await form(A);
  formB = await form(B);
  registry = new WorkRegistry();
  registerHostedAnswersPurge(registry, {
    clock,
    alert: {
      expiring: (i) => alerts.push({ event: 'expiring', ...i }),
      purged: (i) => alerts.push({ event: 'purged', ...i }),
    },
  });
  pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'a1-purge',
    concurrency: 2,
    random: () => 0,
  });
}, 60_000);
afterAll(async () => t?.dispose());

async function plant(tn: Tenant, formId: string, storedAt: Date): Promise<string> {
  const sub = `a1_${String(++seq).padStart(6, '0')}`;
  const id = await t.db.withTenant(tn.tenantId, async (tx) => {
    const e = await tx.db
      .insertInto('inbound.inbox')
      .values({
        hosted_form_id: formId,
        system: 'hosted_form',
        vendor_event_id: `${formId}:${sub}`,
        event_type: 'form.submitted',
        source: 'hosted_form',
        payload: JSON.stringify({ submission_id: sub }),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx.db
      .insertInto('inbound.hosted_submission')
      .values({ inbox_id: e.id, answers: JSON.stringify({ fields: { full_name: [MARK] } }) })
      .execute();
    return e.id;
  });
  const pg = await t.raw('postgres');
  await pg.query('update inbound.hosted_submission set created_at = $1 where inbox_id = $2', [storedAt, id]);
  return id;
}
const rowIds = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, async (tx) =>
    (await tx.db.selectFrom('inbound.hosted_submission').select('inbox_id').execute())
      .map((r) => r.inbox_id)
      .sort(),
  );
async function armAndRun(tn: Tenant): Promise<Date> {
  await t.db.withTenant(tn.tenantId, (tx) => scheduleHostedAnswersPurge(tx, registry, clock, uuidv7()));
  clock.advance(DAY + 60_000);
  return clock.now();
}
async function drain() {
  for (let i = 0; i < 20; i += 1) if ((await pool.runOnce()).length === 0) return;
}
const workItems = (tn: Tenant) =>
  t.db.withTenant(tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'tenant_id'])
      .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
      .execute(),
  );

describe('A1: the answers purge stays inside its tenant', () => {
  let aOld: string;
  let aYoung: string;
  let bOld: string;
  let bYoung: string;

  it("A's run deletes A's old answers and leaves B's identical old answers; B still reads its own", async () => {
    const runAt = await armAndRun(A); // only A is armed
    const at = (ms: number) => new Date(runAt.getTime() - ms);
    aOld = await plant(A, formA, at(40 * DAY));
    aYoung = await plant(A, formA, at(3 * DAY));
    bOld = await plant(B, formB, at(40 * DAY));
    bYoung = await plant(B, formB, at(3 * DAY));
    expect(await rowIds(A)).toEqual([aOld, aYoung].sort());
    expect(await rowIds(B)).toEqual([bOld, bYoung].sort());
    await drain();
    expect(await rowIds(A)).toEqual([aYoung]);
    expect(await rowIds(B)).toEqual([bOld, bYoung].sort()); // B's old row survived A's run, and B can read it
    expect(await workItems(B)).toEqual([]); // B has no item: nothing of B's could have run
  });

  it('the alert of the run names tenant A and a count of one, never tenant B', () => {
    const mine = alerts.filter((a) => a.event === 'purged');
    expect(mine).toEqual([{ event: 'purged', tenantId: A.tenantId, count: 1 }]);
    expect(JSON.stringify(alerts)).not.toContain(B.tenantId);
  });

  it("B's own run deletes B's old answers and leaves A's younger row", async () => {
    await armAndRun(B);
    await drain();
    expect(await rowIds(B)).toEqual([bYoung]);
    expect(await rowIds(A)).toEqual([aYoung]);
    expect(alerts.filter((a) => a.event === 'purged' && a.tenantId === B.tenantId)).toEqual([
      { event: 'purged', tenantId: B.tenantId, count: 1 },
    ]);
  });

  it('a work item of one tenant is invisible to the other; each sees its own', async () => {
    const a = await workItems(A);
    const b = await workItems(B);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a.every((i) => i.tenant_id === A.tenantId)).toBe(true);
    expect(b.every((i) => i.tenant_id === B.tenantId)).toBe(true);
    expect(a.some((i) => b.some((j) => j.id === i.id))).toBe(false);
  });
});

describe('A1: row level security on the answers table', () => {
  it('the application role with no tenant context sees no row and deletes none, though rows exist', async () => {
    const pg = await t.raw('postgres');
    const exist = await pg.query('select count(*)::int as n from inbound.hosted_submission');
    expect(exist.rows[0].n).toBeGreaterThan(0); // the control: the rows are there

    const app = await t.raw('crm_app');
    const seen = await app.query('select count(*)::int as n from inbound.hosted_submission');
    expect(seen.rows[0].n).toBe(0);
    const del = await app.query('delete from inbound.hosted_submission');
    expect(del.rowCount).toBe(0);
    const after = await pg.query('select count(*)::int as n from inbound.hosted_submission');
    expect(after.rows[0].n).toBe(exist.rows[0].n);
  });

  it("with A's context the application role cannot delete B's row by its id; with B's own context it can see it", async () => {
    const [bRow] = await rowIds(B);
    expect(bRow).toBeTruthy();
    const crossed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .deleteFrom('inbound.hosted_submission')
        .where('inbox_id', '=', bRow as string)
        .execute(),
    );
    expect(Number(crossed[0]?.numDeletedRows ?? 0)).toBe(0);
    expect(await rowIds(B)).toEqual([bRow]);
  });

  it('the purge needs no wider grant: the application role may select, insert and delete, never update', async () => {
    const app = await t.raw('crm_app');
    await app.query("select set_config('app.tenant_id', $1, false)", [A.tenantId]);
    await expect(app.query('select inbox_id from inbound.hosted_submission')).resolves.toBeTruthy();
    await expect(app.query('update inbound.hosted_submission set answers = answers')).rejects.toThrow(
      /permission denied/,
    );
    await expect(app.query('truncate inbound.hosted_submission')).rejects.toThrow(/permission denied/);
  });
});
