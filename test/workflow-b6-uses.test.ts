// M16-08d B6b (outline .local/m16-plans/m16-08d-b6-outline.md section 3): "used by", the warning before a stage, field, option, tag,
// template or URL name that a live automation names is retired. GET /v1/workflow-uses?kind=<kind>&id=<id>, answer
// `{ used, automations: [{ id, name, status, in: [published|draft], where: [condition|start_filter|step] }] }`. It is only a warning:
// it never blocks, never changes anything. Written before the code, from the outline; real PostgreSQL 18, the production wiring on
// both sides; synthetic data only.
//
//   a use is found in a step condition, in a Setup condition, in a step's parameters, in the start filter; `where` says which; a
//     draft-only use says `in: [draft]`; an archived automation is not listed        -> `where a use is found`
//   names only with `workflows.view`; without it only `used`; without the right that retires that kind, 403  -> `rights`
//   the retire itself still works while the use stands (the route only warns)                               -> `never blocks`
//   another business's automation with the same code is not listed, and a business that has a use still finds it -> `isolation: another business's automation`
//
// Assumes: `id` of a stage is its uuid; of a URL name the name; of a field the field's uuid. A use in a step's parameters is the
// action `change_stage` (`stage_id`). The right to retire a stage is `inquiry_settings.manage`, of a URL name `tracking.manage`.
// Not covered: tag, template and option kinds (their reading hooks are one function each; add a case when the screens use them), the
// words, the warning on the screen.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { listStages, updateStage } from '../src/modules/inquiry/index.ts';
import { archiveWorkflow } from '../src/platform/automation/lifecycle.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import { cond, flow } from './support/lead-visit.ts';
import { type Json, type Lab, P, startLab, step, steps, type World, world } from './support/workflow-lead.ts';

const catalogue = buildPermissionCatalogue();
let lab: Lab;
let http: ApiHarness;
beforeAll(async () => {
  lab = await startLab();
  http = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: catalogue,
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        automation: lab.api.automation,
      }),
  });
}, 180_000);
afterAll(async () => {
  await http?.stop();
  await lab?.dispose();
});

const session = async (w: World, perms: string[]): Promise<string> => {
  const m = await w.member([]);
  return makeSession(lab.t.db, w.tenant.tenantId, m.id, lab.clock.now(), perms);
};
type Use = { id: string; name: string; status: string; in: string[]; where: string[] };
const uses = async (cookie: string, kind: string, id: string) => {
  const r = await capture(`${http.base}/v1/workflow-uses?kind=${kind}&id=${encodeURIComponent(id)}`, {
    ...withSession(cookie),
  });
  return {
    status: r.status,
    text: r.body,
    body: (r.body.length > 0 ? JSON.parse(r.body) : {}) as { used?: boolean; automations?: Use[] },
  };
};
const WATCH = ['workflows.view', 'inquiry_settings.manage'];

describe('where a use is found (a stage, a field and a URL name)', () => {
  it('finds a stage in a step condition, a Setup condition and a step of an action, each with its `where`; a draft-only use says draft; an archived automation is not listed; a stage nobody names is not used', async () => {
    const w = await world(lab, 'uses-stage');
    const stage = w.stage('contacted');
    const inCondition = await w.publish(
      w.admin,
      flow(w, cond('c', 'inquiry.stage', 'in', { values: [stage] })),
    );
    const inSetup = await w.publish(
      w.admin,
      flow(w, cond('c0', 'inquiry.stage', 'in', { values: [w.stage('lost')] })),
    );
    await w.plant(inSetup, {
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'all',
          conditions: [cond('c1', 'inquiry.stage', 'in', { values: [stage] })],
          steps: [step('s', 'change_field', P.field(w.field('note_a'), 'x'))],
        },
      ],
    });
    const inStep = await w.publish(w.admin, steps(step('s', 'change_stage', P.stage(stage))), {
      trigger: 'inquiry.created',
    });
    const draftOnly = await w.draft(w.admin, flow(w, cond('c', 'inquiry.stage', 'eq', { value: stage })));
    const archived = await w.publish(w.admin, flow(w, cond('c', 'inquiry.stage', 'in', { values: [stage] })));
    await w.inTenant(w.admin, (tx, access) =>
      archiveWorkflow(
        tx,
        { access, clock: w.clock, actor: w.admin, correlationId: uuidv7() } as never,
        archived,
      ),
    );
    expect(
      (
        await w.q<{ status: string }>(
          'select status from platform.workflow where tenant_id = $1 and id = $2',
          [archived],
        )
      )[0]?.status,
    ).toBe('archived');
    const unrelated = await w.publish(
      w.admin,
      flow(w, cond('c', 'inquiry.stage', 'in', { values: [w.stage('lost')] })),
    );
    const cookie = await session(w, WATCH);
    const r = await uses(cookie, 'stage', stage);
    expect(r.status).toBe(200);
    expect(r.body.used).toBe(true);
    const by = new Map((r.body.automations ?? []).map((a) => [a.id, a]));
    expect(by.get(inCondition)).toMatchObject({ in: ['published'], where: ['condition'] });
    expect(by.get(inSetup)).toMatchObject({ where: expect.arrayContaining(['condition']) });
    expect(by.get(inStep)).toMatchObject({ in: ['published'], where: ['step'] });
    expect(by.get(draftOnly)).toMatchObject({ in: ['draft'] });
    expect(by.get(archived), 'an archived automation is not listed').toBeUndefined();
    expect(by.has(unrelated), 'an automation of another stage is not listed').toBe(false);
    for (const a of by.values()) {
      expect(typeof a.name).toBe('string');
      expect(['active', 'paused', 'draft']).toContain(a.status);
    }
    // the control: a stage no automation names
    const none = await uses(cookie, 'stage', w.stage('won'));
    expect(none.body).toMatchObject({ used: false });
    expect(none.body.automations ?? []).toEqual([]);
  }, 120_000);

  it('finds a field in a condition and in the start filter (`changedField`), and a URL name in a URL fact', async () => {
    const w = await world(lab, 'uses-field');
    const f = await w.newField('topic');
    const inCondition = await w.publish(
      w.admin,
      flow(w, { id: 'c', type: 'condition', kind: 'field', field: catalogueId(f), op: 'is_set' }),
    );
    const base = await w.publish(w.admin, steps(step('s', 'change_field', P.field(w.field('note_a'), 'x'))), {
      trigger: 'inquiry.field_changed',
    });
    await w.plant(base, {
      steps: [step('s', 'change_field', P.field(w.field('note_a'), 'x'))],
      triggerFilter: { changedField: catalogueId(f) },
    });
    const url = await w.publish(
      w.admin,
      flow(w, cond('c', 'inquiry.first_url.utm_source', 'eq', { value: 'google' })),
    );
    const all = await session(w, [...WATCH, 'tracking.manage', 'custom_fields.manage']);
    const rf = await uses(all, 'field', f.id);
    expect(rf.status, rf.text).toBe(200);
    const by = new Map((rf.body.automations ?? []).map((a) => [a.id, a]));
    expect(by.get(inCondition)?.where).toEqual(['condition']);
    expect(by.get(base)?.where).toEqual(['start_filter']);
    const ru = await uses(all, 'url_name', 'utm_source');
    expect(ru.status, ru.text).toBe(200);
    expect((ru.body.automations ?? []).map((a) => a.id)).toContain(url);
    expect((await uses(all, 'url_name', 'utm_medium')).body.used).toBe(false);
  }, 120_000);
});

