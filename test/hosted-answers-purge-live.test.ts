// M5 gap 6, isolation audit follow-up (M1, M2, L2, L3) of the answers purge (src/platform/inbound/hosted-purge.ts):
//   M1 a row whose inbox entry still has a live processing item (ready or claimed) is never purged, even when older
//      than 30 days; it is processed into a Contact afterwards; once its item is dead the next run purges it; the
//      warning names only rows that will be purged;
//   M2 a purge item that fails every attempt is dead-lettered: the hook alerts (ids and a code) and arms the next run;
//   L2 the production alert given the root logger writes each line with the purged tenant's id;
//   L3 a run deletes at most HOSTED_ANSWERS_PURGE_BATCH rows; a full batch re-arms minutes later, not a day.
// Real PostgreSQL; the platform clock is in 2032, far from the database's own now(). Synthetic data only.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { createLeadIntake } from '../src/app/lead-intake.ts';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { acceptHostedSubmission } from '../src/platform/inbound/hosted-accept.ts';
import {
  HOSTED_ANSWERS_PURGE_BATCH,
  HOSTED_ANSWERS_PURGE_KIND,
  HOSTED_ANSWERS_PURGE_SOON_MS,
  type PurgeAlert,
  purgeAlert,
  registerHostedAnswersPurge,
  scheduleHostedAnswersPurge,
} from '../src/platform/inbound/hosted-purge.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { INBOUND_PROCESS_KIND } from '../src/platform/inbound/process.ts';
import { LeadAdsError } from '../src/platform/leadads/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const DAY = 86_400_000;
const MARK_NAME = 'Synthetic Live Purge Person Xray';
const MARKS = [MARK_NAME, 'Xray'];

const clock = new TestClock('2032-02-02T08:00:00Z');
const keys = fingerprintKeys(randomBytes(32));
let t: TestDb;
let pg: Client;
let runtime: ReturnType<typeof composeRuntime>;
/** runs inbox processing (and everything else the composed runtime has) */
let fullPool: WorkerPool;
/** runs the purge only, through a registry with the purge kind alone, so processing items stay where they are */
let purgePool: WorkerPool;
const purgeRegistry = new WorkRegistry();
type Call = { event: string; info: Record<string, unknown> };
const calls: Call[] = [];
const recorder: PurgeAlert = {
  expiring: (i) => calls.push({ event: 'expiring', info: i }),
  purged: (i) => calls.push({ event: 'purged', info: i }),
  deadLettered: (i) => calls.push({ event: 'dead', info: i }),
};
let seq = 0;
let phoneSeq = 0;

beforeAll(async () => {
  t = await createTestDb();
  runtime = composeRuntime(t.db, clock);
  runtime.inbound.leads = {
    resolve: async () => {
      throw new LeadAdsError('auth_failed');
    },
    intake: createLeadIntake({ clock, keys }),
  };
  registerHostedAnswersPurge(purgeRegistry, { clock, db: t.db, alert: recorder });
  const opts = (workerId: string) => ({ pool: 'b' as const, workerId, concurrency: 2, random: () => 0 });
  fullPool = new WorkerPool(t.db, runtime.registry, clock, opts('live-full'));
  purgePool = new WorkerPool(t.db, purgeRegistry, clock, opts('live-purge'));
  pg = await t.raw('postgres');
}, 60_000);
afterAll(async () => t?.dispose());

