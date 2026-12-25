// M16-08d, pull request B1 (the API the automation builder screen needs), over HTTP, on real PostgreSQL 18. Written from the plan
// (.local/m16-plans/m16-07-08de-plan.md: B1, gaps G1 to G5, the checks after the plan check) and TASKS-M16.md, not from the code.
// The choice lists (G6) and the limits (G8) are in workflow-choices-api.test.ts. Synthetic data only; time from the TestClock.
//
//   G1  a draft made of Setups is saved, read back and checked with nothing lost or changed; an unknown key is refused, never
//       dropped; the older `steps` form works as before; the publish gate for several Setups stays closed
//                                                                                    -> `setups over HTTP`, `the gate`
//   G3  every mistake and warning names its Setup and its row, in the second Setup too; the save says the same first mistake
//       (the builder answers this on POST /v1/workflow-checks: the Problem shape stays closed)   -> `the check names Setup and row`
//   G4  the draft version: one compare-and-set; two saves at the same moment, one wins and one is 412; without a version a
//       save works as before                                                           -> `the draft version`
//   G5  renaming: the right, the version, the checks of a new name, no title or name in the audit; another business's
//       workflow is 404                                                              -> `rename`
//
// Not covered here: the words of any refusal; the screen; that the real worker RUNS a Setup (workflow-setups-run.test.ts does);
// the system workflow rename (a protected row needs the notification types: notification-types tests).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { catalogueId } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  BUILDER,
  bootHttp,
  call,
  errorsOf,
  type Http,
  type Json,
  sessionFor,
} from './support/workflow-http.ts';
import { step, type World, world } from './support/workflow-lead.ts';