describe('rights', () => {
  it('names only with workflows.view (without it only `used`, no id, no name); without the right that retires the kind it is 403; the same person with both is answered', async () => {
    const w = await world(lab, 'uses-rights');
    const stage = w.stage('contacted');
    const wf = await w.publish(w.admin, flow(w, cond('c', 'inquiry.stage', 'in', { values: [stage] })));
    const withNames = await uses(await session(w, WATCH), 'stage', stage);
    expect(withNames.body.automations?.map((a) => a.id)).toContain(wf);
    const nameOf = withNames.body.automations?.find((a) => a.id === wf)?.name as string;
    const noNames = await uses(await session(w, ['inquiry_settings.manage']), 'stage', stage);
    expect(noNames.status).toBe(200);
    expect(noNames.body.used, 'it still says a running automation may use it').toBe(true);
    expect(noNames.text).not.toContain(wf);
    expect(noNames.text).not.toContain(nameOf);
    expect((noNames.body.automations ?? []).length).toBe(0);
    const noRight = await uses(await session(w, ['workflows.view']), 'stage', stage);
    expect(noRight.status, 'a person who may not retire a stage is not told').toBe(403);
    expect(noRight.text).not.toContain(wf);
    expect((await uses(await session(w, ['workflows.view', 'tracking.manage']), 'stage', stage)).status).toBe(
      403,
    );
  }, 120_000);
});

describe('never blocks', () => {
  it('retiring the stage works while a published automation names it: the route only warns', async () => {
    const w = await world(lab, 'uses-noblock');
    const stage = w.stage('contacted');
    const wf = await w.publish(w.admin, flow(w, cond('c', 'inquiry.stage', 'in', { values: [stage] })));
    const cookie = await session(w, WATCH);
    expect((await uses(cookie, 'stage', stage)).body.automations?.map((a) => a.id)).toContain(wf);
    const retired = await w.t.db.withTenant(w.tenant.tenantId, async (tx) => {
      const s = (await listStages(tx)).find((x) => x.id === stage);
      return updateStage(w.ctx(tx) as never, stage, { retired: true, expectedVersion: s?.version } as never);
    });
    expect(retired).toBeTruthy();
    const after = await uses(cookie, 'stage', stage);
    expect(after.status, 'asking after the retire still answers').toBe(200);
    expect(after.body.used, 'the automation still names it: the warning stays true').toBe(true);
  }, 120_000);
});

describe("isolation: another business's automation", () => {
  it('is not listed for a business that asks about its own stage, and each business finds its own use', async () => {
    const a = await world(lab, 'uses-iso-a');
    const b = await world(lab, 'uses-iso-b');
    const wfA = await a.publish(
      a.admin,
      flow(a, cond('c', 'inquiry.stage', 'in', { values: [a.stage('contacted')] })),
    );
    const wfB = await b.publish(
      b.admin,
      flow(b, cond('c', 'inquiry.stage', 'in', { values: [b.stage('contacted')] })),
    );
    const forA = await uses(await session(a, WATCH), 'stage', a.stage('contacted'));
    const forB = await uses(await session(b, WATCH), 'stage', b.stage('contacted'));
    expect(forA.body.automations?.map((x) => x.id)).toEqual([wfA]);
    expect(forB.body.automations?.map((x) => x.id)).toEqual([wfB]);
    // A's stage id asked by B (and the same stage key asked by code): nothing of A, and no error that tells it exists
    const cross = await uses(await session(b, WATCH), 'stage', a.stage('contacted'));
    expect(cross.status).toBe(200);
    expect(cross.body.used).toBe(false);
    expect(cross.text).not.toContain(wfA);
    const unknown = await uses(await session(b, WATCH), 'stage', uuidv7());
    expect(JSON.parse(cross.text)).toEqual(JSON.parse(unknown.text));
  }, 120_000);
});
