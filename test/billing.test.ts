// M11-06 (PADR-097, 066, 031): billing with the manual adapter: bundles, invoice records, renewal reminders, the
// decision-due list. Written from the task's criteria (docs/build/TASKS-M11.md, M11-06) and the approved plan
// (.orchestration/M11-06/03-plan.md), BEFORE the migration or the code exist: every test is red until
// `platform.tenant_bundle`, `platform.tenant_invoice`, `platform.invoice_number_seq`, `billing.view`, GET /v1/billing,
// the operator function `recordBundle` and the work kind `billing.renewal_sweep` exist.
// Real PostgreSQL 18; synthetic data only; time from the TestClock.
//
// Interfaces assumed (the plan names the pieces, not the exact signatures; see .orchestration/M11-06/05-tests.md):
//   src/platform/billing/admin.ts exports
//     recordBundle(db, { tenantId, termMonths: 3|6|12, startsOn: 'yyyy-mm-dd', amountMinor: number, currency: 'AED',
//                        paid: boolean, replacesBundleId?: string, actor: { operator, ticket }, confirm, clock })
//        -> { applied: boolean; ... }   confirm false = dry run; confirm true = bundle + invoice + ONE audit row.
//        A correction passes `replacesBundleId`: the old bundle and its invoice become 'void', new entries are written.
//        A term outside 3/6/12 rejects (before any write). tools/ops/record-bundle.ts is a thin CLI over it.
//   src/platform/billing/renewal.ts exports
//     BILLING_RENEWAL_SWEEP_KIND = 'billing.renewal_sweep'
//     billingKinds({ clock, registry: () => WorkRegistry, mailer, keys, appOrigin, notifyAdmins }): WorkKind[]
//        same dependencies as usageNoticeKinds; notifyAdmins(tx, { code, key, data? }) makes the admin_alert Task
//     armBillingRenewalSweep(tx, registry, clock, correlationId, notBefore?)   per tenant, coalesced like armUsageDailyNotice
//     listDecisionDue(db, clock): Promise<{ tenantId: string }[]>   tenants whose bundle ended with no successor
//   Mailer.sendAdminNotice({ to, kind: 'renewal_30' | 'renewal_7' | 'renewal_1', facts }) (facts: end date and link only)
//   GET /v1/billing (permission billing.view): { bundle: { ..., term_months, starts_on, ends_on, days_left,
//     payment_state } | null, invoices: [{ number, period_start, period_end, amount_minor, currency, state }] }
//
// Criteria (TASKS-M11.md, M11-06), each with its tests below:
//   1. controllable clock: reminders on exactly days -30, -7, -1, once each; none when a renewal bundle exists
//   2. bundle end: the tenant is on the decision-due list and its state stays `active`
//   3. isolation triple on /v1/billing; refused without billing.view; the app role cannot write bundles or invoices
//   4. no card-data column exists (schema check)
// Not covered here: the worker's hourly arming of the sweep for each tenant, the operator log alert
// `billing.decision_due`, the CLI wrappers, the screen, offboarding retention of invoices (M11-14).
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ALERT_TASK_TYPE, createTask } from '../src/modules/task/commands.ts';
import { recordBundle } from '../src/platform/billing/admin.ts';
import { manualPaymentProvider } from '../src/platform/billing/index.ts';
import {
  armBillingRenewalSweep,
  BILLING_RENEWAL_SWEEP_KIND,
  billingKinds,
  listDecisionDue,
} from '../src/platform/billing/renewal.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ensureTenantAdminRole, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { enqueue, WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const DAY = 86_400_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-5006' };
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let root: Awaited<ReturnType<TestDb['raw']>>;
const clock = new TestClock('2026-11-25T09:00:00Z');
const registry = buildRuntime(clock).registry;
const mail = new OutboxMailer();

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  root = await t.raw('postgres');
  for (const kind of billingKinds({
    clock,
    registry: () => registry,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
    notifyAdmins: async (tx, n) => {
      await createTask(
        {
          tx,
          clock,
          registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'system',
        },
        { typeCode: ADMIN_ALERT_TASK_TYPE, title: n.code, locationId: null, executionKey: n.key },
      );
    },
  }))
    registry.register(kind);
  api = await startApi(t.db, clock, { registry, permissions: platformPermissions() });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
interface World {
  tenant: Tenant;
  name: string;
  /** the two administrators' addresses (they hold billing.view) */
  admins: string[];
  /** a member without billing.view: must never be told */
  bystander: string;
}

async function world(label: string): Promise<World> {
  const name = `Billing ${label} ${++seq} Clinic`;
  const tenant = await makeTenant(t.db, name, 'AE');
  const make = async (who: string, perms: string[]) => {
    const email = `${label.toLowerCase().replace(/\W/g, '')}-${who}-${seq}@example.invalid`;
    const m = await addStaffMember(t.db, keys, { tenantId: tenant.tenantId, email });
    await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  };
  return {
    tenant,
    name,
    admins: [await make('admin1', ['billing.view']), await make('admin2', ['billing.view'])],
    bystander: await make('bystander', ['locations.view']),
  };
}

