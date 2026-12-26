// M11-02 (PADR-022, 082 point 2, 097): plans as data and the per-tenant plan. Written from the task's acceptance
// criteria and the approved plan (.orchestration/M11-02/03-plan.md) BEFORE the migration or the code exist: every
// test is red until `platform.plan`, `platform.tenant_plan`, the resolver and the operator command exist.
// Real PostgreSQL 18; synthetic data only.
//
// Interfaces assumed (the builder implements exactly these):
//   src/platform/limits/resolver.ts : createPlanResolver(db: Database): PlanResolver   (limitsFor(tenantId) -> PlanLimits)
//   src/platform/limits/admin.ts    : setTenantPlan(db, { tenantId, plan, overrides, actor: { operator, ticket }, confirm })
//        -> { applied: boolean; plan: string; overrides: Record<string, number>; limits: PlanLimits }
//        confirm false = dry run (nothing written, no audit row); confirm true = write + ONE audit row in the tenant.
//        Refusals throw SetPlanRefused (exported from the same file) with code 'unknown_plan' | 'unknown_limit' |
//        'override_out_of_bounds'; nothing is changed. tools/ops/set-plan.ts is a thin CLI over this function.
//
// Criteria (docs/build/TASKS-M11.md, M11-02), each with its tests below:
//   1. a tenant on plan 2 gets plan 2 limits in the automation allowance and the tag cap
//   2. an override outside the plan's bounds is refused by the command and by the trigger (real SQLSTATE)
//   3. isolation: read triple on tenant_plan, and the application role cannot write it
//   4. a tenant with no row resolves to plan 1 (never unlimited); provisioning creates the row
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTagDefinition, type TagCtx } from '../src/modules/contact/index.ts';
import { checkAutomationAllowance, periodOf } from '../src/platform/automation/usage.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { SetPlanRefused, setTenantPlan } from '../src/platform/limits/admin.ts';
import { LIMITS, type LimitName, PLANS } from '../src/platform/limits/index.ts';
import { createPlanResolver } from '../src/platform/limits/resolver.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-12-22T09:00:00Z');
const OPS = { operator: 'ops.handle', ticket: 'OPS-5001' };
const LIMIT_NAMES = Object.keys(LIMITS) as LimitName[];

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let resolver: ReturnType<typeof createPlanResolver>;
let A: Tenant; // never touched: stays on the provisioning default (plan 1)
let B: Tenant; // moved to plan 2
let C: Tenant; // plan 1 with a small tag-definition override
let D: Tenant; // the missing-row case
let E: Tenant; // the refusals

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  resolver = createPlanResolver(t.db);
  [A, B, C, D, E] = (await Promise.all(
    ['Plans A', 'Plans B', 'Plans C', 'Plans D', 'Plans E'].map((n) => makeTenant(t.db, n, 'AE')),
  )) as [Tenant, Tenant, Tenant, Tenant, Tenant];
}, 60_000);
afterAll(async () => t?.dispose());

