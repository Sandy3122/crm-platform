// M16-08d, pull request B1, after the audit: six gaps the first tests missed. Over HTTP, on real PostgreSQL 18, written from the
// audit list, not from the code. Synthetic data only; time from the TestClock; order forced by a held lock, never by a sleep.
//
//   1  an automation that had no draft is opened (version E0), another person saves and publishes: a save and a rename with E0 are
//      412, and a pause still does not move the version                                       -> `a version of an automation without a draft`
//   2  a save that commits while a publish is running is never lost                           -> `a save during a publish`
//   3  a save without If-Match over a stored draft of Setups is 428 and changes nothing; over `steps` it works as before
//                                                                                             -> `a draft of Setups needs the version`
//   4  GET /v1/workflow-choices: no Location names without `locations.view`; one Location where the right is at one Location, as
//      GET /v1/locations                                                                      -> `Locations in the choices`
//   5  `guards` and every other list of a step, of a Setup or of the definition: a wrong type is 400 on create, save and check,
//      never 500                                                                              -> `a list of the wrong type`
//   6  the check with `allow_chained` and a loop of chained automations                       -> `a loop of chained automations`
//
// Not covered: the words of any refusal; a publish that races a SECOND publish (workflow-lifecycle tests).
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { grantPermissions, makeSession } from './support/api.ts';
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
/** letters only: seven random digits in a row look like a phone number, and a typed value that does is refused */
const unique = () =>
  uuidv7()
    .slice(-8)
    .replace(/\d/g, (d) => 'ghijklmnop'[Number(d)] as string);
const ref = (w: World, key: string) => `inquiry.cf_${w.field(key).id.replaceAll('-', '')}`;
const setValue = (w: World, id: string, value: string, key = 'note_a') =>
  step(id, 'change_field', { field: ref(w, key), from: 'value', value });
const notify = (id: string) => step(id, 'notify_staff', { notice: 'new_enquiry' });
const steps = (w: World, value: string): Json => ({ steps: [setValue(w, 's1', value)] });
const oneSetup = (w: World, value: string, mode = 'none', conditions: Json[] = []): Json => ({
  setups: [{ id: 'setup_1', title: '', mode, conditions, steps: [setValue(w, 'a1', value)] }],
});
const viaCall = (
  cookie: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'GET',
  path: string,
  body?: unknown,
  headers = {},
) => call(h, cookie, method, path, body, headers);

