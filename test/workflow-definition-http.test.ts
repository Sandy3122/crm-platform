// The definition of an automation over HTTP (M16-08c, added to part 2 at the coordinator's request). Written before the repair, from
// the request, not from the code. Today the draft routes (`definitionSchema` in src/platform/automation/routes.ts) answer 200
// and silently drop what they do not list, so the keys `triggerFilter`, `syncGraceMs` and `emits` never reach the stored draft,
// and an unknown key is thrown away instead of refused. Real PostgreSQL, the production wiring, HTTP through the real routes.
// Synthetic data only.
//
//   a draft made by POST and edited by PUT keeps `triggerFilter`, `syncGraceMs` and `emits` unchanged, and publishing keeps them
//                                                                                          -> `kept over HTTP`
//   a "field changed" automation with a filter on one field, made over HTTP and edited once, does not start when another field
//     changes and starts when the filtered one does                                          -> `kept over HTTP`
//   an unknown key at the top of the definition or inside `triggerFilter` is 400 and saves nothing; so is `setups` (it opens
//     with M16-08d)                                                                          -> `refused over HTTP`
//
// NOT covered: the words of the refusal; the contract (`api/openapi.yaml`) text for these keys (the contract test).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { type Lab, startLab, step, type World, world } from './support/workflow-lead.ts';

