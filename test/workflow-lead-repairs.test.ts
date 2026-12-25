// M16-08c part 1, repairs after the two reviews (.local/m16-plans/m16-08c-repairs.md): the letters A..R below are that list's.
// Written from the repair list, not from the code. Real PostgreSQL, the production wiring on both sides, HTTP for the routes;
// synthetic data only. One test per repair unless the list asks for more.
//
//   A  GET /v1/workflows/{id}/warnings                    -> `the warnings route`
//   B  run history hides runs of a step that names a field the viewer may not read        -> `run history`
//   C  a phone number as the value of a NUMBER field      -> `typed values`
//   D  an erasure racing a held step                      -> `erasure and a held step`
//   E  GET /v1/workflow-action-fields; the restore attention workflow_target_missing   -> `the action-fields list`, restore-workflows.test.ts
//   H  assigning a named person is what assigning by hand is                          -> `a named person`
//   I  the per-field late rule with a Contact field       -> `late rule`
//   J  "already so" compares in one normal form           -> `already so`
//   K  proof A1 rows: test/proofs/a1-m12-contract.test.ts names the two-tenant case of the list below
//   L  inactivity sweep, reopen by automation, next sweep -> `the inactivity loop`
//   M  a field that got a right after publishing, or a publisher who lost it            -> `the right at run time`
//   N  the draft check alone                              -> `typed values`
//   O  unique clash first attempt; operator named; the value_does_not_fit notice        -> `a named person`, `unique`, `notice`
//   P  publish refuses what every run would skip          -> `typed values`
//   Q  a retired choice option blocks                     -> `a target that is gone`
//
// NOT covered: F and G beyond the restore listing in restore-workflows.test.ts (G's stage / lost reason needs the move); R (the allowance
// count of "already so" is left as it is, said in the report); whether the DEFINITION shows to a viewer who may not read the field
// (the builder says which; no test pins it); S and T (words and screens).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { eraseContact, updateContact } from '../src/modules/contact/index.ts';
import {
  ensureInactivityParameter,
  inactivityConfig,
  inquiryErasureHook,
  sweepBatch,
} from '../src/modules/inquiry/index.ts';
import { editDraft } from '../src/platform/automation/lifecycle.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { catalogueFor, catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import {
  DAY,
  FULL,
  HOUR,
  type Lab,
  P,
  startLab,
  step,
  steps,
  type World,
  wait,
  world,
} from './support/workflow-lead.ts';

type Json = Record<string, unknown>;
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<
    string,
    Record<string, { responses?: Record<string, { content?: Record<string, { schema?: Json }> }> }>
  >;
  components: { schemas: Record<string, Json> };
};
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
const get = (cookie: string, path: string) => capture(`${http.base}${path}`, { ...withSession(cookie) });
const getJson = async (cookie: string, path: string) => {
  const r = await get(cookie, path);
  return { status: r.status, body: r.body.length > 0 ? (JSON.parse(r.body) as Json) : {}, raw: r };
};
const ref = (f: { id: string }) => catalogueId({ entityType: 'inquiry', id: f.id });
const deadOrFailed = (w: World) =>
  w.q<{ n: number }>(
    `select count(*)::int as n from platform.work_item where tenant_id = $1 and (state = 'dead' or failures > 0)`,
  );