interface Rec {
  termMonths?: number;
  startsOn: string;
  amountMinor?: number;
  currency?: string;
  paid?: boolean;
  replacesBundleId?: string;
  confirm?: boolean;
}
const record = (tenantId: string, r: Rec) =>
  recordBundle(t.db, {
    tenantId,
    termMonths: r.termMonths ?? 12,
    startsOn: r.startsOn,
    amountMinor: r.amountMinor ?? 120_000,
    currency: r.currency ?? 'AED',
    paid: r.paid ?? true,
    ...(r.replacesBundleId ? { replacesBundleId: r.replacesBundleId } : {}),
    actor: OPS,
    confirm: r.confirm ?? true,
    clock,
  } as Parameters<typeof recordBundle>[1]);

interface BundleRow {
  id: string;
  term_months: number;
  starts_on: string;
  ends_on: string;
  payment_state: string;
  replaces_id: string | null;
}
interface InvoiceRow {
  id: string;
  number: string;
  bundle_id: string;
  amount_minor: string;
  currency: string;
  state: string;
  replaces_id: string | null;
}
const bundlesOf = async (tenantId: string) =>
  (
    await root.query(
      `select id, term_months, starts_on::text, ends_on::text, payment_state, replaces_id
         from platform.tenant_bundle where tenant_id = $1 order by starts_on, recorded_at`,
      [tenantId],
    )
  ).rows as BundleRow[];
const invoicesOf = async (tenantId: string) =>
  (
    await root.query(
      `select id, number::text, bundle_id, amount_minor::text, currency, state, replaces_id
         from platform.tenant_invoice where tenant_id = $1 order by number`,
      [tenantId],
    )
  ).rows as InvoiceRow[];

const sqlstate = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};

/** the daily sweep for the tenant, asked for now (the worker's own hourly arming is not relied on) */
const armSweep = (w: World) =>
  t.db.withTenant(w.tenant.tenantId, (tx) =>
    armBillingRenewalSweep(tx, registry, clock, uuidv7(), clock.now()),
  );

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `billing-${pool}`,
          concurrency: 4,
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

const renewalNotices = (w: World) =>
  mail.adminNotices.filter(
    (m) => [...w.admins, w.bystander].includes(m.to) && String(m.kind).startsWith('renewal_'),
  );
const alertTasks = async (w: World): Promise<number> =>
  t.db.withTenant(w.tenant.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*) as n from task.task where type_code = ${ADMIN_ALERT_TASK_TYPE}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Runs the sweep (twice a day, to prove "once") on each day from `from`, `days` days, and returns the reminder kinds
 * that went out on each day that had any, sorted.
 */
async function sweepDays(w: World, from: string, days: number, onDay?: (day: string) => Promise<void>) {
  clock.set(new Date(`${from}T09:00:00Z`));
  const sent: Record<string, string[]> = {};
  for (let i = 0; i < days; i++) {
    const day = dayOf(clock.now());
    if (onDay) await onDay(day);
    const before = renewalNotices(w).length;
    for (let run = 0; run < 2; run++) {
      await armSweep(w);
      await drain();
    }
    const fresh = renewalNotices(w)
      .slice(before)
      .map((m) => String(m.kind));
    if (fresh.length) sent[day] = fresh.sort();
    clock.advance(DAY);
  }
  return sent;
}

