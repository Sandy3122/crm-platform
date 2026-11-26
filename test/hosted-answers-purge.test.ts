// M5 gap 6 (docs/status/M5-CLOSE.md section 3 item 6): the answers of a website submission that never became a Contact
// live in `inbound.hosted_submission` with no Contact link, so an erasure cannot find them. Owner's default decision:
// they are deleted 30 days after they were stored, with a warning from day 23, and the deletion is said out loud (a
// lost lead). One work kind per tenant (`inbound.purge_hosted_answers`, pool b), armed in the transaction that stores a
// NEW answers row, re-armed one day later only while answers remain. Written before the code, from the decision; the
// module is src/platform/inbound/hosted-purge.ts.
//
// Criteria proved here (names follow the test titles):
//   C1 the kind declares every field, is registered by the production runtime, is valid
//   C2 a NEW accepted submission arms one waiting item for its tenant, a day later (both routes share the function);
//      two submissions, or eight at once, leave one waiting item; a resubmission and a refused one arm nothing
//   C3 a run deletes the rows stored more than 30 days ago in the item's tenant and nothing else; the boundary
//   C4 the warning counts rows 23 to 30 days old, once per run, never when there are none
//   C5 the alerts and the work item carry ids and counts only (log lines and metrics hold no answer)
//   C6 the item re-arms itself one day later only while answers remain; a second run is harmless
//   C7 a dead-lettered entry whose answers were purged goes dead again with `payload_unreadable`
//   C8 existing rules still hold: an erased person's submission keeps nothing, a processed one keeps its Contact
//   Platform clock as a parameter: every clock here is in 2031 while the database's own `now()` is today, so an
//   implementation that wrote `now()` in SQL instead of the clock parameter purges nothing and fails C3.
// Not covered: the worker's production wiring of `purgeAlert` (src/app/worker.ts) and the service-client route
// (`POST /v1/form-submissions`, which calls the same function). Synthetic data only.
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
  HOSTED_ANSWERS_PURGE_KIND,
  HOSTED_ANSWERS_TTL_DAYS,
  HOSTED_ANSWERS_WARN_DAYS,
  hostedAnswersPurgeKind,
  type PurgeAlert,
  purgeAlert,
  registerHostedAnswersPurge,
  scheduleHostedAnswersPurge,
} from '../src/platform/inbound/hosted-purge.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { INBOUND_PROCESS_KIND } from '../src/platform/inbound/process.ts';
import { LeadAdsError } from '../src/platform/leadads/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import { validateKind, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import {
  goodBody,
  ORIGIN_A,
  ORIGIN_B,
  phoneAE,
  phoneIN,
  type Rig,
  startRig,
} from './support/hosted-form-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TTL = 30 * DAY;
const HOURS = (n: number) => n * HOUR;

// planted values: none of them may ever appear in an alert, a log line, a metric or a work item
const MARK_NAME = 'Synthetic Purge Person Zulu';
const MARK_EMAIL = 'zulu.purge@example.invalid';
const MARK_PHONE = '+971500009901';
const MARKS = [MARK_NAME, MARK_EMAIL, MARK_PHONE, 'Zulu'];

const iso = (d: Date) => d.toISOString();
const asDate = (v: unknown) => new Date(v as string);