// ---- A: the warnings route ------------------------------------------------------------------------------------------------
describe('the warnings route (A)', () => {
  it('GET /v1/workflows/{id}/warnings answers { data: [{ step_id, field, code }] } for a unique target, [] for none, no-store; detail and publish answers carry no `warnings` field', async () => {
    const w = await world(lab, 'warn');
    const uniq = await w.newField('code_u', { unique: true });
    const withWarning = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(uniq, 'ZX-1'))));
    const without = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x'))),
    );
    const viewer = await session(w, ['workflows.view']);
    const a = await getJson(viewer, `/v1/workflows/${withWarning}/warnings`);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ data: [{ step_id: 's1', field: ref(uniq), code: 'unique_field' }] });
    expect(a.raw.headers.find(([k]) => k === 'cache-control')?.[1]).toBe('no-store');
    expect((await getJson(viewer, `/v1/workflows/${without}/warnings`)).body).toEqual({ data: [] });
    // the field is gone from the two answers that broke strict clients
    expect(Object.keys((await getJson(viewer, `/v1/workflows/${withWarning}`)).body)).not.toContain(
      'warnings',
    );
    for (const [path, op] of [
      ['/v1/workflows/{id}', 'get'],
      ['/v1/workflows/{id}/publish', 'post'],
    ] as const) {
      const schema = spec.paths[path]?.[op]?.responses?.['200']?.content?.['application/json']?.schema as
        | Json
        | undefined;
      const resolved = (
        schema?.$ref ? spec.components.schemas[String(schema.$ref).split('/').pop() as string] : schema
      ) as Json;
      expect(Object.keys((resolved?.properties as Json) ?? {}), `${op} ${path}`).not.toContain('warnings');
    }
    expect(spec.paths['/v1/workflows/{id}/warnings']?.get).toBeDefined();
  });

  it("holds the right, and is tenant-bound: 403 without workflows.view, another tenant's id is 404 (like an unknown id), its own is 200", async () => {
    const a = await world(lab, 'warn-a');
    const b = await world(lab, 'warn-b');
    const wfA = await a.publish(a.admin, steps(step('s1', 'change_field', P.field(a.field('note_a'), 'x'))));
    const wfB = await b.publish(b.admin, steps(step('s1', 'change_field', P.field(b.field('note_a'), 'x'))));
    const viewerA = await session(a, ['workflows.view']);
    const viewerB = await session(b, ['workflows.view']);
    expect(
      (await getJson(await session(a, ['locations.view']), `/v1/workflows/${wfA}/warnings`)).status,
    ).toBe(403);
    expect((await getJson(viewerA, `/v1/workflows/${wfA}/warnings`)).status).toBe(200);
    expect((await getJson(viewerB, `/v1/workflows/${wfB}/warnings`)).status).toBe(200);
    const foreign = await getJson(viewerB, `/v1/workflows/${wfA}/warnings`);
    const unknown = await getJson(viewerB, `/v1/workflows/${uuidv7()}/warnings`);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body.code).toBe(unknown.body.code);
  });
});

// ---- B: run history ----------------------------------------------------------------------------------------------------------
describe('run history hides the runs of a step that names a field the viewer may not read (B)', () => {
  it('a viewer without the field right: the run is missing from the list with some_hidden, its own read is 404 like an unknown id; a viewer with the right sees it; a plain automation is shown to both', async () => {
    const w = await world(lab, 'history');
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const holder = await w.member([...FULL, 'contacts.view']);
    const hiddenWf = await w.publish(holder, steps(step('s1', 'change_field', P.field(special, 'gold'))));
    const plainWf = await w.publish(
      w.admin,
      steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x'))),
    );
    const lead = await w.lead();
    await w.drain();
    const hiddenRun = (await w.runs(hiddenWf, lead))[0];
    const plainRun = (await w.runs(plainWf, lead))[0];
    expect(hiddenRun).toBeDefined();
    expect(plainRun).toBeDefined();

    const blind = await session(w, ['workflows.view', 'inquiries.view']);
    const sighted = await session(w, ['workflows.view', 'inquiries.view', 'contacts.view']);
    const list = async (cookie: string, wf: string) =>
      (await getJson(cookie, `/v1/workflows/${wf}/runs?limit=50`)).body;
    const seenBlind = await list(blind, hiddenWf);
    expect((seenBlind.data as Json[]).map((r) => r.id)).not.toContain(hiddenRun?.id);
    expect(seenBlind.some_hidden).toBe(true);
    const one = await get(blind, `/v1/workflows/${hiddenWf}/runs/${hiddenRun?.id}`);
    const none = await get(blind, `/v1/workflows/${hiddenWf}/runs/${uuidv7()}`);
    expect(one.status).toBe(404);
    expect(JSON.parse(one.body).code).toBe(JSON.parse(none.body).code);
    // the viewer with the right sees the run and no `some_hidden`
    const seenSighted = await list(sighted, hiddenWf);
    expect((seenSighted.data as Json[]).map((r) => r.id)).toContain(hiddenRun?.id);
    expect(seenSighted.some_hidden === undefined || seenSighted.some_hidden === false).toBe(true);
    expect((await get(sighted, `/v1/workflows/${hiddenWf}/runs/${hiddenRun?.id}`)).status).toBe(200);
    // the control: an automation with an ordinary field is shown to the blind viewer too
    expect(((await list(blind, plainWf)).data as Json[]).map((r) => r.id)).toContain(plainRun?.id);
  });
});