let h: Http;
beforeAll(async () => {
  h = await bootHttp();
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

const TRIGGER = 'inquiry.created';
const FIELD_TRIGGER = 'inquiry.field_changed';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** letters only: seven random digits in a row look like a phone number, and a typed value that does is refused */
const unique = () =>
  uuidv7()
    .slice(-8)
    .replace(/\d/g, (d) => 'ghijklmnop'[Number(d)] as string);
const newName = (what: string) => `${what} ${unique()}`;

/** the three Setups of the example in the task: ids kept, titles and ids as the business typed and the screen made them */
const S1 = 'setup_1';
const S2 = 'setup_a1b2c3d4e5f6';
const S3 = 'setup_k9m2x7q4w1z8';
const ref = (w: World, key: string) => catalogueId(w.field(key));
const act = (
  id: string,
  params: Record<string, string> = { notice: 'new_enquiry' },
  action = 'notify_staff',
) => step(id, action, params);
const setValue = (w: World, id: string, key: string, value: string) =>
  step(id, 'change_field', { field: ref(w, key), from: 'value', value });
const setPath = (w: World, id: string, key: string, path: string) =>
  step(id, 'change_field', { field: ref(w, key), from: 'path', path });
const waitFor = (id: string, durationMs: number): Json => ({ id, type: 'wait', durationMs });
const hours = (id: string, when: 'open' | 'closed'): Json => ({
  id,
  type: 'condition',
  kind: 'business_hours',
  when,
});
const setup = (id: string, title: string, mode: string, conditions: Json[], steps: Json[]): Json => ({
  id,
  title,
  mode,
  conditions,
  steps,
});

/** a business, a builder session and a viewer session */
async function business(label: string) {
  const w = await world(h.lab, label);
  return {
    w,
    cookie: await sessionFor(h, w, BUILDER),
    viewer: await sessionFor(h, w, ['workflows.view']),
  };
}

/** the whole example: three Setups (all, none, any) with conditions, waits, targets and ids, and the keys beside `setups` */
async function example(w: World) {
  const watch = await w.newField('watch_me');
  const [stage1, stage2] = [...w.stages.values()];
  const person = await w.member(['inquiries.manage']);
  const definition: Json = {
    setups: [
      setup(
        S1,
        'Google implants',
        'all',
        [
          { id: 'c1', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'eq', value: stage1 },
          {
            id: 'c2',
            type: 'condition',
            kind: 'field',
            field: ref(w, 'note_a'),
            op: 'contains',
            value: 'implant',
          },
        ],
        [
          setPath(w, 'a1', 'note_b', '{{lead.utm_params.gclid}}'),
          waitFor('a2', 24 * HOUR),
          step('a3', 'assign', { membership_id: person.id }),
          act('a4'),
        ],
      ),
      setup(
        S2,
        'Facebook',
        'none',
        [],
        [
          step('b1', 'change_stage', { stage_id: stage2 as string }),
          {
            id: 'b2',
            type: 'wait_event',
            event: 'inquiry.stage_changed',
            timeoutMs: 2 * HOUR,
            onTimeout: 'exit',
          },
          setValue(w, 'b3', 'note_a', 'second'),
        ],
      ),
      setup(S3, '', 'any', [hours('c3', 'open'), hours('c4', 'closed')], [act('d1')]),
    ],
    triggerFilter: { changedField: catalogueId(watch) },
    syncGraceMs: 60_000,
    emits: ['inquiry.stage_changed'],
  };
  return { definition, watch };
}

const make = async (cookie: string, definition: Json, trigger = TRIGGER, name = newName('builder')) => {
  const a = await call(h, cookie, 'POST', '/v1/workflows', { name, trigger_event: trigger, definition });
  expect(a.status, `create: ${a.text}`).toBe(201);
  return { a, id: a.body.id as string, name };
};
const save = (
  cookie: string,
  id: string,
  definition: Json,
  trigger = TRIGGER,
  headers: Record<string, string> = {},
) => call(h, cookie, 'PUT', `/v1/workflows/${id}/draft`, { trigger_event: trigger, definition }, headers);
/** a save that sends the version it read: a draft of Setups is replaced only so (a save without it is 428) */
const saveRead = async (cookie: string, id: string, definition: Json, trigger = TRIGGER) =>
  save(cookie, id, definition, trigger, { 'if-match': (await detail(cookie, id)).etag ?? '' });
const detail = (cookie: string, id: string) => call(h, cookie, 'GET', `/v1/workflows/${id}`);
/** the stored draft as the detail route answers it, and as the editor's own route answers it: both must agree */
async function stored(cookie: string, id: string) {
  const d = await detail(cookie, id);
  const e = await call(h, cookie, 'GET', `/v1/workflows/${id}/draft`);
  expect(d.status, d.text).toBe(200);
  expect(e.status, e.text).toBe(200);
  const fromDetail = (d.body.draft as { definition: unknown } | null)?.definition;
  expect(e.body.definition, 'the editor route and the detail route read the same draft').toEqual(fromDetail);
  return { definition: fromDetail, detail: d, editor: e };
}
const auditText = async (w: World) =>
  (await w.q<{ t: string }>('select data::text as t from platform.audit_log where tenant_id = $1')).map(
    (r) => r.t,
  );
const countOf = async (w: World) =>
  (await w.q<{ n: number }>('select count(*)::int as n from platform.workflow where tenant_id = $1'))[0]?.n ??
  0;

// ---- G1 ---------------------------------------------------------------------------------------------------------------------
describe('setups over HTTP: saved, read back and checked with nothing lost or changed', () => {
  it('POST then PUT: three Setups with conditions, waits, targets, ids, emits, triggerFilter and syncGraceMs come back exactly as sent, both ways of reading', async () => {
    const { w, cookie } = await business('setups-keep');
    const { definition } = await example(w);
    const { a, id } = await make(cookie, definition, FIELD_TRIGGER);
    expect(a.status, a.text).toBe(201);
    expect((await stored(cookie, id)).definition, 'after POST').toEqual(definition);

    // edited: reordered (ids travel with their Setup), one title changed, one condition value changed, one step added
    const [first, second, third] = definition.setups as Json[];
    const edited: Json = {
      ...definition,
      setups: [
        third,
        { ...(first as Json), title: 'Google, implants and crowns' },
        { ...(second as Json), steps: [...((second as Json).steps as Json[]), act('b4')] },
      ],
    };
    const put = await saveRead(cookie, id, edited, FIELD_TRIGGER);
    expect(put.status, put.text).toBe(204);
    const after = await stored(cookie, id);
    expect(after.definition, 'after PUT').toEqual(edited);
    expect(((after.definition as Json).setups as Json[]).map((s) => s.id)).toEqual([S3, S1, S2]);
    expect(after.editor.body.from).toBe('draft');
  });

  it('a Setup title, its conditions and its values are not in the audit of any write (a title is never audited)', async () => {
    const { w, cookie } = await business('setups-audit');
    const title = `Quillon ${unique()}`;
    const typed = `zephyrine${unique()}`;
    const definition = {
      setups: [
        setup(
          S1,
          title,
          'all',
          [
            {
              id: 'c1',
              type: 'condition',
              kind: 'field',
              field: ref(w, 'note_a'),
              op: 'contains',
              value: typed,
            },
          ],
          [act('a1')],
        ),
      ],
    };
    const { id } = await make(cookie, definition);
    const resaved = await saveRead(cookie, id, definition);
    expect(resaved.status, `${resaved.text} / detail ${(await detail(cookie, id)).status}`).toBe(204);
    // one Setup without conditions can be published (the gate is for several); its audit row must not carry the title either
    const plain = { setups: [setup(S1, title, 'none', [], [act('a1')])] };
    const ok = await make(cookie, plain);
    expect((await call(h, cookie, 'POST', `/v1/workflows/${ok.id}/publish`, {})).status).toBe(200);
    const published = await w.q<{ action: string }>(
      'select action from platform.audit_log where tenant_id = $1 and entity_id = $2',
      [ok.id],
    );
    expect(
      published.map((r) => r.action),
      'the publish was audited, so this checks something',
    ).toContain('workflow.published');
    for (const r of await auditText(w)) {
      expect(r).not.toContain(title);
      expect(r).not.toContain(typed);
    }
  });

  it('the older `steps` form works as before: saved and read back as sent, published, replaced by Setups and back, with no key invented', async () => {
    const { w, cookie } = await business('old-form');
    const old = (value: string): Json => ({ steps: [setValue(w, 's1', 'note_a', value), act('s2')] });
    const { a, id } = await make(cookie, old('first'));
    expect(a.status, a.text).toBe(201);
    expect((await stored(cookie, id)).definition).toEqual(old('first'));
    expect((await save(cookie, id, old('second'))).status).toBe(204);
    expect((await stored(cookie, id)).definition).toEqual(old('second'));

    const published = await call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {});
    expect(published.status, published.text).toBe(200);
    expect((await detail(cookie, id)).body.definition, 'the published definition is the one saved').toEqual(
      old('second'),
    );
    // it runs, as it always did
    const lead = await w.lead();
    await w.drain();
    expect(await w.runs(id, lead)).toHaveLength(1);
    expect(await w.value(lead, 'note_a')).toBe('second');

    // the draft becomes Setups and then the older form again: each replaces the other whole, nothing of the first is left
    const asSetups: Json = { setups: [setup(S1, '', 'none', [], [act('s1')])] };
    expect((await save(cookie, id, asSetups)).status).toBe(204);
    expect((await stored(cookie, id)).definition).toEqual(asSetups);
    expect((await saveRead(cookie, id, old('third'))).status).toBe(204);
    const back = (await stored(cookie, id)).definition as Json;
    expect(back).toEqual(old('third'));
    expect(Object.keys(back)).not.toContain('setups');
  });

  it('an unknown key is refused (400) at the top, inside a Setup and inside triggerFilter, in POST and PUT, and nothing is saved or dropped; both forms at once, and shapes that are not Setups, are 400 and never a server error', async () => {
    const { w, cookie } = await business('unknown-keys');
    const watch = await w.newField('watch_keys');
    const good: Json = {
      setups: [setup(S1, 'One', 'none', [], [act('a1')])],
      triggerFilter: { changedField: catalogueId(watch) },
      syncGraceMs: 1_000,
      emits: ['inquiry.stage_changed'],
    };
    const { id } = await make(cookie, good, FIELD_TRIGGER);
    const before = await stored(cookie, id);
    const etagBefore = before.detail.etag;
    const one = setup(S1, 'One', 'none', [], [act('a1')]);
    const s = (extra: Json = {}): Json => ({ ...one, ...extra });
    const bad: [string, Json][] = [
      ['an unknown key at the top', { ...good, bogus_key: 1 }],
      ['the key spelled in snake case', { ...good, trigger_filter: { changedField: catalogueId(watch) } }],
      ['an unknown key in a Setup', { ...good, setups: [s({ priority: 3 })] }],
      [
        'an unknown key inside triggerFilter',
        { ...good, triggerFilter: { changedField: catalogueId(watch), extra: 'x' } },
      ],
      ['both forms at once', { ...good, steps: [act('s1')] }],
      ['setups that is not a list', { ...good, setups: { id: S1 } }],
      ['a Setup that is not an object', { ...good, setups: [5] }],
      ['a step that is null', { ...good, setups: [{ ...s(), steps: [null] }] }],
      ['a condition that is a number', { ...good, setups: [{ ...s(), mode: 'all', conditions: [7] }] }],
      ['no Setup at all', { ...good, setups: [] }],
    ];
    const count = await countOf(w);
    for (const [name, definition] of bad) {
      const post = await call(h, cookie, 'POST', '/v1/workflows', {
        name: newName('bad'),
        trigger_event: FIELD_TRIGGER,
        definition,
      });
      expect(post.status, `POST ${name}: ${post.text}`).toBe(400);
      expect(post.body.code, `POST ${name}`).toBe('bad_request');
      const put = await saveRead(cookie, id, definition, FIELD_TRIGGER);
      expect(put.status, `PUT ${name}: ${put.text}`).toBe(400);
      expect(put.body.code, `PUT ${name}`).toBe('bad_request');
    }
    expect(await countOf(w), 'no refused POST made a workflow').toBe(count);
    const after = await stored(cookie, id);
    expect(after.definition, 'no refused PUT changed or dropped anything').toEqual(good);
    expect(after.detail.etag, 'nor moved the version').toBe(etagBefore);
    // the control: the same body minus the fault is accepted
    expect((await saveRead(cookie, id, { ...good, syncGraceMs: 2_000 }, FIELD_TRIGGER)).status).toBe(204);
  });

  it('the limits of the format are refused over HTTP, each with its own code: 11 Setups, a duplicate Setup id, a title of 81 characters, a mode that needs conditions', async () => {
    const { cookie } = await business('format-limits');
    const one = (n: number) => setup(`setup_${n}`, '', 'none', [], [act(`st_${n}`)]);
    const cases: [string, Json, string, string][] = [
      ['11 Setups', { setups: Array.from({ length: 11 }, (_, i) => one(i + 1)) }, 'setups', 'too_many'],
      ['a duplicate Setup id', { setups: [one(1), one(1)] }, 'setups.id', 'duplicate'],
      [
        'a title of 81 characters',
        { setups: [setup(S1, 'x'.repeat(81), 'none', [], [act('a1')])] },
        'setups.title',
        'invalid',
      ],
      [
        'mode "all" with no condition',
        { setups: [setup(S1, '', 'all', [], [act('a1')])] },
        'setups.mode',
        'condition_required',
      ],
      ['a Setup without steps', { setups: [setup(S1, '', 'none', [], [])] }, 'setups.steps', 'required'],
    ];
    for (const [name, definition, field, code] of cases) {
      const r = await call(h, cookie, 'POST', '/v1/workflows', {
        name: newName('lim'),
        trigger_event: TRIGGER,
        definition,
      });
      expect(r.status, `${name}: ${r.text}`).toBe(400);
      expect(errorsOf(r)[0], name).toMatchObject({ field, code });
    }
    // the control: ten Setups are fine
    const ten = { setups: Array.from({ length: 10 }, (_, i) => one(i + 1)) };
    expect((await make(cookie, ten)).a.status).toBe(201);
  });
});

describe('the gate: publishing several Setups, or a Setup with conditions, stays closed in this pull request', () => {
  it('two Setups, and one Setup with a condition, are refused at publish with `setups` `not_yet`; the draft and the state stay as they were; the older form publishes', async () => {
    const { w, cookie } = await business('gate');
    const two: Json = {
      setups: [
        setup(S1, '', 'none', [], [setValue(w, 'a1', 'note_a', 'one')]),
        setup(S2, '', 'none', [], [setValue(w, 'b1', 'note_b', 'two')]),
      ],
    };
    const conditional: Json = {
      setups: [setup(S1, '', 'all', [hours('c1', 'open')], [setValue(w, 'a1', 'note_a', 'one')])],
    };
    for (const [name, definition] of [
      ['two Setups', two],
      ['a Setup with a condition', conditional],
    ] as const) {
      const { id } = await make(cookie, definition);
      const r = await call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {});
      expect(r.status, `${name}: ${r.text}`).toBe(400);
      expect(errorsOf(r)[0], name).toEqual({ field: 'setups', code: 'not_yet' });
      const d = (await detail(cookie, id)).body;
      expect(d.status, name).toBe('draft');
      expect(d.version, name).toBe(0);
      expect(
        (await w.q('select 1 from platform.workflow_version where tenant_id = $1 and workflow_id = $2', [id]))
          .length,
        name,
      ).toBe(0);
      expect((await stored(cookie, id)).definition, `${name}: the draft is still there`).toEqual(definition);
      // the check says the same, before anyone tries
      const check = await call(h, cookie, 'POST', '/v1/workflow-checks', {
        trigger_event: TRIGGER,
        definition,
      });
      expect(check.body.publish_errors, name).toContainEqual({
        setup_id: null,
        row_id: null,
        field: 'setups',
        code: 'not_yet',
      });
    }
    // an automation made of Setups, with a stored definition, cannot be started by a publish through a different way either
    const old = await make(cookie, { steps: [setValue(w, 's1', 'note_a', 'x')] });
    expect((await call(h, cookie, 'POST', `/v1/workflows/${old.id}/publish`, {})).status).toBe(200);
    // no way around the gate: save the two Setups over the PUBLISHED automation, publish again, still refused
    expect((await save(cookie, old.id, two)).status).toBe(204);
    const again = await call(h, cookie, 'POST', `/v1/workflows/${old.id}/publish`, {});
    expect(again.status).toBe(400);
    expect(errorsOf(again)[0]).toEqual({ field: 'setups', code: 'not_yet' });
    expect(
      (await detail(cookie, old.id)).body.definition,
      'the live definition is still the older one',
    ).toEqual({
      steps: [setValue(w, 's1', 'note_a', 'x')],
    });
  });
});