async function newTenant(label: string) {
  const tn = await makeTenant(t.db, `Live Purge ${label} ${++seq}`, 'AE');
  const formId = await t.db.withTenant(tn.tenantId, async (tx) => {
    const id = await createHostedForm(tx, {
      formKey: `live-purge-${uuidv7()}`,
      allowedOrigins: ['https://clinic.example.com'],
    });
    await setFieldMapping(
      tx,
      { hostedFormId: id },
      HOSTED_FORM_ID,
      'phone',
      { kind: 'contact', field: 'phone' },
      clock.now(),
    );
    return id;
  });
  return { tn, formId };
}
type T = Awaited<ReturnType<typeof newTenant>>;
const phoneOf = () => `+971500008${String(++phoneSeq).padStart(3, '0')}`;
const accept = (x: T, phone: string) =>
  t.db.withTenant(x.tn.tenantId, (tx) =>
    acceptHostedSubmission(
      tx,
      { clock, registry: runtime.registry, correlationId: uuidv7() },
      {
        hostedFormId: x.formId,
        submissionId: `sub_${uuidv7()}`,
        answers: [
          { key: 'full_name', values: [MARK_NAME] },
          { key: 'phone', values: [phone] },
        ],
        checkboxes: [],
      },
    ),
  );
const age = (x: T, ms: number) =>
  pg.query('update inbound.hosted_submission set created_at = $1 where tenant_id = $2', [
    new Date(clock.now().getTime() - ms),
    x.tn.tenantId,
  ]);
const answerRows = (x: T) =>
  t.db.withTenant(x.tn.tenantId, (tx) =>
    tx.db.selectFrom('inbound.hosted_submission').select('inbox_id').execute(),
  );
const itemsOf = (x: T, kind: string) =>
  t.db.withTenant(x.tn.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'state', 'not_before', 'last_error_code'])
      .where('kind', '=', kind)
      .execute(),
  );
const readyPurge = async (x: T) =>
  (await itemsOf(x, HOSTED_ANSWERS_PURGE_KIND)).filter((i) => i.state === 'ready');
const contacts = (x: T, phone: string) =>
  t.db.withTenant(x.tn.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: phone }));
const callsOf = (x: T, event: string) =>
  calls.filter((c) => c.event === event && c.info.tenantId === x.tn.tenantId);
async function drain(pool: WorkerPool) {
  for (let i = 0; i < 30; i += 1) if ((await pool.runOnce()).length === 0) return;
}
/** make the waiting purge due and run the purge alone */
async function runPurge() {
  clock.advance(DAY + 60_000);
  await drain(purgePool);
}