const outcome = async (text: string, params: unknown[] = []): Promise<string> => {
  try {
    await root.query(text, params);
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const planRow = async (tenantId: string) =>
  (await root.query(`select plan_code, overrides from platform.tenant_plan where tenant_id = $1`, [tenantId]))
    .rows as { plan_code: string; overrides: Record<string, number> }[];
const boundsOf = async (plan: string) =>
  (await root.query(`select bounds from platform.plan where code = $1`, [plan])).rows[0]?.bounds as Record<
    string,
    { min: number; max: number }
  >;
const planAudits = async (tn: Tenant) =>
  (
    await root.query(
      `select action, data from platform.audit_log where tenant_id = $1 and action like 'tenant.plan%'`,
      [tn.tenantId],
    )
  ).rows as { action: string; data: Record<string, unknown> }[];
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => (e instanceof SetPlanRefused ? e.code : `other:${(e as Error).message}`),
  );

describe('the plan rows are the code values (seed)', () => {
  it("plan1 and plan2 hold today's PLANS values for every limit, with bounds that contain them", async () => {
    for (const p of ['plan1', 'plan2'] as const) {
      const r = await root.query(`select limits, bounds from platform.plan where code = $1`, [p]);
      expect(r.rows, p).toHaveLength(1);
      expect(r.rows[0].limits).toEqual(PLANS[p]);
      for (const n of LIMIT_NAMES) {
        const b = r.rows[0].bounds[n] as { min: number; max: number };
        expect(b.min, `${p}.${n}`).toBeLessThanOrEqual(PLANS[p][n]);
        expect(b.max, `${p}.${n}`).toBeGreaterThanOrEqual(PLANS[p][n]);
      }
    }
  });
});

describe('criterion 1: a tenant on plan 2 gets plan 2 limits', () => {
  it('the resolver answers plan 1 values for a fresh tenant and plan 2 values after the operator moves it', async () => {
    expect(await resolver.limitsFor(B.tenantId)).toEqual(PLANS.plan1);
    const r = await setTenantPlan(t.db, {
      tenantId: B.tenantId,
      plan: 'plan2',
      overrides: {},
      actor: OPS,
      confirm: true,
    });
    expect(r.applied).toBe(true);
    expect(await resolver.limitsFor(B.tenantId)).toEqual(PLANS.plan2);
    // tenant A did not move
    expect(await resolver.limitsFor(A.tenantId)).toEqual(PLANS.plan1);
  });

  it('the automation allowance uses the resolved plan: the same counter refuses plan 1 and still allows plan 2', async () => {
    const now = clock.now();
    const eightDaysAgo = new Date(now.getTime() - 8 * 86_400_000);
    // both tenants have used exactly the plan 1 budget (10,000) and have been over it for longer than the 7-day grace
    for (const tn of [A, B]) {
      await t.db.withTenant(tn.tenantId, async ({ db }) => {
        await sql`insert into platform.usage_counter (name, period, used, warned, over_since, updated_at)
          values ('automation_actions_month', ${periodOf(now)}::date, ${PLANS.plan1.automation_actions_month}, 100, ${eightDaysAgo}, ${now})`.execute(
          db,
        );
      });
    }
    const check = async (tn: Tenant, transactional = false) => {
      const plan = await resolver.limitsFor(tn.tenantId);
      return t.db.withTenant(tn.tenantId, (tx) => checkAutomationAllowance(tx, plan, now, transactional));
    };
    const a = await check(A);
    expect(a).toMatchObject({
      ok: false,
      limit: 'automation_actions_month',
      max: PLANS.plan1.automation_actions_month,
    });
    const b = await check(B);
    expect(b.ok).toBe(true); // plan 2: 50,000
    // a transactional message is never blocked, on either plan (unchanged rule, so the test cannot pass by blocking all)
    expect((await check(A, true)).ok).toBe(true);
  });

  it('the tag-definition cap uses the resolved plan, including an operator override', async () => {
    await setTenantPlan(t.db, {
      tenantId: C.tenantId,
      plan: 'plan1',
      overrides: { contact_tag_definitions: 2 },
      actor: OPS,
      confirm: true,
    });
    expect((await resolver.limitsFor(C.tenantId)).contact_tag_definitions).toBe(2);
    const registry = new WorkRegistry();
    const make = async (tn: Tenant, codeName: string) => {
      const plan = await resolver.limitsFor(tn.tenantId);
      return t.db.withTenant(tn.tenantId, (tx: TenantTx) => {
        const ctx: TagCtx = {
          tx,
          clock,
          registry,
          actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
          origin: 'user',
          plan,
        };
        return createTagDefinition(ctx, { code: codeName, label: `Label ${codeName}` });
      });
    };
    await make(C, 'one');
    await make(C, 'two');
    await expect(make(C, 'three')).rejects.toMatchObject({ code: 'plan_limit_reached' });
    // tenant A (no override, plan 1 = 200) takes the same third definition
    await make(A, 'one');
    await make(A, 'two');
    await expect(make(A, 'three')).resolves.toMatchObject({ code: 'three' });
  });

  it('a dry run changes nothing and writes no audit row; a real run writes exactly one audit row with ids and codes only', async () => {
    const before = await planRow(E.tenantId);
    const dry = await setTenantPlan(t.db, {
      tenantId: E.tenantId,
      plan: 'plan2',
      overrides: { staff: 60 },
      actor: OPS,
      confirm: false,
    });
    expect(dry.applied).toBe(false);
    expect(await planRow(E.tenantId)).toEqual(before);
    expect(await planAudits(E)).toHaveLength(0);
    await setTenantPlan(t.db, {
      tenantId: E.tenantId,
      plan: 'plan2',
      overrides: { staff: 60 },
      actor: OPS,
      confirm: true,
    });
    const rows = await planRow(E.tenantId);
    expect(rows).toEqual([{ plan_code: 'plan2', overrides: { staff: 60 } }]);
    expect((await resolver.limitsFor(E.tenantId)).staff).toBe(60);
    const audits = await planAudits(E);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]?.data)).not.toMatch(/@|\s/); // codes and numbers only
    // put E back for the refusal tests below
    await setTenantPlan(t.db, {
      tenantId: E.tenantId,
      plan: 'plan1',
      overrides: {},
      actor: OPS,
      confirm: true,
    });
  });
});