describe('criterion 1: renewal reminders on a controllable clock', () => {
  it('a 12-month bundle ending 2027-01-01: reminders on exactly days -30, -7 and -1, once each, to the billing viewers only', async () => {
    const w = await world('Renew');
    clock.set(new Date('2026-11-25T09:00:00Z'));
    await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2026-01-01' });
    expect((await bundlesOf(w.tenant.tenantId)).map((b) => b.ends_on)).toEqual(['2027-01-01']);

    const sent = await sweepDays(w, '2026-11-25', 45); // to 2027-01-08, past the end
    // each reminder to each administrator, on its own day and no other day (two sweeps per day changed nothing)
    expect(sent).toEqual({
      '2026-12-02': ['renewal_30', 'renewal_30'],
      '2026-12-25': ['renewal_7', 'renewal_7'],
      '2026-12-31': ['renewal_1', 'renewal_1'],
    });
    for (const kind of ['renewal_30', 'renewal_7', 'renewal_1']) {
      expect(
        renewalNotices(w)
          .filter((m) => m.kind === kind)
          .map((m) => m.to)
          .sort(),
        kind,
      ).toEqual([...w.admins].sort());
    }
    // the member without billing.view was never told (the test cannot pass by mailing everybody)
    expect(renewalNotices(w).some((m) => m.to === w.bystander)).toBe(false);
    // one admin_alert Task per reminder, not per sweep
    expect(await alertTasks(w)).toBe(3);
  });

  it('a renewal bundle recorded from the start sends no reminder; one recorded after day -30 stops the rest', async () => {
    const early = await world('Successor');
    clock.set(new Date('2027-11-25T09:00:00Z')); // later than the test before: the clock only moves forward
    await record(early.tenant.tenantId, { termMonths: 12, startsOn: '2027-01-01' });
    await record(early.tenant.tenantId, { termMonths: 12, startsOn: '2028-01-01' });
    expect(await sweepDays(early, '2027-11-25', 45)).toEqual({});
    expect(await alertTasks(early)).toBe(0);

    // mutation: the same tenant shape WITHOUT a successor does get reminders (the empty answer above is the rule)
    const late = await world('SuccessorLate');
    await record(late.tenant.tenantId, { termMonths: 12, startsOn: '2028-01-01' });
    const sent = await sweepDays(late, '2028-11-25', 45, async (day) => {
      if (day === '2028-12-10')
        await record(late.tenant.tenantId, { termMonths: 12, startsOn: '2029-01-01' });
    });
    expect(sent).toEqual({ '2028-12-02': ['renewal_30', 'renewal_30'] }); // -30 went; -7 and -1 did not
    expect(await alertTasks(late)).toBe(1);
  });

  it("two sweeps of one tenant running at the same moment send a day's reminder once (repeated)", async () => {
    for (let round = 0; round < 3; round++) {
      const w = await world(`Race${round}`);
      if (round === 0) clock.set(new Date('2029-12-25T09:00:00Z')); // day -7 of a bundle ending 2030-01-01
      await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2029-01-01' });
      // two sweep items with different dedupe keys, so the queue's own coalescing cannot hide a race
      await t.db.withTenant(w.tenant.tenantId, async (tx) => {
        for (const k of ['race-a', 'race-b'])
          await enqueue(tx, registry, clock, {
            kind: BILLING_RENEWAL_SWEEP_KIND,
            correlationId: uuidv7(),
            dedupeKey: k,
            notBefore: clock.now(),
          });
      });
      await Promise.all(
        [0, 1].flatMap((i) =>
          POOLS.map((pool) =>
            new WorkerPool(t.db, registry, clock, {
              pool,
              workerId: `race-${i}-${pool}`,
              concurrency: 4,
            }).runOnce(),
          ),
        ),
      );
      await drain();
      expect(
        renewalNotices(w).map((m) => m.kind),
        `round ${round}`,
      ).toEqual(['renewal_7', 'renewal_7']);
      expect(await alertTasks(w), `round ${round}`).toBe(1);
    }
  });
});

describe('criterion 2: a bundle that ended with no successor', () => {
  it('is on the decision-due list and the tenant stays active; a tenant with a successor is not listed', async () => {
    const noSuccessor = await world('DueNone');
    const withSuccessor = await world('DueNext');
    const running = await world('DueRunning');
    clock.set(new Date('2031-08-31T09:00:00Z'));
    await record(noSuccessor.tenant.tenantId, { termMonths: 3, startsOn: '2031-06-01' }); // ends 2031-09-01
    await record(withSuccessor.tenant.tenantId, { termMonths: 3, startsOn: '2031-06-01' });
    await record(withSuccessor.tenant.tenantId, { termMonths: 6, startsOn: '2031-09-01' });
    await record(running.tenant.tenantId, { termMonths: 12, startsOn: '2031-01-01' });
    const ids = async () => (await listDecisionDue(t.db, clock)).map((r) => r.tenantId);
    const stateOf = async (tenantId: string) =>
      (await root.query(`select state, state_changed_at from platform.tenant where id = $1`, [tenantId]))
        .rows[0] as { state: string; state_changed_at: Date };

    // the day before the end: nobody is due (the list is not "every bundle")
    expect(await ids()).not.toContain(noSuccessor.tenant.tenantId);
    const stateBefore = await stateOf(noSuccessor.tenant.tenantId);

    clock.set(new Date('2031-09-02T09:00:00Z'));
    const due = await ids();
    expect(due).toContain(noSuccessor.tenant.tenantId);
    expect(due).not.toContain(withSuccessor.tenant.tenantId);
    expect(due).not.toContain(running.tenant.tenantId);

    // the sweep and the list change nothing about the tenant: the state stays `active`, untouched
    await armSweep(noSuccessor);
    await drain();
    const stateAfter = await stateOf(noSuccessor.tenant.tenantId);
    expect(stateAfter.state).toBe('active');
    expect(stateAfter.state_changed_at).toEqual(stateBefore.state_changed_at);
    expect((await stateOf(withSuccessor.tenant.tenantId)).state).toBe('active');
  });
});

