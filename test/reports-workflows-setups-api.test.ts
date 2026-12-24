// M16-08a2 part 2, point (3) of the task: the run report counts one run per Setup, and its total fits the run list. Also the
// plan's items (d) and (e): the report and the run list agree for an automation with several Setups, and a service client that
// may read a run list gets `setup_id` (so partners are told: docs/api/CHANGELOG.md).
//
//   RW1 two Setups, two events: the report counts four runs (two waiting, two completed), the run list holds the same four, and the
//       list says which Setup each belongs to                                              -> `one run per Setup`
//   RW2 isolation: tenant B has an automation of its own (so the test cannot pass by seeing nothing); each tenant's report holds only
//       its own runs, and B's run list of A's automation answers 404
//   RW3 a service client with `workflows.view` reads `setup_id` on the run list; the changelog for partners names it
//
// Rows of the report are NOT asserted to carry `setup_id`: the plan says "groups by setup_id", but the existing
// test/reports-workflows-api.test.ts compares a whole row with `toEqual` and must stay green unchanged. See the report to the coordinator.
// Real PostgreSQL 18 over HTTP; the engine runs in the test on the same database. Synthetic data only; time from the TestClock.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTH = '2026-11-01';
const clock = new TestClock('2026-11-20T09:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();

const VISIT = 'm16w.visit_event';
automation.registerGuard({
  name: 'm16w_ok',
  module: 'tests',
  async check() {
    return true;
  },
});
automation.registerTrigger({
  name: 'm16w_visit',
  module: 'tests',
  eventType: VISIT,
  entityType: 'booking',
  guards: ['m16w_ok'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'm16w_assign',
  module: 'tests',
  kind: 'assign',
  guards: ['m16w_ok'],
  expiry: { dropAfterMs: DAY },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'tests',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
  transactional: true,
});
const executor: ActionExecutor = async () => undefined;

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let wfA: string;
let wfB: string;
const people: Record<string, string> = {};
let seq = 0;

const act = (id: string): Json => ({ id, type: 'action', action: 'assign' });
const setup = (id: string, steps: Json[]): Json => ({ id, title: '', mode: 'none', conditions: [], steps });
/** Setup 1 waits an hour (it stays `waiting`); Setup 2 acts at once (it is `completed`) */
const TWO = {
  setups: [setup('s1', [{ id: 'w1', type: 'wait', durationMs: HOUR }, act('a1')]), setup('s2', [act('b1')])],
};

async function activateFor(tenant: Tenant, label: string): Promise<string> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m16w-${label}-${++seq}@example.invalid`,
  });
  const actor = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, actor, ['workflows.manage', 'workflows.publish']);
  const id = (
    await t.db.withTenant(tenant.tenantId, (tx: TenantTx) =>
      publishWorkflow(
        tx,
        {
          clock,
          access: createAccess({ tx, catalogue, actor, clock }),
          automation,
          actor,
          correlationId: uuidv7(),
        },
        {
          name: `m16w ${label}`,
          triggerEvent: VISIT,
          definition: { steps: [act('placeholder')] } as unknown as WorkflowDefinition,
        },
      ),
    )
  ).id;
  // several Setups cannot be published yet (the gate stays closed until M16-08d): stored below the application
  const json = JSON.stringify(TWO);
  await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [id, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    id,
    json,
  ]);
  return id;
}
/** a coming visit of the tenant, and one event about it; the engine then runs it Setup by Setup */
async function oneVisit(tenant: Tenant): Promise<void> {
  const location = tenant.locationIds[0] as string;
  const service = (
    await root.query(
      `insert into platform.booking_service (tenant_id, name, duration_minutes, group_capacity)
       values ($1, 'Check-up ' || $2::text, 30, 4) returning id`,
      [tenant.tenantId, ++seq],
    )
  ).rows[0].id as string;
  const rec = uuidv7();
  const starts = new Date(clock.now().getTime() + 2 * DAY);
  await root.query(
    `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity, status)
     values ($1, $2, $3, $4, $5, $6, 1, 'booked')`,
    [tenant.tenantId, rec, location, service, starts, new Date(starts.getTime() + 30 * MIN)],
  );
  await t.db.withTenant(tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type: VISIT,
      origin: 'user',
      entityType: 'booking',
      entityId: rec,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
}
async function drain(): Promise<void> {
  for (let i = 0; i < 80; i++) {
    const done = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'm16w',
      concurrency: 4,
      inflightCapPerTenant: 8,
    }).runOnce();
    if (done.length === 0) return;
  }
  throw new Error('queue did not drain');
}
async function member(tenant: Tenant, label: string, perms: string[]): Promise<void> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m16w-${label}-${++seq}@example.invalid`,
  });
  people[label] = await makeSession(t.db, tenant.tenantId, m.membershipId, api.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  // the API's own registry (its routes enqueue through it); the engine of this test runs the events on the same database
  const app = buildRuntime(clock);
  api = await startApi(t.db, clock, {
    registry: app.registry,
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock,
        registry: app.registry,
        automation: app.automation,
      }),
  });
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 100 }),
  });
  A = await makeTenant(t.db, 'Setup report A', 'AE');
  B = await makeTenant(t.db, 'Setup report B', 'AE');
  wfA = await activateFor(A, 'a');
  wfB = await activateFor(B, 'b');
  await oneVisit(A);
  await oneVisit(A);
  await oneVisit(B);
  await drain();
  const both = ['reports.view', 'workflows.view'];
  await member(A, 'viewer-a', both);
  await member(B, 'viewer-b', both);
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const report = async (who: string): Promise<Json> => {
  const res = await get(who, `/v1/reports/workflows?from=${MONTH}&to=${MONTH}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text);
};
const rowsOf = (body: Json, workflowId: string): Json[] =>
  body.data.filter((r: Json) => r.workflow_id === workflowId);
const total = (rows: Json[]) => rows.reduce((n, r) => n + r.runs, 0);
const runList = async (who: string, workflowId: string): Promise<Json[]> => {
  const res = await get(who, `/v1/workflows/${workflowId}/runs?limit=200`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text).data;
};

describe('the run report with several Setups', () => {
  it('counts one run per Setup, and its total fits the run list (two Setups and two events make four runs)', async () => {
    const runs = await runList('viewer-a', wfA);
    expect(runs, 'the engine made one run for each Setup of each event').toHaveLength(4);
    expect(runs.map((r) => `${r.setup_id}:${r.state}`).sort()).toEqual([
      's1:waiting',
      's1:waiting',
      's2:completed',
      's2:completed',
    ]);
    const rows = rowsOf(await report('viewer-a'), wfA);
    expect(total(rows), 'the report total is the number of runs in the list').toBe(runs.length);
    const byState = (state: string) => total(rows.filter((r) => r.state === state));
    expect([byState('waiting'), byState('completed')], 'each Setup of each event is counted once').toEqual([
      2, 2,
    ]);
    // the same count straight from the table: nothing is counted twice or left out
    const n = await root.query(
      'select count(*)::int as n from platform.workflow_run where workflow_id = $1',
      [wfA],
    );
    expect(total(rows)).toBe(n.rows[0].n);
  });

  it("isolation: each tenant reports only its own Setup runs; B has two of its own, and cannot read A's run list", async () => {
    const b = await report('viewer-b');
    expect(total(rowsOf(b, wfB)), 'B sees its own two runs').toBe(2);
    expect(b.data.every((r: Json) => r.workflow_id === wfB)).toBe(true);
    expect(JSON.stringify(b)).not.toContain(wfA);
    const a = await report('viewer-a');
    expect(JSON.stringify(a)).not.toContain(wfB);
    expect(await runList('viewer-b', wfB)).toHaveLength(2);
    const other = await get('viewer-b', `/v1/workflows/${wfA}/runs`);
    expect(other.status, "another tenant's workflow answers like an unknown one").toBe(404);
  });
});

describe('who can read the Setup of a run', () => {
  it('a service client with workflows.view reads `setup_id` on the run list, so the changelog for partners names it', async () => {
    await makeServiceClient(t.db, A.tenantId, 'svc-m16w', ['workflows.view']);
    const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-m16w' });
    const res = await fetch(`${api.base}/v1/workflows/${wfA}/runs?limit=200`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const runs = JSON.parse(text).data as Json[];
    expect(runs.map((r) => r.setup_id).sort()).toEqual(['s1', 's1', 's2', 's2']);
    // a service client can read it, so the partners' changelog says so (plan, MUST IN PART 2, e)
    expect(readFileSync('docs/api/CHANGELOG.md', 'utf8')).toContain('setup_id');
  });
});