describe('criterion 2: an override outside the bounds is refused by the command and by the trigger', () => {
  it('the command refuses a value above the maximum, a negative value, an unknown limit and an unknown plan, and changes nothing', async () => {
    const bounds = (await boundsOf('plan1'))['locations'] as { min: number; max: number };
    const before = await planRow(E.tenantId);
    const run = (plan: string, overrides: Record<string, number>) =>
      code(setTenantPlan(t.db, { tenantId: E.tenantId, plan, overrides, actor: OPS, confirm: true }));
    expect(await run('plan1', { locations: bounds.max + 1 })).toBe('override_out_of_bounds');
    expect(await run('plan1', { locations: bounds.min - 1 })).toBe('override_out_of_bounds');
    expect(await run('plan1', { not_a_limit: 5 })).toBe('unknown_limit');
    expect(await run('plan9', {})).toBe('unknown_plan');
    expect(await planRow(E.tenantId)).toEqual(before);
    expect(await planAudits(E)).toHaveLength(1 + 1); // the two earlier real runs of this file; refusals wrote none
    // the same refusal holds as a dry run (the check is not skipped when nothing is written)
    expect(
      await code(
        setTenantPlan(t.db, {
          tenantId: E.tenantId,
          plan: 'plan1',
          overrides: { locations: bounds.max + 1 },
          actor: OPS,
          confirm: false,
        }),
      ),
    ).toBe('override_out_of_bounds');
  });

  it('the command accepts the bounds themselves (min and max), so the refusals above are not a blanket no', async () => {
    const b = (await boundsOf('plan1'))['locations'] as { min: number; max: number };
    expect(
      await code(
        setTenantPlan(t.db, {
          tenantId: E.tenantId,
          plan: 'plan1',
          overrides: { locations: b.max },
          actor: OPS,
          confirm: true,
        }),
      ),
    ).toBe('accepted');
    expect(
      await code(
        setTenantPlan(t.db, {
          tenantId: E.tenantId,
          plan: 'plan1',
          overrides: { locations: b.min },
          actor: OPS,
          confirm: true,
        }),
      ),
    ).toBe('accepted');
    await setTenantPlan(t.db, {
      tenantId: E.tenantId,
      plan: 'plan1',
      overrides: {},
      actor: OPS,
      confirm: true,
    });
  });

  it('the trigger refuses a write straight in SQL: SQLSTATE 23514 for out of bounds and for an unknown limit, on insert and on update', async () => {
    const b = (await boundsOf('plan1'))['staff'] as { min: number; max: number };
    // update an existing row
    expect(
      await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
        E.tenantId,
        JSON.stringify({ staff: b.max + 1 }),
      ]),
    ).toBe('23514');
    expect(
      await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
        E.tenantId,
        JSON.stringify({ staff: b.min - 1 }),
      ]),
    ).toBe('23514');
    expect(
      await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
        E.tenantId,
        JSON.stringify({ not_a_limit: 1 }),
      ]),
    ).toBe('23514');
    // a plan change makes an existing override fall outside the NEW plan's bounds: the trigger checks against the row's plan
    const p2 = await boundsOf('plan2');
    const p1 = await boundsOf('plan1');
    if ((p2['staff'] as { max: number }).max !== (p1['staff'] as { max: number }).max) {
      // only when the two plans' bounds differ (the mentor default makes them differ); otherwise the case is vacuous
      expect(
        await outcome(
          `update platform.tenant_plan set plan_code = 'plan1', overrides = $2::jsonb where tenant_id = $1`,
          [E.tenantId, JSON.stringify({ staff: (p2['staff'] as { max: number }).max })],
        ),
      ).toBe('23514');
    }
    // insert of a new row (a tenant with no row yet): remove D's row first, then insert out of bounds
    await root.query(`delete from platform.tenant_plan where tenant_id = $1`, [D.tenantId]);
    expect(
      await outcome(
        `insert into platform.tenant_plan (tenant_id, plan_code, overrides, effective_from, updated_at, updated_by)
         values ($1, 'plan1', $2::jsonb, '2026-12-22', now(), 'ops.handle')`,
        [D.tenantId, JSON.stringify({ staff: b.max + 1 })],
      ),
    ).toBe('23514');
    expect(await planRow(D.tenantId)).toHaveLength(0);
    // the row itself stays unchanged after every refusal above
    expect((await planRow(E.tenantId))[0]?.overrides).toEqual({});
  });

  it('the trigger accepts an in-bounds override (mutation guard: it is not a blanket refusal)', async () => {
    const b = (await boundsOf('plan1'))['staff'] as { min: number; max: number };
    expect(
      await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
        E.tenantId,
        JSON.stringify({ staff: b.max }),
      ]),
    ).toBe('ok');
    expect(
      await outcome(`update platform.tenant_plan set overrides = '{}'::jsonb where tenant_id = $1`, [
        E.tenantId,
      ]),
    ).toBe('ok');
  });
});

