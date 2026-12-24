// M16-08a1 (PADR-051, PADR-101): the new format of an automation and its checks. Written before the code, from the task's
// criteria and the build choices in the plan (src/platform/automation/setups.ts is the ONE place that reads a definition's
// steps; the interface below is what the plan fixes).
//
//   Format   `{ setups: [{ id, title, mode: 'all'|'any'|'none', conditions, steps }], syncGraceMs?, emits?, triggerFilter? }`;
//            the old `{ steps }` is read as ONE Setup { id: 'setup_1', title: '', mode: 'none', conditions: [] } for good.
//   Limits   1-10 Setups, 1-20 steps each, 50 in all, 0-20 conditions each, title at most 80 characters; mode all/any needs
//            a condition, mode none takes none; ids of Setups, steps and conditions are unique over the whole definition.
//   Gate     more than one Setup, or a Setup with conditions, is refused LAST (after rights, params, fields, anchors, tags,
//            loop) with field `setups`, code `not_yet`, on publishWorkflow, publishDraft and resumeWorkflow (until M16-08a2).
//
// Criteria and where they are proved:
//   C1 "a message, field or anchor only in Setup 2 gets the same refusals as in a straight automation (rights, consent,
//      anchor, loop)"                                   -> describe "the same refusals ... only in Setup 2"
//   C2 "no code reads a definition's steps past the one function"  -> test/workflow-steps-reader.test.ts
//   C3 "every automation test that exists today passes unchanged"  -> not a new test: the existing files run unchanged
//   Step 4 "publishing more than one Setup stays refused until M16-08a2" -> describe "the gate"
//   Step 3 "export and restore of the new format"                  -> test/workflow-setups-move.test.ts
//   Isolation: another tenant's draft in the new form answers 404, and tenant B's own draft works -> last describe.
//
// What the exact error field and code of a refused FORMAT (a limit, a double id, a mode) are is not fixed by the plan, so
// those tests assert a 400 `bad_request` whose first error is about `setups`, `steps` or `definition` and is NOT the gate's
// `not_yet`. Everything the plan or an existing rule fixes (`setups` / `not_yet`, `steps.params` / `template_required` ...)
// is asserted exactly. NOT covered here: the executor running several Setups (M16-08a2), the HTTP contract (M16-08d), a
// definition with two Setups starting a run (the plan names no behaviour for it), the real message send.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTags } from '../src/app/workflow-tags.ts';
import { registerContactPermissions } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { registerTaskPermissions } from '../src/modules/task/index.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  publishWorkflow,
  validateDefinition,
  WORKFLOW_EVENT_KIND,
  WORKFLOW_TIMER_KIND,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  applyFieldValues,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };
type Json = Record<string, unknown>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = registerContactPermissions(
  registerConversationPermissions(registerTaskPermissions(platformPermissions())),
);
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();

// ---- the registry of this file: inquiry triggers (fields, tags, waits, loop), one booking trigger (messages) ----------
const INQ = 'm16s.inquiry_event';
const INQ_REPLY = 'm16s.inquiry_replied';
const INQ_OTHER = 'm16s.inquiry_other';
const EV_A = 'm16s.ev_a';
const EV_B = 'm16s.ev_b';
const BOOKING = 'm16s.booking_event';
for (const [eventType, entityType] of [
  [INQ, 'inquiry'],
  ['inquiry.field_changed', 'inquiry'],
  [INQ_REPLY, 'inquiry'],
  [INQ_OTHER, 'inquiry'],
  [EV_A, 'inquiry'],
  [EV_B, 'inquiry'],
  [BOOKING, 'booking'],
] as const)
  automation.registerTrigger({
    name: eventType.replaceAll('.', '_'),
    module: 'tests',
    eventType,
    entityType,
    guards: ['record_state'],
    expiry: { dropAfterMs: 30 * DAY },
    idempotencyKey: 'run_step_anchor',
    onLateEvent: 'start',
  });
const fixtureAction = (
  name: string,
  kind: 'assign' | 'create_task' | 'change_stage' | 'change_field',
  extra: { permissions?: string[]; emits?: string[] },
) =>
  automation.registerAction({
    name,
    module: 'tests',
    kind,
    guards: ['record_state'],
    expiry: { dropAfterMs: DAY },
    idempotencyKey: 'run_step_anchor',
    writesVia: 'tests',
    pool: 'b',
    permissions: extra.permissions ?? [],
    ...(extra.permissions ? {} : { noPermissionReason: 'a test action with no real permission behind it' }),
    emits: extra.emits ?? [],
    ...(extra.emits ? {} : { noEmitReason: 'a test fixture publishes no business event' }),
  });
fixtureAction('m16s_assign', 'assign', {});
fixtureAction('m16s_task', 'create_task', { permissions: ['tasks.manage'] });
fixtureAction('m16s_to_b', 'change_stage', { emits: [EV_B] }); // an action that causes EV_B ...
fixtureAction('m16s_to_a', 'change_field', { emits: [EV_A] }); // ... and one that causes EV_A: a loop between two automations
// the REAL message and tag actions (their params checks, guards and the publish-time tag read), not copies of them
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => undefined });
registerWorkflowTags(automation, { clock, registry });

const acted: { workflowId: string; entityId: string }[] = [];
const executor: ActionExecutor = async (_tx, req) => {
  acted.push({ workflowId: req.run.workflowId, entityId: req.run.entityId });
};
const actedFor = (workflowId: string, entityId: string) =>
  acted.filter((a) => a.workflowId === workflowId && a.entityId === entityId).length;

// what the engine tells people and the log (a notice carries ids and codes only; a Setup title is tenant text)
const notices: { code: string; workflowId: string; runId?: string; key?: string; data?: unknown }[] = [];
const logLines: string[] = [];
const captureLog = Object.fromEntries(
  ['debug', 'info', 'warn', 'error'].map((level) => [
    level,
    (code: string, fields?: unknown) => logLines.push(`${level} ${code} ${JSON.stringify(fields ?? {})}`),
  ]),
) as never;

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor,
    log: captureLog,
    notify: async (_tx, notice) => {
      notices.push(notice as never);
    },
  });
}, 60_000);
afterAll(async () => t?.dispose());

// ---- builders of definitions ----------------------------------------------------------------------------------------------
const asDefinition = (d: unknown) => d as WorkflowDefinition;
const act = (id: string): Json => ({ id, type: 'action', action: 'assign' });
const ZERO_FIELD = `inquiry.cf_${'0'.repeat(32)}`; // a field that exists nowhere
const fieldCondition = (id: string, field: string = ZERO_FIELD): Json => ({
  id,
  type: 'condition',
  kind: 'field',
  field,
  op: 'is_set',
});
const setup = (
  id: string,
  steps: Json[],
  o: { conditions?: Json[]; mode?: string; title?: string } = {},
): Json => ({
  id,
  title: o.title ?? '',
  mode: o.mode ?? ((o.conditions ?? []).length > 0 ? 'all' : 'none'),
  conditions: o.conditions ?? [],
  steps,
});
const oneSetup = (steps: Json[], conditions: Json[] = []): Json => ({
  setups: [setup('s1', steps, { conditions })],
});
/** Setup 1 is always clean: the thing under test is ONLY in Setup 2 */
const twoSetups = (steps: Json[], conditions: Json[] = []): Json => ({
  setups: [setup('s1', [act('first_act')]), setup('s2', steps, { conditions })],
});

