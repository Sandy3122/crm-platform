// M16-08d B6c (outline .local/m16-plans/m16-08d-b6-outline.md section 4b): an admin Task names its automation.
// GET /v1/tasks/{id}/automation answers `{ workflow_id, name, status }` when the Task is visible by the Task rule AND the caller holds
// `workflows.view`; everything else that is hidden (a Task with no automation, an unknown id, another business's Task, a Task at a
// Location the person may not see, a person without `workflows.view`) answers one and the same 404. Written before the code, from the
// outline; real PostgreSQL 18, the production wiring on both sides; synthetic data only.
//
//   an engine notice Task (a blocked run tells the administrators) carries its automation          -> `the link`
//   one and the same 404 for every hidden case, the owning business still reads its own           -> `one 404`
//   the link is written once: the application role has no update grant on it                       -> `written once`
// Not covered: the restore Task `automation.new_visits_not_started` (made by the restore worker; its link is set by the same
// command and is read by the same route), the backfill of Tasks made before the migration (a migration test), the export column
// (test/restore-*.test.ts compare every column).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { createTask, registerTaskRoutes } from '../src/modules/task/index.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { sql } from '../src/platform/db/index.ts';
import { archiveFieldDefinition, catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import { type Json, type Lab, startLab, step, steps, type World, world } from './support/workflow-lead.ts';

const catalogue = buildPermissionCatalogue();
let lab: Lab;
let http: ApiHarness;
beforeAll(async () => {
  lab = await startLab();
  http = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: catalogue,
    configure: (server) => {
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        automation: lab.api.automation,
      });
      registerTaskRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        permissions: catalogue,
        bus: lab.api.bus,
      });
    },
  });
}, 180_000);
afterAll(async () => {
  await http?.stop();
  await lab?.dispose();
});

const sessionOf = async (w: World, perms: string[], taskScope?: string): Promise<string> => {
  const m = await w.member(taskScope ? ['tasks.view'] : [], taskScope);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), perms);
};
const get = async (cookie: string, id: string) => {
  const r = await capture(`${http.base}/v1/tasks/${id}/automation`, { ...withSession(cookie) });
  return { status: r.status, text: r.body, body: (r.body.length > 0 ? JSON.parse(r.body) : {}) as Json };
};
const strip = (r: { status: number; body: Json }) =>
  JSON.stringify({
    s: r.status,
    b: { ...r.body, correlation_id: undefined, instance: undefined, trace_id: undefined },
  });

/** an automation whose run blocks (its field is archived after publishing): the engine tells the administrators with a Task */
async function blockedAutomation(w: World): Promise<{ wf: string; taskId: string }> {
  const topic = await w.newField('topic');
  const wf = await w.publish(
    w.admin,
    steps(
      { id: 'c', type: 'condition', kind: 'field', field: catalogueId(topic), op: 'is_empty' },
      step('s', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' }),
    ),
  );
  await w.t.db.withTenant(w.tenant.tenantId, (tx) =>
    archiveFieldDefinition(
      tx,
      w.clock,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      topic.id,
    ),
  );
  await w.lead();
  await w.drain();
  const rows = await w.q<{ id: string; workflow_id: string | null }>(
    'select id, workflow_id from task.task where tenant_id = $1 and execution_key like $2',
    [`wf_run_blocked:${wf}:%`],
  );
  expect(rows.length, 'the engine told the administrators with a Task').toBeGreaterThan(0);
  const first = rows[0] as { id: string; workflow_id: string | null };
  return { wf, taskId: first.id };
}
const plainTask = (w: World, o: { locationId?: string | null; workflowId?: string } = {}) =>
  w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const t = await createTask(
      w.ctx(tx) as never,
      {
        typeCode: 'manual',
        title: 'Synthetic follow-up',
        locationId: o.locationId === undefined ? null : o.locationId,
        ...(o.workflowId ? { workflowId: o.workflowId } : {}),
      } as never,
    );
    return (t as { id: string }).id;
  });