describe('M1 answers of an entry that is still being processed are never purged', () => {
  it('a 31-day-old entry with a READY processing item keeps its answers, is processed into a Contact afterwards', async () => {
    const x = await newTenant('ready');
    const phone = phoneOf();
    await accept(x, phone);
    await age(x, 31 * DAY - (DAY + 60_000)); // 31 days old when the purge runs
    await runPurge();
    expect(await answerRows(x)).toHaveLength(1);
    expect(callsOf(x, 'purged')).toEqual([]);
    const [proc] = await itemsOf(x, INBOUND_PROCESS_KIND);
    expect(proc?.state).toBe('ready');
    // the protected row counts as left: the chain comes back for it
    expect(await readyPurge(x)).toHaveLength(1);

    await drain(fullPool);
    expect((await itemsOf(x, INBOUND_PROCESS_KIND))[0]?.state).toBe('done');
    expect(await contacts(x, phone)).toHaveLength(1);
    expect(await answerRows(x)).toEqual([]);
  });

  it('a CLAIMED processing item protects its answers too; released, the entry is processed into a Contact', async () => {
    const x = await newTenant('claimed');
    const phone = phoneOf();
    await accept(x, phone);
    await age(x, 40 * DAY);
    const [proc] = await itemsOf(x, INBOUND_PROCESS_KIND);
    const claimed = await pg.query(
      `update platform.work_item set state = 'claimed', claimed_by = 'someone-else', claimed_at = $2,
              lease_until = $3, attempt = attempt + 1
        where id = $1 and state = 'ready'`,
      [proc?.id, clock.now(), new Date(clock.now().getTime() + 30 * DAY)],
    );
    expect(claimed.rowCount).toBe(1);
    await runPurge();
    expect(await answerRows(x)).toHaveLength(1);
    expect(callsOf(x, 'purged')).toEqual([]);
    expect(await readyPurge(x)).toHaveLength(1);

    // the claim is given back (as a lost lease would be), and the entry is processed
    await pg.query(
      `update platform.work_item set state = 'ready', claimed_by = null, claimed_at = null, lease_until = null,
              not_before = $2
        where id = $1`,
      [proc?.id, clock.now()],
    );
    await drain(fullPool);
    expect(await contacts(x, phone)).toHaveLength(1);
    expect(await answerRows(x)).toEqual([]);
  });

  it('once the processing item is dead, the next run purges the answers', async () => {
    const x = await newTenant('dead');
    await accept(x, phoneOf());
    await age(x, 35 * DAY);
    await runPurge();
    expect(await answerRows(x)).toHaveLength(1);
    const [proc] = await itemsOf(x, INBOUND_PROCESS_KIND);
    await pg.query(
      `update platform.work_item set state = 'dead', finished_at = $2, last_error_code = 'lead_not_identified'
        where id = $1`,
      [proc?.id, clock.now()],
    );
    await runPurge();
    expect(await answerRows(x)).toEqual([]);
    expect(callsOf(x, 'purged').map((c) => c.info)).toEqual([{ tenantId: x.tn.tenantId, count: 1 }]);
    expect(await readyPurge(x)).toEqual([]);
  });

  it('the warning names only rows that will be purged: a 25-day-old row being processed is not counted', async () => {
    const x = await newTenant('warn');
    await accept(x, phoneOf());
    await age(x, 25 * DAY - (DAY + 60_000));
    await runPurge();
    expect(callsOf(x, 'expiring')).toEqual([]);
    // its item is dead now: the next run warns about it
    const [proc] = await itemsOf(x, INBOUND_PROCESS_KIND);
    await pg.query(`update platform.work_item set state = 'dead', finished_at = $2 where id = $1`, [
      proc?.id,
      clock.now(),
    ]);
    await runPurge();
    expect(callsOf(x, 'expiring').map((c) => c.info)).toEqual([{ tenantId: x.tn.tenantId, count: 1 }]);
    expect(await answerRows(x)).toHaveLength(1);
  });
});