/** What validateDefinition (the shape check, no database) says: null when it accepts, else the first error. */
function shapeError(d: unknown, trigger = INQ): { field: string; code: string } | null {
  try {
    validateDefinition(asDefinition(d), trigger, automation);
    return null;
  } catch (e) {
    if (!(e instanceof ProblemError) || e.code !== 'bad_request') throw e;
    const first = e.extra?.errors?.[0];
    return { field: String(first?.field), code: String(first?.code) };
  }
}
/** A refused FORMAT: a 400 about the setups, the steps or the definition, and never the gate's own answer. */
function expectFormatRefusal(d: unknown, what: string) {
  const e = shapeError(d);
  expect(e, `${what}: must be refused`).not.toBeNull();
  expect(e?.code, `${what}: a refused format is not the gate`).not.toBe('not_yet');
  expect(e?.field, what).toMatch(/^(setups|steps|definition)/);
}

// ---- fixtures: a tenant with a full publisher, a limited one, three fields ------------------------------------------
interface Fx {
  tenant: Tenant;
  full: Actor;
  limited: Actor;
  textField: FieldDefinition;
  dateField: FieldDefinition;
  hiddenField: FieldDefinition;
}
const inTenantAs = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => Promise<R>,
) => t.db.withTenant(tenant.tenantId, (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));
async function member(tenant: Tenant, permissions: string[]): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m16s-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, actor, permissions);
  return actor;
}
async function fixture(name: string): Promise<Fx> {
  const tenant = await makeTenant(t.db, `Setups ${name} ${++seq}`);
  const full = await member(tenant, [
    'workflows.manage',
    'workflows.publish',
    'workflows.publish_chained',
    'tasks.manage',
    'contacts.manage',
    'conversations.manage',
  ]);
  const limited = await member(tenant, ['workflows.manage', 'workflows.publish']);
  const field = (key: string, type: 'text' | 'datetime', permission: string | null) =>
    inTenantAs(tenant, full, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        { entityType: 'inquiry', label: key, key, type, permission, filterable: true },
      ),
    );
  return {
    tenant,
    full,
    limited,
    textField: await field('segment', 'text', null),
    dateField: await field('follow_up_on', 'datetime', null),
    hiddenField: await field('private_note', 'text', 'sensitive_data.view'), // `full` cannot read it
  };
}

type Via = 'publish' | 'draft';
/** The refusal of one way to publish as text (`code:field:error code`), or `accepted`. A refusal rolls the transaction back. */
async function outcome(
  fx: Fx,
  definition: unknown,
  o: { trigger?: string; actor?: Actor; via?: Via; chained?: boolean } = {},
): Promise<string> {
  const actor = o.actor ?? fx.full;
  const triggerEvent = o.trigger ?? INQ;
  try {
    await inTenantAs(fx.tenant, actor, async (tx, access) => {
      const deps = { clock, access, automation, actor, correlationId: uuidv7() };
      const name = `m16s-${uuidv7()}`;
      const input = {
        name,
        triggerEvent,
        definition: asDefinition(definition),
        allowChained: o.chained === true,
      };
      if ((o.via ?? 'publish') === 'publish') await publishWorkflow(tx, deps, input);
      else await publishDraft(tx, deps, (await createDraft(tx, deps, clock, input)).id);
    });
    return 'accepted';
  } catch (e) {
    if (!(e instanceof ProblemError)) throw e;
    const first = e.extra?.errors?.[0];
    return [e.code, first?.field, first?.code].filter((x) => x !== undefined).join(':');
  }
}
const VIAS: Via[] = ['publish', 'draft'];

// ====================================================================================================================
describe('reading a stored definition (setups.ts)', () => {
  it('the old form is one Setup with its steps unchanged, in the same order; the new form comes back as stored', async () => {
    const { setupsOf } = await import('../src/platform/automation/setups.ts');
    const steps = [
      { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
      { id: 'cond', ...fieldCondition('cond') },
      act('send'),
    ];
    const old = setupsOf({ steps, syncGraceMs: 5 * MIN });
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ id: 'setup_1', title: '', mode: 'none', conditions: [] });
    expect(old[0]?.steps).toEqual(steps); // the same steps, nothing added, dropped or moved
    expect(setupsOf({ steps: [] })).toEqual([
      { id: 'setup_1', title: '', mode: 'none', conditions: [], steps: [] },
    ]); // the starter drafts are `{"steps":[]}`: readable, not "unreadable"
    const stored = twoSetups([act('b_act')], [fieldCondition('c1')]) as { setups: Json[] };
    expect(setupsOf(stored)).toEqual(stored.setups);
  });

  it('input that cannot be read gives an empty list, never a throw', async () => {
    const { setupsOf } = await import('../src/platform/automation/setups.ts');
    for (const bad of [
      null,
      undefined,
      'steps',
      42,
      true,
      [],
      {},
      { steps: 'x' },
      { steps: null },
      { setups: 'x' },
      { setups: null },
    ])
      expect(setupsOf(bad), JSON.stringify(bad)).toEqual([]);
  });

  it('placedStepsOf says where each step stands; singleSetupSteps serves the readers that cannot do several Setups yet', async () => {
    const { placedStepsOf, singleSetupSteps } = await import('../src/platform/automation/setups.ts');
    const a = act('a');
    expect(placedStepsOf({ steps: [a] })).toEqual([{ setupIndex: 0, where: 'step', index: 0, step: a }]);
    const c = fieldCondition('c1');
    const b = act('b');
    const d = act('d');
    const placed = placedStepsOf({
      setups: [setup('s1', [a]), setup('s2', [b, d], { conditions: [c] })],
    });
    const key = (p: { setupIndex: number; where: string; index: number }) =>
      `${p.setupIndex}|${p.where}|${p.index}`;
    expect(placed.map(key).sort()).toEqual(['0|step|0', '1|condition|0', '1|step|0', '1|step|1']);
    expect(placed.find((p) => key(p) === '1|condition|0')?.step).toEqual(c);
    expect(placed.find((p) => key(p) === '1|step|1')?.step).toEqual(d);
    // one Setup without conditions: its steps, as the old readers always had them
    expect(singleSetupSteps({ steps: [a, b] })).toEqual([a, b]);
    expect(singleSetupSteps(oneSetup([a, b]))).toEqual([a, b]);
    // they must not quietly read "the first Setup": more than one, or conditions, is refused loudly
    expect(() => singleSetupSteps(twoSetups([b]))).toThrow();
    expect(() => singleSetupSteps(oneSetup([a], [c]))).toThrow();
  });
});

