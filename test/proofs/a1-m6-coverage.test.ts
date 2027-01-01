// Proof A1, M6 coverage (M6-03; claude/14 §2(a); PADR-003, 019). Every tenant table M6-03 adds
// (platform.workflow_version, platform.workflow_run_step; M16-08a2 adds the changed platform.workflow_run: its three Setup
// columns and the two unique indexes that count per Setup) has row level security enabled and forced with exactly
// the standard policy, each tenant holds rows in it, tenant B cannot see, change or remove tenant A's rows, and a
// row of tenant B cannot point at tenant A's workflow or run (the two-column foreign keys carry the tenant). The
// read view platform.rv_workflow_run_fact is checked separately: it is security_invoker, so it inherits
// platform.workflow_run's row security rather than declaring its own. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  type WorkflowDefinition,
} from '../../src/platform/automation/engine.ts';
import { createDraft, publishDraft } from '../../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../../src/platform/automation/registry.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { EventBus } from '../../src/platform/events/index.ts';
import { ProblemError } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

type Side = { tenantId: string; workflowId: string; runId: string };
// M16-08a2: platform.workflow_run is changed (setup_id, next_setup_id, setup_checked_at; two unique indexes): its row security and
// its isolation are proved again here, for the changed table
const EXPECTED = [
  'platform.workflow_version',
  'platform.workflow_run_step',
  'platform.usage_counter',
  'platform.workflow_run',
];
// the retention pruner deletes these (PADR-084), so crm_app holds DELETE: isolation is row security alone
// the pruner deletes old runs and their steps (so B's delete reaches none of A's rows by row security, not by a missing privilege)
// workflow_version: PADR-107 (owner approval 2026-12-31) gives crm_app DELETE, so a deleted automation takes its published
// versions with it; it still has no UPDATE (NEVER_UPDATED below): a published version is never rewritten
const DELETABLE = ['platform.workflow_run_step', 'platform.workflow_run', 'platform.workflow_version'];
const NEVER_UPDATED = ['platform.workflow_version'];
const clock = new TestClock('2026-11-28T08:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const automation = new AutomationRegistry();
automation.registerTrigger({
  name: 'a1m6.test_event',
  module: 'automation',
  eventType: 'a1m6.test_event',
  guards: ['record_state'],
  expiry: { dropAfterMs: 24 * 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  entityType: 'a1m6_entity',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'a1m6_act',
  module: 'automation',
  kind: 'send_message',
  guards: ['record_state'],
  expiry: { dropAfterMs: 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'automation',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
});
const executor: ActionExecutor = async () => {};
const bus = new EventBus(registry, clock);
const DEF: WorkflowDefinition = { steps: [{ id: 's1', type: 'action', action: 'send_message' }] };

let t: TestDb;
let A: Side;
let B: Side;

async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `a1m6-${name}@example.invalid`,
  });
  const actor = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, actor, ['workflows.manage', 'workflows.publish']);
  const { id: workflowId } = await t.db.withTenant(tn.tenantId, (tx) =>
    createDraft(tx, { access: createAccess({ tx, catalogue, actor, clock }), automation }, clock, {
      name: `a1m6-${name}-${uuidv7()}`,
      triggerEvent: 'a1m6.test_event',
      definition: DEF,
    }),
  );
  await t.db.withTenant(tn.tenantId, (tx) =>
    publishDraft(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor, clock }),
        automation,
        actor,
        correlationId: uuidv7(),
      },
      workflowId,
    ),
  );
  const entityId = uuidv7();
  await t.db.withTenant(tn.tenantId, (tx) =>
    bus.emit(tx, {
      type: 'a1m6.test_event',
      origin: 'user',
      entityType: 'a1m6_entity',
      entityId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
  for (let i = 0; i < 10; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: `a1m6-${name}`,
      concurrency: 2,
    }).runOnce();
    if (got.length === 0) break;
  }
  const runId = await t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select('id')
      .where('entity_id', '=', entityId)
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  // a workflow_run_step row of this run (M6-03 is schema-only for the writer; seed one directly for coverage)
  await t.db.withTenant(tn.tenantId, (tx) =>
    sql`insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
        values (${runId}, 's1', 'done', ${clock.now()})`.execute(tx.db),
  );
  return { tenantId: tn.tenantId, workflowId, runId };
}

/**
 * Inserts runs as the database owner (no tenant context), one transaction, and rolls it back: 'ok', or the SQL state of the first
 * refusal (23505 a unique rule, 23514 a check). The runs are tenant A's, on its workflow; what a row does not say is filled in.
 */