// ---- the action-fields list (E) and the A1 two-tenant case (K) -----------------------------------------------------------------
describe('the action-fields list (E, K)', () => {
  it('lists the ordinary custom fields this viewer may read, no-store, shaped as the contract says; a field with a right is left out for a viewer without it and for one who holds it only at a Location; 403 without workflows.view', async () => {
    const w = await world(lab, 'action-fields');
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const sens = await w.newField('sens', { classification: 'sensitive', permission: 'sensitive_data.view' });
    const external = await w.newField('ext', { externalOwner: 'unite' });
    const full = await getJson(
      await session(w, ['workflows.view', 'contacts.view', 'sensitive_data.view']),
      '/v1/workflow-action-fields?entity_type=inquiry',
    );
    expect(full.status).toBe(200);
    const ids = (full.body.fields as Json[]).map((f) => f.id);
    expect(ids).toEqual(
      expect.arrayContaining([ref(w.field('note_a')), ref(w.field('note_b')), ref(special)]),
    );
    expect(ids).not.toContain(ref(sens)); // sensitive and health are never settable
    expect(ids).not.toContain(ref(external)); // owned by another system
    for (const f of full.body.fields as Json[])
      expect(Object.keys(f).sort()).toEqual([
        'entity_type',
        'id',
        'label',
        'options_from',
        'required',
        'type',
        'unique',
      ]);
    expect(Array.isArray(full.body.paths)).toBe(true);
    expect(JSON.stringify(full.body)).not.toMatch(/value/); // never a value of a record
    // contract: the 200 schema is in the spec
    expect(spec.paths['/v1/workflow-action-fields']?.get?.responses?.['200']).toBeDefined();
    // a viewer without the right: the field with a right is not listed (the ordinary ones are)
    const plain = await getJson(await session(w, ['workflows.view']), '/v1/workflow-action-fields');
    const plainIds = (plain.body.fields as Json[]).map((f) => f.id);
    expect(plainIds).toContain(ref(w.field('note_a')));
    expect(plainIds).not.toContain(ref(special));
    // the right held at one Location only is not tenant-wide: left out
    const atLoc = await w.member([]);
    await grantPermissions(lab.t.db, w.tenant.tenantId, atLoc, ['contacts.view'], w.loc1);
    const cookie = await makeSession(lab.t.db, w.tenant.tenantId, atLoc.id, lab.clock.now(), [
      'workflows.view',
    ]);
    const locIds = ((await getJson(cookie, '/v1/workflow-action-fields')).body.fields as Json[]).map(
      (f) => f.id,
    );
    expect(locIds).toContain(ref(w.field('note_a')));
    expect(locIds).not.toContain(ref(special));
    expect((await getJson(await session(w, ['locations.view']), '/v1/workflow-action-fields')).status).toBe(
      403,
    );
  });

  it("isolation: tenant A's fields never reach the list of tenant B, and each sees its own", async () => {
    const A = await world(lab, 'iso-fields-a');
    const B = await world(lab, 'iso-fields-b');
    const fa = await A.newField('only_in_a');
    const fb = await B.newField('only_in_b');
    const idsOf = async (w: World) =>
      (
        (await getJson(await session(w, ['workflows.view']), '/v1/workflow-action-fields')).body
          .fields as Json[]
      ).map((f) => f.id);
    const [a, b] = [await idsOf(A), await idsOf(B)];
    expect(a).toContain(ref(fa));
    expect(b).toContain(ref(fb));
    expect(a).not.toContain(ref(fb));
    expect(b).not.toContain(ref(fa));
  });
});

