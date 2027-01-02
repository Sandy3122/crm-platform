// M15-DEL1 (PADR-107): deleting an automation through the one deletion helper, over HTTP with the production wiring. What can
// hurt: the permission and the isolation, a built-in automation being deleted, a run's history losing the automation's name,
// half a delete (a published automation is archived, its waiting runs ended and its versions erased with it), and a deleted
// starter coming back on the next seed. Real PostgreSQL 18; synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STARTER_WORKFLOWS, seedStarterWorkflows } from '../src/platform/automation/starters.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeSession, withSession } from './support/api.ts';
import { bootHttp, type Http } from './support/workflow-http.ts';
import { P, step, steps, type World, world } from './support/workflow-lead.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let h: Http;
beforeAll(async () => {
  h = await bootHttp();
}, 120_000);
afterAll(async () => {
  await h?.stop();
});

const MANAGE = ['workflows.view', 'workflows.manage', 'workflows.publish'];

async function sessionOf(w: World, permissions: string[]): Promise<string> {
  const m = await w.member([]);
  return makeSession(h.lab.t.db, w.tenant.tenantId, m.id, h.lab.clock.now(), permissions);
}
async function del(cookie: string, id: string) {
  const res = await fetch(`${h.http.base}/v1/workflows/${id}`, {
    method: 'DELETE',
    ...withSession(cookie, { 'idempotency-key': uuidv7() }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const exists = async (id: string) =>
  (await h.lab.root.query('select 1 from platform.workflow where id = $1', [id])).rows.length === 1;
const draftOf = (w: World) => w.draft(w.admin, steps(step('s1', 'change_location', P.location(w.loc2))));

describe('delete an automation', () => {
  it('deletes a draft; its runs keep the name and lose the id; the audit row has no name', async () => {
    const w = await world(h.lab, 'wfdel-draft', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const id = await draftOf(w);
    const name = (await h.lab.root.query('select name from platform.workflow where id = $1', [id])).rows[0]
      .name;
    // a run of it, as history (a draft has none of its own; this stands for the runs of an earlier life)
    const run = (
      await h.lab.root.query(
        `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
           trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
         values ($1, $2, 1, 'inquiry', $3, $3, 1, 'user', 0, 'completed', $3, now(), now()) returning id`,
        [w.tenant.tenantId, id, uuidv7()],
      )
    ).rows[0].id;
    const r = await del(admin, id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ended_runs: 0 });
    expect(await exists(id)).toBe(false);
    const kept = await h.lab.root.query(
      'select workflow_id, workflow_name from platform.workflow_run where id = $1',
      [run],
    );
    expect(kept.rows[0]).toEqual({ workflow_id: null, workflow_name: name });
    const a = await h.lab.root.query(
      `select data from platform.audit_log where action = 'workflow.deleted' and entity_id = $1`,
      [id],
    );
    expect(a.rows).toHaveLength(1);
    expect(JSON.stringify(a.rows[0].data)).not.toContain(name);
  });

  it('refuses a caller without workflows.manage (403) and another tenant’s automation (404)', async () => {
    const a = await world(h.lab, 'wfdel-a', { fields: false });
    const b = await world(h.lab, 'wfdel-b', { fields: false });
    const id = await draftOf(a);
    const viewer = await sessionOf(a, ['workflows.view']);
    expect((await del(viewer, id)).status).toBe(403);
    const other = await sessionOf(b, MANAGE);
    const r = await del(other, id);
    expect(r.status).toBe(404);
    expect(r.body).toEqual((await del(other, uuidv7())).body);
    expect(await exists(id)).toBe(true);
  });

  it('never deletes a built-in automation (409 built_in)', async () => {
    const w = await world(h.lab, 'wfdel-system', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const id = (
      await h.lab.root.query(
        `insert into platform.workflow (tenant_id, name, trigger_event, definition, status, version, system_type, created_at)
         values ($1, 'notification: synthetic', 'booking.created', '{"steps":[]}', 'active', 1, 'synthetic_notice', now())
         returning id`,
        [w.tenant.tenantId],
      )
    ).rows[0].id;
    const r = await del(admin, id);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('built_in');
    expect(await exists(id)).toBe(true);
  });

  it('deletes a published automation: its waiting runs end as workflow_deleted, its versions go, its runs keep the name', async () => {
    const w = await world(h.lab, 'wfdel-pub', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const id = await w.publish(w.admin, steps(step('s1', 'change_location', P.location(w.loc2))));
    const name = (await h.lab.root.query('select name from platform.workflow where id = $1', [id])).rows[0]
      .name;
    // one run still waiting (a wait step), one finished
    const runOf = async (state: string) =>
      (
        await h.lab.root.query(
          `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
             trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
           values ($1, $2, 1, 'inquiry', $3, $3, 1, 'user', 0, $4, $3, now(), now()) returning id`,
          [w.tenant.tenantId, id, uuidv7(), state],
        )
      ).rows[0].id as string;
    const waiting = await runOf('waiting');
    const done = await runOf('completed');
    const r = await del(admin, id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ended_runs: 1 });
    expect(await exists(id)).toBe(false);
    const versions = await h.lab.root.query(
      'select 1 from platform.workflow_version where workflow_id = $1',
      [id],
    );
    expect(versions.rows).toHaveLength(0);
    const runs = await h.lab.root.query(
      'select id, workflow_id, workflow_name, state, reason from platform.workflow_run where id = any($1) order by id',
      [[waiting, done]],
    );
    for (const run of runs.rows) expect(run).toMatchObject({ workflow_id: null, workflow_name: name });
    expect(runs.rows.find((x: Json) => x.id === waiting)?.reason).toBe('workflow_deleted');
    expect(runs.rows.find((x: Json) => x.id === done)?.state).toBe('completed');
  });

  it('does not seed a deleted starter again', async () => {
    const w = await world(h.lab, 'wfdel-starter', { fields: false });
    const admin = await sessionOf(w, MANAGE);
    const seed = () =>
      h.lab.t.db.withTenant(w.tenant.tenantId, (tx) =>
        seedStarterWorkflows(tx, { clock: h.lab.clock, automation: h.lab.api.automation }),
      );
    await seed();
    const first = STARTER_WORKFLOWS[0];
    if (!first) throw new Error('no starters');
    const row = await h.lab.root.query(
      'select id from platform.workflow where tenant_id = $1 and name = $2',
      [w.tenant.tenantId, first.name],
    );
    expect((await del(admin, row.rows[0].id)).status).toBe(200);
    expect(await seed()).toBe(0);
    const again = await h.lab.root.query(
      'select 1 from platform.workflow where tenant_id = $1 and name = $2',
      [w.tenant.tenantId, first.name],
    );
    expect(again.rows).toHaveLength(0);
  });
});