describe('L3 a run deletes one batch; a full batch comes back minutes later', () => {
  it(`deletes ${HOSTED_ANSWERS_PURGE_BATCH} of ${HOSTED_ANSWERS_PURGE_BATCH + 2} old rows, re-arms in minutes, then deletes the rest and stops`, async () => {
    const x = await newTenant('batch');
    const n = HOSTED_ANSWERS_PURGE_BATCH + 2;
    await t.db.withTenant(x.tn.tenantId, async (tx) => {
      const subs = Array.from({ length: n }, (_, i) => `batch_${String(i).padStart(6, '0')}`);
      const entries = await tx.db
        .insertInto('inbound.inbox')
        .values(
          subs.map((s) => ({
            hosted_form_id: x.formId,
            system: 'hosted_form',
            vendor_event_id: `${x.formId}:${s}`,
            event_type: 'form.submitted',
            source: 'hosted_form',
            payload: JSON.stringify({ submission_id: s }),
          })),
        )
        .returning('id')
        .execute();
      await tx.db
        .insertInto('inbound.hosted_submission')
        .values(entries.map((e) => ({ inbox_id: e.id, answers: JSON.stringify({ fields: {} }) })))
        .execute();
      await scheduleHostedAnswersPurge(tx, purgeRegistry, clock, uuidv7());
    });
    await age(x, 60 * DAY);
    clock.advance(DAY + 60_000);
    await drain(purgePool); // the re-armed item is minutes away, so one run of this tenant
    expect(await answerRows(x)).toHaveLength(2);
    expect(callsOf(x, 'purged').map((c) => c.info)).toEqual([
      { tenantId: x.tn.tenantId, count: HOSTED_ANSWERS_PURGE_BATCH },
    ]);
    const [next] = await readyPurge(x);
    expect(new Date(next?.not_before as unknown as string).getTime()).toBe(
      clock.now().getTime() + HOSTED_ANSWERS_PURGE_SOON_MS,
    );

    clock.advance(HOSTED_ANSWERS_PURGE_SOON_MS + 1_000);
    await drain(purgePool);
    expect(await answerRows(x)).toEqual([]);
    expect(callsOf(x, 'purged').map((c) => c.info.count)).toEqual([HOSTED_ANSWERS_PURGE_BATCH, 2]);
    expect(await readyPurge(x)).toEqual([]);
  });

  it('a short re-arm brings an already waiting (day-later) item forward instead of being lost to the coalescing', async () => {
    const x = await newTenant('forward');
    await t.db.withTenant(x.tn.tenantId, (tx) =>
      scheduleHostedAnswersPurge(tx, purgeRegistry, clock, uuidv7()),
    );
    await t.db.withTenant(x.tn.tenantId, (tx) =>
      scheduleHostedAnswersPurge(tx, purgeRegistry, clock, uuidv7(), HOSTED_ANSWERS_PURGE_SOON_MS),
    );
    const waiting = await readyPurge(x);
    expect(waiting).toHaveLength(1);
    expect(new Date(waiting[0]?.not_before as unknown as string).getTime()).toBe(
      clock.now().getTime() + HOSTED_ANSWERS_PURGE_SOON_MS,
    );
    // a day-later arm never pushes it back
    await t.db.withTenant(x.tn.tenantId, (tx) =>
      scheduleHostedAnswersPurge(tx, purgeRegistry, clock, uuidv7()),
    );
    expect(new Date((await readyPurge(x))[0]?.not_before as unknown as string).getTime()).toBe(
      clock.now().getTime() + HOSTED_ANSWERS_PURGE_SOON_MS,
    );
    await pg.query(
      `update platform.work_item set state = 'done', finished_at = now() where tenant_id = $1 and kind = $2`,
      [x.tn.tenantId, HOSTED_ANSWERS_PURGE_KIND],
    );
  });
});

describe('M2 a purge item that ends in the dead letters arms the next run and is said', () => {
  it('fails every attempt (a database error), goes dead, alerts with ids and a code, a fresh item is armed; later the chain purges', async () => {
    const x = await newTenant('chain dead');
    await accept(x, phoneOf());
    // the entry's processing ended (dead), so only the purge can remove its answers
    const [proc] = await itemsOf(x, INBOUND_PROCESS_KIND);
    await pg.query(`update platform.work_item set state = 'dead', finished_at = $2 where id = $1`, [
      proc?.id,
      clock.now(),
    ]);
    await age(x, 45 * DAY);
    await pg.query(`create or replace function public.synthetic_purge_failure() returns trigger
                    language plpgsql as $$ begin raise exception 'synthetic purge failure'; end $$`);
    await pg.query(`create trigger synthetic_purge_failure before delete on inbound.hosted_submission
                    for each statement execute function public.synthetic_purge_failure()`);
    let deadId: string | undefined;
    try {
      clock.advance(DAY + 60_000);
      for (let i = 0; i < 20 && !deadId; i += 1) {
        await purgePool.runOnce();
        clock.advance(20 * 60_000);
        deadId = (await itemsOf(x, HOSTED_ANSWERS_PURGE_KIND)).find((it) => it.state === 'dead')?.id;
      }
      expect(deadId).toBeTruthy();
      // the hook runs after the dead state is committed, on its own: wait for the fresh item
      for (let i = 0; i < 50 && (await readyPurge(x)).length === 0; i += 1)
        await new Promise((r) => setTimeout(r, 20));
    } finally {
      await pg.query('drop trigger if exists synthetic_purge_failure on inbound.hosted_submission');
    }
    const fresh = await readyPurge(x);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.id).not.toBe(deadId);
    const dead = callsOf(x, 'dead');
    expect(dead).toHaveLength(1);
    expect(Object.keys(dead[0]?.info ?? {}).sort()).toEqual(['errorCode', 'tenantId', 'workItemId']);
    expect(dead[0]?.info.workItemId).toBe(deadId);
    expect(typeof dead[0]?.info.errorCode).toBe('string');
    for (const m of MARKS) expect(JSON.stringify(calls)).not.toContain(m);
    expect(await answerRows(x)).toHaveLength(1);

    await runPurge();
    expect(await answerRows(x)).toEqual([]);
    expect(callsOf(x, 'purged').map((c) => c.info)).toEqual([{ tenantId: x.tn.tenantId, count: 1 }]);
  });
});