describe('criterion 3: GET /v1/billing', () => {
  interface Answer {
    bundle: {
      term_months: number;
      starts_on: string;
      ends_on: string;
      days_left: number;
      payment_state: string;
    } | null;
    invoices: { number: string | number; amount_minor: number | string; currency: string; state: string }[];
  }
  const cookieOf = async (tn: Tenant, perms: string[], label = 'viewer') => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: tn.tenantId,
      email: `${label}-${++seq}@example.invalid`,
    });
    return makeSession(t.db, tn.tenantId, m.membershipId, clock.now(), perms);
  };
  const get = (cookie: string | null, path = '/v1/billing') =>
    fetch(`${api.base}${path}`, { ...(cookie ? withSession(cookie) : {}), redirect: 'manual' });

  it("answers the caller's tenant (bundle, days left, invoices) and never another tenant's: isolation triple", async () => {
    clock.set(new Date('2032-12-22T09:00:00Z'));
    const A = await world('IsoA');
    const B = await world('IsoB');
    await record(A.tenant.tenantId, { termMonths: 12, startsOn: '2032-01-01', amountMinor: 120_000 }); // ends 2033-01-01
    const a = await cookieOf(A.tenant, ['billing.view']);
    const b = await cookieOf(B.tenant, ['billing.view']);

    const aBefore = (await (await get(a)).json()) as Answer;
    expect(aBefore.bundle).toMatchObject({
      term_months: 12,
      starts_on: '2032-01-01',
      ends_on: '2033-01-01',
      days_left: 10,
      payment_state: 'recorded_paid',
    });
    expect(aBefore.invoices).toHaveLength(1);
    expect(Number(aBefore.invoices[0]?.amount_minor)).toBe(120_000);
    // B has nothing yet: a clean answer, not A's
    const bEmpty = await get(b);
    expect(bEmpty.status).toBe(200);
    expect(((await bEmpty.json()) as Answer).invoices).toHaveLength(0);

    // B records a different bundle and invoice
    await record(B.tenant.tenantId, {
      termMonths: 6,
      startsOn: '2032-10-01',
      amountMinor: 777_777,
      currency: 'USD',
      paid: false,
    });
    const aAfter = (await (await get(a)).json()) as Answer;
    expect(aAfter).toEqual(aBefore); // B's bundle and invoice are not in A's answer
    expect(JSON.stringify(aAfter)).not.toContain('777777');

    // and B's own answer shows B's data (the check above cannot pass by an empty answer)
    const own = (await (await get(b)).json()) as Answer;
    expect(own.bundle).toMatchObject({
      term_months: 6,
      ends_on: '2033-04-01',
      payment_state: 'recorded_unpaid',
    });
    expect(own.invoices).toHaveLength(1);
    expect(Number(own.invoices[0]?.amount_minor)).toBe(777_777);
    expect(own.invoices[0]?.currency).toBe('USD');
    expect(Number(own.invoices[0]?.number)).not.toBe(Number(aBefore.invoices[0]?.number));

    // the tenant comes from the session: naming the other tenant changes nothing (refused or ignored)
    const sneaky = await get(a, `/v1/billing?tenant_id=${B.tenant.tenantId}`);
    if (sneaky.status === 200) expect(await sneaky.json()).toEqual(aBefore);
    else expect(sneaky.status).toBe(400);
  });

  it('is refused 403 without billing.view (401 without a session), and the Tenant admin role holds it', async () => {
    const w = await world('Perm');
    const without = await cookieOf(w.tenant, ['locations.view', 'usage.view']);
    const with_ = await cookieOf(w.tenant, ['billing.view']);
    const refused = await get(without);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code?: string }).code).toBeTruthy();
    expect((await get(null)).status).toBe(401);
    expect((await get(with_)).status).toBe(200);
    // the contract carries the path (a new path is additive for the oasdiff gate in GitHub CI; no new Problem code)
    expect(spec.paths['/v1/billing']?.get).toBeDefined();

    const tn = await makeTenant(t.db, `Billing Template ${++seq}`, 'AE');
    await ensureTenantAdminRole(t.db, {
      tenantId: tn.tenantId,
      membershipId: tn.adminMembershipId as string,
      catalogue: platformPermissions(),
    });
    const r = await root.query(
      `select count(*)::int as n from iam.role_permission rp
         join iam.role_assignment ra on ra.role_id = rp.role_id and ra.tenant_id = rp.tenant_id
        where rp.tenant_id = $1 and rp.permission = 'billing.view' and ra.membership_id is not null`,
      [tn.tenantId],
    );
    expect(r.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('the application role reads bundles and invoices but cannot insert, update or delete them (42501), and nothing changes', async () => {
    const w = await world('AppRole');
    await record(w.tenant.tenantId, { startsOn: '2026-12-01' });
    for (const table of ['platform.tenant_bundle', 'platform.tenant_invoice']) {
      const read = await t.db.withTenant(w.tenant.tenantId, (tx) =>
        sql<{ n: string }>`select count(*) as n from ${sql.raw(table)}`.execute(tx.db),
      );
      expect(Number(read.rows[0]?.n), `${table} readable`).toBe(1);
      expect(
        await sqlstate(() =>
          t.db.withTenant(w.tenant.tenantId, (tx) =>
            sql`insert into ${sql.raw(table)} (tenant_id) values (${w.tenant.tenantId})`.execute(tx.db),
          ),
        ),
        `${table} insert`,
      ).toBe('42501');
      expect(
        await sqlstate(() =>
          t.db.withTenant(w.tenant.tenantId, (tx) =>
            sql`update ${sql.raw(table)} set tenant_id = tenant_id`.execute(tx.db),
          ),
        ),
        `${table} update`,
      ).toBe('42501');
      expect(
        await sqlstate(() =>
          t.db.withTenant(w.tenant.tenantId, (tx) => sql`delete from ${sql.raw(table)}`.execute(tx.db)),
        ),
        `${table} delete`,
      ).toBe('42501');
    }
    expect(await bundlesOf(w.tenant.tenantId)).toHaveLength(1);
    expect(await invoicesOf(w.tenant.tenantId)).toHaveLength(1);
  });
});