// ---- G3 ---------------------------------------------------------------------------------------------------------------------
describe('the check names Setup and row (POST /v1/workflow-checks), and agrees with the save', () => {
  /** two Setups, the second with a condition: every row fine */
  const base = (w: World): { setups: Json[] } => ({
    setups: [
      setup(S1, 'First', 'none', [], [setValue(w, 'a1', 'note_a', 'one'), waitFor('a2', HOUR), act('a3')]),
      setup(
        S2,
        'Second',
        'all',
        [hours('c2', 'open')],
        [setValue(w, 'b1', 'note_b', 'two'), waitFor('b2', HOUR), act('b3')],
      ),
    ],
  });
  const withRow = (
    d: { setups: Json[] },
    at: 0 | 1,
    where: 'steps' | 'conditions',
    row: string,
    change: Json,
  ): Json => ({
    setups: d.setups.map((s, i) =>
      i !== at
        ? s
        : { ...s, [where]: (s[where] as Json[]).map((r) => (r.id === row ? { ...r, ...change } : r)) },
    ),
  });
  const check = (cookie: string, definition: Json, trigger = TRIGGER) =>
    call(h, cookie, 'POST', '/v1/workflow-checks', { trigger_event: trigger, definition });
  const bodyOf = (a: Awaited<ReturnType<typeof check>>) => {
    expect(a.status, a.text).toBe(200);
    return a.body as { errors: Json[]; publish_errors: Json[]; warnings: Json[] };
  };

  it('a clean definition has no mistake; each fault is named at its own Setup and row, alone, in the second Setup and in the first; the save refuses with the same first `field` and `code`', async () => {
    const { w, cookie } = await business('check-errors');
    expect(bodyOf(await check(cookie, base(w))).errors).toEqual([]);
    const draft = await make(cookie, base(w));
    const cases: [string, Json, string | null, string | null, string, string][] = [
      [
        'an unknown action in Setup 2',
        withRow(base(w), 1, 'steps', 'b3', { action: 'no_such_action' }),
        S2,
        'b3',
        'steps.action',
        'unknown',
      ],
      [
        'a wait that is too short in Setup 2',
        withRow(base(w), 1, 'steps', 'b2', { durationMs: 5 }),
        S2,
        'b2',
        'steps.duration_ms',
        'invalid',
      ],
      [
        'a condition of Setup 2 that is not one',
        withRow(base(w), 1, 'conditions', 'c2', { when: 'sometimes' }),
        S2,
        'c2',
        'steps.condition',
        'invalid',
      ],
      [
        'an e-mail address typed as a value in Setup 2',
        withRow(base(w), 1, 'steps', 'b1', {
          params: { field: ref(w, 'note_b'), from: 'value', value: 'ottoline@example.invalid' },
        }),
        S2,
        'b1',
        '',
        'value_not_allowed',
      ],
      [
        'a field that is not there, in Setup 2 (the draft already judges a value against its field)',
        withRow(base(w), 1, 'steps', 'b1', {
          params: { field: `inquiry.cf_${'0123456789abcdef'.repeat(2)}`, from: 'value', value: 'x' },
        }),
        S2,
        'b1',
        'steps.params',
        'unknown_field',
      ],
      [
        'the same short wait in Setup 1',
        withRow(base(w), 0, 'steps', 'a2', { durationMs: 5 }),
        S1,
        'a2',
        'steps.duration_ms',
        'invalid',
      ],
      [
        'a mode of Setup 2 that does not exist',
        { setups: [(base(w).setups as Json[])[0], { ...(base(w).setups as Json[])[1], mode: 'sometimes' }] },
        S2,
        null,
        'setups.mode',
        'invalid',
      ],
    ];
    for (const [name, definition, setupId, rowId, field, code] of cases) {
      const found = bodyOf(await check(cookie, definition)).errors;
      expect(found, `${name}: exactly one mistake, at the right place`).toHaveLength(1);
      expect(found[0], name).toMatchObject({ setup_id: setupId, row_id: rowId, code });
      if (field) expect(found[0], name).toMatchObject({ field });
      // the save says the same first mistake and stores nothing
      const put = await save(cookie, draft.id, definition);
      expect(put.status, `${name}: ${put.text}`).toBe(400);
      expect(errorsOf(put)[0], `${name}: the save and the check agree`).toMatchObject({
        field: found[0]?.field as string,
        code,
      });
      // no title and no typed value anywhere in the answer
      expect(JSON.stringify(found), name).not.toMatch(/First|Second|ottoline/);
    }
    expect((await stored(cookie, draft.id)).definition, 'no refused save changed the draft').toEqual(base(w));
    // two faults in two Setups are both named, each at its own place
    const both = withRow(
      withRow(base(w), 0, 'steps', 'a2', { durationMs: 5 }) as { setups: Json[] },
      1,
      'steps',
      'b2',
      { durationMs: 5 },
    );
    const two = bodyOf(await check(cookie, both)).errors;
    expect(two.map((e) => `${e.setup_id}:${e.row_id}`).sort()).toEqual([`${S1}:a2`, `${S2}:b2`]);
  });

  it('the older form is judged by the same rules: a mistake keeps `field` and `code`, and names the one Setup `setup_1` and its row', async () => {
    const { w, cookie } = await business('check-old');
    const found = bodyOf(
      await check(cookie, { steps: [setValue(w, 's1', 'note_a', 'x'), waitFor('s2', 5)] }),
    ).errors;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      setup_id: S1,
      row_id: 's2',
      field: 'steps.duration_ms',
      code: 'invalid',
    });
  });

  it('what only a publish by this caller would refuse is listed apart (`publish_errors`) with its Setup and row: a step whose right the caller lacks; another caller with the right has none, and the real publish refuses the first one', async () => {
    const { w, cookie } = await business('check-publish');
    const weak = await sessionFor(h, w, [
      'workflows.view',
      'workflows.manage',
      'workflows.publish',
      'locations.view',
    ]);
    const definition: Json = {
      setups: [
        setup(S1, '', 'none', [], [waitFor('a1', HOUR)]),
        setup(S2, '', 'none', [], [waitFor('b0', HOUR), setValue(w, 'b1', 'note_b', 'two')]),
      ],
    };
    const strong = bodyOf(await check(cookie, definition));
    expect(strong.errors).toEqual([]);
    expect(
      strong.publish_errors.filter((e) => e.row_id !== null),
      'a caller with every right has no row to fix',
    ).toEqual([]);
    const out = bodyOf(await check(weak, definition));
    expect(out.errors, 'the draft may be saved').toEqual([]);
    const mine = out.publish_errors.filter((e) => e.row_id !== null);
    expect(mine, 'one row, the one whose action needs the right').toHaveLength(1);
    expect(mine[0]).toMatchObject({ setup_id: S2, row_id: 'b1' });
    // the same definition: the weak caller is refused at publish (a right), the strong one only by the gate
    const { id } = await make(weak, definition);
    const refused = await call(h, weak, 'POST', `/v1/workflows/${id}/publish`, {});
    expect(refused.status, refused.text).toBe(403);
    const gated = await call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {});
    expect(errorsOf(gated)[0]).toEqual({ field: 'setups', code: 'not_yet' });
  });

  it('a warning names its Setup and row (Setup 1 and Setup 2 each have one), never refuses a save, and the saved draft keeps answering GET /warnings', async () => {
    const { w, cookie } = await business('check-warn');
    const d = base(w);
    // `{{lead.repeated}}` is no path: "unknown path", a warning that never stops saving (08c)
    const definition = withRow(
      withRow(d, 0, 'steps', 'a1', {
        params: { field: ref(w, 'note_a'), from: 'path', path: '{{lead.repeated}}' },
      }) as { setups: Json[] },
      1,
      'steps',
      'b1',
      { params: { field: ref(w, 'note_b'), from: 'path', path: '{{lead.repeated}}' } },
    );
    const out = bodyOf(await check(cookie, definition));
    expect(out.errors).toEqual([]);
    const warned = out.warnings.filter((x) => x.code === 'path_unknown');
    expect(warned.map((x) => `${x.setup_id}:${x.row_id}`).sort()).toEqual([`${S1}:a1`, `${S2}:b1`]);
    const clean = bodyOf(await check(cookie, base(w)));
    expect(
      clean.warnings.filter((x) => x.code === 'path_unknown'),
      'the control: nothing to warn about',
    ).toEqual([]);
    const { id } = await make(cookie, definition);
    expect((await stored(cookie, id)).definition, 'warnings never stop a save').toEqual(definition);
    const old = await call(h, cookie, 'GET', `/v1/workflows/${id}/warnings`);
    expect(old.status, old.text).toBe(200);
    expect((old.body.data as Json[]).some((x) => x.step_id === 'b1' && x.code === 'path_unknown')).toBe(true);
  });

  it('it needs `workflows.manage` (a viewer gets 403), writes nothing, and a field of another business is "not there" for B but fine for A (isolation)', async () => {
    const A = await business('check-iso-a');
    const B = await business('check-iso-b');
    const definition = { steps: [setValue(A.w, 's1', 'note_a', 'x')] }; // A's field
    const denied = await check(A.viewer, definition);
    expect(denied.status, denied.text).toBe(403);

    const [workflows, audits] = [await countOf(A.w), (await auditText(A.w)).length];
    const own = bodyOf(await check(A.cookie, definition));
    expect(own.errors).toEqual([]);
    expect(own.publish_errors, 'A reads its own field').toEqual([]);
    const foreign = bodyOf(await check(B.cookie, definition));
    expect(
      foreign.errors.map((e) => `${e.setup_id}:${e.row_id}:${e.code}`),
      'B does not have the field',
    ).toEqual([`${S1}:s1:unknown_field`]);
    expect(
      (
        await save(
          B.cookie,
          (
            await make(B.cookie, { steps: [setValue(B.w, 's1', 'note_a', 'x')] })
          ).id,
          definition,
        )
      ).status,
      'and its save says so',
    ).toBe(400);
    expect(await countOf(A.w), 'a check writes no workflow').toBe(workflows);
    expect((await auditText(A.w)).length, 'and no audit row').toBe(audits);
  });
});