describe('criterion 3: isolation of tenant_plan', () => {
  const count = (tenantId: string, where: string, params: unknown[] = []) =>
    t.db.withTenant(tenantId, async ({ db }) => {
      const r = await sql
        .raw<{ n: number }>(`select count(*)::int as n from platform.tenant_plan ${where}`)
        .execute(db);
      void params;
      return r.rows[0]?.n;
    });

  it("own row answers; another tenant's row and an unknown tenant answer nothing; the other tenant still sees its own", async () => {
    // own (B is on plan 2): the application role reads it
    const ownB = await t.db.withTenant(
      B.tenantId,
      async ({ db }) =>
        (await sql<{ plan_code: string }>`select plan_code from platform.tenant_plan`.execute(db)).rows,
    );
    expect(ownB).toEqual([{ plan_code: 'plan2' }]);
    // B asks for A's row by id: nothing (it answers like an unknown one)
    const aFromB = await t.db.withTenant(
      B.tenantId,
      async ({ db }) =>
        (await sql`select 1 from platform.tenant_plan where tenant_id = ${A.tenantId}`.execute(db)).rows,
    );
    expect(aFromB).toEqual([]);
    // A asks for B's row: nothing; A still sees its own plan 1 row (cannot pass by seeing nothing)
    const bFromA = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (await sql`select 1 from platform.tenant_plan where tenant_id = ${B.tenantId}`.execute(db)).rows,
    );
    expect(bFromA).toEqual([]);
    const ownA = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (await sql<{ plan_code: string }>`select plan_code from platform.tenant_plan`.execute(db)).rows,
    );
    expect(ownA).toEqual([{ plan_code: 'plan1' }]);
    // an unknown tenant id sees no rows at all
    expect(await count(randomUUID(), '')).toBe(0);
    // a full scan inside one tenant returns only that tenant's single row
    expect(await count(A.tenantId, '')).toBe(1);
    expect(await count(B.tenantId, '')).toBe(1);
  });

  it("the resolver of one tenant never returns another tenant's values", async () => {
    // B is plan 2, C has an override, A is plain plan 1: three different answers, each its own
    const [a, b, c] = await Promise.all([A, B, C].map((x) => resolver.limitsFor(x.tenantId)));
    expect(a?.automation_actions_month).toBe(PLANS.plan1.automation_actions_month);
    expect(b?.automation_actions_month).toBe(PLANS.plan2.automation_actions_month);
    expect(c?.contact_tag_definitions).toBe(2);
    expect(a?.contact_tag_definitions).toBe(PLANS.plan1.contact_tag_definitions);
  });

  it('the application role cannot insert, update or delete tenant_plan, nor delete or rename a plan, nor write one out of shape', async () => {
    const denied = (fn: (tx: TenantTx) => Promise<unknown>) =>
      expect(t.db.withTenant(B.tenantId, fn)).rejects.toMatchObject({ code: '42501' });
    await denied(({ db }) => sql`update platform.tenant_plan set plan_code = 'plan1'`.execute(db));
    await denied(({ db }) => sql`update platform.tenant_plan set overrides = '{}'::jsonb`.execute(db));
    await denied(({ db }) => sql`delete from platform.tenant_plan`.execute(db));
    await denied(({ db }) =>
      sql`insert into platform.tenant_plan (plan_code, effective_from, updated_at, updated_by)
          values ('plan2', '2026-12-22', now(), 'x')`.execute(db),
    );
    // M17-08 (PADR-097, PADR-102): the operator console's plan editor writes the catalogue as the application role,
    // limits and bounds only, and never a plan that drops a limit or leaves its bounds (platform.plan_guard, 23514);
    // deleting a plan stays denied
    await expect(
      t.db.withTenant(B.tenantId, ({ db }) => sql`update platform.plan set limits = '{}'::jsonb`.execute(db)),
    ).rejects.toMatchObject({ code: '23514' });
    await denied(({ db }) => sql`update platform.plan set code = 'plan7' where code = 'plan2'`.execute(db));
    await denied(({ db }) => sql`delete from platform.plan`.execute(db));
    // B's row is untouched
    expect((await planRow(B.tenantId))[0]?.plan_code).toBe('plan2');
    // and the application role CAN read the plan catalogue (so the denials above are about writing)
    const plans = await t.db.withPlatform(
      async ({ db }) => (await sql`select code from platform.plan`.execute(db)).rows,
    );
    expect(plans.length).toBeGreaterThanOrEqual(2);
  });

  it('the command is audited in the target tenant only', async () => {
    expect((await planAudits(B)).length).toBeGreaterThanOrEqual(1);
    expect(await planAudits(A)).toHaveLength(0); // A was never changed: no plan audit row leaks into it
  });
});