describe('the link', () => {
  it('an engine notice Task carries its automation: the route answers its id, name and status for a person who may see the Task and automations', async () => {
    const w = await world(lab, 'task-link');
    const { wf, taskId } = await blockedAutomation(w);
    const row = (
      await w.q<{ workflow_id: string | null }>(
        'select workflow_id from task.task where tenant_id = $1 and id = $2',
        [taskId],
      )
    )[0];
    expect(row?.workflow_id, 'the Task names its automation by id').toBe(wf);
    const name = (
      await w.q<{ name: string }>('select name from platform.workflow where tenant_id = $1 and id = $2', [wf])
    )[0]?.name;
    const seen = await get(await sessionOf(w, ['tasks.view', 'workflows.view']), taskId);
    expect(seen.status, seen.text).toBe(200);
    expect(seen.body).toEqual({ workflow_id: wf, name, status: 'active' });
    expect(seen.text).not.toMatch(/Brackenridge|@example/); // an id and a name of the automation, nothing of a person
    // a Task made by hand and linked the same way (the restore notice has no run, only the link)
    const linked = await plainTask(w, { workflowId: wf });
    expect((await get(await sessionOf(w, ['tasks.view', 'workflows.view']), linked)).body).toMatchObject({
      workflow_id: wf,
    });
  }, 120_000);
});

describe('one 404', () => {
  it('a Task without an automation, an unknown id, another business, a Task at a Location the person may not see and a person without workflows.view all answer the same 404; the owner reads its own', async () => {
    const a = await world(lab, 'task-404-a');
    const b = await world(lab, 'task-404-b');
    const { wf, taskId } = await blockedAutomation(a);
    const other = await blockedAutomation(b);
    const bare = await plainTask(a);
    const atLoc2 = await plainTask(a, { locationId: a.loc2, workflowId: wf });
    const reader = await sessionOf(a, ['tasks.view', 'workflows.view']);
    // the controls: what the owner sees, so a 404 below is not "nothing there"
    expect((await get(reader, taskId)).status).toBe(200);
    expect((await get(reader, atLoc2)).status, 'tenant-wide Task rule: the Location Task is visible').toBe(
      200,
    );
    expect((await get(await sessionOf(b, ['tasks.view', 'workflows.view']), other.taskId)).status).toBe(200);
    const hidden: [string, { status: number; body: Json }][] = [
      ['no automation', await get(reader, bare)],
      ['unknown id', await get(reader, uuidv7())],
      ['another business', await get(reader, other.taskId)],
      ['no workflows.view', await get(await sessionOf(a, ['tasks.view']), taskId)],
      [
        'Task at a Location the person may not see',
        await get(await sessionOf(a, ['workflows.view'], a.loc1), atLoc2),
      ],
    ];
    for (const [why, r] of hidden) {
      expect(r.status, why).toBe(404);
      expect(strip(r), `${why}: the same answer as an unknown id`).toBe(
        strip(hidden[1]?.[1] as { status: number; body: Json }),
      );
    }
    // a person who may not read Tasks at all keeps the refusal every Task route gives (it says nothing about this Task)
    const noTasks = await get(await sessionOf(a, ['workflows.view']), taskId);
    expect([403, 404]).toContain(noTasks.status);
    expect(noTasks.text).not.toContain(wf);
  }, 180_000);
});

describe('written once', () => {
  it('the application role cannot change the link of a Task after it is made', async () => {
    const w = await world(lab, 'task-once');
    const { wf, taskId } = await blockedAutomation(w);
    const attempt = w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      sql`update task.task set workflow_id = ${uuidv7()}::uuid where id = ${taskId}`.execute(tx.db),
    );
    await expect(attempt).rejects.toThrow(/permission denied/);
    expect(
      (
        await w.q<{ workflow_id: string }>(
          'select workflow_id from task.task where tenant_id = $1 and id = $2',
          [taskId],
        )
      )[0]?.workflow_id,
    ).toBe(wf);
  }, 120_000);
});