// ====================================================================================================================
describe('the format: limits, ids, forms, modes and conditions', () => {
  let n = 0;
  /** `count` Setups, `perSetup` steps each, ids that never repeat */
  const many = (counts: number[]): Json => ({
    setups: counts.map((c, i) =>
      setup(
        `su${i}`,
        Array.from({ length: c }, () => act(`st${++n}`)),
      ),
    ),
  });

  it('each limit holds at its edge and is refused one past it', () => {
    // 1-10 Setups, 1-20 steps each, 50 in all, 0-20 conditions, a title of at most 80 characters
    expect(shapeError(many([1]))).toBeNull();
    expect(shapeError(many(Array(10).fill(5)))).toBeNull(); // 10 Setups, 50 steps
    expect(shapeError(many([20]))).toBeNull();
    expect(shapeError(many([20, 20, 10]))).toBeNull(); // exactly 50 in all
    expect(shapeError({ setups: [setup('s1', [act('a1')], { title: 'x'.repeat(80) })] })).toBeNull();
    const conditions = (count: number) => Array.from({ length: count }, (_, i) => fieldCondition(`cn${i}`));
    expect(shapeError({ setups: [setup('s1', [act('a1')], { conditions: conditions(20) })] })).toBeNull();

    expectFormatRefusal({ setups: [] }, 'no Setup');
    expectFormatRefusal(many([0]), 'a Setup with no step');
    expectFormatRefusal(many(Array(11).fill(1)), 'eleven Setups');
    expectFormatRefusal(many([21]), 'twenty-one steps in one Setup');
    expectFormatRefusal(many([20, 20, 11]), 'fifty-one steps in all');
    expectFormatRefusal(
      { setups: [setup('s1', [act('a1')], { conditions: conditions(21) })] },
      '21 conditions',
    );
    expectFormatRefusal(
      { setups: [setup('s1', [act('a1')], { title: 'x'.repeat(81) })] },
      'an 81-character title',
    );
  });

  it('an id used twice anywhere in the definition is refused: across Setups, as Setup and step, as condition and step', () => {
    const ok = {
      setups: [setup('s1', [act('a1')]), setup('s2', [act('a2')], { conditions: [fieldCondition('c1')] })],
    };
    expect(shapeError(ok)).toBeNull(); // the control: distinct ids pass
    const dup: [string, Json][] = [
      ['a step id in two Setups', { setups: [setup('s1', [act('a1')]), setup('s2', [act('a1')])] }],
      ['a Setup id twice', { setups: [setup('s1', [act('a1')]), setup('s1', [act('a2')])] }],
      ['a Setup id that is a step id', { setups: [setup('s1', [act('s2')]), setup('s2', [act('a2')])] }],
      [
        'a condition id that is a step id of another Setup',
        {
          setups: [
            setup('s1', [act('a1')]),
            setup('s2', [act('a2')], { conditions: [fieldCondition('a1')] }),
          ],
        },
      ],
      [
        'a condition id in two Setups',
        {
          setups: [
            setup('s1', [act('a1')], { conditions: [fieldCondition('c1')] }),
            setup('s2', [act('a2')], { conditions: [fieldCondition('c1')] }),
          ],
        },
      ],
      ['a step id twice in one Setup', { setups: [setup('s1', [act('a1'), act('a1')])] }],
    ];
    for (const [what, d] of dup) expectFormatRefusal(d, what);
  });

  it('both forms, or neither, is refused; an unknown key is still refused in the new form', () => {
    expect(shapeError({ steps: [act('a1')] })).toBeNull(); // the old form stays valid for good
    expect(shapeError({ ...oneSetup([act('a1')]), syncGraceMs: MIN, emits: ['m16s.ev_b'] })).toBeNull();
    expectFormatRefusal(
      { steps: [act('a1')], setups: [setup('s1', [act('a2')])] },
      'steps and setups together',
    );
    expectFormatRefusal({ steps: [act('a1')], setups: [] }, 'steps with an empty setups');
    expectFormatRefusal({}, 'neither form');
    expectFormatRefusal({ syncGraceMs: MIN }, 'neither form, with a setting');
    expectFormatRefusal({ setups: 'x' }, 'setups that is not a list');
    expectFormatRefusal({ ...oneSetup([act('a1')]), bogus: 1 }, 'an unknown key');
  });

  it('a mode and conditions that do not fit are refused; the three modes that fit are accepted', () => {
    const c1 = fieldCondition('c1');
    expect(shapeError({ setups: [setup('s1', [act('a1')], { mode: 'all', conditions: [c1] })] })).toBeNull();
    expect(
      shapeError({
        setups: [setup('s1', [act('a1')], { mode: 'any', conditions: [c1, fieldCondition('c2')] })],
      }),
    ).toBeNull();
    expect(shapeError({ setups: [setup('s1', [act('a1')], { mode: 'none' })] })).toBeNull();
    const refused: [string, Json][] = [
      ['mode all without a condition', setup('s1', [act('a1')], { mode: 'all' })],
      ['mode any without a condition', setup('s1', [act('a1')], { mode: 'any' })],
      ['mode none with a condition', setup('s1', [act('a1')], { mode: 'none', conditions: [c1] })],
      ['an unknown mode', setup('s1', [act('a1')], { mode: 'sometimes', conditions: [c1] })],
      ['no mode at all', { ...setup('s1', [act('a1')], { conditions: [c1] }), mode: undefined }],
      [
        'an action step in the conditions',
        setup('s1', [act('a1')], { mode: 'all', conditions: [act('c9')] }),
      ],
      [
        'a wait step in the conditions',
        setup('s1', [act('a1')], {
          mode: 'all',
          conditions: [{ id: 'c9', type: 'wait', durationMs: HOUR }],
        }),
      ],
      [
        'a condition of a kind that does not exist',
        setup('s1', [act('a1')], {
          mode: 'all',
          conditions: [{ id: 'c9', type: 'condition', kind: 'moon' }],
        }),
      ],
      ['conditions that are not a list', { ...setup('s1', [act('a1')]), conditions: 'c1' }],
    ];
    for (const [what, s] of refused) expectFormatRefusal({ setups: [s] }, what);
  });
});