async function business(label: string) {
  const w = await world(h.lab, label);
  return { w, a: await sessionFor(h, w, BUILDER), b: await sessionFor(h, w, BUILDER) };
}
const make = async (cookie: string, definition: Json, name = `repair ${unique()}`, extra: Json = {}) => {
  const r = await viaCall(cookie, 'POST', '/v1/workflows', {
    name,
    trigger_event: TRIGGER,
    definition,
    ...extra,
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
};
const save = (cookie: string, id: string, definition: Json, headers: Record<string, string> = {}) =>
  viaCall(cookie, 'PUT', `/v1/workflows/${id}/draft`, { trigger_event: TRIGGER, definition }, headers);
const detail = (cookie: string, id: string) => viaCall(cookie, 'GET', `/v1/workflows/${id}`);
const publish = (cookie: string, id: string) => viaCall(cookie, 'POST', `/v1/workflows/${id}/publish`, {});
const draftOf = async (cookie: string, id: string) =>
  ((await detail(cookie, id)).body.draft as { definition: unknown } | null)?.definition ?? null;

// ---- 1 ----------------------------------------------------------------------------------------------------------------------
describe('a version of an automation without a draft', () => {
  it('opened with no draft (E0): after another person saves and publishes, a save and a rename with E0 are 412 and change nothing; a pause leaves the version alone', async () => {
    for (const how of ['saves and publishes', 'only saves'] as const) {
      const { w, a, b } = await business(`version-nodraft-${how.replaceAll(' ', '-')}`);
      const id = await make(a, steps(w, 'live'), `Name ${unique()}`);
      expect((await publish(a, id)).status).toBe(200);
      const opened = await detail(a, id);
      expect(opened.body.has_draft, 'the control: it is open with no draft').toBe(false);
      const e0 = opened.etag ?? '';
      expect(e0).not.toBe('');

      // another person
      expect((await save(b, id, steps(w, 'by b'))).status).toBe(204);
      if (how === 'saves and publishes') expect((await publish(b, id)).status).toBe(200);
      const now = await detail(a, id);
      expect(now.etag, `after the other person ${how}: the version moved`).not.toBe(e0);

      const live = (await detail(a, id)).body;
      const stale = await save(a, id, steps(w, 'by a, stale'), { 'if-match': e0 });
      expect(stale.status, `${how}: ${stale.text}`).toBe(412);
      const rename = await viaCall(
        a,
        'PATCH',
        `/v1/workflows/${id}`,
        { name: `Other ${unique()}` },
        { 'if-match': e0 },
      );
      expect(rename.status, `${how}: ${rename.text}`).toBe(412);
      const after = (await detail(a, id)).body;
      expect(after.name, 'nothing was renamed').toBe(live.name);
      expect(after.definition, 'nothing was published').toEqual(live.definition);
      expect(after.draft, 'nothing was saved').toEqual(live.draft);

      // the control: the current version still saves
      const current = (await detail(a, id)).etag ?? '';
      expect((await save(a, id, steps(w, 'by a'), { 'if-match': current })).status).toBe(204);
    }
  });

  it('a pause does not move the version of an automation that has no draft either', async () => {
    const { w, a } = await business('version-pause');
    const id = await make(a, steps(w, 'live'));
    expect((await publish(a, id)).status).toBe(200);
    const before = (await detail(a, id)).etag;
    expect((await viaCall(a, 'POST', `/v1/workflows/${id}/pause`)).status).toBe(204);
    expect((await detail(a, id)).etag).toBe(before);
    expect((await viaCall(a, 'POST', `/v1/workflows/${id}/resume`)).status).toBe(200);
    expect((await detail(a, id)).etag).toBe(before);
  });
});

// ---- 2 ----------------------------------------------------------------------------------------------------------------------
describe('a save during a publish', () => {
  /** how many backends of this database wait for a lock */
  const waiting = async (c: { query: (q: string) => Promise<{ rows: { n: number }[] }> }) =>
    (
      await c.query(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'`,
      )
    ).rows[0]?.n ?? 0;
  const until = async (what: string, condition: () => Promise<boolean>) => {
    const deadline = Date.now() + 20_000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`gave up waiting for: ${what}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  it.each([
    ['without a version', false],
    ['with the version it read', true],
  ])(
    'a save %s that commits after the publish has read the draft and before it writes is never lost: it is published, or it stays the draft, or one of the two is refused',
    async (_name, withVersion) => {
      for (let round = 0; round < 2; round++) {
        const { w, a, b } = await business(`race-publish-${withVersion}-${round}`);
        const d1 = steps(w, 'one');
        const d2 = steps(w, 'two');
        const id = await make(a, d1);
        const version = (await detail(b, id)).etag ?? '';

        // a second connection holds the next version number of this automation, uncommitted: the publish has read its draft and
        // then waits at its own insert of that version. The order is the lock's, not a pause.
        const holder = await h.lab.t.raw('postgres');
        try {
          await holder.query('begin');
          await holder.query(
            `insert into platform.workflow_version
             (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
           values ($1, $2, 1, '{"steps": []}'::jsonb, $3, false, repeat('0', 64), now())`,
            [w.tenant.tenantId, id, TRIGGER],
          );
          const publishing = publish(a, id);
          await until('the publish to wait for the held version', async () => (await waiting(holder)) >= 1);

          const saving = save(b, id, d2, withVersion ? { 'if-match': version } : {});
          let settled = false;
          saving.then(() => {
            settled = true;
          });
          // either the save commits at once, or it queues behind the publish: both are answers to this test
          await until('the save to commit or to queue', async () => settled || (await waiting(holder)) >= 2);
          await holder.query('rollback');
          const [published, saved] = [await publishing, await saving];

          const after = (await detail(a, id)).body;
          const live = after.definition as Json | null;
          const draft = (after.draft as { definition: Json } | null)?.definition ?? null;
          const where = `round ${round}: publish ${published.status}, save ${saved.status}`;
          expect([200, 400, 409, 412], `${where}: the publish is answered`).toContain(published.status);
          expect([204, 400, 409, 412], `${where}: the save is answered`).toContain(saved.status);
          if (saved.status === 204)
            expect(
              isDeepStrictEqual(live, d2) || isDeepStrictEqual(draft, d2),
              `${where}: the saved draft is lost (live ${JSON.stringify(live)}, draft ${JSON.stringify(draft)})`,
            ).toBe(true);
          // and a publish that answered 200 published one of the two, whole
          if (published.status === 200)
            expect(isDeepStrictEqual(live, d1) || isDeepStrictEqual(live, d2), where).toBe(true);
          // at least one of them did something: the control against two refusals that hide a broken test
          expect(published.status === 200 || saved.status === 204, `${where}: something succeeded`).toBe(
            true,
          );
        } finally {
          await holder.query('rollback').catch(() => undefined);
          await holder.end();
        }
      }
    },
  );
});

// ---- 3 ----------------------------------------------------------------------------------------------------------------------
describe('a draft of Setups needs the version', () => {
  it('a save without If-Match over a stored draft of Setups is 428 (either body) and changes nothing; with the version it works; over a draft of `steps` it works without, as before', async () => {
    const { w, a } = await business('setups-need-version');
    const id = await make(a, oneSetup(w, 'first'));
    const before = await detail(a, id);
    for (const [what, body] of [
      ['a Setups body', oneSetup(w, 'second')],
      ['a steps body', steps(w, 'second')],
    ] as const) {
      const r = await save(a, id, body);
      expect(r.status, `${what}: ${r.text}`).toBe(428);
      expect(r.body.code).toBe('precondition_required');
    }
    expect(await draftOf(a, id), 'changed nothing').toEqual(oneSetup(w, 'first'));
    expect((await detail(a, id)).etag, 'nor the version').toBe(before.etag);
    expect((await save(a, id, oneSetup(w, 'third'), { 'if-match': before.etag ?? '' })).status).toBe(204);
    expect(await draftOf(a, id)).toEqual(oneSetup(w, 'third'));

    const plain = await make(a, steps(w, 'plain'));
    expect((await save(a, plain, steps(w, 'plain 2'))).status, 'a draft of steps: no version needed').toBe(
      204,
    );
    expect(await draftOf(a, plain)).toEqual(steps(w, 'plain 2'));
  });
});

// ---- 4 ----------------------------------------------------------------------------------------------------------------------
describe('Locations in the choices', () => {
  it('without `locations.view` no Location name is answered; with the right at one Location only that one is, as GET /v1/locations lists it', async () => {
    const { w, a } = await business('choices-locations');
    const tag = unique();
    const names = [`Quillon Site ${tag}`, `Zephyrine Site ${tag}`];
    const ids = [w.loc1, w.loc2];
    for (const [i, id] of ids.entries())
      await w.root.query('update platform.location set name = $2 where id = $1', [id, names[i]]);

    const without = await sessionFor(
      h,
      w,
      BUILDER.filter((p) => p !== 'locations.view'),
    );
    const blind = await viaCall(without, 'GET', '/v1/workflow-choices');
    expect(blind.status, blind.text).toBe(200);
    for (const n of names)
      expect(blind.text, 'no Location name for a caller without the right').not.toContain(n);

    const full = await viaCall(a, 'GET', '/v1/workflow-choices');
    for (const n of names) expect(full.text, 'the control: a caller with the right sees them').toContain(n);

    const m = await w.member(['workflows.view', 'workflows.manage', 'inquiries.view']);
    await grantPermissions(h.lab.t.db, w.tenant.tenantId, m, ['locations.view'], w.loc1);
    const atOne = await makeSession(h.lab.t.db, w.tenant.tenantId, m.id, h.lab.clock.now(), []);
    const places = (await viaCall(atOne, 'GET', '/v1/locations')).body.data as { id: string; name: string }[];
    expect(
      places.map((p) => p.id),
      'the control: the places list shows one Location',
    ).toEqual([w.loc1]);
    const choices = await viaCall(atOne, 'GET', '/v1/workflow-choices');
    expect(choices.status, choices.text).toBe(200);
    const list = (
      choices.body.lists as { list: string; choices: { id: string; label: string | null }[] }[]
    ).find((l) => l.list === 'locations');
    expect(
      (list?.choices ?? []).map((c) => [c.id, c.label]),
      'the same Location and name as GET /v1/locations',
    ).toEqual(places.map((p) => [p.id, p.name]));
    expect(choices.text, 'not the name of the other Location').not.toContain(names[1] as string);
  });
});

// ---- 5 ----------------------------------------------------------------------------------------------------------------------
describe('a list of the wrong type', () => {
  const setupWith = (over: Json): Json => ({
    setups: [{ id: 'setup_1', title: '', mode: 'none', conditions: [], steps: [notify('a1')], ...over }],
  });
  const stepWith = (over: Json): Json => ({ ...notify('a1'), ...over });
  const cases = (w: World): [string, Json][] => [
    ...['record_state', 5, {}, true].map(
      (guards) => [`guards ${JSON.stringify(guards)}`, { steps: [stepWith({ guards })] }] as [string, Json],
    ),
    ...['x', 5, ['a'], true].map(
      (params) => [`params ${JSON.stringify(params)}`, { steps: [stepWith({ params })] }] as [string, Json],
    ),
    ['steps list of strings', { steps: ['x'] }],
    ['steps list of numbers', { steps: [5] }],
    ['steps list of null', { steps: [null] }],
    ['steps that is text', { steps: 'x' }],
    ['emits as text', { steps: [notify('a1')], emits: 'inquiry.stage_changed' }],
    ['emits as a number', { steps: [notify('a1')], emits: 5 }],
    ['triggerFilter as text', { steps: [notify('a1')], triggerFilter: 'x' }],
    [
      'guards in Setup 2',
      {
        setups: [
          { id: 'setup_1', title: '', mode: 'none', conditions: [], steps: [notify('a1')] },
          {
            id: 'setup_2',
            title: '',
            mode: 'none',
            conditions: [],
            steps: [stepWith({ id: 'b1', guards: 'record_state' })],
          },
        ],
      },
    ],
    ['guards as a number in a Setup', setupWith({ steps: [stepWith({ guards: 7 })] })],
    ['conditions as text', setupWith({ conditions: 'x', mode: 'all' })],
    ['conditions as a number', setupWith({ conditions: 5, mode: 'all' })],
    ['a condition that is text', setupWith({ conditions: ['x'], mode: 'all' })],
    [
      'values as text in a condition',
      setupWith({
        mode: 'all',
        conditions: [
          { id: 'c1', type: 'condition', kind: 'field', field: ref(w, 'note_a'), op: 'in', values: 'x' },
        ],
      }),
    ],
    [
      'values as a number in a condition',
      setupWith({
        mode: 'all',
        conditions: [
          { id: 'c1', type: 'condition', kind: 'field', field: ref(w, 'note_a'), op: 'in', values: 5 },
        ],
      }),
    ],
    ['steps of a Setup as text', setupWith({ steps: 'x' })],
    ['steps of a Setup as a number', setupWith({ steps: 5 })],
    ['steps of a Setup with a null', setupWith({ steps: [null] })],
  ];

  it('each is 400 on create and on save (never 500), and the check answers it as a mistake (400, or 200 with an error) and never 500; nothing is stored', async () => {
    const { w, a } = await business('wrong-lists');
    const id = await make(a, steps(w, 'ok'));
    const before = await draftOf(a, id);
    const count = async () =>
      ((await viaCall(a, 'GET', '/v1/workflows?limit=200')).body.data as unknown[]).length;
    const total = await count();
    for (const [name, definition] of cases(w)) {
      const created = await viaCall(a, 'POST', '/v1/workflows', {
        name: `bad ${unique()}`,
        trigger_event: TRIGGER,
        definition,
      });
      expect(created.status, `create: ${name}: ${created.text.slice(0, 200)}`).toBe(400);
      const saved = await save(a, id, definition, { 'if-match': (await detail(a, id)).etag ?? '' });
      expect(saved.status, `save: ${name}: ${saved.text.slice(0, 200)}`).toBe(400);
      const checked = await viaCall(a, 'POST', '/v1/workflow-checks', { trigger_event: TRIGGER, definition });
      expect(checked.status, `check: ${name}: ${checked.text.slice(0, 200)}`).toBeLessThan(500);
      if (checked.status === 200)
        expect(
          (checked.body.errors as unknown[]).length,
          `check: ${name}: a 200 names the mistake`,
        ).toBeGreaterThan(0);
      else expect(checked.status, `check: ${name}`).toBe(400);
    }
    expect(await count(), 'no refused create made a workflow').toBe(total);
    expect(await draftOf(a, id), 'no refused save changed the draft').toEqual(before);
    // the control: the same step with a list for guards is fine
    const good = await viaCall(a, 'POST', '/v1/workflows', {
      name: `good ${unique()}`,
      trigger_event: TRIGGER,
      definition: { steps: [stepWith({ guards: [] })] },
    });
    expect(good.status, good.text).toBe(201);
  });
});

// ---- 6 ----------------------------------------------------------------------------------------------------------------------
describe('a loop of chained automations', () => {
  it('the check with allow_chained and a loop is named in publish_errors, also for a caller without the publish rights; the real publish refuses it; unchained, or without the loop, it is not named', async () => {
    const { w, a } = await business('chain-loop');
    const chainer = await sessionFor(h, w, [...BUILDER, 'workflows.publish_chained']);
    // W1: starts on a new lead and says it can start the stage-changed automations
    const w1 = await make(
      chainer,
      { steps: [setValue(w, 's1', 'one')], emits: ['inquiry.stage_changed'] },
      `w1 ${unique()}`,
      {
        allow_chained: true,
      },
    );
    expect((await publish(chainer, w1)).status).toBe(200);

    // W2 (not saved): starts on a stage change and says it can start W1's start: a loop
    const loop = { steps: [setValue(w, 's1', 'two', 'note_b')], emits: [TRIGGER] };
    const check = (cookie: string, chained: boolean, definition: Json = loop) =>
      viaCall(cookie, 'POST', '/v1/workflow-checks', {
        trigger_event: 'inquiry.stage_changed',
        definition,
        allow_chained: chained,
      });
    const named = (r: Awaited<ReturnType<typeof check>>) =>
      (
        r.body.publish_errors as {
          field: string;
          code: string;
          setup_id: string | null;
          row_id: string | null;
        }[]
      ).filter((e) => e.row_id === null);

    const withRight = await check(chainer, true);
    expect(withRight.status, withRight.text).toBe(200);
    expect(withRight.body.errors, 'a draft may be saved').toEqual([]);
    expect(named(withRight), 'the loop is named for a caller who may publish chained').toContainEqual(
      expect.objectContaining({ field: 'emits', code: 'cycle' }),
    );

    // a caller who may publish, but not chained ones: the check says that a publish would be refused (the loop or the right)
    const noChained = await check(a, true);
    expect(noChained.status, noChained.text).toBe(200);
    expect(named(noChained).length, 'a publish would be refused, so the check says so').toBeGreaterThan(0);
    // a caller without the publish right at all
    const viewer = await sessionFor(h, w, [
      'workflows.view',
      'workflows.manage',
      'inquiries.view',
      'locations.view',
    ]);
    const noPublish = await check(viewer, true);
    expect(noPublish.status, noPublish.text).toBe(200);
    expect(named(noPublish).length, 'and so does it without the publish right').toBeGreaterThan(0);

    // the real publish of the same draft agrees: refused, for each caller
    const w2 = await viaCall(chainer, 'POST', '/v1/workflows', {
      name: `w2 ${unique()}`,
      trigger_event: 'inquiry.stage_changed',
      definition: loop,
      allow_chained: true,
    });
    expect(w2.status, w2.text).toBe(201);
    for (const cookie of [chainer, a, viewer]) {
      const r = await publish(cookie, w2.body.id as string);
      expect([400, 403], `${r.status} ${r.text}`).toContain(r.status);
    }
    expect(errorsOf(await publish(chainer, w2.body.id as string))[0]).toEqual({
      field: 'emits',
      code: 'cycle',
    });

    // controls: not chained, and a definition that does not close the loop, are not named
    const unchained = await check(chainer, false);
    expect(
      named(unchained).filter((e) => e.code === 'cycle'),
      'unchained: no loop',
    ).toEqual([]);
    const noLoop = await check(chainer, true, { steps: [setValue(w, 's1', 'two', 'note_b')] });
    expect(
      named(noLoop).filter((e) => e.code === 'cycle'),
      'chained without an emit: no loop',
    ).toEqual([]);
  });
});

// ---- the query `workflow_id` of the check ----------------------------------------------------------------------------------
describe('the workflow_id of the check', () => {
  it("names the automation being edited, whose live copy is left out of the loop check; another business's id tells nothing: the answer is that of an id nobody has, for either business", async () => {
    const A = await business('check-id-a');
    const B = await business('check-id-b');
    const chain = async (b: Awaited<ReturnType<typeof business>>) => {
      const chainer = await sessionFor(h, b.w, [...BUILDER, 'workflows.publish_chained']);
      const id = await make(
        chainer,
        { steps: [setValue(b.w, 's1', 'one')], emits: ['inquiry.stage_changed'] },
        `live ${unique()}`,
        { allow_chained: true },
      );
      expect((await publish(chainer, id)).status).toBe(200);
      return { chainer, id };
    };
    const [a, b] = [await chain(A), await chain(B)];
    const loop = (w: World): Json => ({ steps: [setValue(w, 's1', 'two', 'note_b')], emits: [TRIGGER] });
    const check = (cookie: string, w: World, workflowId?: string) =>
      viaCall(
        cookie,
        'POST',
        `/v1/workflow-checks${workflowId === undefined ? '' : `?workflow_id=${workflowId}`}`,
        { trigger_event: 'inquiry.stage_changed', definition: loop(w), allow_chained: true },
      );
    const cycle = (r: Awaited<ReturnType<typeof check>>) =>
      (r.body.publish_errors as { field: string; code: string }[]).some(
        (e) => e.field === 'emits' && e.code === 'cycle',
      );

    for (const [who, mine, theirs] of [
      ['A', { ...a, w: A.w }, b],
      ['B', { ...b, w: B.w }, a],
    ] as const) {
      const unknown = await check(mine.chainer, mine.w, uuidv7());
      const foreign = await check(mine.chainer, mine.w, theirs.id);
      expect(unknown.status, `${who}: ${unknown.text}`).toBe(200);
      expect(cycle(unknown), `${who}: the control: the loop is named for an id nobody has`).toBe(true);
      expect(foreign.status, `${who}: ${foreign.text}`).toBe(200);
      expect(foreign.body, `${who}: another business's id answers like an unknown one`).toEqual(unknown.body);
      // the id of the automation being edited does leave its live copy out: the parameter works, for its own business
      const own = await check(mine.chainer, mine.w, mine.id);
      expect(own.status, `${who}: ${own.text}`).toBe(200);
      expect(cycle(own), `${who}: its own live copy is left out of the loop`).toBe(false);
    }
  });
});