// ---------------------------------------------------------------------------------------------------------------------
// Part 1: the run itself. A registry with the purge kind ONLY (no inbox processing), planted rows aged through the
// postgres role against the platform clock, a swappable alert.
// ---------------------------------------------------------------------------------------------------------------------
describe('the purge run (real PostgreSQL, platform clock in 2031)', () => {
  const clock = new TestClock('2031-03-10T08:00:00Z');
  let t: TestDb;
  let pg: Client;
  let pool: WorkerPool;
  const registry = new WorkRegistry();
  type Call = { event: 'expiring' | 'purged'; tenantId: string; count: number };
  const calls: Call[] = [];
  const recorder: PurgeAlert = {
    expiring: (i) => calls.push({ event: 'expiring', ...i }),
    purged: (i) => calls.push({ event: 'purged', ...i }),
  };
  let current: PurgeAlert = recorder;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestDb();
    registerHostedAnswersPurge(registry, {
      clock,
      alert: { expiring: (i) => current.expiring(i), purged: (i) => current.purged(i) },
    });
    pool = new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'purge-t',
      concurrency: 2,
      random: () => 0,
    });
    pg = await t.raw('postgres');
  }, 60_000);
  afterAll(async () => t?.dispose());

  async function newTenant(label: string, country: 'AE' | 'IN' = 'AE') {
    const tn = await makeTenant(t.db, `Purge ${label} ${++seq}`, country);
    const formId = await t.db.withTenant(tn.tenantId, (tx) =>
      createHostedForm(tx, { formKey: `purge-${uuidv7()}`, allowedOrigins: ['https://clinic.example.com'] }),
    );
    return { tn, formId };
  }
  type T = Awaited<ReturnType<typeof newTenant>>;

  /** An answers row with its inbox entry, stored `storedAt` (set through the postgres role; null keeps the database's own time). */
  async function plant(x: T, storedAt: Date | null, answers?: Record<string, unknown>): Promise<string> {
    const n = ++seq;
    const sub = `plant_${String(n).padStart(6, '0')}`;
    const id = await t.db.withTenant(x.tn.tenantId, async (tx) => {
      const e = await tx.db
        .insertInto('inbound.inbox')
        .values({
          hosted_form_id: x.formId,
          system: 'hosted_form',
          vendor_event_id: `${x.formId}:${sub}`,
          event_type: 'form.submitted',
          source: 'hosted_form',
          payload: JSON.stringify({ submission_id: sub }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('inbound.hosted_submission')
        .values({
          inbox_id: e.id,
          answers: JSON.stringify(
            answers ?? {
              submission_id: sub,
              submitted_at: iso(clock.now()),
              fields: { full_name: [MARK_NAME], phone: [MARK_PHONE], email: [MARK_EMAIL] },
              consents: {},
            },
          ),
        })
        .execute();
      return e.id;
    });
    if (storedAt)
      await pg.query('update inbound.hosted_submission set created_at = $1 where inbox_id = $2', [
        storedAt,
        id,
      ]);
    return id;
  }
  const rowIds = (x: T) =>
    t.db.withTenant(x.tn.tenantId, async (tx) =>
      (await tx.db.selectFrom('inbound.hosted_submission').select('inbox_id').execute())
        .map((r) => r.inbox_id)
        .sort(),
    );
  const inboxCount = (x: T) =>
    t.db.withTenant(x.tn.tenantId, async (tx) =>
      Number(
        (
          await tx.db
            .selectFrom('inbound.inbox')
            .select((e) => e.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      ),
    );
  const items = (x: T) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .selectAll()
        .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
        .execute(),
    );
  const ready = async (x: T) => (await items(x)).filter((i) => i.state === 'ready');
  /** Arm the tenant's purge and move the clock to when it is due; answers are aged against the returned run time. */
  async function arm(x: T): Promise<Date> {
    await t.db.withTenant(x.tn.tenantId, (tx) => scheduleHostedAnswersPurge(tx, registry, clock, uuidv7()));
    clock.advance(DAY + 60_000);
    return clock.now();
  }
  async function drain() {
    for (let i = 0; i < 20; i += 1) if ((await pool.runOnce()).length === 0) return;
  }
  const callsOf = (x: T) => calls.filter((c) => c.tenantId === x.tn.tenantId);
  const ago = (runAt: Date, ms: number) => new Date(runAt.getTime() - ms);

  describe('C1 the kind', () => {
    it('exports the fixed names and numbers', () => {
      expect(HOSTED_ANSWERS_PURGE_KIND).toBe('inbound.purge_hosted_answers');
      expect(HOSTED_ANSWERS_TTL_DAYS).toBe(30);
      expect(HOSTED_ANSWERS_WARN_DAYS).toBe(7);
    });

    it('declares every field: pool b, a lease longer than its timeout, a dead-letter owner, no ordering key, held while paused', () => {
      const k = hostedAnswersPurgeKind({ clock });
      expect(k.name).toBe(HOSTED_ANSWERS_PURGE_KIND);
      expect(validateKind(k)).toEqual([]);
      expect(k.pool).toBe('b');
      expect(k.orderingKey).toBe('none');
      expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
      expect(k.deadLetterOwner).toBeTruthy();
      expect(k.expiry.kind).toBe('never');
      expect(k.pause).toEqual({ maintenance: 'hold', suspended: 'hold' });
      expect(k.retry.maxAttempts).toBeGreaterThanOrEqual(1);
      expect(typeof k.handler).toBe('function');
    });

    it('registerHostedAnswersPurge registers it once; a second registration is refused', () => {
      expect(registry.get(HOSTED_ANSWERS_PURGE_KIND).name).toBe(HOSTED_ANSWERS_PURGE_KIND);
      expect(() => registerHostedAnswersPurge(registry, { clock })).toThrow(/registered twice/);
    });
  });

  describe('C3 a run deletes what is older than 30 days, in its own tenant, and nothing else', () => {
    it('deletes rows stored more than 30 days ago, keeps younger ones, says the exact count, leaves the inbox alone', async () => {
      const x = await newTenant('delete');
      const runAt = await arm(x);
      const old1 = await plant(x, ago(runAt, 31 * DAY));
      const old2 = await plant(x, ago(runAt, 45 * DAY));
      const keep = [
        await plant(x, ago(runAt, 29 * DAY)),
        await plant(x, ago(runAt, 1 * DAY)),
        await plant(x, ago(runAt, 0)),
      ].sort();
      expect(await rowIds(x)).toHaveLength(5);
      await drain();
      expect(await rowIds(x)).toEqual(keep);
      expect(await rowIds(x)).not.toContain(old1);
      expect(await rowIds(x)).not.toContain(old2);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toEqual([
        { event: 'purged', tenantId: x.tn.tenantId, count: 2 },
      ]);
      // the inbox entries (ids and a payload with the submission id only) stay: five before, five after
      expect(await inboxCount(x)).toBe(5);
    });

    it('boundary: 29 days 23 hours is kept, 30 days 1 hour is deleted', async () => {
      const x = await newTenant('boundary');
      const runAt = await arm(x);
      const kept = await plant(x, ago(runAt, 29 * DAY + 23 * HOUR));
      await plant(x, ago(runAt, TTL + HOUR));
      await drain();
      expect(await rowIds(x)).toEqual([kept]);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toEqual([
        { event: 'purged', tenantId: x.tn.tenantId, count: 1 },
      ]);
    });

    it("uses the platform clock, not the database's: a row stored at the database's own time (years before this clock) is purged, one stored 29 days before the clock is kept", async () => {
      const x = await newTenant('clock');
      const runAt = await arm(x);
      const dbTime = await plant(x, null); // created_at = the real now(), in 2026 or earlier: far older than the 2031 clock
      const keep = await plant(x, ago(runAt, 29 * DAY));
      await drain();
      expect(await rowIds(x)).toEqual([keep]);
      expect(await rowIds(x)).not.toContain(dbTime);
    });

    it("isolation: A's run leaves B's identical old row; B's own run then deletes B's row and leaves A's young one", async () => {
      const A = await newTenant('iso A', 'AE');
      const B = await newTenant('iso B', 'IN');
      const runAt = await arm(A); // only A is armed
      const aOld = await plant(A, ago(runAt, 40 * DAY));
      const aYoung = await plant(A, ago(runAt, 2 * DAY));
      const bOld = await plant(B, ago(runAt, 40 * DAY));
      const bYoung = await plant(B, ago(runAt, 2 * DAY));
      await drain();
      expect(await rowIds(A)).toEqual([aYoung]);
      expect(await rowIds(A)).not.toContain(aOld);
      // B sees its own rows (the test cannot pass by seeing nothing) and they are untouched
      expect(await rowIds(B)).toEqual([bOld, bYoung].sort());
      expect(callsOf(A)).toEqual([{ event: 'purged', tenantId: A.tn.tenantId, count: 1 }]);
      expect(callsOf(B)).toEqual([]);
      expect(await items(B)).toEqual([]);

      const runBAt = await arm(B);
      expect(runBAt.getTime()).toBeGreaterThan(runAt.getTime());
      await drain();
      expect(await rowIds(B)).toEqual([bYoung]);
      expect(await rowIds(A)).toEqual([aYoung]);
      expect(callsOf(B).filter((c) => c.event === 'purged')).toEqual([
        { event: 'purged', tenantId: B.tn.tenantId, count: 1 },
      ]);
    });
  });

  describe('C4 the warning from day 23', () => {
    it('counts only the rows 23 to 30 days old, once per run, and does not purge them', async () => {
      const x = await newTenant('warn');
      const runAt = await arm(x);
      const young = await plant(x, ago(runAt, 22 * DAY)); // not in the window
      const w1 = await plant(x, ago(runAt, 24 * DAY));
      const w2 = await plant(x, ago(runAt, 26 * DAY));
      const w3 = await plant(x, ago(runAt, 29 * DAY));
      await plant(x, ago(runAt, 31 * DAY)); // purged, and not part of the warning
      await drain();
      expect(await rowIds(x)).toEqual([young, w1, w2, w3].sort());
      expect(callsOf(x).filter((c) => c.event === 'expiring')).toEqual([
        { event: 'expiring', tenantId: x.tn.tenantId, count: 3 },
      ]);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toEqual([
        { event: 'purged', tenantId: x.tn.tenantId, count: 1 },
      ]);
    });

    it('does not fire when no row is in the window, and not the purged alert when nothing was purged', async () => {
      const x = await newTenant('nowarn');
      const runAt = await arm(x);
      await plant(x, ago(runAt, 3 * DAY));
      await plant(x, ago(runAt, 10 * DAY));
      await plant(x, ago(runAt, 22 * DAY));
      await drain();
      expect(callsOf(x)).toEqual([]);
      expect(await rowIds(x)).toHaveLength(3);
    });

    it('a row seen in the window is kept until it is 30 days old, then deleted (the chain runs a day apart)', async () => {
      const x = await newTenant('aging');
      const id = await plant(x, new Date(clock.now().getTime() - 24 * DAY));
      await arm(x); // the row is now a little over 25 days old
      await drain();
      expect(await rowIds(x)).toEqual([id]);
      expect(callsOf(x)).toEqual([{ event: 'expiring', tenantId: x.tn.tenantId, count: 1 }]);

      clock.advance(4 * DAY + HOUR); // about 29 days 1 hour: still younger than 30 days
      await drain();
      expect(await rowIds(x)).toEqual([id]);
      expect(callsOf(x).filter((c) => c.event === 'expiring')).toHaveLength(2);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toEqual([]);

      clock.advance(DAY + 60_000); // about 30 days 2 hours
      await drain();
      expect(await rowIds(x)).toEqual([]);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toEqual([
        { event: 'purged', tenantId: x.tn.tenantId, count: 1 },
      ]);
      expect(await inboxCount(x)).toBe(1);
    });
  });

  describe('C5 the alerts say ids and counts only', () => {
    it('what the alert and the work item hold is a tenant id and a count: no answer, phone, e-mail or name', async () => {
      const x = await newTenant('ids');
      const runAt = await arm(x);
      await plant(x, ago(runAt, 40 * DAY));
      await plant(x, ago(runAt, 25 * DAY));
      await drain();
      expect(callsOf(x).length).toBeGreaterThan(0);
      for (const c of callsOf(x)) {
        const { event, ...info } = c;
        expect(Object.keys(info).sort()).toEqual(['count', 'tenantId']);
        expect(event === 'expiring' || event === 'purged').toBe(true);
      }
      const blob = JSON.stringify([callsOf(x), await items(x)]);
      for (const m of MARKS) expect(blob).not.toContain(m);
    });

    it('purgeAlert: one log line per event with the event code and the count and the tenant id, plus counters', () => {
      const lines: string[] = [];
      const log = createLogger({
        clock,
        destination: {
          write: (l: string) => {
            lines.push(l);
            return true;
          },
        } as never,
      }).with({ tenantId: 'platform', correlationId: 'purge-alert-test' });
      const metrics = new MetricsRegistry();
      const alert = purgeAlert(log, metrics);
      const tenantId = uuidv7();
      alert.purged({ tenantId, count: 3 });
      alert.expiring({ tenantId, count: 2 });
      const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const purged = events.find((e) => e.event === 'inbound.hosted_answers_purged');
      const expiring = events.find((e) => e.event === 'inbound.hosted_answers_expiring');
      expect(purged?.count).toBe(3);
      expect(expiring?.count).toBe(2);
      expect(JSON.stringify(purged)).toContain(tenantId);
      expect(JSON.stringify(expiring)).toContain(tenantId);
      expect(events.some((e) => Array.isArray(e.dropped_fields))).toBe(false); // every field is on the allow-list
      const counters = metrics.snapshot().filter((m) => m.type === 'counter');
      expect(counters.length).toBeGreaterThanOrEqual(2);
      expect(counters.every((m) => m.series.some((s) => (s.value ?? 0) > 0))).toBe(true);
    });

    it('a real run through purgeAlert puts no answer into the log lines or the metrics, and the counts are exact', async () => {
      const lines: string[] = [];
      const log = createLogger({
        clock,
        destination: {
          write: (l: string) => {
            lines.push(l);
            return true;
          },
        } as never,
      }).with({ tenantId: 'platform', correlationId: 'purge-run-test' });
      const metrics = new MetricsRegistry();
      current = purgeAlert(log, metrics);
      try {
        const x = await newTenant('logs');
        const runAt = await arm(x);
        await plant(x, ago(runAt, 33 * DAY));
        await plant(x, ago(runAt, 34 * DAY));
        await plant(x, ago(runAt, 27 * DAY));
        await drain();
        const mine = lines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((e) => JSON.stringify(e).includes(x.tn.tenantId));
        const purged = mine.find((e) => e.event === 'inbound.hosted_answers_purged');
        const expiring = mine.find((e) => e.event === 'inbound.hosted_answers_expiring');
        expect(purged?.count).toBe(2);
        expect(expiring?.count).toBe(1);
        const blob = `${lines.join('\n')}${JSON.stringify(metrics.snapshot())}`;
        for (const m of MARKS) expect(blob).not.toContain(m);
        expect(blob).not.toContain('inbound.hosted_submission');
      } finally {
        current = recorder;
      }
    });
  });

  describe('C6 the chain', () => {
    it('re-arms one day later while answers remain, one waiting item and no more; stops when none remain', async () => {
      const x = await newTenant('chain');
      const runAt = await arm(x);
      await plant(x, ago(runAt, 40 * DAY));
      const young = await plant(x, ago(runAt, 2 * DAY));
      await drain();
      const waiting = await ready(x);
      expect(waiting).toHaveLength(1);
      expect(asDate(waiting[0]?.not_before).getTime()).toBe(clock.now().getTime() + DAY);
      expect(waiting[0]?.dedupe_key).toBe('hosted_answers_purge');
      expect(await rowIds(x)).toEqual([young]);

      // the young row ages out; the run that deletes the last row does not arm another
      clock.advance(DAY + 60_000);
      clock.advance(29 * DAY);
      await drain();
      expect(await rowIds(x)).toEqual([]);
      expect(await ready(x)).toEqual([]);
      // and nothing runs any more for this tenant
      clock.advance(5 * DAY);
      const before = callsOf(x).length;
      await drain();
      expect(callsOf(x)).toHaveLength(before);
      expect(await ready(x)).toEqual([]);
    });

    it('a run for a tenant with no answers at all alerts nothing and does not arm again', async () => {
      const x = await newTenant('empty');
      await arm(x);
      await drain();
      expect(callsOf(x)).toEqual([]);
      expect(await ready(x)).toEqual([]);
      expect((await items(x)).map((i) => i.state)).toEqual(['done']);
    });

    it('running twice is harmless: the second run deletes nothing more, alerts nothing new and does not fail', async () => {
      const x = await newTenant('twice');
      const runAt = await arm(x);
      await plant(x, ago(runAt, 50 * DAY));
      const young = await plant(x, ago(runAt, 1 * DAY));
      await drain();
      const first = callsOf(x).length;
      expect(first).toBe(1);
      // a second item for the same tenant (a stray arm) runs at once
      await t.db.withTenant(x.tn.tenantId, (tx) => scheduleHostedAnswersPurge(tx, registry, clock, uuidv7()));
      // the chain's own waiting item and the stray one are one (deduped), so make the next day come
      clock.advance(DAY + 60_000);
      await drain();
      expect(await rowIds(x)).toEqual([young]);
      expect(callsOf(x).filter((c) => c.event === 'purged')).toHaveLength(1);
      expect((await items(x)).every((i) => i.state === 'done' || i.state === 'ready')).toBe(true);
      expect((await ready(x)).length).toBeLessThanOrEqual(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Part 2: arming, the dead letters and the existing rules, through the composed runtime (its own database, so its
// inbox-processing kind and the plain purge registry of part 1 never claim each other's items).
// ---------------------------------------------------------------------------------------------------------------------
describe('arming and processing through the composed runtime (real PostgreSQL, platform clock in 2031)', () => {
  const clock = new TestClock('2031-06-02T08:00:00Z');
  const keys = fingerprintKeys(randomBytes(32));
  let t: TestDb;
  let pg: Client;
  let runtime: ReturnType<typeof composeRuntime>;
  let pool: WorkerPool;
  let seq = 0;
  let phoneSeq = 0;
  const phoneOf = (country: 'AE' | 'IN' = 'AE') =>
    country === 'AE'
      ? `+971500009${String(++phoneSeq).padStart(3, '0')}`
      : `+91980009${String(++phoneSeq).padStart(4, '0')}`;
  const sub = () => `sub_${uuidv7()}`;
  const person = (phone: string) => [
    { key: 'full_name', values: [MARK_NAME] },
    { key: 'phone', values: [phone] },
  ];

  beforeAll(async () => {
    t = await createTestDb();
    runtime = composeRuntime(t.db, clock);
    runtime.inbound.leads = {
      resolve: async () => {
        throw new LeadAdsError('auth_failed');
      },
      intake: createLeadIntake({ clock, keys }),
    };
    pool = new WorkerPool(t.db, runtime.registry, clock, {
      pool: 'b',
      workerId: 'purge-rt',
      concurrency: 2,
      random: () => 0,
    });
    pg = await t.raw('postgres');
  }, 60_000);
  afterAll(async () => t?.dispose());

  async function newTenant(label: string, country: 'AE' | 'IN' = 'AE') {
    const tn = await makeTenant(t.db, `Purge RT ${label} ${++seq}`, country);
    const formId = await t.db.withTenant(tn.tenantId, async (tx) => {
      const id = await createHostedForm(tx, {
        formKey: `purge-rt-${uuidv7()}`,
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
  const accept = (
    x: T,
    submissionId: string,
    answers: { key: string; values: unknown[] }[],
    registry = runtime.registry,
  ) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      acceptHostedSubmission(
        tx,
        { clock, registry, correlationId: uuidv7() },
        { hostedFormId: x.formId, submissionId, answers, checkboxes: [] },
      ),
    );
  const purgeItems = (x: T) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .selectAll()
        .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
        .execute(),
    );
  const purgeReady = async (x: T) => (await purgeItems(x)).filter((i) => i.state === 'ready');
  const processItems = (x: T) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .select(['id', 'state', 'last_error_code', 'ref_id'])
        .where('kind', '=', INBOUND_PROCESS_KIND)
        .execute(),
    );
  const answerRows = (x: T) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      tx.db.selectFrom('inbound.hosted_submission').select('inbox_id').execute(),
    );
  const entries = (x: T) =>
    t.db.withTenant(x.tn.tenantId, (tx) =>
      tx.db.selectFrom('inbound.inbox').select(['id', 'processed']).execute(),
    );
  const contacts = (x: T, phone: string) =>
    t.db.withTenant(x.tn.tenantId, (tx) => findContactsByPoint(tx, { kind: 'phone', value: phone }));
  async function drain() {
    for (let i = 0; i < 30; i += 1) if ((await pool.runOnce()).length === 0) return;
  }
  /** answers stored "now" by the platform clock (the database default is its own time) */
  const stampNow = (x: T) =>
    pg.query('update inbound.hosted_submission set created_at = $1 where tenant_id = $2', [
      clock.now(),
      x.tn.tenantId,
    ]);

  describe('C1 production registration', () => {
    it('the composed runtime registers the purge kind, valid and in pool b', () => {
      const k = runtime.registry.get(HOSTED_ANSWERS_PURGE_KIND);
      expect(validateKind(k)).toEqual([]);
      expect(k.pool).toBe('b');
    });
  });

  describe('C2 arming', () => {
    it("a new accepted submission arms one waiting item for its tenant a day later, holding ids only; tenant B has none until B's own submission", async () => {
      const A = await newTenant('arm A', 'AE');
      const B = await newTenant('arm B', 'IN');
      const r = await accept(A, sub(), person(phoneOf('AE')));
      expect(r).toMatchObject({ kind: 'stored', duplicate: false });
      const items = await purgeReady(A);
      expect(items).toHaveLength(1);
      expect(asDate(items[0]?.not_before).getTime()).toBe(clock.now().getTime() + DAY);
      expect(items[0]?.dedupe_key).toBe('hosted_answers_purge');
      const blob = JSON.stringify(items);
      for (const m of MARKS) expect(blob).not.toContain(m);
      // isolation: B has none, A's item is invisible to B; then B's own submission arms B's own item (B can see its data)
      expect(await purgeItems(B)).toEqual([]);
      await accept(B, sub(), person(phoneOf('IN')));
      const bItems = await purgeReady(B);
      expect(bItems).toHaveLength(1);
      expect(bItems[0]?.id).not.toBe(items[0]?.id);
      expect(await purgeReady(A)).toHaveLength(1);
    });

    it('two submissions leave one waiting item per tenant', async () => {
      const x = await newTenant('dedupe');
      await accept(x, sub(), person(phoneOf()));
      await accept(x, sub(), person(phoneOf()));
      expect(await purgeReady(x)).toHaveLength(1);
      expect(await answerRows(x)).toHaveLength(2);
    });

    it('eight submissions at the same moment, repeated, still leave exactly one waiting item', async () => {
      for (let round = 0; round < 3; round += 1) {
        const x = await newTenant(`race ${round}`);
        const results = await Promise.all(
          Array.from({ length: 8 }, () => accept(x, sub(), person(phoneOf()))),
        );
        expect(results.every((r) => r.kind === 'stored' && !r.duplicate)).toBe(true);
        expect(await purgeReady(x)).toHaveLength(1);
        expect(await answerRows(x)).toHaveLength(8);
      }
    });

    it('a resubmission (the same submission id) stores nothing new and arms nothing', async () => {
      const x = await newTenant('resubmit');
      const id = sub();
      const phone = phoneOf();
      await accept(x, id, person(phone));
      // end the waiting item, so a second enqueue would show (dedupe would otherwise hide it)
      const gone = await pg.query(
        "update platform.work_item set state = 'done', finished_at = now() where tenant_id = $1 and kind = $2 and state = 'ready'",
        [x.tn.tenantId, HOSTED_ANSWERS_PURGE_KIND],
      );
      expect(gone.rowCount).toBe(1);
      const again = await accept(x, id, person(phone));
      expect(again).toMatchObject({ kind: 'stored', duplicate: true });
      expect(await purgeReady(x)).toEqual([]);
      expect(await answerRows(x)).toHaveLength(1);
    });

    it('a submission refused as not identified stores no answers and arms nothing', async () => {
      const x = await newTenant('noid');
      const r = await accept(x, sub(), [{ key: 'note', values: ['a note and no way to reach the person'] }]);
      expect(r).toEqual({ kind: 'not_identified' });
      expect(await purgeItems(x)).toEqual([]);
      expect(await answerRows(x)).toEqual([]);
    });

    // ASSUMPTION (the spec says "copy requests.ts"): a registry without the kind makes the arming a no-op instead of an
    // error, so the A10 proofs and the bare runtime keep accepting submissions.
    it('where the kind is not registered, arming does nothing and does not throw', async () => {
      const x = await newTenant('bare');
      const bare = new WorkRegistry();
      await expect(
        t.db.withTenant(x.tn.tenantId, (tx) => scheduleHostedAnswersPurge(tx, bare, clock, uuidv7())),
      ).resolves.toBeUndefined();
      expect(await purgeItems(x)).toEqual([]);
    });
  });

  describe('C7 a dead-lettered entry', () => {
    it('keeps its answers until the purge, and once purged a retry goes dead again with payload_unreadable: no crash, no Contact', async () => {
      const x = await newTenant('dead');
      const phone = phoneOf();
      const live = runtime.inbound.leads;
      // the intake cannot identify the person (a map that changed since the submit): the entry is kept for staff
      runtime.inbound.leads = {
        resolve: async () => {
          throw new LeadAdsError('auth_failed');
        },
        intake: { createLead: async () => ({ outcome: 'not_identified' as const }) },
      };
      try {
        await accept(x, sub(), person(phone));
        await stampNow(x);
        await drain();
        const [dead] = await processItems(x);
        expect(dead).toMatchObject({ state: 'dead', last_error_code: 'lead_not_identified' });
        // the answers are still there: nobody can erase them by Contact, which is the gap
        expect(await answerRows(x)).toHaveLength(1);
        // not purged early: the purge is due a day after the submission
        expect(await purgeReady(x)).toHaveLength(1);

        clock.advance(HOURS(24 * 31));
        await drain();
        expect(await answerRows(x)).toEqual([]);
        expect(await entries(x)).toHaveLength(1);
        expect((await entries(x))[0]?.processed).toBe(false);

        // the owner retries the dead letter: the answers are gone, so it is unreadable, and nothing is created
        const reset = await pg.query(
          `update platform.work_item set state = 'ready', not_before = $2, claimed_by = null, claimed_at = null,
                  lease_until = null, finished_at = null, failures = 0, attempt = 0
            where id = $1`,
          [dead?.id, clock.now()],
        );
        expect(reset.rowCount).toBe(1);
        await drain();
        expect((await processItems(x))[0]).toMatchObject({
          state: 'dead',
          last_error_code: 'payload_unreadable',
        });
        expect(await contacts(x, phone)).toEqual([]);
        expect((await entries(x))[0]?.processed).toBe(false);
        expect(await answerRows(x)).toEqual([]);
      } finally {
        runtime.inbound.leads = live;
      }
    });
  });

  describe('C8 the existing rules still hold', () => {
    it("an erased person's submission keeps nothing: processed, no answers row, no Contact; the armed purge then finds nothing and stops", async () => {
      const x = await newTenant('erased');
      const phone = phoneOf();
      await t.db.withTenant(x.tn.tenantId, (tx) =>
        recordErasure(
          { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
          keys,
          { entityType: 'contact', recordId: uuidv7(), phones: [phone] },
        ),
      );
      await accept(x, sub(), person(phone));
      await stampNow(x);
      await drain();
      expect((await entries(x))[0]?.processed).toBe(true);
      expect(await answerRows(x)).toEqual([]);
      expect(await contacts(x, phone)).toEqual([]);
      clock.advance(HOURS(24 * 2));
      await drain();
      expect(await purgeReady(x)).toEqual([]);
    });

    it('a processed submission became records: the purge never touches its Contact, and its answers row went at processing', async () => {
      const x = await newTenant('processed');
      const phone = phoneOf();
      await accept(x, sub(), person(phone));
      await stampNow(x);
      await drain();
      expect((await entries(x))[0]?.processed).toBe(true);
      expect(await answerRows(x)).toEqual([]);
      const before = await contacts(x, phone);
      expect(before).toHaveLength(1);
      clock.advance(HOURS(24 * 40));
      await drain();
      expect(await contacts(x, phone)).toEqual(before);
      expect(await purgeReady(x)).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Part 3: the production route. The public hosted-form route is mounted over the composed runtime with no hand
// registration, so this fails when composeRuntime does not register the purge kind or the route does not arm it.
// ---------------------------------------------------------------------------------------------------------------------
describe('C2 arming through the public hosted-form route (composed runtime, no hand registration)', () => {
  let rig: Rig;
  beforeAll(async () => {
    rig = await startRig();
  }, 90_000);
  afterAll(async () => rig?.stop());

  const purgeItems = (tn: Tenant) =>
    rig.t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .selectAll()
        .where('kind', '=', HOSTED_ANSWERS_PURGE_KIND)
        .where('state', '=', 'ready')
        .execute(),
    );

  it('a submission arms its own tenant one item a day later; a second one adds none; tenant B arms its own', async () => {
    const formA = await rig.makeForm(rig.A, { origins: [ORIGIN_A] });
    await rig.mapPhone(rig.A, formA.id, 'phone');
    const formB = await rig.makeForm(rig.B, { origins: [ORIGIN_B] });
    await rig.mapPhone(rig.B, formB.id, 'phone');
    expect(await purgeItems(rig.A)).toEqual([]);

    const one = await rig.send(formA.key, goodBody({}, phoneAE()), { origin: ORIGIN_A });
    expect(one.status, one.body).toBe(202);
    const itemsA = await purgeItems(rig.A);
    expect(itemsA).toHaveLength(1);
    expect(asDate(itemsA[0]?.not_before).getTime()).toBe(rig.clock.now().getTime() + DAY);
    const two = await rig.send(formA.key, goodBody({}, phoneAE()), { origin: ORIGIN_A });
    expect(two.status, two.body).toBe(202);
    expect(await purgeItems(rig.A)).toHaveLength(1);
    expect(await purgeItems(rig.B)).toEqual([]);

    const b = await rig.send(
      formB.key,
      goodBody({ fields: { full_name: 'Synthetic Person Bravo', phone: phoneIN() } }),
      { origin: ORIGIN_B },
    );
    expect(b.status, b.body).toBe(202);
    expect(await purgeItems(rig.B)).toHaveLength(1);
    expect(await purgeItems(rig.A)).toHaveLength(1);
  });
});