// ====================================================================================================================
describe('the same refusals for a thing that is only in Setup 2 as in a straight automation (C1)', () => {
  /**
   * `straight` is the faulty step list of a one-piece automation; `second` is the same fault in Setup 2 (steps and, where
   * the fault is a condition, the conditions list). Setup 1 is clean. The answer must be the same, through publishWorkflow
   * and through createDraft + publishDraft, and it must be a real refusal, not the gate's `not_yet` (the gate comes last).
   */
  async function sameRefusal(
    fx: Fx,
    straight: Json[],
    second: { steps: Json[]; conditions?: Json[] },
    o: { trigger?: string; actor?: Actor; chained?: boolean } = {},
  ): Promise<string> {
    let seen = '';
    for (const via of VIAS) {
      const a = await outcome(fx, { steps: straight }, { ...o, via });
      const b = await outcome(fx, twoSetups(second.steps, second.conditions), { ...o, via });
      expect(a, `${via}: the straight automation must be refused`).not.toBe('accepted');
      expect(b, `${via}: Setup 2 gets the same answer`).toBe(a);
      expect(b).not.toContain('not_yet');
      seen = a;
    }
    return seen;
  }

  it('a step the publisher has no right for: 403 in Setup 2 too, and the same person with the right is accepted', async () => {
    const fx = await fixture('rights');
    const task = [{ id: 'mk', type: 'action', action: 'create_task' }];
    expect(await sameRefusal(fx, task, { steps: task }, { actor: fx.limited })).toBe('forbidden');
    // the control: the right was the only thing missing
    expect(await outcome(fx, { steps: task })).toBe('accepted');
  });

  it('a message with no template, a variable that is not approved, a guard that does not fit: the same refusals', async () => {
    const fx = await fixture('message');
    const send = (params: Record<string, string>, guards?: string[]) => [
      { id: 'msg', type: 'action', action: 'send_message', params, ...(guards ? { guards } : {}) },
    ];
    const ok = { template: 'appointment_reminder', language: 'en', category: 'transactional' };
    const o = { trigger: BOOKING };
    expect(
      await sameRefusal(
        fx,
        send({ language: 'en', category: 'transactional' }),
        { steps: send({ language: 'en', category: 'transactional' }) },
        o,
      ),
    ).toBe('bad_request:steps.params:template_required');
    expect(
      await sameRefusal(
        fx,
        send({ ...ok, var_name: 'date_of_birth' }),
        { steps: send({ ...ok, var_name: 'date_of_birth' }) },
        o,
      ),
    ).toBe('bad_request:steps.params:field_not_approved');
    // the consent guard judges only a message step: on a plain action it does not fit; an unknown guard is refused too
    const plain = (guards: string[]) => [{ ...act('plain'), guards }];
    expect(await sameRefusal(fx, plain(['consent']), { steps: plain(['consent']) }, o)).toBe(
      'bad_request:steps.guards:not_applicable',
    );
    expect(await sameRefusal(fx, plain(['no_such_guard']), { steps: plain(['no_such_guard']) }, o)).toBe(
      'bad_request:steps.guards:unknown',
    );
    // the control: the same message with its consent guard and approved params is accepted straight
    expect(await outcome(fx, { steps: send(ok, ['consent']) }, o)).toBe('accepted');
  });

  it('a field that is unknown or that the publisher cannot read, named only in Setup 2: in its conditions and in a condition step', async () => {
    const fx = await fixture('field');
    const hidden = catalogueId(fx.hiddenField);
    for (const field of [ZERO_FIELD, hidden]) {
      const c = fieldCondition('gate', field);
      expect(await sameRefusal(fx, [c, act('go')], { steps: [act('go')], conditions: [c] })).toBe(
        'bad_request:steps.condition:unknown_field', // the same answer for "not there" and "may not read"
      );
      expect(await sameRefusal(fx, [act('first'), c], { steps: [act('first'), c] })).toBe(
        'bad_request:steps.condition:unknown_field', // a condition step after another step
      );
    }
    // the control: a field the publisher may read passes, in a straight automation
    expect(await outcome(fx, { steps: [fieldCondition('gate', catalogueId(fx.textField)), act('go')] })).toBe(
      'accepted',
    );
  });

  it('a tag that is not there, named only in Setup 2: in an action and in a condition', async () => {
    const fx = await fixture('tag');
    const tag = uuidv7(); // no such tag in this tenant
    const tagStep = [{ id: 'tg', type: 'action', action: 'tag_or_list', params: { op: 'add', tag_id: tag } }];
    expect(await sameRefusal(fx, tagStep, { steps: tagStep })).toBe('bad_request:steps.params:tag_unknown');
    const c = { id: 'has_tag', type: 'condition', kind: 'contact_tag', tag, has: true };
    expect(await sameRefusal(fx, [c, act('go')], { steps: [act('go')], conditions: [c] })).toBe(
      'bad_request:steps.condition:unknown_tag',
    );
  });

  it('an anchor that cannot be used, only in Setup 2: a field that is not there, a field that is not a date, a name that is no anchor', async () => {
    const fx = await fixture('anchor');
    const wait = (anchor: string) => [{ id: 'w', type: 'wait_anchor', anchor, offsetMs: HOUR }, act('go')];
    expect(await sameRefusal(fx, wait(ZERO_FIELD), { steps: wait(ZERO_FIELD) })).toBe(
      'bad_request:steps.anchor:unknown_field',
    );
    const text = catalogueId(fx.textField);
    expect(await sameRefusal(fx, wait(text), { steps: wait(text) })).toBe(
      'bad_request:steps.anchor:not_datetime',
    );
    expect(await sameRefusal(fx, wait('whenever'), { steps: wait('whenever') })).toBe(
      'bad_request:steps.anchor:unknown',
    );
    // the control: a date field anchors fine in a straight automation
    expect(await outcome(fx, { steps: wait(catalogueId(fx.dateField)) })).toBe('accepted');
  });

  it('a loop between two automations that is only in Setup 2: refused the same, and accepted when the other one is not there', async () => {
    const fx = await fixture('loop');
    const lone = await fixture('loop-alone');
    // W1 (on EV_A) causes EV_B; W2 (on EV_B) would cause EV_A again. W2 puts its action in Setup 2.
    const toB = [{ id: 'cause_b', type: 'action', action: 'change_stage' }];
    const toA = [{ id: 'cause_a', type: 'action', action: 'change_field' }];
    expect(await outcome(fx, { steps: toB }, { trigger: EV_A, chained: true })).toBe('accepted');
    expect(await sameRefusal(fx, toA, { steps: toA }, { trigger: EV_B, chained: true })).toBe(
      'bad_request:emits:cycle',
    );
    // the control: with no W1 the same W2 is no loop
    expect(await outcome(lone, { steps: toA }, { trigger: EV_B, chained: true })).toBe('accepted');
  });

  it('a step that is wrong in its own shape, only in Setup 2, is refused as in a straight automation', async () => {
    const fx = await fixture('shape');
    const bad = [{ id: 'x', type: 'action', action: 'frobnicate' }];
    expect(await sameRefusal(fx, bad, { steps: bad })).toBe('bad_request:steps.action:unknown');
  });
});