// ---- typed values: C, N, P ---------------------------------------------------------------------------------------------------
describe('typed values (C, N, P)', () => {
  it('C: a whole number with 9 or more digits in a row (a phone number) as the value of a NUMBER field is refused with value_not_allowed; 1500000 is fine', async () => {
    const w = await world(lab, 'num-phone');
    const num = await w.newField('amount', { type: 'number' });
    const attempt = (v: string) => w.tryPublish(w.admin, steps(step('s1', 'change_field', P.field(num, v))));
    expect(await attempt('971501234567')).toMatchObject({ code: 'value_not_allowed' });
    expect(await attempt('123456789')).toMatchObject({ code: 'value_not_allowed' }); // nine digits
    expect(await attempt('12345678')).toBe('accepted'); // eight digits
    expect(await attempt('1500000')).toBe('accepted');
  });

  it('N: createDraft and editDraft alone refuse an e-mail or phone look-alike and store nothing', async () => {
    const w = await world(lab, 'draft-only');
    const count = async () =>
      (await w.q<{ n: number }>('select count(*)::int as n from platform.workflow where tenant_id = $1'))[0]
        ?.n;
    const before = await count();
    for (const v of ['ottoline@example.invalid', '+971 50 555 0100'])
      expect(
        await w.draft(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), v)))).then(
          () => 'stored',
          (e) => (e as { extra?: { errors?: { code: string }[] } }).extra?.errors?.[0]?.code,
        ),
        v,
      ).toBe('value_not_allowed');
    expect(await count()).toBe(before);
    const good = await w.draft(
      w.admin,
      steps(step('s1', 'change_field', P.field(w.field('note_a'), 'fine'))),
    );
    const stored = async () =>
      (
        await w.q<{ d: unknown }>(
          'select draft_definition as d from platform.workflow where tenant_id = $1 and id = $2',
          [good],
        )
      )[0]?.d;
    const was = JSON.stringify(await stored());
    await expect(
      w.inTenant(w.admin, (tx, access) =>
        editDraft(tx, { access, automation: lab.api.automation }, lab.clock, good, {
          triggerEvent: 'inquiry.created',
          definition: steps(
            step('s1', 'change_field', P.field(w.field('note_a'), 'ottoline@example.invalid')),
          ),
        }),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ code: 'value_not_allowed' }] } });
    expect(JSON.stringify(await stored())).toBe(was);
  });

  it('P: publish refuses what every run would skip: a number beyond the safe integer, a date-time with more than 6 decimals; the edges are accepted', async () => {
    const w = await world(lab, 'publish-fit');
    const num = await w.newField('amount', { type: 'number' });
    const when = await w.newField('happened', { type: 'datetime' });
    const attempt = (f: typeof num, v: string) =>
      w.tryPublish(w.admin, steps(step('s1', 'change_field', P.field(f, v))));
    expect(await attempt(num, '9007199254740993')).not.toBe('accepted');
    // (the edge 9007199254740991 itself is a 16-digit whole number, which repair C now refuses as a phone look-alike)
    expect(await attempt(num, '1500000')).toBe('accepted');
    expect(await attempt(when, '2026-12-24T10:00:00.1234567Z')).not.toBe('accepted');
    expect(await attempt(when, '2026-12-24T10:00:00.123456Z')).toBe('accepted');
  });
});

// ---- Q: a target that is gone --------------------------------------------------------------------------------------------------
describe('a target that is gone (Q)', () => {
  it('a retired choice option blocks the run like a retired stage: blocked, one notice, nothing written', async () => {
    const w = await world(lab, 'option');
    const pick = await w.newField('warmth', {
      type: 'choice',
      options: [{ label: 'Warm' }, { label: 'Cold' }],
    });
    const warm = pick.options[0]?.id as string;
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(pick, warm))));
    await w.root.query(
      `update platform.field_definition set options = (select jsonb_agg(case when o->>'id' = $2 then jsonb_set(o, '{retired}', 'true') else o end) from jsonb_array_elements(options) o) where id = $1`,
      [pick.id, warm],
    );
    const lead = await w.lead();
    await w.drain();
    const runs = await w.runs(wf, lead);
    expect(runs[0]?.state).toBe('blocked');
    expect(runs[0]?.reason).toBe('blocked_option');
    expect(await w.notices(wf)).toBe(1);
    expect(await w.value(lead, 'warmth')).toBeUndefined();
  });
});

// ---- M: the right at run time ------------------------------------------------------------------------------------------------
describe('the right at run time (M, F)', () => {
  it('a field that got a right AFTER publishing, with a publisher who lacks it: the run is blocked with blocked_target_field and nothing is written', async () => {
    const w = await world(lab, 'right-added');
    const f = await w.newField('later_right');
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(f, 'x'))));
    const before = await w.lead();
    await w.drain();
    expect(await w.value(before, 'later_right')).toBe('x'); // the control: it works before the right exists
    await w.root.query("update platform.field_definition set permission = 'contacts.view' where id = $1", [
      f.id,
    ]);
    const lead = await w.lead();
    await w.drain();
    expect((await w.runs(wf, lead))[0]).toMatchObject({ state: 'blocked', reason: 'blocked_target_field' });
    expect(await w.value(lead, 'later_right')).toBeUndefined();
  });

  it('the publisher of the pinned version lost the right: the run is blocked, nothing is written; while they hold it the run writes', async () => {
    const w = await world(lab, 'right-lost');
    const special = await w.newField('vip_note', { permission: 'contacts.view' });
    const holder = await w.member([...FULL, 'contacts.view']);
    const wf = await w.publish(holder, steps(step('s1', 'change_field', P.field(special, 'gold'))));
    const first = await w.lead();
    await w.drain();
    expect(await w.value(first, 'vip_note')).toBe('gold');
    await w.root.query('delete from iam.role_assignment where tenant_id = $1 and membership_id = $2', [
      w.tenant.tenantId,
      holder.id,
    ]);
    await grantPermissions(lab.t.db, w.tenant.tenantId, holder, FULL);
    const second = await w.lead();
    await w.drain();
    expect((await w.runs(wf, second))[0]).toMatchObject({ state: 'blocked', reason: 'blocked_target_field' });
    expect(await w.value(second, 'vip_note')).toBeUndefined();
  });
});