type Json = Record<string, unknown>;
let lab: Lab;
let http: ApiHarness;
beforeAll(async () => {
  lab = await startLab();
  http = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: buildPermissionCatalogue(),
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

const PERMS = [
  'workflows.view',
  'workflows.manage',
  'workflows.publish',
  'tasks.manage',
  'inquiries.manage',
  'inquiries.view',
  'locations.view',
];
const cookieOf = async (w: World, extra: string[] = []): Promise<string> =>
  makeSession(lab.t.db, w.tenant.tenantId, (await w.member([])).id, lab.clock.now(), [...PERMS, ...extra]);
const send = (cookie: string, method: 'POST' | 'PUT' | 'GET', path: string, body?: unknown) =>
  fetch(`${http.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const readJson = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return text === '' ? {} : (JSON.parse(text) as Json);
};
const countOf = async (w: World) =>
  (await w.q<{ n: number }>('select count(*)::int as n from platform.workflow where tenant_id = $1'))[0]?.n ??
  0;
const draftOf = async (cookie: string, id: string) =>
  ((await readJson(await send(cookie, 'GET', `/v1/workflows/${id}`), 200)).draft as Json | null)?.definition;
const publishedOf = async (cookie: string, id: string) =>
  (await readJson(await send(cookie, 'GET', `/v1/workflows/${id}`), 200)).definition as Json | null;

const TRIGGER = 'inquiry.field_changed';
const KEYS = ['triggerFilter', 'syncGraceMs', 'emits'] as const;
const pick = (d: unknown) => Object.fromEntries(KEYS.map((k) => [k, (d as Json | null | undefined)?.[k]]));

describe('a definition with triggerFilter, syncGraceMs and emits is kept over HTTP', () => {
  it('POST then PUT then publish: all three come back unchanged each time; a filter on one field starts nothing when another field changes, and starts when its own does', async () => {
    const w = await world(lab, 'http-keep');
    const watch = await w.newField('watch_me');
    const other = await w.newField('other_one');
    const cookie = await cookieOf(w);
    const extras = {
      triggerFilter: { changedField: catalogueId(watch) },
      syncGraceMs: 60_000,
      emits: ['inquiry.stage_changed'],
    };
    const make = (value: string) => ({
      steps: [step('s1', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value })],
      ...extras,
    });
    const created = await readJson(
      await send(cookie, 'POST', '/v1/workflows', {
        name: `filtered ${uuidv7().slice(-6)}`,
        trigger_event: TRIGGER,
        definition: make('first'),
      }),
      201,
    );
    const id = created.id as string;
    expect(pick(await draftOf(cookie, id)), 'after POST').toEqual(extras);

    await readJson(
      await send(cookie, 'PUT', `/v1/workflows/${id}/draft`, {
        trigger_event: TRIGGER,
        definition: make('edited'),
      }),
      204,
    );
    const edited = await draftOf(cookie, id);
    expect(pick(edited), 'after PUT').toEqual(extras);
    expect(JSON.stringify(edited)).toContain('edited');

    await readJson(await send(cookie, 'POST', `/v1/workflows/${id}/publish`, {}), 200);
    expect(pick(await publishedOf(cookie, id)), 'after publish').toEqual(extras);

    // the behaviour of the one that was made over HTTP and edited once
    const lead = await w.lead();
    await w.write(lead, [[other, 'something else']]);
    await w.drain();
    expect(await w.runs(id, lead), 'another field changed: no run at all').toEqual([]);
    await w.write(lead, [[watch, 'the watched one']]);
    await w.drain();
    expect(await w.runs(id, lead), 'the filtered field changed: one run').toHaveLength(1);
    expect(await w.value(lead, 'note_a')).toBe('edited');
    await w.write(lead, [[other, 'again something else']]);
    await w.drain();
    expect(await w.runs(id, lead), 'another field again: still the one run').toHaveLength(1);
  });

  it('each of the three alone is kept too, and a business without them gets a plain definition (the keys are not invented)', async () => {
    const w = await world(lab, 'http-each');
    const cookie = await cookieOf(w);
    const steps1 = [
      step('s1', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' }),
    ];
    const watch = await w.newField('watch_each');
    const cases: Json[] = [
      { triggerFilter: { changedField: catalogueId(watch) } },
      { syncGraceMs: 5_000 },
      { emits: ['inquiry.stage_changed', 'task.created'] },
      {},
    ];
    for (const extra of cases) {
      const res = await readJson(
        await send(cookie, 'POST', '/v1/workflows', {
          name: `each ${uuidv7().slice(-6)}`,
          trigger_event: TRIGGER,
          definition: { steps: steps1, ...extra },
        }),
        201,
      );
      const got = (await draftOf(cookie, res.id as string)) as Json;
      expect(Object.keys(got).sort(), JSON.stringify(extra)).toEqual(['steps', ...Object.keys(extra)].sort());
      for (const [k, v] of Object.entries(extra)) expect(got[k]).toEqual(v);
    }
  });
});

describe('an unknown key, and `setups` for now, are refused with 400 and nothing is saved', () => {
  it('POST: each bad definition answers 400, and the business has no new workflow; the control with the same body minus the fault is accepted', async () => {
    const w = await world(lab, 'http-refuse-post');
    const cookie = await cookieOf(w);
    const watch = await w.newField('watch_ref');
    const s = [
      step('s1', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' }),
    ];
    const filter = { changedField: catalogueId(watch) };
    const bad: [string, Json][] = [
      ['an unknown key at the top', { steps: s, bogus_key: 1 }],
      ['an unknown key at the top, camel case', { steps: s, triggerFilters: filter }],
      ['an unknown key inside triggerFilter', { steps: s, triggerFilter: { ...filter, extra: 'x' } }],
      ['setups', { setups: [{ id: 'setup_1', title: '', mode: 'none', conditions: [], steps: s }] }],
    ];
    const before = await countOf(w);
    for (const [name, definition] of bad) {
      const res = await send(cookie, 'POST', '/v1/workflows', {
        name: `bad ${uuidv7().slice(-6)}`,
        trigger_event: TRIGGER,
        definition,
      });
      const text = await res.text();
      expect(res.status, `${name}: ${text}`).toBe(400);
      expect((JSON.parse(text) as Json).code, name).toBe('bad_request');
    }
    expect(await countOf(w), 'nothing was saved').toBe(before);
    const ok = await send(cookie, 'POST', '/v1/workflows', {
      name: `ok ${uuidv7().slice(-6)}`,
      trigger_event: TRIGGER,
      definition: { steps: s, triggerFilter: filter },
    });
    expect(ok.status, 'the control').toBe(201);
    expect(await countOf(w)).toBe(before + 1);
  });

  it('PUT: each bad definition answers 400 and the saved draft is exactly as it was', async () => {
    const w = await world(lab, 'http-refuse-put');
    const cookie = await cookieOf(w);
    const watch = await w.newField('watch_put');
    const s = [
      step('s1', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'x' }),
    ];
    const filter = { changedField: catalogueId(watch) };
    const good = { steps: s, triggerFilter: filter, syncGraceMs: 1_000, emits: ['inquiry.stage_changed'] };
    const id = (
      await readJson(
        await send(cookie, 'POST', '/v1/workflows', {
          name: `put ${uuidv7().slice(-6)}`,
          trigger_event: TRIGGER,
          definition: good,
        }),
        201,
      )
    ).id as string;
    const before = JSON.stringify(await draftOf(cookie, id));
    expect(JSON.parse(before)).toEqual(good);
    const bad: [string, Json][] = [
      ['an unknown key at the top', { ...good, bogus_key: 1 }],
      ['an unknown key inside triggerFilter', { ...good, triggerFilter: { ...filter, extra: 'x' } }],
      ['setups', { setups: [{ id: 'setup_1', title: '', mode: 'none', conditions: [], steps: s }] }],
    ];
    for (const [name, definition] of bad) {
      const res = await send(cookie, 'PUT', `/v1/workflows/${id}/draft`, {
        trigger_event: TRIGGER,
        definition,
      });
      const text = await res.text();
      expect(res.status, `${name}: ${text}`).toBe(400);
      expect(JSON.stringify(await draftOf(cookie, id)), `${name}: the draft is unchanged`).toBe(before);
    }
    const edited = {
      ...good,
      steps: [
        step('s1', 'change_field', { field: catalogueId(w.field('note_a')), from: 'value', value: 'y' }),
      ],
    };
    await readJson(
      await send(cookie, 'PUT', `/v1/workflows/${id}/draft`, { trigger_event: TRIGGER, definition: edited }),
      204,
    );
    expect(await draftOf(cookie, id), 'the control: a good edit is saved').toEqual(edited);
  });
});

describe('an automation whose start filter names a field with a right: who sees its runs (audit)', () => {
  it('a viewer without the right gets the run left out of the list (some_hidden) and 404 for the single run; a viewer with the right sees both; a filter on an open field is shown to both', async () => {
    const w = await world(lab, 'http-filter-runs');
    const secret = await w.newField('secret_x', { permission: 'contacts.view' });
    const open = await w.newField('open_x');
    const publisher = await cookieOf(w, ['contacts.view']); // holds the right, so may publish a filter on the field
    const blind = await cookieOf(w);
    const sighted = await cookieOf(w, ['contacts.view']);
    const make = async (field: typeof secret, target: string) => {
      const created = await readJson(
        await send(publisher, 'POST', '/v1/workflows', {
          name: `filter runs ${uuidv7().slice(-6)}`,
          trigger_event: TRIGGER,
          definition: {
            steps: [
              step('s1', 'change_field', {
                field: catalogueId(w.field(target)),
                from: 'value',
                value: 'seen',
              }),
            ],
            triggerFilter: { changedField: catalogueId(field) },
          },
        }),
        201,
      );
      const id = created.id as string;
      await readJson(await send(publisher, 'POST', `/v1/workflows/${id}/publish`, {}), 200);
      return id;
    };
    const onSecret = await make(secret, 'note_a');
    const onOpen = await make(open, 'note_b');
    const lead = await w.lead();
    await w.write(lead, [[secret, 'hidden value']], ['locations.view', 'contacts.view']);
    await w.write(lead, [[open, 'open value']]);
    await w.drain();
    const secretRun = (await w.runs(onSecret, lead))[0]?.id as string;
    const openRun = (await w.runs(onOpen, lead))[0]?.id as string;
    expect(secretRun, 'the control: the run exists').toBeDefined();
    expect(openRun).toBeDefined();

    const list = async (cookie: string, wf: string) =>
      readJson(await send(cookie, 'GET', `/v1/workflows/${wf}/runs`), 200);
    const ids = (b: Json) => (b.data as { id: string }[]).map((r) => r.id);
    const single = async (cookie: string, wf: string, run: string) =>
      (await send(cookie, 'GET', `/v1/workflows/${wf}/runs/${run}`)).status;

    const hidden = await list(blind, onSecret);
    expect(ids(hidden), 'left out of the list').toEqual([]);
    expect(hidden.some_hidden).toBe(true);
    expect(await single(blind, onSecret, secretRun), 'the single run is 404').toBe(404);
    // the same answer as a run that does not exist
    expect(await single(blind, onSecret, uuidv7())).toBe(404);

    const seen = await list(sighted, onSecret);
    expect(ids(seen)).toEqual([secretRun]);
    expect(seen.some_hidden).toBeUndefined();
    expect(await single(sighted, onSecret, secretRun)).toBe(200);

    for (const cookie of [blind, sighted]) {
      const b = await list(cookie, onOpen);
      expect(ids(b), 'a filter on an open field is shown to both').toEqual([openRun]);
      expect(b.some_hidden).toBeUndefined();
      expect(await single(cookie, onOpen, openRun)).toBe(200);
    }
  });
});