async function tryRuns(
  root: Awaited<ReturnType<TestDb['raw']>>,
  rows: Record<string, unknown>[],
): Promise<string> {
  await root.query('begin');
  try {
    for (const r of rows) {
      const v = {
        state: 'waiting',
        workflow_version: 1,
        entity_id: uuidv7(),
        trigger_event_id: uuidv7(),
        setup_id: null,
        next_setup_id: null,
        ...r,
      };
      await root.query(
        `insert into platform.workflow_run
           (tenant_id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version,
            origin, chain_depth, state, correlation_id, created_at, updated_at, setup_id, next_setup_id)
         values ($1, $2, $3, 'a1m6_entity', $4, $5, 1, 'user', 0, $6, $7, now(), now(), $8, $9)`,
        [
          A.tenantId,
          A.workflowId,
          v.workflow_version,
          v.entity_id,
          v.trigger_event_id,
          v.state,
          uuidv7(),
          v.setup_id,
          v.next_setup_id,
        ],
      );
    }
    return 'ok';
  } catch (e) {
    return String((e as { code?: string }).code);
  } finally {
    await root.query('rollback');
  }
}

beforeAll(async () => {
  t = await createTestDb();
  createWorkflowEngine({ clock, registry, bus, automation, executor });
  bus.subscribe({ consumer: 'a1-m6', eventTypes: ['a1m6.test_event'], kind: 'workflow.event' });
  A = await seed('A');
  B = await seed('B');
}, 60_000);
afterAll(async () => t?.dispose());