// ---- G4 ---------------------------------------------------------------------------------------------------------------------
describe('the draft version: one compare-and-set', () => {
  const body = (w: World, value: string): Json => ({ steps: [setValue(w, 's1', 'note_a', value)] });
  const q = (etag: string | null): Record<string, string> => ({ 'if-match': etag ?? '' });

  it('the detail and the editor route answer the same ETag; a save with it succeeds and answers the new one; a save with the old one is 412 and changes nothing; a save without any works as before', async () => {
    const { w, cookie } = await business('version-seq');
    const { id } = await make(cookie, body(w, 'v0'));
    const read = await detail(cookie, id);
    expect(read.etag, 'the detail carries a version').toBeTruthy();
    expect((await call(h, cookie, 'GET', `/v1/workflows/${id}/draft`)).etag).toBe(read.etag);
    expect((await detail(cookie, id)).etag, 'reading moves nothing').toBe(read.etag);

    const first = await save(cookie, id, body(w, 'v1'), TRIGGER, q(read.etag));
    expect(first.status, first.text).toBe(204);
    expect(first.etag, 'the answer carries the new version').toBeTruthy();
    expect(first.etag).not.toBe(read.etag);
    expect((await detail(cookie, id)).etag, 'and it is the one a reader gets').toBe(first.etag);

    const stale = await save(cookie, id, body(w, 'lost'), TRIGGER, q(read.etag));
    expect(stale.status, stale.text).toBe(412);
    expect(stale.body.code).toBe('precondition_failed');
    expect((await stored(cookie, id)).definition, 'the refused save changed nothing').toEqual(body(w, 'v1'));
    expect((await detail(cookie, id)).etag, 'nor the version').toBe(first.etag);
    const garbage = await save(cookie, id, body(w, 'lost'), TRIGGER, q('"999"'));
    expect(garbage.status).toBe(412);
    expect((await stored(cookie, id)).definition).toEqual(body(w, 'v1'));

    const current = await save(cookie, id, body(w, 'v2'), TRIGGER, q(first.etag));
    expect(current.status).toBe(204);
    const bare = await save(cookie, id, body(w, 'v3'));
    expect(bare.status, 'no version: it works as today').toBe(204);
    expect((await stored(cookie, id)).definition).toEqual(body(w, 'v3'));
    // a refusal of the content wins over nothing: a bad body with a current version is 400, not 412, and keeps the version
    const at = (await detail(cookie, id)).etag;
    const bad = await save(cookie, id, { steps: [] }, TRIGGER, q(at));
    expect(bad.status).toBe(400);
    expect((await detail(cookie, id)).etag).toBe(at);
  });

  it("two saves at the same moment with the same version: exactly one is 204 and the rest 412, the draft is the winner's whole body, and the version it answered is the one a reader gets (repeated, 2-way and 4-way, a standing clock and a moving one)", async () => {
    const { w, cookie } = await business('version-race');
    const { id } = await make(cookie, body(w, 'start'));
    for (let round = 0; round < 10; round++) {
      const width = round % 3 === 2 ? 4 : 2;
      if (round % 2 === 1) h.lab.clock.advance(1_000);
      const version = (await detail(cookie, id)).etag;
      const attempts = Array.from({ length: width }, (_, i) => body(w, `r${round}_${i}`));
      const answers = await Promise.all(attempts.map((d) => save(cookie, id, d, TRIGGER, q(version))));
      const won = answers.map((a, i) => ({ a, i })).filter((x) => x.a.status === 204);
      expect(answers.map((a) => a.status).sort(), `round ${round}: one winner`).toEqual([
        204,
        ...Array(width - 1).fill(412),
      ]);
      const winner = won[0] as { a: (typeof answers)[number]; i: number };
      expect((await stored(cookie, id)).definition, `round ${round}: the winner's body, whole`).toEqual(
        attempts[winner.i],
      );
      expect((await detail(cookie, id)).etag, `round ${round}`).toBe(winner.a.etag);
    }
  });

  it('a rename, a publish and a save each move the version (a save with the old one is 412); a pause does not (an open editor does not go stale)', async () => {
    const { w, cookie } = await business('version-moves');
    const { id } = await make(cookie, body(w, 'a'));
    const v0 = (await detail(cookie, id)).etag;
    const renamed = await call(
      h,
      cookie,
      'PATCH',
      `/v1/workflows/${id}`,
      { name: newName('renamed') },
      q(v0),
    );
    expect(renamed.status, renamed.text).toBe(204);
    expect((await save(cookie, id, body(w, 'b'), TRIGGER, q(v0))).status, 'after a rename').toBe(412);
    const v1 = (await detail(cookie, id)).etag;
    expect(v1).not.toBe(v0);
    expect(renamed.etag, 'the rename answers the new version').toBe(v1);

    expect((await call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {})).status).toBe(200);
    expect((await save(cookie, id, body(w, 'c'), TRIGGER, q(v1))).status, 'after a publish').toBe(412);
    const v2 = (await detail(cookie, id)).etag;
    expect(v2).not.toBe(v1);

    expect((await call(h, cookie, 'POST', `/v1/workflows/${id}/pause`)).status).toBe(204);
    expect((await detail(cookie, id)).etag, 'a pause leaves the version alone').toBe(v2);
    expect((await save(cookie, id, body(w, 'd'), TRIGGER, q(v2))).status).toBe(204);
  });

  it("isolation: another business's draft cannot be saved with this business's version, and its own save works", async () => {
    const A = await business('version-iso-a');
    const B = await business('version-iso-b');
    const a = await make(A.cookie, body(A.w, 'mine'));
    const b = await make(B.cookie, body(B.w, 'theirs'));
    const vb = (await detail(B.cookie, b.id)).etag;
    const foreign = await save(A.cookie, b.id, body(A.w, 'x'), TRIGGER, q(vb));
    expect(foreign.status, "B's draft answers A like an unknown one").toBe(404);
    expect((await stored(B.cookie, b.id)).definition).toEqual(body(B.w, 'theirs'));
    expect((await save(B.cookie, b.id, body(B.w, 'theirs2'), TRIGGER, q(vb))).status).toBe(204);
    expect((await stored(A.cookie, a.id)).definition).toEqual(body(A.w, 'mine'));
  });
});