describe('L2 the production alert over the root logger', () => {
  it("writes each line with the purged tenant's id, a count or a code, and no answer", () => {
    const lines: string[] = [];
    const root = createLogger({
      clock,
      destination: {
        write: (l: string) => {
          lines.push(l);
          return true;
        },
      } as never,
    });
    const metrics = new MetricsRegistry();
    const alert = purgeAlert(root, metrics);
    const tenantId = uuidv7();
    const workItemId = uuidv7();
    alert.purged({ tenantId, count: 4 });
    alert.expiring({ tenantId, count: 1 });
    alert.deadLettered?.({ tenantId, workItemId, errorCode: 'handler_error' });
    const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.map((e) => e.event)).toEqual([
      'inbound.hosted_answers_purged',
      'inbound.hosted_answers_expiring',
      'inbound.hosted_answers_purge_dead_lettered',
    ]);
    expect(events.every((e) => e.tenant_id === tenantId)).toBe(true);
    expect(events.some((e) => Array.isArray(e.dropped_fields))).toBe(false);
    expect(events[2]).toMatchObject({ ref_id: workItemId, error_code: 'handler_error' });
    const counters = metrics.snapshot().filter((m) => m.type === 'counter');
    expect(counters).toHaveLength(3);
  });

  it('audit L2: a re-arm that fails after a dead letter is said (ids and a counter), never silently dropped', async () => {
    const lines: string[] = [];
    const root = createLogger({
      clock,
      destination: {
        write: (l: string) => {
          lines.push(l);
          return true;
        },
      } as never,
    });
    const metrics = new MetricsRegistry();
    const registry = new WorkRegistry();
    const failingDb = {
      withTenant: async () => {
        throw new Error('synthetic: connection lost');
      },
    };
    registerHostedAnswersPurge(registry, {
      clock,
      db: failingDb as never,
      alert: purgeAlert(root, metrics),
    });
    const tenantId = uuidv7();
    const workItemId = uuidv7();
    registry
      .get(HOSTED_ANSWERS_PURGE_KIND)
      .onDeadLetter?.({ tenantId, id: workItemId } as never, 'handler_error');
    await new Promise((r) => setTimeout(r, 50));
    const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.map((e) => e.event)).toEqual([
      'inbound.hosted_answers_purge_dead_lettered',
      'inbound.hosted_answers_purge_rearm_failed',
    ]);
    expect(events[1]).toMatchObject({ tenant_id: tenantId, ref_id: workItemId });
    // the error text of the failed re-arm is never written
    expect(lines.join('\n')).not.toContain('connection lost');
  });

  it('audit L1: the stored answers carry the platform clock time, so storage and retention use one clock', async () => {
    const x = await newTenant('l1 clock');
    await accept(x, phoneOf());
    const rows = await pg.query<{ created_at: Date }>(
      'select created_at from inbound.hosted_submission where tenant_id = $1',
      [x.tn.tenantId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.created_at.getTime()).toBe(clock.now().getTime());
  });

  it('the API composition arms the kind but holds no alert of its own (the worker passes the real one)', () => {
    const k = runtime.registry.get(HOSTED_ANSWERS_PURGE_KIND);
    expect(k.pool).toBe('b');
    expect(typeof k.onDeadLetter).toBe('function');
  });
});