// ====================================================================================================================
describe('the gate: more than one Setup, or a Setup with conditions, is refused last, on every way to publish or resume', () => {
  /** every piece of it valid: a readable field in a condition, a real date anchor, an action */
  const clean = (fx: Fx) => ({
    two: twoSetups(
      [{ id: 'w', type: 'wait_anchor', anchor: catalogueId(fx.dateField), offsetMs: HOUR }, act('b_act')],
      [fieldCondition('only_if', catalogueId(fx.textField))],
    ),
    oneWithConditions: oneSetup([act('a_act')], [fieldCondition('only_if', catalogueId(fx.textField))]),
  });

  it('a clean definition with two Setups, or one Setup with conditions, answers `setups` / `not_yet` when published or drafted and published', async () => {
    const fx = await fixture('gate');
    const c = clean(fx);
    // the control: the same pieces, as one straight automation, are accepted; so nothing but the gate refuses below
    expect(
      await outcome(fx, {
        steps: [
          fieldCondition('only_if', catalogueId(fx.textField)),
          { id: 'w', type: 'wait_anchor', anchor: catalogueId(fx.dateField), offsetMs: HOUR },
          act('b_act'),
        ],
      }),
    ).toBe('accepted');
    for (const via of VIAS) {
      expect(await outcome(fx, c.two, { via }), `two Setups, ${via}`).toBe('bad_request:setups:not_yet');
      expect(await outcome(fx, c.oneWithConditions, { via }), `conditions, ${via}`).toBe(
        'bad_request:setups:not_yet',
      );
    }
    // nothing was published by the refused tries
    const published = await inTenantAs(fx.tenant, fx.full, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*) as n from platform.workflow where status <> 'draft'`.execute(tx.db)
        ).rows[0]?.n,
      ),
    );
    expect(published).toBe(1); // only the straight control
  });

  it('resume: a paused automation whose stored definition has two Setups, or conditions, stays paused', async () => {
    const fx = await fixture('resume');
    const c = clean(fx);
    for (const [what, stored] of [
      ['two Setups', c.two],
      ['conditions', c.oneWithConditions],
    ] as const) {
      const id = await inTenantAs(fx.tenant, fx.full, async (tx, access) => {
        const deps = { clock, access, automation, actor: fx.full, correlationId: uuidv7() };
        const made = await publishWorkflow(tx, deps, {
          name: `m16s-${uuidv7()}`,
          triggerEvent: INQ,
          definition: asDefinition({ steps: [act('only')] }),
        });
        await pauseWorkflow(tx, deps, made.id);
        return made.id;
      });
      // as if a later release had stored it: the row is written below the application
      await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [
        id,
        JSON.stringify(stored),
      ]);
      const answer = await inTenantAs(fx.tenant, fx.full, async (tx, access) => {
        try {
          await resumeWorkflow(
            tx,
            { clock, access, automation, actor: fx.full, correlationId: uuidv7(), registry },
            id,
          );
          return 'resumed';
        } catch (e) {
          if (!(e instanceof ProblemError)) throw e;
          const first = e.extra?.errors?.[0];
          return `${e.code}:${first?.field}:${first?.code}`;
        }
      });
      expect(answer, what).toBe('bad_request:setups:not_yet');
      const status = (await root.query('select status from platform.workflow where id = $1', [id])).rows[0]
        ?.status;
      expect(status, what).toBe('paused');
    }
  });

  it('the gate is last: a definition that is wrong AND has two Setups gets the wrong thing named, not `not_yet`', async () => {
    const fx = await fixture('gate-last');
    const refusal = await outcome(
      fx,
      twoSetups([act('b_act'), { id: 'w', type: 'wait_anchor', anchor: ZERO_FIELD, offsetMs: HOUR }]),
    );
    expect(refusal).toBe('bad_request:steps.anchor:unknown_field');
  });
});

// ====================================================================================================================
describe('a new-form definition with exactly one Setup and no conditions works like the straight form', () => {
  async function drain() {
    for (let i = 0; i < 60; i++) {
      const got = await new WorkerPool(t.db, registry, clock, {
        pool: 'b',
        workerId: 'm16s',
        concurrency: 4,
      }).runOnce();
      if (got.length === 0) return;
    }
    throw new Error('queue did not drain');
  }
  const emit = async (fx: Fx, type: string, recordId: string, version: number) => {
    await t.db.withTenant(fx.tenant.tenantId, (tx) =>
      bus.emit(tx, {
        type,
        origin: 'user',
        entityType: 'inquiry',
        entityId: recordId,
        entityVersion: version,
        correlationId: uuidv7(),
      }),
    );
    await drain();
  };
  async function advanceTo(at: Date) {
    clock.set(at);
    await drain();
  }
  const setField = (fx: Fx, def: FieldDefinition, recordId: string, value: string) =>
    inTenantAs(fx.tenant, fx.full, async (tx, access) => {
      await applyFieldValues(tx, clock, {
        entityType: 'inquiry',
        recordId,
        current: {},
        changes: { [def.id]: value },
        grants: await access.grants(),
        catalogue: await catalogueFor(tx, catalogue, 'inquiry'),
      });
    });
  const stateOf = (fx: Fx, workflowId: string, recordId: string) =>
    t.db.withTenant(fx.tenant.tenantId, async ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['state', 'reason'])
        .where('entity_id', '=', recordId)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirstOrThrow(),
    );
  /** the SAME steps once as `{ steps }` and once as `{ setups: [one] }`, both published and active */
  async function pair(fx: Fx, steps: Json[]) {
    const publish = (definition: Json) =>
      inTenantAs(fx.tenant, fx.full, (tx, access) =>
        publishWorkflow(
          tx,
          { clock, access, automation, actor: fx.full, correlationId: uuidv7() },
          { name: `m16s-${uuidv7()}`, triggerEvent: INQ, definition: asDefinition(definition) },
        ),
      );
    return { straight: (await publish({ steps })).id, setups: (await publish(oneSetup(steps))).id };
  }
  const day = (days: number) => {
    const d = new Date(clock.now().getTime() + days * DAY);
    d.setUTCHours(10, 0, 0, 0);
    return d;
  };

  it('publishes as stored (never rewritten), is audited with its step count, waits for its anchor and acts once', async () => {
    const fx = await fixture('parity-anchor');
    const steps = [
      { id: 'w', type: 'wait_anchor', anchor: catalogueId(fx.dateField), offsetMs: HOUR },
      act('go'),
    ];
    const ids = await pair(fx, steps);
    // what is stored is exactly what was given: the new form stays new, the old stays old
    const stored = (id: string) =>
      root
        .query('select definition from platform.workflow_version where workflow_id = $1', [id])
        .then((r) => r.rows[0]?.definition);
    expect(await stored(ids.setups)).toEqual(oneSetup(steps));
    expect(await stored(ids.straight)).toEqual({ steps });
    const audits = (
      await root.query(
        "select entity_id, data from platform.audit_log where action = 'workflow.published' and entity_id = any($1)",
        [[ids.straight, ids.setups]],
      )
    ).rows;
    expect(audits.map((a) => a.data.steps)).toEqual([2, 2]); // the count of steps comes through the one function

    const rec = uuidv7();
    const value = day(3);
    await setField(fx, fx.dateField, rec, value.toISOString());
    await emit(fx, INQ, rec, 1);
    for (const id of [ids.straight, ids.setups]) {
      expect(await stateOf(fx, id, rec)).toEqual({ state: 'waiting', reason: null });
      expect(actedFor(id, rec)).toBe(0);
    }
    await advanceTo(new Date(value.getTime() + HOUR - MIN));
    expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([0, 0]);
    await advanceTo(new Date(value.getTime() + HOUR + MIN));
    expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([1, 1]);
    for (const id of [ids.straight, ids.setups]) expect((await stateOf(fx, id, rec)).state).toBe('completed');
    await advanceTo(new Date(value.getTime() + 10 * DAY));
    expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([1, 1]);
  });

  it('a change of the anchor field moves the sleeping run, in both forms alike', async () => {
    const fx = await fixture('parity-reanchor');
    const steps = [
      { id: 'w', type: 'wait_anchor', anchor: catalogueId(fx.dateField), offsetMs: HOUR },
      act('go'),
    ];
    const ids = await pair(fx, steps);
    const rec = uuidv7();
    const first = day(5);
    await setField(fx, fx.dateField, rec, first.toISOString());
    await emit(fx, INQ, rec, 1);
    const later = new Date(first.getTime() + 3 * DAY);
    await setField(fx, fx.dateField, rec, later.toISOString());
    await emit(fx, 'inquiry.field_changed', rec, 2);
    await advanceTo(new Date(first.getTime() + HOUR + MIN)); // the OLD time has passed
    expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([0, 0]);
    await advanceTo(new Date(later.getTime() + HOUR + MIN));
    expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([1, 1]);
  });

  it('an event it waits for wakes it; the same event about another record does not; with no event it exits at the timeout', async () => {
    const fx = await fixture('parity-event');
    const steps = [
      { id: 'w', type: 'wait_event', event: INQ_REPLY, timeoutMs: 2 * HOUR, onTimeout: 'exit' },
      act('go'),
    ];
    const ids = await pair(fx, steps);
    const [woken, other, silent] = [uuidv7(), uuidv7(), uuidv7()];
    for (const rec of [woken, other, silent]) await emit(fx, INQ, rec, 1);
    await emit(fx, INQ_REPLY, woken, 2);
    expect([actedFor(ids.straight, woken), actedFor(ids.setups, woken)]).toEqual([1, 1]);
    for (const id of [ids.straight, ids.setups])
      expect((await stateOf(fx, id, woken)).state).toBe('completed');
    for (const rec of [other, silent])
      expect([actedFor(ids.straight, rec), actedFor(ids.setups, rec)]).toEqual([0, 0]);
    await advanceTo(new Date(clock.now().getTime() + 3 * HOUR)); // past the timeout, no event came
    for (const id of [ids.straight, ids.setups]) {
      expect((await stateOf(fx, id, silent)).state).toBe('exited');
      expect(actedFor(id, silent)).toBe(0);
    }
  });
});

// ====================================================================================================================
describe('isolation: a draft in the new form belongs to its tenant', () => {
  it("tenant B cannot edit or publish tenant A's draft (404), cannot see its row, and its own new-form draft works", async () => {
    const a = await fixture('iso-a');
    const b = await fixture('iso-b');
    const draftA = oneSetup([act('a_act')]);
    const draftB = oneSetup([act('b_act')]);
    const make = (fx: Fx, definition: Json) =>
      inTenantAs(fx.tenant, fx.full, (tx, access) =>
        createDraft(tx, { access, automation }, clock, {
          name: `m16s-${uuidv7()}`,
          triggerEvent: INQ,
          definition: asDefinition(definition),
        }),
      );
    const idA = (await make(a, draftA)).id;
    const idB = (await make(b, draftB)).id;
    const storedOf = (tenantId: string, id: string) =>
      t.db.withTenant(tenantId, async ({ db }) =>
        db.selectFrom('platform.workflow').select('draft_definition').where('id', '=', id).executeTakeFirst(),
      );
    // the new form is stored as given, in its own tenant
    expect((await storedOf(a.tenant.tenantId, idA))?.draft_definition).toEqual(draftA);
    // B sees nothing of A's row ...
    expect(await storedOf(b.tenant.tenantId, idA)).toBeUndefined();
    // ... and every way to touch it answers like an unknown record
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'accepted',
        (e) => (e instanceof ProblemError ? e.code : 'other'),
      );
    expect(
      await code(
        inTenantAs(b.tenant, b.full, (tx, access) =>
          editDraft(tx, { access, automation }, clock, idA, {
            triggerEvent: INQ,
            definition: asDefinition(draftB),
          }),
        ),
      ),
    ).toBe('not_found');
    expect(
      await code(
        inTenantAs(b.tenant, b.full, (tx, access) =>
          publishDraft(tx, { clock, access, automation, actor: b.full, correlationId: uuidv7() }, idA),
        ),
      ),
    ).toBe('not_found');
    expect((await storedOf(a.tenant.tenantId, idA))?.draft_definition).toEqual(draftA); // untouched
    // B's own draft in the new form is there and can be edited: the test cannot pass by seeing nothing
    expect((await storedOf(b.tenant.tenantId, idB))?.draft_definition).toEqual(draftB);
    const edited = oneSetup([act('b_act'), act('b_more')]);
    await inTenantAs(b.tenant, b.full, (tx, access) =>
      editDraft(tx, { access, automation }, clock, idB, {
        triggerEvent: INQ,
        definition: asDefinition(edited),
      }),
    );
    expect((await storedOf(b.tenant.tenantId, idB))?.draft_definition).toEqual(edited);
  });
});

// ====================================================================================================================
// Added after the build: the engine's own guards for a definition that needs Setups before M16-08a2 can run them. The
// application refuses to publish one (the gate above), so these are written below it, as a later release or a repair could.
describe('a definition that needs Setups never runs without them', () => {
  const TITLE = 'Okapi Quartz Title'; // tenant text: it must not reach a log line, an audit row, a notice or a run
  async function drain(workerId = 'm16s-g') {
    for (let i = 0; i < 60; i++) {
      const got = await new WorkerPool(t.db, registry, clock, {
        pool: 'b',
        workerId,
        concurrency: 4,
      }).runOnce();
      if (got.length === 0) return;
    }
    throw new Error('queue did not drain');
  }
  const emitNow = (fx: Fx, type: string, recordId: string, version: number): Promise<string> =>
    t.db.withTenant(fx.tenant.tenantId, (tx) =>
      bus.emit(tx, {
        type,
        origin: 'user',
        entityType: 'inquiry',
        entityId: recordId,
        entityVersion: version,
        correlationId: uuidv7(),
      }),
    );
  const publishStraight = (fx: Fx, steps: Json[]) =>
    inTenantAs(fx.tenant, fx.full, (tx, access) =>
      publishWorkflow(
        tx,
        { clock, access, automation, actor: fx.full, correlationId: uuidv7() },
        { name: `m16s-${uuidv7()}`, triggerEvent: INQ, definition: asDefinition({ steps }) },
      ),
    );
  /** the stored definition (live row and the pinned version) is replaced below the application */
  async function storeBelow(workflowId: string, definition: unknown) {
    const json = JSON.stringify(definition);
    await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
    await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
      workflowId,
      json,
    ]);
  }
  const runsOf = async (fx: Fx, workflowId: string, recordId: string) =>
    (
      await root.query(
        'select id, state, reason, step_index from platform.workflow_run where tenant_id = $1 and workflow_id = $2 and entity_id = $3',
        [fx.tenant.tenantId, workflowId, recordId],
      )
    ).rows;
  const count = async (query: string, args: unknown[]) => Number((await root.query(query, args)).rows[0]?.n);

  it('fail closed at the start: a blocked run with its reason, no step, no message, no task; staff told once; the other automation acts; no title anywhere; the same event again adds nothing', async () => {
    for (const [what, make] of [
      [
        'two Setups',
        () => ({
          setups: [
            setup('s1', [act('a_act')], { title: TITLE }),
            setup('s2', [act('b_act')], { title: `${TITLE} two` }),
          ],
        }),
      ],
      [
        'one Setup with a condition',
        () => ({
          setups: [setup('s1', [act('a_act')], { title: TITLE, conditions: [fieldCondition('only_if')] })],
        }),
      ],
    ] as const) {
      const fx = await fixture('closed');
      const needing = (await publishStraight(fx, [act('a_act')])).id;
      const ordinary = (await publishStraight(fx, [act('o_act')])).id;
      await storeBelow(needing, make()); // active, with a definition the application would have refused
      const noticesBefore = notices.length;
      const logsBefore = logLines.length;
      const rec = uuidv7();
      const eventId = await emitNow(fx, INQ, rec, 1);
      await drain();

      const blocked = await runsOf(fx, needing, rec);
      expect(blocked, what).toHaveLength(1);
      expect(blocked[0], what).toMatchObject({ state: 'blocked', reason: 'blocked_needs_setups' });
      expect(actedFor(needing, rec), `${what}: no step ran`).toBe(0);
      const runId = blocked[0]?.id as string;
      expect(
        await count('select count(*) as n from platform.workflow_run_step where run_id = $1', [runId]),
        what,
      ).toBe(0);
      expect(
        await count('select count(*) as n from platform.work_item where ref_id = $1', [runId]),
        `${what}: nothing queued for it`,
      ).toBe(0);
      expect(
        await count('select count(*) as n from platform.workflow_action_log where workflow_id = $1', [
          needing,
        ]),
        what,
      ).toBe(0);
      // the other automation of the same event still acts, once
      expect(actedFor(ordinary, rec), what).toBe(1);
      // staff are told once, with a code and no text of the tenant
      const told = notices.slice(noticesBefore).filter((n) => n.workflowId === needing);
      expect(told, what).toHaveLength(1);
      expect(told[0]).toMatchObject({
        code: 'automation.run_blocked',
        runId,
        data: { reason: 'blocked_needs_setups' },
      });
      expect(
        logLines
          .slice(logsBefore)
          .filter((l) => l.includes('automation.run_blocked') && l.includes('blocked_needs_setups')),
        what,
      ).toHaveLength(1);

      // the same event delivered again: its work item once more, and once more with its "seen" mark gone
      for (const forgetSeen of [false, true]) {
        if (forgetSeen)
          await root.query(
            "delete from platform.processed_event where consumer = 'workflow' and event_id = $1",
            [eventId],
          );
        await root.query(
          'update platform.work_item set state = $3, finished_at = null, not_before = $2 where kind = $4 and ref_id = $1',
          [eventId, clock.now(), 'ready', WORKFLOW_EVENT_KIND],
        );
        await drain();
      }
      expect(await runsOf(fx, needing, rec), `${what}: still one run`).toHaveLength(1);
      expect(
        notices.slice(noticesBefore).filter((n) => n.workflowId === needing),
        `${what}: still one notice`,
      ).toHaveLength(1);
      expect(actedFor(needing, rec), what).toBe(0);
      expect(actedFor(ordinary, rec), `${what}: the other one did not act twice`).toBe(1);

      // no Setup title in what people or logs see
      const seen = JSON.stringify([
        notices.slice(noticesBefore),
        logLines.slice(logsBefore),
        (
          await root.query('select data, action from platform.audit_log where tenant_id = $1', [
            fx.tenant.tenantId,
          ])
        ).rows,
        (await root.query('select * from platform.workflow_run where tenant_id = $1', [fx.tenant.tenantId]))
          .rows,
      ]);
      expect(seen, what).not.toContain('Okapi');
    }
  });

  // a stored definition that cannot be read: a Setup with no title, holding a step that needs a right the person lacks (so a
  // reader that sees "no steps" would let it through), and an old form whose steps are not a list
  const unreadable = (what: string): Json =>
    what === 'a Setup with no title'
      ? {
          setups: [
            {
              id: 's1',
              mode: 'none',
              conditions: [],
              steps: [{ id: 'mk', type: 'action', action: 'create_task' }],
            },
          ],
        }
      : { steps: 'not a list' };
  const UNREADABLE = ['a Setup with no title', 'steps that are not a list'];

  it('a stored definition that cannot be read is refused on resume and on publish of a draft, for a person with the right and one without, and stays paused or draft', async () => {
    const fx = await fixture('unreadable');
    const answer = (p: Promise<unknown>) =>
      p.then(
        () => 'accepted',
        (e) => (e instanceof ProblemError ? e.code : `other:${String(e)}`),
      );
    for (const what of UNREADABLE) {
      for (const [who, actor] of [
        ['limited', fx.limited],
        ['full', fx.full],
      ] as const) {
        const label = `${what}, ${who}`;
        // resume
        const paused = await inTenantAs(fx.tenant, fx.full, async (tx, access) => {
          const deps = { clock, access, automation, actor: fx.full, correlationId: uuidv7() };
          const made = await publishWorkflow(tx, deps, {
            name: `m16s-${uuidv7()}`,
            triggerEvent: INQ,
            definition: asDefinition({ steps: [act('only')] }),
          });
          await pauseWorkflow(tx, deps, made.id);
          return made.id;
        });
        await storeBelow(paused, unreadable(what));
        const resumed = await answer(
          inTenantAs(fx.tenant, actor, (tx, access) =>
            resumeWorkflow(
              tx,
              { clock, access, automation, actor, correlationId: uuidv7(), registry },
              paused,
            ),
          ),
        );
        expect(resumed, `resume: ${label}`).toBe('bad_request');
        expect(
          (await root.query('select status from platform.workflow where id = $1', [paused])).rows[0]?.status,
          `resume: ${label}`,
        ).toBe('paused');
        // publish of a draft whose stored draft cannot be read
        const draft = await inTenantAs(fx.tenant, fx.full, (tx, access) =>
          createDraft(tx, { access, automation }, clock, {
            name: `m16s-${uuidv7()}`,
            triggerEvent: INQ,
            definition: asDefinition({ steps: [act('only')] }),
          }),
        );
        await root.query('update platform.workflow set draft_definition = $2::jsonb where id = $1', [
          draft.id,
          JSON.stringify(unreadable(what)),
        ]);
        const published = await answer(
          inTenantAs(fx.tenant, actor, (tx, access) =>
            publishDraft(tx, { clock, access, automation, actor, correlationId: uuidv7() }, draft.id),
          ),
        );
        expect(published, `publish: ${label}`).toBe('bad_request');
        const row = (
          await root.query('select status, version from platform.workflow where id = $1', [draft.id])
        ).rows[0];
        expect(row, `publish: ${label}`).toMatchObject({ status: 'draft', version: 0 });
      }
    }
  });

  it('an ACTIVE definition that cannot be read is blocked at the start with one staff notice, and nothing is done', async () => {
    for (const what of UNREADABLE) {
      const fx = await fixture('unreadable-active');
      const broken = (await publishStraight(fx, [act('a_act')])).id;
      const ordinary = (await publishStraight(fx, [act('o_act')])).id;
      await storeBelow(broken, unreadable(what));
      const noticesBefore = notices.length;
      const rec = uuidv7();
      const eventId = await emitNow(fx, INQ, rec, 1);
      await drain();
      const runs = await runsOf(fx, broken, rec);
      expect(runs, what).toHaveLength(1);
      expect(runs[0], what).toMatchObject({ state: 'blocked', reason: 'blocked_unreadable' });
      const runId = runs[0]?.id as string;
      expect(actedFor(broken, rec), `${what}: nothing was done`).toBe(0);
      expect(
        await count('select count(*) as n from platform.workflow_run_step where run_id = $1', [runId]),
        what,
      ).toBe(0);
      expect(
        await count('select count(*) as n from platform.work_item where ref_id = $1', [runId]),
        what,
      ).toBe(0);
      expect(
        await count('select count(*) as n from platform.workflow_action_log where workflow_id = $1', [
          broken,
        ]),
        what,
      ).toBe(0);
      expect(actedFor(ordinary, rec), `${what}: the other automation still acts`).toBe(1);
      expect(
        notices.slice(noticesBefore).filter((n) => n.workflowId === broken),
        `${what}: staff told once`,
      ).toHaveLength(1);
      // the same event again adds nothing
      await root.query("delete from platform.processed_event where consumer = 'workflow' and event_id = $1", [
        eventId,
      ]);
      await root.query(
        'update platform.work_item set state = $3, finished_at = null, not_before = $2 where kind = $4 and ref_id = $1',
        [eventId, clock.now(), 'ready', WORKFLOW_EVENT_KIND],
      );
      await drain();
      expect(await runsOf(fx, broken, rec), what).toHaveLength(1);
      expect(
        notices.slice(noticesBefore).filter((n) => n.workflowId === broken),
        `${what}: still one notice`,
      ).toHaveLength(1);
    }
  });

  it('the second guard: a waiting run whose definition now needs Setups takes no step when its timer fires, and the queue item is dead-lettered loudly', async () => {
    const fx = await fixture('timer');
    const steps = [{ id: 'w', type: 'wait', durationMs: HOUR }, act('go')];
    const control = (await publishStraight(fx, steps)).id; // proves the clock and the worker do what they should
    const waiting = (await publishStraight(fx, steps)).id;
    const rec = uuidv7();
    await emitNow(fx, INQ, rec, 1);
    await drain();
    const [run] = await runsOf(fx, waiting, rec);
    expect(run).toMatchObject({ state: 'waiting' });
    const linesBefore = await count(
      'select count(*) as n from platform.workflow_run_step where run_id = $1',
      [run?.id],
    );
    // now its pinned definition needs Setups (Setup 1 is its own steps, so "just take the first Setup" would act)
    await storeBelow(waiting, {
      setups: [setup('s1', steps, { title: TITLE }), setup('s2', [act('b_act')])],
    });
    clock.set(new Date(clock.now().getTime() + HOUR + MIN));
    await drain();
    expect(actedFor(control, rec), 'the control acts at its time').toBe(1);
    expect(actedFor(waiting, rec), 'no step of the run that needs Setups').toBe(0);
    expect((await runsOf(fx, waiting, rec))[0], 'the run took no step').toMatchObject({
      state: 'waiting',
      step_index: run?.step_index,
    });
    expect(
      await count('select count(*) as n from platform.workflow_run_step where run_id = $1', [run?.id]),
    ).toBe(linesBefore);
    const item = (
      await root.query(
        'select state, last_error_code from platform.work_item where kind = $1 and ref_id = $2',
        [WORKFLOW_TIMER_KIND, run?.id],
      )
    ).rows;
    expect(item.map((i) => `${i.state}:${i.last_error_code}`)).toEqual(['dead:definition_not_runnable']);
  });

  it('two events for one record at the same moment, on two connections: each waiting run is woken once; a run waiting for another event is not touched', async () => {
    const fx = await fixture('wake');
    const waitFor = (event: string) => [
      { id: 'w', type: 'wait_event', event, timeoutMs: 2 * HOUR, onTimeout: 'exit' },
      act('go'),
    ];
    const first = (await publishStraight(fx, waitFor(INQ_REPLY))).id;
    const second = (await publishStraight(fx, waitFor(INQ_REPLY))).id;
    const other = (await publishStraight(fx, waitFor(INQ_OTHER))).id;
    const eventLines = (runId: string) =>
      count(
        "select count(*) as n from platform.workflow_run_step where run_id = $1 and outcome_code = 'event_received'",
        [runId],
      );
    for (let round = 0; round < 8; round++) {
      const rec = uuidv7();
      await emitNow(fx, INQ, rec, 1);
      await drain();
      for (const w of [first, second, other])
        expect((await runsOf(fx, w, rec))[0]?.state, `round ${round}: waiting`).toBe('waiting');
      // both events are in the queue before either is looked at; two workers, each with its own connection, take one
      await emitNow(fx, INQ_REPLY, rec, 2);
      await emitNow(fx, INQ_REPLY, rec, 3);
      await Promise.all(
        ['m16s-w1', 'm16s-w2'].map((workerId) =>
          new WorkerPool(t.db, registry, clock, { pool: 'b', workerId, concurrency: 1 }).runOnce(),
        ),
      );
      await drain();
      for (const w of [first, second]) {
        const [run] = await runsOf(fx, w, rec);
        expect(run?.state, `round ${round}: woken run completes`).toBe('completed');
        expect(actedFor(w, rec), `round ${round}: it acted once`).toBe(1);
        expect(await eventLines(run?.id as string), `round ${round}: woken once`).toBe(1);
      }
      const [untouched] = await runsOf(fx, other, rec);
      expect(untouched, `round ${round}: the run waiting for another event`).toMatchObject({
        state: 'waiting',
        step_index: 0,
      });
      expect(actedFor(other, rec)).toBe(0);
      expect(await eventLines(untouched?.id as string)).toBe(0);
    }

    // and the lock itself, made certain rather than left to luck: while another connection holds a waiting run, the handler of
    // an event for that record waits for it. The holder then moves the run on to its NEXT wait (a different event) and leaves it
    // `waiting` with its anchor set, with the line that says the wait was reached before this event, so that neither the
    // handler's first look, nor the SQL filter under the lock, nor the "reached before the event" rule can stop a second
    // wake-up: only the code's own look at the step the run now stands on can.
    const chain = (
      await publishStraight(fx, [
        { id: 'w', type: 'wait_event', event: INQ_REPLY, timeoutMs: 2 * HOUR, onTimeout: 'exit' },
        { id: 'w2', type: 'wait_event', event: INQ_OTHER, timeoutMs: 2 * HOUR, onTimeout: 'exit' },
        act('go'),
      ])
    ).id;
    const rec = uuidv7();
    await emitNow(fx, INQ, rec, 1);
    await drain();
    const [held] = await runsOf(fx, chain, rec);
    const [free] = await runsOf(fx, second, rec);
    expect(held, 'the held run waits on its first step').toMatchObject({ state: 'waiting', step_index: 0 });
    const reachedBefore = uuidv7(); // an id older than the event below: the second wait "was reached before" it
    await new Promise((resolve) => setTimeout(resolve, 20));
    const eventId = await emitNow(fx, INQ_REPLY, rec, 2);
    // a second connection (a plain session on the same database) holds the run, as the first handler would
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query('select id from platform.workflow_run where id = $1 for update', [held?.id]);
    let handler: Promise<void> | undefined;
    try {
      handler = drain('m16s-lock');
      const stateOfItem = async () =>
        (
          await root.query('select state from platform.work_item where kind = $1 and ref_id = $2', [
            WORKFLOW_EVENT_KIND,
            eventId,
          ])
        ).rows.map((i) => i.state);
      // real time: the handler takes the item, then really waits for the run (it is neither done nor given up)
      for (let i = 0; i < 50 && (await stateOfItem()).join() === 'ready'; i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await stateOfItem(), 'the handler waits for the held run').toEqual(['claimed']);
      // what the first connection's handler leaves behind: the run on its next wait, still waiting, its anchor still set
      await holder.query(
        `insert into platform.workflow_run_step (tenant_id, id, run_id, step_id, outcome_code, created_at)
         values ($1, $2, $3, 'w2', 'wait_started', $4)`,
        [fx.tenant.tenantId, reachedBefore, held?.id, clock.now()],
      );
      await holder.query('update platform.workflow_run set step_index = 1 where id = $1', [held?.id]);
      await holder.query('commit');
    } finally {
      await holder.query('rollback'); // a failed test must not leave the run locked
    }
    await handler;
    const after = (
      await root.query('select state, step_index, anchor_value from platform.workflow_run where id = $1', [
        held?.id,
      ])
    ).rows[0];
    expect(after.state, 'it is still waiting').toBe('waiting');
    expect(after.anchor_value, 'with its anchor set').not.toBeNull();
    expect(after.step_index, 'the run that was moved on is not woken again').toBe(1);
    expect(await eventLines(held?.id as string)).toBe(0);
    expect(await eventLines(free?.id as string), 'the other run is woken once').toBe(1);
  });
});