// ---- L: the inactivity loop ----------------------------------------------------------------------------------------------------
describe('the inactivity loop (L)', () => {
  it('the sweep closes a lead, an automation "stage changed" with if_closed: move reopens it, and the NEXT sweep closes nothing (the reopen is activity)', async () => {
    const w = await world(lab, 'inactivity');
    const cfg = inactivityConfig();
    const days = (
      await w.t.db.withTenant(w.tenant.tenantId, (tx) => ensureInactivityParameter(tx, lab.clock, cfg))
    ).value;
    await w.publish(
      w.admin,
      steps(step('s1', 'change_stage', P.stage(w.stage('contacted'), { if_closed: 'move' }))),
      {
        trigger: 'inquiry.stage_changed',
      },
    );
    const lead = await w.lead();
    await w.drain(); // the created event: nothing listens
    lab.clock.advance((days + 2) * DAY);
    const sweep = () =>
      w.t.db.withTenant(w.tenant.tenantId, (tx) =>
        sweepBatch({
          tx,
          clock: lab.clock,
          registry: lab.worker.registry,
          reporting: lab.worker.reporting,
          bus: lab.worker.bus,
          origin: 'system',
          correlationId: uuidv7(),
        }),
      );
    expect(await sweep()).toBe(1);
    expect((await w.row(lead)).outcome).toBe('lost');
    await w.drain(); // the system event starts the automation, which reopens the lead
    const reopened = await w.row(lead);
    expect(reopened.stage_key).toBe('contacted');
    expect(reopened.outcome).toBe('open');
    expect(reopened.last_activity_at.getTime()).toBe(lab.clock.now().getTime()); // a reopen IS activity
    lab.clock.advance(DAY);
    expect(await sweep()).toBe(0);
    await w.drain();
    expect((await w.row(lead)).stage_key).toBe('contacted');
  }, 120_000);
});

// ---- D: erasure and a held step ------------------------------------------------------------------------------------------------
describe('erasure and a held step (D)', () => {
  const keys = fingerprintKeys(randomBytes(32));
  const erase = (w: World, contactId: string) =>
    w.t.db.withTenant(w.tenant.tenantId, (tx) =>
      eraseContact(w.ctx(tx), contactId, {
        keys,
        grants: new Grants(
          [
            'contacts.erase',
            'retention_hold.view',
            'retention.manage',
            'health_data.view',
            'sensitive_data.view',
          ].map((permission) => ({
            permission,
            scope: { type: 'tenant' as const },
          })),
        ),
        hooks: [inquiryErasureHook],
      }),
    );
  const held = (w: World) =>
    w.publish(
      w.admin,
      steps(wait('w1', HOUR), step('s1', 'change_field', P.field(w.field('note_a'), 'after the wait'))),
    );

  it('an erasure that races the step when the wait ends always commits (never a deadlock or a failure); the run does not write after it, three rounds', async () => {
    const w = await world(lab, 'erase-race');
    const wf = await held(w);
    for (let round = 0; round < 3; round++) {
      const lead = await w.lead();
      await w.drain(); // the run is waiting
      const contactId = (await w.row(lead)).contact_id;
      lab.clock.advance(HOUR + 60_000);
      const [erased] = await Promise.allSettled([erase(w, contactId), w.drain()]);
      expect(erased.status, `round ${round}: the erasure must commit`).toBe('fulfilled');
      await w.drain();
      const run = (await w.runs(wf, lead))[0];
      expect(['completed', 'exited'], `round ${round}`).toContain(run?.state);
      if (run?.state === 'exited') expect(run.reason).toBe('record_erased');
      expect(
        await w.value(lead, 'note_a'),
        `round ${round}: nothing of the erased person is left`,
      ).toBeUndefined();
    }
    expect((await deadOrFailed(w))[0]?.n).toBe(0);
  }, 120_000);

  it('the step gives way while the Contact is locked: it does not wait, loses no attempt, writes nothing, and goes on later', async () => {
    const w = await world(lab, 'erase-hold');
    const wf = await held(w);
    const lead = await w.lead();
    await w.drain();
    const contactId = (await w.row(lead)).contact_id;
    lab.clock.advance(HOUR + 60_000);
    const locker = await lab.t.raw('postgres');
    await locker.query('begin');
    try {
      await locker.query('select id from contact.contact where id = $1 and tenant_id = $2 for update', [
        contactId,
        w.tenant.tenantId,
      ]);
      const outcome = await Promise.race([
        w.drain().then(() => 'returned'),
        new Promise((resolve) => setTimeout(() => resolve('waited'), 15_000)),
      ]);
      expect(outcome, 'the step must not wait for the lock an erasure holds').toBe('returned');
      expect(await w.value(lead, 'note_a')).toBeUndefined();
    } finally {
      await locker.query('rollback');
      await locker.end();
    }
    expect((await deadOrFailed(w))[0]?.n, 'no attempt is lost').toBe(0);
    lab.clock.advance(10 * 60_000);
    await w.drain();
    expect(await w.value(lead, 'note_a')).toBe('after the wait');
    expect((await w.runs(wf, lead))[0]?.state).toBe('completed');
  }, 120_000);
});