describe('criterion 4: no row resolves to plan 1; provisioning creates the row', () => {
  it('a tenant with no tenant_plan row resolves to the plan 1 values, never unlimited (also after it was on plan 2)', async () => {
    // D's row was removed in the trigger test; move it to plan 2 first to prove the fallback is plan 1, not "the last plan"
    await root.query(
      `insert into platform.tenant_plan (tenant_id, plan_code, overrides, effective_from, updated_at, updated_by)
       values ($1, 'plan2', '{}'::jsonb, '2026-12-22', now(), 'ops.handle')`,
      [D.tenantId],
    );
    expect(await resolver.limitsFor(D.tenantId)).toEqual(PLANS.plan2);
    await root.query(`delete from platform.tenant_plan where tenant_id = $1`, [D.tenantId]);
    expect(await planRow(D.tenantId)).toHaveLength(0);
    const limits = await resolver.limitsFor(D.tenantId);
    expect(limits).toEqual(PLANS.plan1);
    for (const n of LIMIT_NAMES) {
      expect(Number.isFinite(limits[n]), n).toBe(true);
      expect(limits[n], n).toBeGreaterThan(0);
    }
    // an id that is not a tenant at all behaves the same (plan 1)
    expect(await resolver.limitsFor(randomUUID())).toEqual(PLANS.plan1);
  });

  it('provisioning creates the plan 1 row with no overrides in its own transaction', async () => {
    for (const tn of [A, C, E]) expect(await planRow(tn.tenantId)).toHaveLength(1);
    const fresh = await makeTenant(t.db, 'Plans Fresh', 'IN');
    expect(await planRow(fresh.tenantId)).toEqual([{ plan_code: 'plan1', overrides: {} }]);
  });

  it('there is exactly one current row per tenant: a second plain insert is refused, an insert that does nothing on conflict keeps the first', async () => {
    const insert = (conflict: string) =>
      root.query(
        `insert into platform.tenant_plan (tenant_id, plan_code, overrides, effective_from, updated_at, updated_by)
         values ($1, 'plan1', '{}'::jsonb, '2026-12-22', now(), 'ops.handle') ${conflict}`,
        [B.tenantId],
      );
    expect(
      await outcome(
        `insert into platform.tenant_plan (tenant_id, plan_code, overrides, effective_from, updated_at, updated_by)
         values ($1, 'plan1', '{}'::jsonb, '2026-12-22', now(), 'ops.handle')`,
        [B.tenantId],
      ),
    ).toBe('23505');
    await insert('on conflict do nothing'); // what a repeated provisioning step does
    const rows = await planRow(B.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.plan_code).toBe('plan2'); // the operator's choice is not overwritten
  });
});

