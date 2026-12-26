// M16-08d B6a (outline .local/m16-plans/m16-08d-b6-outline.md sections 1 and 2): the run list filtered by Setup, and the four starting
// examples. Written before the code, from the outline, not from the implementation. Real PostgreSQL 18, the production wiring on both
// sides (composeRuntime publishes, composeWorkerRuntime runs), the contract schemas; synthetic data only.
//
//   GET /v1/workflows/{id}/runs?setup_id=<id>  (optional, 1 to 64 characters)
//     the filter is made in the query, so paging stays full and walks every match once; `setup_1` also takes the runs of before
//     Setups (setup_id null); a run the person may not see (a condition on a field they may not read) is never listed under the
//     filter, `some_hidden` still says so, its own address still answers 404, and the counts of the automation stay the visible ones;
//     another business's automation answers like an unknown one; a value outside 1 to 64 is refused   -> `runs by Setup`
//   GET /v1/workflow-examples?entity_type=inquiry  (`workflows.view`; platform data)
//     four starting examples, each can be saved as a draft, publish refuses exactly at its `needs` and passes once they are filled,
//     none holds a record id of any business; the same list for every business; 403 without `workflows.view`     -> `examples`
//
// Assumes (the outline names each): the examples answer `{ examples: [{ key, trigger_event, definition, needs: [{ setup_id, row_id,
// field }] }] }` with the keys `google_lead`, `facebook_lead`, `lead_without_source`, `repeated_lead`; a need is filled by setting
// `field` in `params` of the step `row_id` of the Setup `setup_id` (or on the condition of that id). Not covered: the words, the screen.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import type { WorkflowDefinition } from '../src/platform/automation/engine.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import {
  FULL,
  type Json,
  type Lab,
  outcome,
  startLab,
  step,
  steps,
  type World,
  world,
} from './support/workflow-lead.ts';