describe('a busy Contact does not hand on to the next Setup (D)', () => {
  it('Setup 1 is given back while the Contact is locked: Setup 2 does not start meanwhile; after the lock goes, both run, in order', async () => {
    const w = await world(lab, 'busy-handon');
    const setup = (id: string, s: unknown[]) => ({ id, title: '', mode: 'none', conditions: [], steps: s });
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'one'))));
    await w.plant(wf, {
      setups: [
        setup('one', [step('s1', 'change_field', P.field(w.field('note_a'), 'one'))]),
        setup('two', [step('s2', 'change_field', P.field(w.field('note_b'), 'two'))]),
      ],
    });
    const lead = await w.lead(); // the event is queued, not read yet
    const contactId = (await w.row(lead)).contact_id;
    const locker = await lab.t.raw('postgres');
    await locker.query('begin');
    try {
      await locker.query('select id from contact.contact where id = $1 and tenant_id = $2 for update', [
        contactId,
        w.tenant.tenantId,
      ]);
      const outcome = await Promise.race([
        w.drain().then(() => 'returned'),
        new Promise((resolve) => setTimeout(() => resolve('waited'), 15_000)),
      ]);
      expect(outcome).toBe('returned');
      expect(await w.value(lead, 'note_a')).toBeUndefined();
      expect(await w.value(lead, 'note_b')).toBeUndefined();
      expect(
        (await w.runs(wf, lead)).find((r) => r.setup_id === 'two'),
        'Setup 2 must not start meanwhile',
      ).toBeUndefined();
    } finally {
      await locker.query('rollback');
      await locker.end();
    }
    lab.clock.advance(60_000);
    await w.drain();
    expect(await w.value(lead, 'note_a')).toBe('one');
    expect(await w.value(lead, 'note_b')).toBe('two');
    expect((await deadOrFailed(w))[0]?.n, 'no attempt lost').toBe(0);
  }, 120_000);
});

