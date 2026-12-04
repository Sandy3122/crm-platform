// M6 slice D: run history and its retention (M6-11), the monthly automation-action allowance (M6-09), and the real
// `blocked` run state. Criteria, each with its tests below:
//   H. a run's path is readable from history as ids and codes only; a step looked at twice leaves one line
//   R. step lines older than 90 days and finished runs older than 13 months are deleted (the run's action log and
//      lines with it), younger ones and every waiting run are kept; one tenant's pass never touches another's rows;
//      the pruner arms itself when a run starts and re-arms for the next due row
//   U. every performed action is counted in its own transaction, per tenant and month; warnings at 80/95/100 % are
//      raised once each per month; past the budget and its 7-day grace a non-transactional step is HELD under its own
//      expiry (sent when the allowance returns in time, dropped `expired` when not); a transactional one never stops
// The clock only moves forward in this file, so the tests that move it run in the order written.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  type EngineNotice,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { createDraft, publishDraft } from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { armHistoryPrune, HISTORY_PRUNE_KIND } from '../src/platform/automation/retention.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { seedWaitingRun } from './support/workflow-runs.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const automation = new AutomationRegistry();
const TRIGGERS = {
  short: 'm6d.short_event', // a non-transactional step, gone after 24 h
  long: 'm6d.long_event', // a non-transactional step, gone after 40 days
  note: 'm6d.note_event', // a transactional step
} as const;
for (const [name, eventType, ms] of [
  ['m6d_short', TRIGGERS.short, DAY],
  ['m6d_long', TRIGGERS.long, 40 * DAY],
  ['m6d_note', TRIGGERS.note, DAY],
] as const)
  automation.registerTrigger({
    name,
    module: 'automation',
    eventType,
    guards: ['record_state'],
    expiry: { dropAfterMs: ms },
    idempotencyKey: 'run_step_anchor',
    entityType: 'm6d_entity',
    onLateEvent: 'start',
  });
for (const [name, kind, transactional] of [
  ['m6d_msg', 'send_message', false],
  ['m6d_note', 'notify_staff', true],
  // a second, unmarked action of the same kind: it must not make the reminder's kind holdable (patient safety)
  ['m6d_other', 'notify_staff', false],
] as const)
  automation.registerAction({
    emits: [],
    noEmitReason: 'a test fixture publishes no business event',
    name,
    module: 'automation',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: HOUR },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'automation',
    pool: 'b',
    permissions: [],
    noPermissionReason: 'a test action with no real permission behind it',
    transactional,
  });

let planMax = 20;
const sent: string[] = [];
const executor: ActionExecutor = async (_tx, req) => {
  sent.push(req.key);
};
const bus = new EventBus(registry, clock);
const DEF = (action: 'send_message' | 'notify_staff'): WorkflowDefinition => ({
  steps: [{ id: 's1', type: 'action', action }],
});

let t: TestDb;
type Fx = { tenantId: string; actor: { kind: 'membership'; id: string } };