describe('A1 M6 tables (M6-03)', () => {
  it.each(EXPECTED)(
    '%s: row level security enabled and forced, exactly the standard policy, tenant_id NOT NULL',
    async (table) => {
      const [schema, name] = table.split('.');
      const root = await t.raw('postgres');
      const r = await root.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`,
        [schema, name],
      );
      expect(r.rows[0], table).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
        polname: 'tenant_isolation',
        expr: '(tenant_id = platform.current_tenant_id())',
        notnull: true,
      });
    },
  );

  it.each(EXPECTED)(
    '%s: each tenant sees its own rows only; tenant B cannot change or remove tenant A rows',
    async (table) => {
      const tbl = sql.raw(table);
      const rowsOf = (s: Side) =>
        t.db.withTenant(
          s.tenantId,
          async ({ db }) =>
            (await sql<{ tenant_id: string }>`select tenant_id from ${tbl} x`.execute(db)).rows,
        );
      const a = await rowsOf(A);
      const b = await rowsOf(B);
      expect(a.length, `${table}: tenant A has rows`).toBeGreaterThan(0);
      expect(b.length, `${table}: tenant B has rows`).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenantId]));
      const attempt = t.db.withTenant(B.tenantId, ({ db }) =>
        sql`delete from ${tbl} where tenant_id = ${A.tenantId}`.execute(db),
      );
      if (DELETABLE.includes(table)) {
        // the pruner (or, for workflow_version, the delete of an automation) deletes this table: tenant B's attempt
        // reaches none of A's rows (row security)
        expect(Number((await attempt).numAffectedRows ?? 0)).toBe(0);
      } else {
        // never deleted by the application: crm_app has no DELETE privilege at all, a stronger proof than
        // "deleted zero rows of A's"
        await expect(attempt).rejects.toThrow(/permission denied/);
      }
      if (NEVER_UPDATED.includes(table)) {
        // never rewritten, by any tenant: crm_app has no UPDATE privilege at all, not even on its own rows
        for (const s of [A, B]) {
          await expect(
            t.db.withTenant(s.tenantId, ({ db }) =>
              sql`update ${tbl} set tenant_id = tenant_id where tenant_id = ${A.tenantId}`.execute(db),
            ),
          ).rejects.toThrow(/permission denied/);
        }
      }
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );

  it("tenant B cannot create a workflow_version or workflow_run_step naming tenant A's workflow or run (two-column foreign keys)", async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into platform.workflow_version
              (workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
            values (${A.workflowId}, 99, '{"steps":[]}', 'a1m6.other_event', false,
                    ${'0'.repeat(64)}, ${clock.now()})`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
            values (${A.runId}, 's1', 'done', ${clock.now()})`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('without a tenant context neither table is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select (select count(*) from platform.workflow_version)
                            + (select count(*) from platform.workflow_run_step)
                            + (select count(*) from platform.workflow_run)
                            + (select count(*) from platform.usage_counter) as n`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });

  it('rv_workflow_run_fact (security_invoker) shows each tenant only its own runs, and crm_app has no write grant on it', async () => {
    const factsOf = (s: Side) =>
      t.db.withTenant(s.tenantId, async ({ db }) =>
        db.selectFrom('platform.rv_workflow_run_fact').select('tenant_id').execute(),
      );
    const a = await factsOf(A);
    const b = await factsOf(B);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenantId]));
    expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenantId]));
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`update platform.rv_workflow_run_fact set state = 'exited' where tenant_id = ${A.tenantId}`.execute(
          tx.db,
        ),
      ),
    ).rejects.toThrow(/permission denied|cannot update/);
  });

  it('rv_workflow_run_fact exposes exactly ids and outcomes: no message text, no trigger or correlation ids', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select column_name from information_schema.columns
         where table_schema = 'platform' and table_name = 'rv_workflow_run_fact' order by ordinal_position`,
    );
    expect(r.rows.map((x: { column_name: string }) => x.column_name)).toEqual([
      'tenant_id',
      'id',
      'workflow_id',
      'workflow_version',
      'entity_type',
      'entity_id',
      'origin',
      'chain_depth',
      'state',
      'reason',
      'created_at',
      'updated_at',
      'setup_id', // M16-08a2: which Setup the run is; the id of the Setup only, never its title or text
      'workflow_name', // PADR-107: the automation's own name (a setting), so the report keeps a deleted automation's name
    ]);
  });

  // ---- M16-08a2: the changed table platform.workflow_run -----------------------------------------------------------------
  it('workflow_run has the three Setup columns: nullable, no default, the right types; the id is 1 to 64 characters', async () => {
    const root = await t.raw('postgres');
    const cols = await root.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'platform' and table_name = 'workflow_run'
          and column_name in ('setup_id', 'next_setup_id', 'setup_checked_at') order by column_name`,
    );
    expect(cols.rows).toEqual([
      { column_name: 'next_setup_id', data_type: 'text', is_nullable: 'YES', column_default: null },
      {
        column_name: 'setup_checked_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
      { column_name: 'setup_id', data_type: 'text', is_nullable: 'YES', column_default: null },
    ]);
    for (const [column, value, ok] of [
      ['setup_id', '', false],
      ['setup_id', 'x'.repeat(65), false],
      ['setup_id', 'x'.repeat(64), true],
      ['next_setup_id', '', false],
      ['next_setup_id', 'x'.repeat(65), false],
      ['next_setup_id', 'a', true],
    ] as const) {
      const outcome = await tryRuns(root, [{ [column]: value }]);
      expect(outcome, `${column} = ${value.length} characters`).toBe(ok ? 'ok' : '23514');
    }
  });

  it('the two unique indexes count per Setup, a missing Setup id counts as `setup_1`, and the old ones are gone', async () => {
    const root = await t.raw('postgres');
    const names = await root.query(
      `select indexname from pg_indexes where schemaname = 'platform' and tablename = 'workflow_run' order by 1`,
    );
    const have = names.rows.map((r: { indexname: string }) => r.indexname);
    expect(have).toContain('workflow_run_start_once');
    expect(have).toContain('workflow_run_one_active_setup');
    expect(have, 'the one-active rule that counted per record only is replaced').not.toContain(
      'workflow_run_one_active',
    );
    const old = await root.query(
      `select count(*)::int as n from pg_constraint
        where conrelid = 'platform.workflow_run'::regclass
          and conname = 'workflow_run_tenant_id_workflow_id_workflow_version_trigger_key'`,
    );
    expect(old.rows[0].n, 'the start-once rule that counted per event only is replaced').toBe(0);
    const def = (name: string) =>
      root
        .query('select indexdef from pg_indexes where schemaname = $1 and indexname = $2', ['platform', name])
        .then((r) => String(r.rows[0]?.indexdef));
    expect(await def('workflow_run_start_once')).toMatch(
      /UNIQUE.*tenant_id.*workflow_id.*workflow_version.*trigger_event_id.*COALESCE\(setup_id, 'setup_1'/s,
    );
    expect(await def('workflow_run_one_active_setup')).toMatch(
      /UNIQUE.*tenant_id.*workflow_id.*entity_id.*COALESCE\(setup_id, 'setup_1'.*WHERE.*state = 'waiting'/s,
    );

    const event = uuidv7();
    const record = uuidv7();
    const done = { state: 'completed' };
    // start once: the same event and Setup twice is refused (an empty id counts as `setup_1`); another Setup is not
    expect(
      await tryRuns(root, [
        { ...done, trigger_event_id: event, setup_id: 's1' },
        { ...done, trigger_event_id: event, setup_id: 's1' },
      ]),
    ).toBe('23505');
    expect(
      await tryRuns(root, [
        { ...done, trigger_event_id: event, setup_id: 's1' },
        { ...done, trigger_event_id: event, setup_id: 's2' },
      ]),
    ).toBe('ok');
    expect(
      await tryRuns(root, [
        { ...done, trigger_event_id: event },
        { ...done, trigger_event_id: event, setup_id: 'setup_1' },
      ]),
    ).toBe('23505');
    expect(
      await tryRuns(root, [
        { ...done, trigger_event_id: event },
        { ...done, trigger_event_id: event, setup_id: 's2' },
      ]),
    ).toBe('ok');
    // one waiting run for each record AND Setup: a second one of the same Setup is refused (other event, other version too)
    const waiting = { state: 'waiting', entity_id: record };
    expect(
      await tryRuns(root, [
        { ...waiting, setup_id: 's1' },
        { ...waiting, setup_id: 's1' },
      ]),
    ).toBe('23505');
    expect(
      await tryRuns(root, [
        { ...waiting, setup_id: 's1', workflow_version: 1 },
        { ...waiting, setup_id: 's1', workflow_version: 2 },
      ]),
    ).toBe('23505');
    expect(await tryRuns(root, [{ ...waiting }, { ...waiting, setup_id: 'setup_1' }])).toBe('23505');
    // ... and two different Setups of the same record may both wait (what the old rule refused)
    expect(
      await tryRuns(root, [
        { ...waiting, setup_id: 's1' },
        { ...waiting, setup_id: 's2' },
      ]),
    ).toBe('ok');
    // a run that is not waiting does not hold its place
    expect(
      await tryRuns(root, [
        { ...waiting, state: 'completed', setup_id: 's1' },
        { ...waiting, setup_id: 's1' },
      ]),
    ).toBe('ok');
  });

  it("tenant B cannot create a workflow_run naming tenant A's workflow, with or without a Setup (two-column foreign key); each side keeps its own runs", async () => {
    for (const setup_id of [null, 's1']) {
      await expect(
        t.db.withTenant(B.tenantId, (tx) =>
          sql`insert into platform.workflow_run
                (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin,
                 chain_depth, correlation_id, created_at, updated_at, setup_id)
              values (${A.workflowId}, 1, 'a1m6_entity', ${uuidv7()}, ${uuidv7()}, 1, 'user', 0, ${uuidv7()},
                      ${clock.now()}, ${clock.now()}, ${setup_id})`.execute(tx.db),
        ),
      ).rejects.toThrow(/foreign key/);
    }
    // the run of tenant A answers tenant A only; B reads none of it, and still reads its own
    const runIdsOf = (s: Side) =>
      t.db.withTenant(s.tenantId, async ({ db }) =>
        (await db.selectFrom('platform.workflow_run').select('id').execute()).map((r) => r.id),
      );
    const [a, b] = [await runIdsOf(A), await runIdsOf(B)];
    expect(a).toContain(A.runId);
    expect(b).toContain(B.runId);
    expect(b).not.toContain(A.runId);
    expect(a).not.toContain(B.runId);
    const asB = await t.db.withTenant(B.tenantId, async ({ db }) =>
      db.selectFrom('platform.workflow_run').select('id').where('id', '=', A.runId).execute(),
    );
    expect(asB).toEqual([]);
  });

  it('a member without workflows.manage or workflows.publish is refused, and nothing is written', async () => {
    const bare = await addStaffMember(t.db, keys, {
      tenantId: A.tenantId,
      email: 'a1m6-bare@example.invalid',
    });
    const bareActor = { kind: 'membership' as const, id: bare.membershipId };
    const before = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('id').execute(),
    );
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        createDraft(
          tx,
          { access: createAccess({ tx, catalogue, actor: bareActor, clock }), automation },
          clock,
          {
            name: `a1m6-forbidden-${uuidv7()}`,
            triggerEvent: 'a1m6.test_event',
            definition: DEF,
          },
        ),
      ),
    ).rejects.toThrow(ProblemError);
    const after = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.workflow').select('id').execute(),
    );
    expect(after.length).toBe(before.length); // nothing was written by the refused call
  });
});