describe('review follow-up: rate limits are not overridable, non-numbers are refused, a missing row is repaired by the command', () => {
  const RATE_LIMITS = ['partner_api_per_minute', 'ui_per_minute', 'search_per_user_per_minute'] as const;

  it('the command refuses an override of any rate limit (not_overridable), on dry run and on confirm, and writes nothing', async () => {
    const before = await planRow(E.tenantId);
    const auditsBefore = (await planAudits(E)).length;
    for (const name of RATE_LIMITS) {
      for (const confirm of [false, true]) {
        expect(
          await code(
            setTenantPlan(t.db, {
              tenantId: E.tenantId,
              plan: 'plan1',
              overrides: { [name]: 100 },
              actor: OPS,
              confirm,
            }),
          ),
          `${name} confirm=${confirm}`,
        ).toBe('not_overridable');
      }
    }
    expect(await planRow(E.tenantId)).toEqual(before);
    expect(await planAudits(E)).toHaveLength(auditsBefore);
  });

  it('the trigger refuses a rate-limit override written straight in SQL (23514), while an allowance override still passes', async () => {
    for (const name of RATE_LIMITS) {
      expect(
        await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
          E.tenantId,
          JSON.stringify({ [name]: 100 }),
        ]),
        name,
      ).toBe('23514');
    }
    expect(
      await outcome(
        `update platform.tenant_plan set overrides = '{"staff": 55}'::jsonb where tenant_id = $1`,
        [E.tenantId],
      ),
    ).toBe('ok');
    await root.query(`update platform.tenant_plan set overrides = '{}'::jsonb where tenant_id = $1`, [
      E.tenantId,
    ]);
  });

  it('the trigger refuses a non-number override with 23514, never a cast error (22P02)', async () => {
    await root.query(`update platform.tenant_plan set overrides = '{}'::jsonb where tenant_id = $1`, [
      E.tenantId,
    ]);
    for (const bad of ['"5"', 'true', 'null', '[5]', '{"a":1}', '"abc"']) {
      expect(
        await outcome(`update platform.tenant_plan set overrides = $2::jsonb where tenant_id = $1`, [
          E.tenantId,
          `{"staff": ${bad}}`,
        ]),
        bad,
      ).toBe('23514');
    }
    expect((await planRow(E.tenantId))[0]?.overrides).toEqual({});
  });

  it('a tenant with no tenant_plan row gets exactly one row and exactly one audit row from a confirmed command', async () => {
    const tn = await makeTenant(t.db, 'Plans Repair', 'AE');
    await root.query(`delete from platform.tenant_plan where tenant_id = $1`, [tn.tenantId]);
    expect(await planRow(tn.tenantId)).toHaveLength(0);
    await setTenantPlan(t.db, {
      tenantId: tn.tenantId,
      plan: 'plan2',
      overrides: { staff: 60 },
      actor: OPS,
      confirm: true,
    });
    expect(await planRow(tn.tenantId)).toEqual([{ plan_code: 'plan2', overrides: { staff: 60 } }]);
    expect(await planAudits(tn)).toHaveLength(1);
    // repeating it does not make a second row
    await setTenantPlan(t.db, {
      tenantId: tn.tenantId,
      plan: 'plan2',
      overrides: { staff: 60 },
      actor: OPS,
      confirm: true,
    });
    expect(await planRow(tn.tenantId)).toHaveLength(1);
  });
});