describe('a Contact that stays busy longer than the limit (D)', () => {
  it('the step fails like any error, is retried, and dies as a dead letter after the last attempt; the next Setup still starts; the lead is not changed by the blocked step; control: a lock that goes away in time lets the step run once', async () => {
    const w = await world(lab, 'busy-limit');
    const setup = (id: string, s: unknown[]) => ({ id, title: '', mode: 'none', conditions: [], steps: s });
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'one'))));
    await w.plant(wf, {
      setups: [
        setup('one', [step('s1', 'change_field', P.field(w.field('note_a'), 'one'))]),
        setup('two', [step('s2', 'change_field', P.field(w.field('note_b'), 'two'))]),
      ],
    });
    const timerOf = async (runId: string) =>
      (
        await w.q<{ state: string; failures: number; last_error_code: string | null }>(
          `select state, failures, last_error_code from platform.work_item where tenant_id = $1 and kind = 'workflow.timer' and ref_id = $2`,
          [runId],
        )
      )[0];
    const holding = async (leadId: string) => {
      const locker = await lab.t.raw('postgres');
      await locker.query('begin');
      await locker.query('select id from contact.contact where id = $1 and tenant_id = $2 for update', [
        (await w.row(leadId)).contact_id,
        w.tenant.tenantId,
      ]);
      return {
        release: async () => {
          await locker.query('rollback');
          await locker.end();
        },
      };
    };

    // control: the lock goes away well before the limit; the step runs once and both Setups finish
    const ok = await w.lead();
    const lockOk = await holding(ok);
    await w.drain();
    expect(await w.value(ok, 'note_a')).toBeUndefined();
    await lockOk.release();
    lab.clock.advance(60_000);
    await w.drain();
    expect(await w.value(ok, 'note_a')).toBe('one');
    expect(await w.value(ok, 'note_b')).toBe('two');
    expect(await w.done(wf, 's1')).toBe(1);
    expect(await w.done(wf, 's2')).toBe(1);

    // the lock stays: past the limit the step fails, is retried, and after the last attempt it is a dead letter
    const stuck = await w.lead();
    const before = await w.row(stuck);
    const lock = await holding(stuck);
    try {
      await w.drain(); // found busy: the clock of the limit starts here
      const first = (await w.runs(wf, stuck)).find((r) => r.setup_id === 'one');
      expect(first?.state).toBe('waiting');
      expect((await w.runs(wf, stuck)).find((r) => r.setup_id === 'two')).toBeUndefined(); // no hand-on while merely busy
      lab.clock.advance(10 * 60_000 + 1_000); // past BUSY_LIMIT_MS: the clock moves, nothing waits
      let item = await timerOf(first?.id as string);
      for (let attempt = 0; attempt < 14 && item?.state !== 'dead'; attempt++) {
        await w.drain();
        item = await timerOf(first?.id as string);
        if (item?.state !== 'dead') lab.clock.advance(2 * 60_000);
      }
      expect(item?.state, 'the item of Setup 1 is a dead letter (clinic_needs_attention)').toBe('dead');
      expect(item?.last_error_code, 'with its reason').toBeTruthy();
      expect(item?.failures).toBeGreaterThanOrEqual(10 - 1);
      // the next Setup still starts, once, after the last attempt (it is itself busy while the lock holds)
      expect((await w.runs(wf, stuck)).filter((r) => r.setup_id === 'two')).toHaveLength(1);
      // the blocked step changed nothing
      const now = await w.row(stuck);
      expect(now.version).toBe(before.version);
      expect(await w.value(stuck, 'note_a')).toBeUndefined();
    } finally {
      await lock.release();
    }
    lab.clock.advance(60_000);
    await w.drain();
    expect(await w.value(stuck, 'note_b')).toBe('two'); // Setup 2 went on once the lock was gone
    expect(await w.value(stuck, 'note_a')).toBeUndefined(); // Setup 1 stays dead: nothing wrote it
    expect(await w.done(wf, 's1'), 'only the control lead ever ran step s1').toBe(1);
    expect(await w.done(wf, 's2')).toBe(2);
  }, 180_000);
});

// ---- I: late rule with a Contact field ------------------------------------------------------------------------------------------
describe('late rule (I)', () => {
  it('a "contact field changed" filter on one Contact field still starts once when another Contact field changes right after', async () => {
    const w = await world(lab, 'late-contact', { fields: false });
    const score = await w.newField('c_score', { entityType: 'contact', type: 'number' });
    const visits = await w.newField('c_visits', { entityType: 'contact', type: 'number' });
    const wf = await w.publish(
      w.admin,
      {
        triggerFilter: { changedField: catalogueId({ entityType: 'contact', id: score.id }) },
        steps: [step('s1', 'notify_staff', { notice: 'changed_alert' })],
      } as never,
      { trigger: 'contact.field_changed' },
    );
    const lead = await w.lead();
    const contactId = (await w.row(lead)).contact_id;
    await w.drain();
    const write = (changes: [typeof score, number][]) =>
      w.t.db.withTenant(w.tenant.tenantId, async (tx) =>
        updateContact(w.ctx(tx) as never, contactId, {
          custom: {
            changes: Object.fromEntries(changes.map(([d, v]) => [d.id, v])),
            grants: new Grants([{ permission: 'locations.view', scope: { type: 'tenant' as const } }]),
            catalogue: await catalogueFor(tx, catalogue, 'contact'),
          },
        } as never),
      );
    await write([[score, 7]]);
    await write([[visits, 3]]);
    await w.drain();
    expect(await w.runs(wf, contactId)).toHaveLength(1);
  });
});