describe('criterion 4: no card data', () => {
  it('no column of the bundle or invoice table is named like card, pan, cvv, expiry or iban', async () => {
    const forbidden = /card|pan|cvv|expiry|iban/i;
    for (const table of ['tenant_bundle', 'tenant_invoice']) {
      const cols = (
        await root.query(
          `select column_name from information_schema.columns where table_schema = 'platform' and table_name = $1`,
          [table],
        )
      ).rows.map((r) => r.column_name as string);
      expect(cols.length, `${table} exists with columns`).toBeGreaterThan(5);
      expect(
        cols.filter((c) => forbidden.test(c)),
        table,
      ).toEqual([]);
    }
    // mutation: the pattern does catch the column names it exists for
    for (const bad of ['card_number', 'pan', 'cvv', 'expiry_date', 'iban'])
      expect(forbidden.test(bad)).toBe(true);
  });
});

describe('the operator command and the invoice records', () => {
  it('a dry run writes nothing; a real run writes one bundle, one invoice and ONE audit row; a bad term is refused', async () => {
    const w = await world('Cmd');
    const audits = async () =>
      (
        await root.query(
          `select action, data from platform.audit_log where tenant_id = $1 and action ~ '(bundle|billing)'`,
          [w.tenant.tenantId],
        )
      ).rows as { action: string; data: unknown }[];
    expect((await record(w.tenant.tenantId, { startsOn: '2026-12-01', confirm: false })).applied).toBe(false);
    expect(await bundlesOf(w.tenant.tenantId)).toHaveLength(0);
    expect(await invoicesOf(w.tenant.tenantId)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);

    expect(
      (await record(w.tenant.tenantId, { startsOn: '2026-12-01', termMonths: 6, paid: false })).applied,
    ).toBe(true);
    const [bundle] = await bundlesOf(w.tenant.tenantId);
    expect(bundle).toMatchObject({
      term_months: 6,
      starts_on: '2026-12-01',
      ends_on: '2027-06-01',
      payment_state: 'recorded_unpaid',
    });
    const [invoice] = await invoicesOf(w.tenant.tenantId);
    expect(invoice).toMatchObject({
      bundle_id: bundle?.id,
      amount_minor: '120000',
      currency: 'AED',
      state: 'issued',
    });
    expect(await audits()).toHaveLength(1);

    // refusals: before anything is written, and by the database check too (23514), so a second path cannot slip a term in
    await expect(record(w.tenant.tenantId, { startsOn: '2027-01-01', termMonths: 5 })).rejects.toThrow();
    await expect(record(w.tenant.tenantId, { startsOn: '2027-01-01', amountMinor: -1 })).rejects.toThrow();
    expect(await bundlesOf(w.tenant.tenantId)).toHaveLength(1);
    const copy = (over: Record<string, unknown>, table: string, id: string) =>
      root.query(
        `insert into ${table} select (jsonb_populate_record(null::${table}, to_jsonb(x) || $2::jsonb)).* from ${table} x where id = $1`,
        [id, JSON.stringify({ id: uuidv7(), ...over })],
      );
    expect(
      await sqlstate(() => copy({ term_months: 5 }, 'platform.tenant_bundle', bundle?.id as string)),
    ).toBe('23514');
    expect(
      await sqlstate(() => copy({ amount_minor: -5 }, 'platform.tenant_invoice', invoice?.id as string)),
    ).toBe('23514');
    expect(
      await sqlstate(() => copy({ currency: 'aed' }, 'platform.tenant_invoice', invoice?.id as string)),
    ).toBe('23514');
  });

  it('invoice numbers come from one platform-wide sequence: concurrent invoices of different tenants never share a number', async () => {
    const tenants = await Promise.all(['SeqA', 'SeqB', 'SeqC', 'SeqD', 'SeqE', 'SeqF'].map((l) => world(l)));
    // three rounds of six really concurrent recordings; each round a successor bundle (no overlap inside a tenant)
    for (const startsOn of ['2026-01-01', '2027-01-01', '2028-01-01'])
      await Promise.all(
        tenants.map((w, i) => record(w.tenant.tenantId, { startsOn, amountMinor: 1000 + i })),
      );
    const all = (await Promise.all(tenants.map((w) => invoicesOf(w.tenant.tenantId)))).flat();
    expect(all).toHaveLength(18);
    const numbers = all.map((i) => i.number);
    expect(new Set(numbers).size).toBe(18); // one sequence for every tenant
    // the same tenant cannot hold a number twice (unique (tenant_id, number)): a copied row is refused
    const dup = await sqlstate(() =>
      root.query(
        `insert into platform.tenant_invoice
           select (jsonb_populate_record(null::platform.tenant_invoice, to_jsonb(x) || $2::jsonb)).*
             from platform.tenant_invoice x where id = $1`,
        [all[0]?.id, JSON.stringify({ id: uuidv7() })],
      ),
    );
    expect(dup).toBe('23505');
  });

  it('a correction is add-only: the old rows stay as stored, new rows point to them, and the answer shows the old invoice void and the new bundle current', async () => {
    const w = await world('Fix');
    await record(w.tenant.tenantId, {
      startsOn: '2032-12-01',
      termMonths: 3,
      amountMinor: 50_000,
      paid: false,
    });
    const [oldBundle] = await bundlesOf(w.tenant.tenantId);
    const [oldInvoice] = await invoicesOf(w.tenant.tenantId);
    await record(w.tenant.tenantId, {
      startsOn: '2032-12-01',
      termMonths: 3,
      amountMinor: 60_000,
      paid: true,
      replacesBundleId: oldBundle?.id as string,
    });
    const invoices = await invoicesOf(w.tenant.tenantId);
    const bundles = await bundlesOf(w.tenant.tenantId);
    expect(invoices).toHaveLength(2);
    expect(bundles).toHaveLength(2);
    // stored rows are never updated: the old ones read exactly as they were written
    expect(invoices.find((i) => i.id === oldInvoice?.id)).toEqual(oldInvoice);
    expect(bundles.find((b) => b.id === oldBundle?.id)).toEqual(oldBundle);
    expect(oldInvoice).toMatchObject({ state: 'issued', amount_minor: '50000' });
    const fresh = invoices.find((i) => i.id !== oldInvoice?.id);
    const freshBundle = bundles.find((b) => b.id !== oldBundle?.id);
    expect(fresh).toMatchObject({ state: 'issued', amount_minor: '60000', replaces_id: oldInvoice?.id });
    expect(fresh?.number).not.toBe(oldInvoice?.number); // a number is never reused
    expect(freshBundle).toMatchObject({ payment_state: 'recorded_paid', replaces_id: oldBundle?.id });

    // readers treat the replaced rows as void: GET /v1/billing shows it
    const m = await addStaffMember(t.db, keys, {
      tenantId: w.tenant.tenantId,
      email: `fix-viewer-${++seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, w.tenant.tenantId, m.membershipId, clock.now(), ['billing.view']);
    const res = await fetch(`${api.base}/v1/billing`, { ...withSession(cookie), redirect: 'manual' });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as {
      bundle: { payment_state: string; ends_on: string } | null;
      invoices: { number: string | number; amount_minor: number | string; state: string }[];
    };
    expect(answer.bundle).toMatchObject({ payment_state: 'recorded_paid', ends_on: '2033-03-01' });
    const byNumber = (n: string) => answer.invoices.find((i) => String(i.number) === n);
    expect(byNumber(oldInvoice?.number as string)).toMatchObject({ state: 'void' });
    expect(Number(byNumber(oldInvoice?.number as string)?.amount_minor)).toBe(50_000);
    expect(byNumber(fresh?.number as string)).toMatchObject({ state: 'issued' });
    expect(Number(byNumber(fresh?.number as string)?.amount_minor)).toBe(60_000);
  });
});

describe('review follow-ups: refusals that write nothing, append-only payments, no overlap', () => {
  const refusal = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'accepted';
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    }
  };
  const countAll = async (tenantId: string, table: string) =>
    Number(
      (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [tenantId])).rows[0]
        .n,
    );

  it("a correction naming another tenant's bundle is refused unknown_bundle, writes nothing, and the database foreign key refuses it too", async () => {
    const A = await world('XrefA');
    const B = await world('XrefB');
    await record(A.tenant.tenantId, { termMonths: 12, startsOn: '2034-01-01' });
    await record(B.tenant.tenantId, { termMonths: 12, startsOn: '2034-01-01' });
    const [aBundle] = await bundlesOf(A.tenant.tenantId);
    const [bBundle] = await bundlesOf(B.tenant.tenantId);
    const before = {
      bundles: await countAll(A.tenant.tenantId, 'platform.tenant_bundle'),
      invoices: await countAll(A.tenant.tenantId, 'platform.tenant_invoice'),
    };
    // the function: A's operator naming B's bundle is "unknown", exactly like a made-up id
    expect(
      await refusal(
        record(A.tenant.tenantId, { startsOn: '2035-01-01', replacesBundleId: bBundle?.id as string }),
      ),
    ).toBe('unknown_bundle');
    expect(
      await refusal(record(A.tenant.tenantId, { startsOn: '2035-01-01', replacesBundleId: uuidv7() })),
    ).toBe('unknown_bundle');
    expect(await countAll(A.tenant.tenantId, 'platform.tenant_bundle')).toBe(before.bundles);
    expect(await countAll(A.tenant.tenantId, 'platform.tenant_invoice')).toBe(before.invoices);
    expect(await bundlesOf(B.tenant.tenantId)).toHaveLength(1); // B is untouched
    // mutation: naming its own bundle is accepted, so the refusals above are the guard and not a broken input
    expect(
      await refusal(
        record(A.tenant.tenantId, { startsOn: '2035-01-01', replacesBundleId: aBundle?.id as string }),
      ),
    ).toBe('accepted');

    // the database: a provisioner insert with another tenant's replaces_id fails the composite foreign key (23503)
    const insertReplacing = (replacesId: string) =>
      sqlstate(() =>
        t.db.withProvisioner(A.tenant.tenantId, (tx) =>
          sql`insert into platform.tenant_bundle (term_months, starts_on, ends_on, payment_state, recorded_at, recorded_by, replaces_id)
                values (3, '2040-01-01', '2040-04-01', 'recorded_paid', now(), 'a1.test', ${replacesId})`.execute(
            tx.db,
          ),
        ),
      );
    expect(await insertReplacing(bBundle?.id as string)).toBe('23503');
    // mutation: the same row replacing a bundle of its own tenant passes the key
    const ownIds = (await bundlesOf(A.tenant.tenantId)).map((b) => b.id);
    const free = ownIds.find((id) => id !== aBundle?.id) as string; // the correction made above (not yet replaced itself)
    expect(await insertReplacing(free)).toBe('ok');
  });

  it('a bundle for an unknown tenant is refused unknown_tenant, on a dry run and with confirm, and nothing is written', async () => {
    const ghost = uuidv7();
    for (const confirm of [false, true])
      expect(await refusal(record(ghost, { startsOn: '2034-01-01', confirm })), `confirm ${confirm}`).toBe(
        'unknown_tenant',
      );
    expect(await countAll(ghost, 'platform.tenant_bundle')).toBe(0);
    expect(await countAll(ghost, 'platform.tenant_invoice')).toBe(0);
    expect(
      (await root.query(`select count(*)::int as n from platform.audit_log where tenant_id = $1`, [ghost]))
        .rows[0].n,
    ).toBe(0);
  });

  it('an overlapping bundle (not a correction) is refused overlapping_bundle; one that starts the day the last ends is accepted', async () => {
    const w = await world('Overlap');
    await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2036-01-01' }); // to 2037-01-01
    for (const startsOn of ['2036-06-01', '2036-01-01', '2035-08-01' /* 6 months: reaches into 2036-02-01 */])
      for (const confirm of [false, true])
        expect(
          await refusal(
            record(w.tenant.tenantId, { startsOn, termMonths: startsOn === '2035-08-01' ? 6 : 12, confirm }),
          ),
          `${startsOn} confirm ${confirm}`,
        ).toBe('overlapping_bundle');
    expect(await bundlesOf(w.tenant.tenantId)).toHaveLength(1);
    // a renewal that starts exactly when the current one ends does not overlap
    expect(await refusal(record(w.tenant.tenantId, { termMonths: 12, startsOn: '2037-01-01' }))).toBe(
      'accepted',
    );
    // a correction of the current bundle covers the same dates and is allowed
    const [current] = await bundlesOf(w.tenant.tenantId);
    expect(
      await refusal(
        record(w.tenant.tenantId, {
          termMonths: 12,
          startsOn: '2036-01-01',
          replacesBundleId: current?.id as string,
        }),
      ),
    ).toBe('accepted');
  });

  it('a payment is append-only: the invoice stays as issued (same number), GET /v1/billing shows recorded_paid, a second payment or a payment of a replaced bundle is refused', async () => {
    const w = await world('Pay');
    await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2038-01-01', paid: false });
    const [bundle] = await bundlesOf(w.tenant.tenantId);
    const [invoice] = await invoicesOf(w.tenant.tenantId);
    const m = await addStaffMember(t.db, keys, {
      tenantId: w.tenant.tenantId,
      email: `pay-viewer-${++seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, w.tenant.tenantId, m.membershipId, clock.now(), ['billing.view']);
    const answer = async () =>
      (await (
        await fetch(`${api.base}/v1/billing`, { ...withSession(cookie), redirect: 'manual' })
      ).json()) as {
        bundle: { payment_state: string } | null;
        invoices: { number: string | number; state: string }[];
      };
    expect((await answer()).bundle?.payment_state).toBe('recorded_unpaid');
    const payments = () => countAll(w.tenant.tenantId, 'platform.tenant_bundle_payment');
    expect(await payments()).toBe(0);

    const provider = manualPaymentProvider(t.db); // the one port; the manual adapter records the operator's payment
    const pay = (bundleId: string, confirm = true) =>
      provider.recordPayment({ tenantId: w.tenant.tenantId, bundleId, actor: OPS, confirm, clock });
    await pay(bundle?.id as string, false); // dry run writes nothing
    expect(await payments()).toBe(0);
    await pay(bundle?.id as string);
    expect(await payments()).toBe(1);
    // the invoice is exactly as issued, not voided; the stored bundle row is not updated either
    expect(await invoicesOf(w.tenant.tenantId)).toEqual([invoice]);
    expect(await bundlesOf(w.tenant.tenantId)).toEqual([bundle]);
    const now = await answer();
    expect(now.bundle?.payment_state).toBe('recorded_paid');
    expect(now.invoices.map((i) => [String(i.number), i.state])).toEqual([[invoice?.number, 'issued']]);

    // paying twice is refused and writes nothing
    expect(await refusal(pay(bundle?.id as string))).not.toBe('accepted');
    expect(await payments()).toBe(1);
    // a bundle recorded as paid cannot be paid again either
    await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2039-01-01', paid: true });
    const paidOne = (await bundlesOf(w.tenant.tenantId)).find((b) => b.starts_on === '2039-01-01');
    expect(await refusal(pay(paidOne?.id as string))).not.toBe('accepted');
    // a replaced bundle cannot be paid: the correction supersedes it
    await record(w.tenant.tenantId, { termMonths: 6, startsOn: '2040-01-01', paid: false });
    const toReplace = (await bundlesOf(w.tenant.tenantId)).find((b) => b.starts_on === '2040-01-01');
    await record(w.tenant.tenantId, {
      termMonths: 6,
      startsOn: '2040-01-01',
      paid: false,
      replacesBundleId: toReplace?.id as string,
    });
    expect(await refusal(pay(toReplace?.id as string))).not.toBe('accepted');
    expect(await payments()).toBe(1);
    // another tenant's bundle cannot be paid through this tenant
    const other = await world('PayOther');
    await record(other.tenant.tenantId, { termMonths: 12, startsOn: '2038-01-01', paid: false });
    const [otherBundle] = await bundlesOf(other.tenant.tenantId);
    expect(await refusal(pay(otherBundle?.id as string))).not.toBe('accepted');
    expect(await countAll(other.tenant.tenantId, 'platform.tenant_bundle_payment')).toBe(0);
  });
});

describe('no personal data in the reminder, the work item, the Task or the audit row', () => {
  it('the reminder facts carry no tenant name, address or amount; work items, Tasks and audit rows hold ids and codes only', async () => {
    const w = await world('Pii');
    clock.set(new Date('2033-12-25T09:00:00Z')); // day -7
    await record(w.tenant.tenantId, { termMonths: 12, startsOn: '2033-01-01', amountMinor: 1_234_567 });
    await armSweep(w);
    await drain();
    const notices = renewalNotices(w);
    expect(notices.map((m) => m.kind)).toEqual(['renewal_7', 'renewal_7']);

    const personal = [
      w.name,
      'Pii',
      ...[...w.admins, w.bystander].flatMap((e) => [e, e.split('@')[0] as string]),
    ];
    const clean = (what: string, text: string) => {
      for (const p of personal) expect(text, `${what} holds "${p}"`).not.toContain(p);
      expect(text, `${what} holds an address`).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]+/i);
    };
    for (const m of notices) {
      const facts = JSON.stringify(m.facts);
      expect(Object.keys(m.facts).length).toBeGreaterThan(0);
      clean(`${m.kind} facts`, facts);
      expect(facts, 'the end date is in the facts').toContain('2034-01-01');
      expect(facts, 'no amount in the mail').not.toMatch(/1234567|12345\.67|12,345/);
    }
    const items = await root.query(`select * from platform.work_item where tenant_id = $1`, [
      w.tenant.tenantId,
    ]);
    expect(items.rows.some((r) => r.kind === BILLING_RENEWAL_SWEEP_KIND)).toBe(true);
    clean('work items', JSON.stringify(items.rows));
    expect(JSON.stringify(items.rows), 'no amount in work items').not.toContain('1234567');
    const tasks = await root.query(`select * from task.task where tenant_id = $1`, [w.tenant.tenantId]);
    expect(tasks.rows.length).toBeGreaterThanOrEqual(1);
    clean('tasks', JSON.stringify(tasks.rows));
    const audit = await root.query(
      `select action, data, actor_id, entity_id from platform.audit_log where tenant_id = $1 and action ~ '(bundle|billing)'`,
      [w.tenant.tenantId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
    clean('audit', JSON.stringify(audit.rows));
    expect(JSON.stringify(audit.rows), 'no amount in audit rows').not.toContain('1234567');
  });
});