async function fixture(name: string): Promise<Fx> {
  const tn = await makeTenant(t.db, `m6d ${name}`, 'AE');
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m6d-${name}-${uuidv7()}@example.invalid`,
  });
  const actor = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tn.tenantId, actor, ['workflows.manage', 'workflows.publish']);
  return { tenantId: tn.tenantId, actor };
}

async function publish(fx: Fx, trigger: string, action: 'send_message' | 'notify_staff'): Promise<string> {
  const { id } = await t.db.withTenant(fx.tenantId, (tx) =>
    createDraft(tx, { access: createAccess({ tx, catalogue, actor: fx.actor, clock }), automation }, clock, {
      name: `m6d-${uuidv7()}`,
      triggerEvent: trigger,
      definition: DEF(action),
    }),
  );
  await t.db.withTenant(fx.tenantId, (tx) =>
    publishDraft(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: fx.actor, clock }),
        automation,
        actor: fx.actor,
        correlationId: uuidv7(),
      },
      id,
    ),
  );
  return id;
}

async function fire(fx: Fx, type: string): Promise<string> {
  const entityId = uuidv7();
  await t.db.withTenant(fx.tenantId, (tx) =>
    bus.emit(tx, {
      type,
      origin: 'user',
      entityType: 'm6d_entity',
      entityId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
  return entityId;
}

async function drain(pool: 'b' | 'd' = 'b'): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool,
      workerId: `m6d-${pool}`,
      concurrency: 4,
    }).runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}

const runOf = (fx: Fx, entityId: string) =>
  t.db.withTenant(fx.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.workflow_run')
      .select(['id', 'state', 'reason'])
      .where('entity_id', '=', entityId)
      .executeTakeFirstOrThrow(),
  );
const stepsOf = (fx: Fx, runId: string) =>
  t.db.withTenant(fx.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.workflow_run_step')
      .select(['step_id', 'outcome_code'])
      .where('run_id', '=', runId)
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  );
const counterOf = (fx: Fx) =>
  t.db.withTenant(fx.tenantId, async ({ db }) =>
    db
      .selectFrom('platform.usage_counter')
      .select(['name', 'period', 'used', 'warned'])
      .orderBy('period')
      .execute(),
  );
const warningsOf = async (fx: Fx): Promise<number[]> =>
  (
    await t.db.withTenant(fx.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select('data')
        .where('action', '=', 'usage.allowance_warning')
        .orderBy('id')
        .execute(),
    )
  ).map((r) => Number((r.data as { level: number }).level));
const notices: EngineNotice[] = [];
const actionLogCount = async (fx: Fx): Promise<number> =>
  (
    await t.db.withTenant(fx.tenantId, async ({ db }) =>
      db.selectFrom('platform.workflow_action_log').select('id').execute(),
    )
  ).length;

beforeAll(async () => {
  t = await createTestDb();
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: planMax }),
    // M6-07: where the engine's notices go. The real one makes an admin-alert Task; here they are collected, so a
    // test can see that a tenant admin is told its budget is running out (independent review, 2026-12-03).
    notify: async (_tx, n) => {
      notices.push(n);
    },
  });
  bus.subscribe({ consumer: 'm6d', eventTypes: Object.values(TRIGGERS), kind: 'workflow.event' });
}, 60_000);
afterAll(async () => t?.dispose());

describe('H: run history is ids and codes, once per step and outcome', () => {
  it('a finished run reads back as its step lines, codes only', async () => {
    planMax = 1000;
    const fx = await fixture('history');
    await publish(fx, TRIGGERS.short, 'send_message');
    const rec = await fire(fx, TRIGGERS.short);
    await drain();
    const run = await runOf(fx, rec);
    expect(run.state).toBe('completed');
    const lines = await stepsOf(fx, run.id);
    expect(lines).toEqual([{ step_id: 's1', outcome_code: 'done' }]);
    for (const l of lines) expect(l.outcome_code).toMatch(/^[a-z_]+$/); // a code, never text
  });
});

describe('U: the monthly automation allowance (M6-09)', () => {
  it('counts each performed action for its own tenant and month, and nobody else sees or writes the counter', async () => {
    planMax = 1000;
    const a = await fixture('count-a');
    const b = await fixture('count-b');
    await publish(a, TRIGGERS.short, 'send_message');
    for (let i = 0; i < 3; i++) await fire(a, TRIGGERS.short);
    await drain();
    expect(await counterOf(a)).toEqual([
      { name: 'automation_actions_month', period: expect.anything(), used: '3', warned: 0 },
    ]);
    expect(await counterOf(b)).toEqual([]); // another tenant's work never counted here
    // and tenant B cannot write a counter row for tenant A (row level security refuses the foreign tenant_id)
    await expect(
      t.db.withTenant(b.tenantId, (tx) =>
        sql`insert into platform.usage_counter (tenant_id, name, period, used, updated_at)
            values (${a.tenantId}, 'automation_actions_month', '2026-06-01', 99, ${clock.now()})`.execute(
          tx.db,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    expect((await counterOf(a))[0]?.used).toBe('3');
  });

  it('raises the 80, 95 and 100 percent warnings once each per month, and each one reaches a person', async () => {
    planMax = 20;
    notices.length = 0;
    const fx = await fixture('warn');
    await publish(fx, TRIGGERS.short, 'send_message');
    for (let i = 0; i < 21; i++) await fire(fx, TRIGGERS.short);
    await drain();
    // 16 = 80 %, 19 = 95 %, 20 = 100 %; the 21st (still inside the 7-day grace) crosses nothing new
    expect(await warningsOf(fx)).toEqual([80, 95, 100]);
    // M6-07 closed M6-09's open half: the warning is no longer only an audit row and a log line. One notice per
    // level, each with its own key, so the Task module makes one Task per level and no more.
    expect(notices.map((n) => n.code)).toEqual([
      'automation.allowance_warning',
      'automation.allowance_warning',
      'automation.allowance_warning',
    ]);
    expect(notices.map((n) => n.data.level)).toEqual([80, 95, 100]);
    expect(new Set(notices.map((n) => n.key)).size).toBe(3);
    // ids and numbers only: no name and no text travels with a notice (PADR-053)
    for (const n of notices) {
      expect(Object.keys(n.data).sort()).toEqual(['level', 'limit']);
      expect(n.runId).toMatch(/^[0-9a-f-]{36}$/);
    }
    const c = await counterOf(fx);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ used: '21', warned: 100 });
  });

  it('an exhausted allowance holds a follow-up under its own expiry, never stops a transactional step', async () => {
    planMax = 5;
    const fx = await fixture('grace');
    await publish(fx, TRIGGERS.short, 'send_message');
    await publish(fx, TRIGGERS.long, 'send_message');
    await publish(fx, TRIGGERS.note, 'notify_staff');
    // 5 actions reach 100 % (the grace starts); the 6th, still inside the grace, goes too
    for (let i = 0; i < 6; i++) await fire(fx, TRIGGERS.short);
    await drain();
    expect(await counterOf(fx)).toMatchObject([{ used: '6', warned: 100 }]);

    clock.advance(7 * DAY + HOUR); // the grace is over
    const sentBefore = sent.length;
    const heldShort = await fire(fx, TRIGGERS.short);
    const heldLong = await fire(fx, TRIGGERS.long);
    const reminder = await fire(fx, TRIGGERS.note);
    await drain();

    // the transactional step went out, whatever the budget; the two follow-ups wait
    expect(sent.length - sentBefore).toBe(1);
    expect((await runOf(fx, reminder)).state).toBe('completed');
    for (const rec of [heldShort, heldLong]) {
      const run = await runOf(fx, rec);
      expect(run.state).toBe('waiting');
      expect(await stepsOf(fx, run.id)).toEqual([{ step_id: 's1', outcome_code: 'held_allowance' }]);
    }
    const logged = await actionLogCount(fx);

    // a day later the short follow-up has outlived its own expiry: dropped and recorded, never sent late
    clock.advance(25 * HOUR);
    await drain();
    expect(await runOf(fx, heldShort)).toMatchObject({ state: 'dropped', reason: 'expired' });
    expect((await stepsOf(fx, (await runOf(fx, heldShort)).id)).map((s) => s.outcome_code)).toEqual([
      'held_allowance',
      'expired',
    ]);
    expect((await runOf(fx, heldLong)).state).toBe('waiting'); // 40 days: still worth sending
    expect(await actionLogCount(fx)).toBe(logged);

    // the next month the allowance is back: the long follow-up goes, counted in the new month
    clock.set(new Date('2026-07-01T06:00:00Z'));
    await drain();
    expect((await runOf(fx, heldLong)).state).toBe('completed');
    const months = await counterOf(fx);
    expect(months.map((m) => m.used)).toEqual(['7', '1']); // June (6 + the reminder), then July
  });
});

describe('R: retention (M6-11)', () => {
  /** makes the tenant's armed prune item due now (a pass is armed 90 days out when a run starts) */
  async function dueNow(fx: Fx): Promise<void> {
    const root = await t.raw('postgres');
    await root.query(
      `update platform.work_item set not_before = $1 where tenant_id = $2 and kind = $3 and state = 'ready'`,
      [clock.now(), fx.tenantId, HISTORY_PRUNE_KIND],
    );
  }
  const readyPrunes = async (fx: Fx) => {
    const root = await t.raw('postgres');
    return (
      await root.query(
        `select not_before from platform.work_item where tenant_id = $1 and kind = $2 and state = 'ready'`,
        [fx.tenantId, HISTORY_PRUNE_KIND],
      )
    ).rows as { not_before: Date }[];
  };

  it('starting a run arms one prune pass 90 days out, and a second run does not add another', async () => {
    planMax = 1000;
    const fx = await fixture('arm');
    await publish(fx, TRIGGERS.short, 'send_message');
    await fire(fx, TRIGGERS.short);
    await fire(fx, TRIGGERS.short);
    await drain(); // events become runs (the pruner is pool d, not drained here)
    const ready = await readyPrunes(fx);
    expect(ready).toHaveLength(1);
    expect(new Date(ready[0]?.not_before ?? 0).getTime()).toBe(clock.now().getTime() + 90 * DAY);
  });

  it('deletes step lines older than 90 days and keeps younger ones, for its own tenant only', async () => {
    planMax = 1000;
    const a = await fixture('prune-a');
    const b = await fixture('prune-b');
    const runs: Record<string, { run: string; rec: string }> = {};
    for (const fx of [a, b]) {
      await publish(fx, TRIGGERS.short, 'send_message');
      const rec = await fire(fx, TRIGGERS.short);
      await drain();
      runs[fx.tenantId] = { run: (await runOf(fx, rec)).id, rec };
      for (const [code, days] of [
        ['old_line', 91],
        ['young_line', 89],
      ] as const)
        await t.db.withTenant(fx.tenantId, (tx) =>
          sql`insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
              values (${runs[fx.tenantId]?.run}, 's9', ${code}, ${new Date(clock.now().getTime() - days * DAY)})`.execute(
            tx.db,
          ),
        );
    }
    await dueNow(a); // only A's pass is due
    await drain('d');
    const codes = async (fx: Fx) =>
      (await stepsOf(fx, runs[fx.tenantId]?.run ?? '')).map((s) => s.outcome_code);
    expect(await codes(a)).not.toContain('old_line');
    expect(await codes(a)).toContain('young_line');
    expect(await codes(a)).toContain('done'); // the run's own, newer line
    expect(await codes(b)).toContain('old_line'); // B's pass never ran, and A's never reached B
    // the pass re-armed itself for the next due line (the young one, 90 days after it was written)
    const next = await readyPrunes(a);
    expect(next).toHaveLength(1);
    expect(new Date(next[0]?.not_before ?? 0).getTime()).toBe(clock.now().getTime() - 89 * DAY + 90 * DAY);
  });

  it('deletes finished runs older than 13 months with their action log and lines, keeps younger and waiting runs', async () => {
    planMax = 1000;
    const fx = await fixture('prune-runs');
    await publish(fx, TRIGGERS.short, 'send_message');
    const old = await fire(fx, TRIGGERS.short);
    const young = await fire(fx, TRIGGERS.short);
    await drain();
    const oldRun = await runOf(fx, old);
    const youngRun = await runOf(fx, young);
    expect(await actionLogCount(fx)).toBe(2);
    const monthsAgo = (m: number) => {
      const d = new Date(clock.now());
      d.setUTCMonth(d.getUTCMonth() - m);
      return d;
    };
    const setAge = (id: string, when: Date) =>
      t.db.withTenant(fx.tenantId, (tx) =>
        sql`update platform.workflow_run set updated_at = ${when} where id = ${id}`.execute(tx.db),
      );
    await setAge(oldRun.id, new Date(monthsAgo(13).getTime() - DAY)); // 13 months and a day
    await setAge(youngRun.id, new Date(monthsAgo(13).getTime() + DAY)); // a day short of 13 months
    // an old run still WAITING is never pruned, whatever its age
    const root = await t.raw('postgres');
    const waiting = await seedWaitingRun(root, fx.tenantId, 'm6d_entity', uuidv7());
    await root.query(`update platform.workflow_run set updated_at = $1 where id = $2`, [
      monthsAgo(30),
      waiting.runId,
    ]);
    await dueNow(fx);
    await drain('d');

    const left = await t.db.withTenant(fx.tenantId, async ({ db }) =>
      db.selectFrom('platform.workflow_run').select(['id', 'state']).execute(),
    );
    expect(left.map((r) => r.id).sort()).toEqual([youngRun.id, waiting.runId].sort());
    expect(await actionLogCount(fx)).toBe(1); // the old run's line went with it
    expect(await stepsOf(fx, oldRun.id)).toEqual([]);
    expect((await stepsOf(fx, youngRun.id)).length).toBeGreaterThan(0);
  });

  it('arming keeps the EARLIER time: a pass re-arming while a run starts neither loses nor delays the sooner one', async () => {
    const fx = await fixture('arm-earliest');
    const at = (days: number) => new Date(clock.now().getTime() + days * DAY);
    const arm = (days: number) =>
      t.db.withTenant(fx.tenantId, (tx) => armHistoryPrune(tx, registry, clock, uuidv7(), at(days)));
    await arm(90);
    await arm(400); // a later ask (a 13-month run) never pushes the pass out
    expect((await readyPrunes(fx)).map((r) => new Date(r.not_before).getTime())).toEqual([at(90).getTime()]);
    await arm(1); // a sooner ask (the backlog re-arm) wins
    expect((await readyPrunes(fx)).map((r) => new Date(r.not_before).getTime())).toEqual([at(1).getTime()]);
  });

  it("another tenant's old finished run survives this tenant's pass, and a delete aimed at it reaches nothing", async () => {
    planMax = 1000;
    const a = await fixture('iso-a');
    const b = await fixture('iso-b');
    const runs: Record<string, string> = {};
    for (const fx of [a, b]) {
      await publish(fx, TRIGGERS.short, 'send_message');
      runs[fx.tenantId] = (
        await runOf(
          fx,
          await fire(fx, TRIGGERS.short).then(async (e) => {
            await drain();
            return e;
          }),
        )
      ).id;
      await t.db.withTenant(fx.tenantId, (tx) =>
        sql`update platform.workflow_run set updated_at = ${new Date(clock.now().getTime() - 500 * DAY)}`.execute(
          tx.db,
        ),
      );
    }
    // B's own delete statements aimed at A's rows reach none of them (row security, not the grant, is the wall now)
    for (const table of ['platform.workflow_run_step', 'platform.workflow_action_log']) {
      const r = await t.db.withTenant(b.tenantId, (tx) =>
        sql`delete from ${sql.raw(table)} where tenant_id = ${a.tenantId}`.execute(tx.db),
      );
      expect(Number(r.numAffectedRows ?? 0), table).toBe(0);
    }
    const gone = await t.db.withTenant(b.tenantId, (tx) =>
      sql`delete from platform.workflow_run where tenant_id = ${a.tenantId}`.execute(tx.db),
    );
    expect(Number(gone.numAffectedRows ?? 0)).toBe(0);
    await dueNow(a);
    await drain('d');
    const left = (fx: Fx) =>
      t.db.withTenant(fx.tenantId, async ({ db }) =>
        db.selectFrom('platform.workflow_run').select('id').execute(),
      );
    expect(await left(a)).toEqual([]); // A's old run went
    expect((await left(b)).map((r) => r.id)).toEqual([runs[b.tenantId]]); // B's stayed
    expect(await actionLogCount(b)).toBe(1);
  });

  it('crm_app cannot update an action log line, only delete it (the retention pass is the one that does)', async () => {
    const fx = await fixture('log-grant');
    await expect(
      t.db.withTenant(fx.tenantId, (tx) =>
        sql`update platform.workflow_action_log set action = 'x'`.execute(tx.db),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('R: only the retention pass deletes run history (the DELETE grants are narrow by convention)', () => {
  it('no source file but retention.ts deletes from workflow_run, workflow_run_step or workflow_action_log', () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (
          p.endsWith('.ts') &&
          /delete\s+from\s+platform\.workflow_(run|run_step|action_log)\b/i.test(readFileSync(p, 'utf8'))
        )
          hits.push(p);
        else if (
          p.endsWith('.ts') &&
          /deleteFrom\(\s*'platform\.workflow_(run|run_step|action_log)'/.test(readFileSync(p, 'utf8'))
        )
          hits.push(p);
      }
    };
    walk(join(import.meta.dirname, '..', 'src'));
    expect(hits.map((h) => h.split('/src/')[1])).toEqual(['platform/automation/retention.ts']);
  });
});