// ---- J: already so -------------------------------------------------------------------------------------------------------------
describe('already so (J)', () => {
  it('a stored number and a stored instant equal to the step value in another written form: the step writes nothing', async () => {
    const w = await world(lab, 'already-so', { fields: false });
    const num = await w.newField('amount', { type: 'number' });
    const when = await w.newField('happened', { type: 'datetime' });
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', P.field(num, '5.0')),
        step('s2', 'change_field', P.field(when, '2026-12-24T10:00:00Z')),
      ),
    );
    const lead = await w.lead();
    await w.write(lead, [
      [num, 5],
      [when, '2026-12-24T14:00:00+04:00'],
    ]);
    const before = await w.row(lead);
    await w.drain();
    expect((await w.row(lead)).version, 'nothing was written').toBe(before.version);
    expect(await w.lines(wf, lead)).toEqual(['s1:done', 's2:done']);
    expect(
      await w.eventsOf(lead, 'inquiry.field_changed').then((e) => e.filter((x) => x.origin === 'automation')),
    ).toEqual([]);
  });
});

// ---- H, O: a named person -------------------------------------------------------------------------------------------------------
describe('a named person (H, O)', () => {
  it("H: a person with no access at the lead's Location is assigned exactly as by hand (both work); O: an operator Membership is refused", async () => {
    const w = await world(lab, 'named');
    const nobody = await w.member([]); // no right anywhere
    const byHand = await w.lead();
    await w.assignByStaff(byHand, nobody.id);
    expect((await w.row(byHand)).assignee_membership_id).toBe(nobody.id); // what the hand path does today
    const { lead } = await (async () => {
      const wf = await w.publish(w.admin, steps(step('s1', 'assign', P.person(nobody.id))));
      const l = await w.lead();
      await w.drain();
      return { wf, lead: l };
    })();
    expect((await w.row(lead)).assignee_membership_id).toBe(nobody.id);

    const operator = await w.member([]);
    await w.root.query(
      "update iam.membership set kind = 'operator', expires_at = '2099-01-01T00:00:00Z' where id = $1",
      [operator.id],
    );
    expect(await w.tryPublish(w.admin, steps(step('s1', 'assign', P.person(operator.id))))).not.toBe(
      'accepted',
    );
    expect(await w.tryPublish(w.admin, steps(step('s1', 'assign', P.person(nobody.id))))).toBe('accepted');
  });
});

// ---- O: unique at the first attempt, the value_does_not_fit notice ------------------------------------------------------------
describe('unique and the notice (O)', () => {
  it('L1: a unique clash succeeds at the FIRST attempt: no retry, no failure, the run completes in the first drain', async () => {
    const w = await world(lab, 'unique-first');
    const code = await w.newField('code_u', { unique: true });
    const first = await w.lead();
    await w.write(first, [[code, 'DUP-9']]);
    const wf = await w.publish(
      w.admin,
      steps(
        step('s1', 'change_field', P.field(code, 'DUP-9')),
        step('s2', 'change_field', P.field(w.field('note_a'), 'after')),
      ),
    );
    const second = await w.lead();
    await w.drain();
    expect((await w.runs(wf, second))[0]?.state).toBe('completed');
    expect((await deadOrFailed(w))[0]?.n, 'no failed attempt anywhere').toBe(0);
  });

  it('L3: a value that does not fit raises the notice automation.value_does_not_fit once a day, with no value in it', async () => {
    const w = await world(lab, 'notice-fit');
    const num = await w.newField('amount', { type: 'number' });
    const wf = await w.publish(w.admin, steps(step('s1', 'change_field', P.field(w.field('note_a'), 'x'))));
    await w.plant(wf, steps(step('s1', 'change_field', P.field(num, 'twelve-dozen'))));
    const tasks = () =>
      w.q<{ title: string; execution_key: string }>(
        `select title, execution_key from task.task where tenant_id = $1 and title = 'automation.value_does_not_fit'`,
      );
    await w.lead();
    await w.lead();
    await w.drain();
    expect(await tasks()).toHaveLength(1); // two leads, one day, one notice
    lab.clock.advance(DAY);
    await w.lead();
    await w.drain();
    expect(await tasks()).toHaveLength(2); // a new day, a new notice
    const all = await w.q<{ n: number }>(
      `select count(*)::int as n from task.task x where x.tenant_id = $1 and row_to_json(x)::text like '%twelve-dozen%'`,
    );
    expect(all[0]?.n).toBe(0);
  });
});