// ---- G5 ---------------------------------------------------------------------------------------------------------------------
describe('rename: PATCH /v1/workflows/{id}', () => {
  it('works with the version and the right: the name changes (trimmed), nothing else does (published version, definition, draft, status), and no name or title is audited', async () => {
    const { w, cookie } = await business('rename-ok');
    const title = `Quillon ${unique()}`;
    const definition = { setups: [setup(S1, title, 'none', [], [setValue(w, 'a1', 'note_a', 'x')])] };
    const { id } = await make(cookie, definition, TRIGGER, newName('oldname'));
    expect((await call(h, cookie, 'POST', `/v1/workflows/${id}/publish`, {})).status).toBe(200);
    expect((await save(cookie, id, definition)).status).toBe(204);
    const before = (await detail(cookie, id)).body;
    const version = (await detail(cookie, id)).etag;
    const fresh = `Zephyrine ${unique()}`;

    const r = await call(
      h,
      cookie,
      'PATCH',
      `/v1/workflows/${id}`,
      { name: `  ${fresh}  ` },
      { 'if-match': version ?? '' },
    );
    expect(r.status, r.text).toBe(204);
    const after = (await detail(cookie, id)).body;
    expect(after.name).toBe(fresh);
    expect(
      (
        await w.q<{ data: unknown }>(
          `select data from platform.audit_log where tenant_id = $1 and entity_id = $2 and action = 'workflow.renamed'`,
          [id],
        )
      ).map((x) => x.data),
      'who renamed it and when is kept, the names are not',
    ).toEqual([{}]);
    for (const k of [
      'version',
      'status',
      'definition',
      'draft',
      'trigger_event',
      'allow_chained',
      'has_draft',
    ])
      expect(after[k], `a rename leaves ${k} alone`).toEqual(before[k]);
    expect((await call(h, cookie, 'GET', '/v1/workflows')).body.data as Json[]).toContainEqual(
      expect.objectContaining({ id, name: fresh }),
    );

    for (const text of await auditText(w)) {
      expect(text).not.toContain(fresh);
      expect(text).not.toContain(title);
    }
  });

  it('is refused without the version (428), with an old one (412), without the right (403), for a name used before (400 duplicate), a reserved one (400 name_reserved) and an empty one (400): the name stays', async () => {
    const { w, cookie, viewer } = await business('rename-refuse');
    const a = await make(cookie, { steps: [setValue(w, 's1', 'note_a', 'x')] }, TRIGGER, 'First name');
    const other = await make(cookie, { steps: [setValue(w, 's1', 'note_b', 'x')] }, TRIGGER, 'Taken name');
    const version = (await detail(cookie, a.id)).etag ?? '';
    const patch = (c: string, name: string, headers: Record<string, string>) =>
      call(h, c, 'PATCH', `/v1/workflows/${a.id}`, { name }, headers);
    const nameNow = async () => (await detail(cookie, a.id)).body.name;

    expect((await patch(cookie, 'New name', {})).status, 'no version').toBe(428);
    expect((await patch(cookie, 'New name', { 'if-match': '"999"' })).status, 'an old version').toBe(412);
    expect((await patch(viewer, 'New name', { 'if-match': version })).status, 'a viewer').toBe(403);
    const dup = await patch(cookie, 'Taken name', { 'if-match': version });
    expect(dup.status, dup.text).toBe(400);
    expect(errorsOf(dup)[0]).toEqual({ field: 'name', code: 'duplicate' });
    const reserved = await patch(cookie, 'notification: reminder', { 'if-match': version });
    expect(reserved.status, reserved.text).toBe(400);
    expect(errorsOf(reserved)[0]).toEqual({ field: 'name', code: 'name_reserved' });
    expect((await patch(cookie, '   ', { 'if-match': version })).status, 'a blank name').toBe(400);
    expect(await nameNow(), 'every refusal left the name').toBe('First name');
    expect((await detail(cookie, a.id)).etag, 'and the version').toBe(version);
    // the control: the same call with the version and a free name works, and the other workflow kept its name
    expect((await patch(cookie, 'Free name', { 'if-match': version })).status).toBe(204);
    expect(await nameNow()).toBe('Free name');
    expect((await detail(cookie, other.id)).body.name).toBe('Taken name');
  });

  it("isolation: another business's workflow answers 404 like an unknown one and is not renamed; its owner can rename it", async () => {
    const A = await business('rename-iso-a');
    const B = await business('rename-iso-b');
    const a = await make(A.cookie, { steps: [setValue(A.w, 's1', 'note_a', 'x')] }, TRIGGER, 'Name of A');
    const b = await make(B.cookie, { steps: [setValue(B.w, 's1', 'note_a', 'x')] }, TRIGGER, 'Name of B');
    const vb = (await detail(B.cookie, b.id)).etag ?? '';
    const foreign = await call(
      h,
      A.cookie,
      'PATCH',
      `/v1/workflows/${b.id}`,
      { name: 'Taken over' },
      { 'if-match': vb },
    );
    const unknown = await call(
      h,
      A.cookie,
      'PATCH',
      `/v1/workflows/${uuidv7()}`,
      { name: 'Taken over' },
      { 'if-match': vb },
    );
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.body.code).toBe(unknown.body.code);
    expect((await detail(B.cookie, b.id)).body.name).toBe('Name of B');
    expect(
      (
        await call(
          h,
          B.cookie,
          'PATCH',
          `/v1/workflows/${b.id}`,
          { name: 'Renamed by B' },
          { 'if-match': vb },
        )
      ).status,
    ).toBe(204);
    expect((await detail(A.cookie, a.id)).body.name, 'A is untouched').toBe('Name of A');
  });
});