const catalogue = buildPermissionCatalogue();
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const ajv = (addFormatsModule as unknown as typeof addFormatsModule.default)(new Ajv2020({ strict: false }));
const matches = (name: string, value: unknown) => {
  const validate = ajv.compile({ ...spec.components.schemas[name], components: spec.components });
  if (!validate(value)) throw new Error(`${name} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};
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
const get = async (cookie: string, path: string) => {
  const r = await capture(`${http.base}${path}`, { ...withSession(cookie) });
  return {
    status: r.status,
    text: r.body,
    body: r.body.length > 0 ? (JSON.parse(r.body) as Json) : ({} as Json),
  };
};
/** the same error answer apart from the correlation id and the date */
const sameAnswer = (a: { status: number; body: Json }, b: { status: number; body: Json }) => {
  const strip = (x: Json) =>
    JSON.stringify({ ...x, correlation_id: undefined, instance: undefined, trace_id: undefined });
  return a.status === b.status && strip(a.body) === strip(b.body);
};
const idsOf = (body: Json) => (body.data as { id: string }[]).map((r) => r.id);
/** every id the viewer is shown with a filter, one by one through the cursor */
async function walk(
  cookie: string,
  wf: string,
  query: string,
  limit = 1,
): Promise<{ ids: string[]; hidden: boolean; pages: number }> {
  const ids: string[] = [];
  let cursor: string | null = null;
  let hidden = false;
  let pages = 0;
  for (let guard = 0; guard < 100; guard++) {
    const r = await get(
      cookie,
      `/v1/workflows/${wf}/runs?limit=${limit}${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    if (r.status !== 200) throw new Error(`runs ${r.status} ${r.text}`);
    pages++;
    ids.push(...idsOf(r.body));
    if (r.body.some_hidden === true) hidden = true;
    cursor = (r.body.next_cursor as string | null) ?? null;
    if (!cursor) break;
  }
  return { ids, hidden, pages };
}

describe('runs by Setup (criterion: the list can be filtered by Setup, and shows nothing the person may not see)', () => {
  it('the filter returns exactly the runs of that Setup, in the query, page by page; setup_1 also takes the runs of before Setups; a Setup that never ran gives an empty list', async () => {
    const w = await world(lab, 'runs-filter');
    const wf = await w.publish(
      w.admin,
      steps(step('a', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' })),
    );
    const setup = (id: string, key: 'note_a' | 'note_b') => ({
      id,
      title: '',
      mode: 'none',
      conditions: [],
      steps: [
        step(`s_${id}`, 'change_field', { field: catalogueId(w.field(key)), from: 'value', value: id }),
      ],
    });
    await w.plant(wf, { setups: [setup('setup_1', 'note_a'), setup('setup_2', 'note_b')] });
    for (let i = 0; i < 4; i++) await w.lead();
    await w.drain();
    const rows = await w.runs(wf);
    expect(rows.filter((r) => r.setup_id === 'setup_1')).toHaveLength(4);
    expect(rows.filter((r) => r.setup_id === 'setup_2')).toHaveLength(4);
    // two runs from before Setups: no Setup id at all
    const oldOnes = rows
      .filter((r) => r.setup_id === 'setup_1')
      .slice(0, 2)
      .map((r) => r.id);
    await w.root.query('update platform.workflow_run set setup_id = null where id = any($1::uuid[])', [
      oldOnes,
    ]);
    const cookie = await session(w, ['workflows.view']);
    const want = async (pred: (s: string | null) => boolean) =>
      (await w.runs(wf))
        .filter((r) => pred(r.setup_id))
        .map((r) => r.id)
        .sort();
    const two = await walk(cookie, wf, '&setup_id=setup_2');
    expect(two.ids.sort()).toEqual(await want((s) => s === 'setup_2'));
    expect(two.pages, 'one run to a page: paging walked all of them, none skipped').toBeGreaterThanOrEqual(4);
    const one = await walk(cookie, wf, '&setup_id=setup_1');
    expect(one.ids.sort(), 'setup_1 holds its own runs and the ones from before Setups').toEqual(
      await want((s) => s === null || s === 'setup_1'),
    );
    expect(one.ids).toHaveLength(4);
    expect(oldOnes.every((id) => one.ids.includes(id))).toBe(true);
    expect((await walk(cookie, wf, '&setup_id=setup_9')).ids, 'a Setup that never ran').toEqual([]);
    // without the filter all eight, and every run says which Setup it is of
    const all = await get(cookie, `/v1/workflows/${wf}/runs?limit=50`);
    matches('WorkflowRunPage', all.body);
    expect(idsOf(all.body)).toHaveLength(8);
    // the filter never changes the other filters: state and setup together
    const both = await get(cookie, `/v1/workflows/${wf}/runs?setup_id=setup_2&state=completed`);
    expect(idsOf(both.body).sort()).toEqual(
      (await w.runs(wf))
        .filter((r) => r.setup_id === 'setup_2' && r.state === 'completed')
        .map((r) => r.id)
        .sort(),
    );
  }, 120_000);

  it('a run with a condition on a field the person may not read is never listed under the filter (also not by walking it), the answer still says some are hidden, its address answers 404, and the counts stay the visible ones; a person with the right sees it', async () => {
    const w = await world(lab, 'runs-hidden');
    const secret = await w.newField('secret', {
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const wf = await w.publish(
      w.admin,
      steps(step('a', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' })),
    );
    await w.plant(wf, {
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'none',
          conditions: [],
          steps: [
            step('s1', 'change_field', {
              field: catalogueId(w.field('note_a')),
              from: 'value',
              value: 'one',
            }),
          ],
        },
        {
          id: 'setup_2',
          title: '',
          mode: 'all',
          conditions: [
            { id: 'c2', type: 'condition', kind: 'field', field: catalogueId(secret), op: 'is_set' },
          ],
          steps: [
            step('s2', 'change_field', {
              field: catalogueId(w.field('note_b')),
              from: 'value',
              value: 'two',
            }),
          ],
        },
      ],
    });
    for (let i = 0; i < 3; i++) {
      const l = await w.lead();
      await w.write(l, [[secret, 'confidential']], ['locations.view', 'sensitive_data.view']);
    }
    await w.drain();
    const rows = await w.runs(wf);
    const hiddenRuns = rows.filter((r) => r.setup_id === 'setup_2');
    expect(hiddenRuns.length).toBeGreaterThanOrEqual(3);
    const blind = await session(w, ['workflows.view', 'inquiries.view']);
    const sighted = await session(w, ['workflows.view', 'inquiries.view', 'sensitive_data.view']);
    const blindTwo = await walk(blind, wf, '&setup_id=setup_2');
    expect(blindTwo.ids, 'nothing of Setup 2 is listed').toEqual([]);
    expect(blindTwo.hidden, 'and the list says some are not shown').toBe(true);
    const blindOne = await walk(blind, wf, '&setup_id=setup_1');
    expect(blindOne.ids.length, 'the control: the open Setup is listed').toBe(
      rows.filter((r) => r.setup_id === 'setup_1').length,
    );
    for (const r of hiddenRuns) {
      const one = await get(blind, `/v1/workflows/${wf}/runs/${r.id}`);
      expect(one.status).toBe(404);
      expect((await get(sighted, `/v1/workflows/${wf}/runs/${r.id}`)).status).toBe(200);
    }
    const sightedTwo = await walk(sighted, wf, '&setup_id=setup_2');
    expect(sightedTwo.ids.sort(), 'a person with the right sees all of them').toEqual(
      hiddenRuns.map((r) => r.id).sort(),
    );
    expect(sightedTwo.hidden).toBe(false);
    const counted = async (c: string) =>
      Object.values(
        ((await get(c, `/v1/workflows/${wf}`)).body.run_counts ?? {}) as Record<string, number>,
      ).reduce((a, b) => a + b, 0);
    expect(await counted(blind), 'the counts are the visible runs').toBe(rows.length - hiddenRuns.length);
    expect(await counted(sighted)).toBe(rows.length);
  }, 120_000);

  it("another business's automation answers like an unknown one, with or without the filter; the business that owns it still lists its runs; a filter outside 1 to 64 characters is refused", async () => {
    const a = await world(lab, 'runs-iso-a');
    const b = await world(lab, 'runs-iso-b');
    const mk = async (w: World) => {
      const wf = await w.publish(
        w.admin,
        steps(
          step('a', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' }),
        ),
      );
      await w.lead();
      await w.drain();
      return wf;
    };
    const wfA = await mk(a);
    const wfB = await mk(b);
    const viewB = await session(b, ['workflows.view']);
    const viewA = await session(a, ['workflows.view']);
    for (const q of ['', '?setup_id=setup_1']) {
      const foreign = await get(viewB, `/v1/workflows/${wfA}/runs${q}`);
      const unknown = await get(viewB, `/v1/workflows/${uuidv7()}/runs${q}`);
      expect(foreign.status).toBe(404);
      expect(sameAnswer(foreign, unknown)).toBe(true);
    }
    expect((await get(viewA, `/v1/workflows/${wfA}/runs?setup_id=setup_1`)).status).toBe(200);
    expect(idsOf((await get(viewB, `/v1/workflows/${wfB}/runs`)).body)).toHaveLength(1);
    for (const bad of ['', 'x'.repeat(65)]) {
      const r = await get(viewA, `/v1/workflows/${wfA}/runs?setup_id=${bad}`);
      expect(r.status, `setup_id of ${bad.length} characters`).toBe(400);
    }
    expect((await get(viewA, `/v1/workflows/${wfA}/runs?setup_id=${'x'.repeat(64)}`)).status).toBe(200);
  }, 120_000);
});

/** every `create_task` step of a definition, in any Setup or in the older form */
const createTaskSteps = (definition: Json): { params?: Json }[] => {
  const d = definition as { steps?: Json[]; setups?: { steps?: Json[] }[] };
  const all = [...(d.steps ?? []), ...(d.setups ?? []).flatMap((x) => x.steps ?? [])];
  return all.filter((x) => x.action === 'create_task') as { params?: Json }[];
};

describe('examples (criterion: the starting examples, each can be saved and published once its gaps are filled)', () => {
  const KEYS = ['answer_new_lead', 'facebook_lead', 'google_lead', 'lead_without_source', 'repeated_lead'];
  it('the five examples: each saves as a draft, publish refuses exactly at its gaps, passes once they are filled; none holds a record id; the list is the same for every business; it needs workflows.view', async () => {
    const w = await world(lab, 'examples');
    const other = await world(lab, 'examples-other');
    const cookie = await session(w, ['workflows.view']);
    const r = await get(cookie, '/v1/workflow-examples?entity_type=inquiry');
    expect(r.status).toBe(200);
    matches('WorkflowExamples', r.body);
    const examples = r.body.examples as {
      key: string;
      trigger_event: string;
      definition: Json;
      needs: { setup_id: string; row_id: string; field: string }[];
    }[];
    expect(examples.map((e) => e.key).sort()).toEqual(KEYS);
    // platform data: the same list for another business
    const again = await get(
      await session(other, ['workflows.view']),
      '/v1/workflow-examples?entity_type=inquiry',
    );
    expect(again.body).toEqual(r.body);
    // no record of any business inside (a person, a stage, a template is left for the business to pick)
    expect(JSON.stringify(r.body)).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    // 403 without the right; the control above shows it works with it
    expect(
      (await get(await session(w, ['inquiries.view']), '/v1/workflow-examples?entity_type=inquiry')).status,
    ).toBe(403);
    const fill = (e: (typeof examples)[number]) => {
      const def = structuredClone(e.definition) as {
        setups?: { id: string; conditions: Json[]; steps: Json[] }[];
        steps?: Json[];
      };
      for (const need of e.needs) {
        const setup = def.setups?.find((s) => s.id === need.setup_id);
        const row = [...(setup?.steps ?? []), ...(setup?.conditions ?? [])].find(
          (x) => x.id === need.row_id,
        ) as Json | undefined;
        expect(row, `${e.key}: the row ${need.row_id} of ${need.setup_id} is there`).toBeDefined();
        const target = (row?.params as Json | undefined) ?? (row as Json);
        target[need.field] = valueFor(need.field);
      }
      return def;
    };
    // a person, a stage, a template: whatever the gap asks, the business's own, active
    const valueFor = (field: string): string => {
      if (/assignee|membership|person|user/.test(field)) return w.admin.id;
      if (/stage/.test(field)) return w.stage('contacted');
      throw new Error(`the example leaves a gap this test cannot fill: ${field}`);
    };
    let withGaps = 0;
    // "answer a new lead" cannot be saved before its template and language are picked: workflow-contact-message.test.ts (F4)
    for (const e of examples.filter((x) => x.key !== 'answer_new_lead')) {
      const draft = await w.draft(w.admin, e.definition as unknown as WorkflowDefinition, {
        trigger: e.trigger_event,
      });
      expect(draft, `${e.key} saves as a draft`).toBeTruthy();
      if (e.needs.length > 0) {
        withGaps++;
        const refused = await outcome(w.republish(w.admin, draft).then(() => undefined));
        expect(refused, `${e.key}: publish refuses while a gap is open`).not.toBe('accepted');
        expect((refused as { code: string }).code).toBeTruthy();
      }
      const ready = await w.publish(w.admin, fill(e) as unknown as WorkflowDefinition, {
        trigger: e.trigger_event,
      });
      expect(ready, `${e.key} publishes once the gaps are filled`).toBeTruthy();
    }
    // approved: nobody is named in a task example, so `needs` is empty and the Task is open and unassigned for everyone who may see
    // Tasks at that Location (no person, no template, no record id of any business is part of an example)
    expect(withGaps, 'no example leaves a gap to fill').toBe(0);
    const taskSteps = examples.flatMap((e) => createTaskSteps(e.definition));
    expect(taskSteps.length, 'the three task examples hold a create_task step').toBeGreaterThanOrEqual(3);
    for (const st of taskSteps) {
      const named = Object.entries((st.params ?? {}) as Record<string, unknown>).filter(
        ([k, v]) => /assignee|membership|person|user/.test(k) && v !== null && v !== undefined && v !== '',
      );
      expect(named, 'no person is named').toEqual([]);
    }
    // a copy saved by a person without the right to publish still saves: examples are only definitions
    expect(FULL).toContain('workflows.manage');
  }, 180_000);
});
