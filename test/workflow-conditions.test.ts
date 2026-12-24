// M6-04: conditions (PADR-051 `05d` 90, 135). Criteria, each with its tests below:
//   1. a condition on a field the publisher cannot read, or on an unknown field, is refused at publish; the same person
//      after the right is granted is accepted (both for publish and for resume)
//   2. a run whose condition cannot be evaluated is stopped, fail closed, audited and logged, and sends nothing
//   3. business hours use the Location's time zone and holidays on a controllable clock across a daylight-saving change
// A run that cannot be judged is in the state `blocked` with a `blocked_*` reason (migration 000042). The
// "notify the workflow owner" half waits for M6-10 (`notify_staff`); the audit row and the log line are what exist.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  conditionShapeError,
  evaluateCondition,
  operandError,
  parseFieldRef,
  referencedFields,
} from '../src/platform/automation/conditions.ts';
import {
  type ActionExecutor,
  createWorkflowEngine,
  type EngineNotice,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import {
  createDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { exitRunsOfRecord } from '../src/platform/automation/records.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  applyFieldValues,
  archiveFieldDefinition,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
  type FieldDefinition,
} from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { isOpenAt } from '../src/platform/locale/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Actor = { kind: 'membership'; id: string };
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const automation = new AutomationRegistry();
const logLines: string[] = [];
const log = createLogger({
  clock,
  destination: {
    write: (l: string) => {
      logLines.push(l);
      return true;
    },
  } as never,
}).with({ tenantId: 'platform', correlationId: 'm6c-engine' });

/** The engine's notice port, as the composition roots wire it to the admin-alert Task (M6-07). */
const notices: EngineNotice[] = [];
const notify = async (_tx: TenantTx, n: EngineNotice) => {
  notices.push(n);
};

automation.registerTrigger({
  name: 'm6c.inquiry_event',
  module: 'tests',
  eventType: 'm6c.inquiry_event',
  entityType: 'inquiry',
  guards: ['record_state'],
  expiry: { dropAfterMs: 24 * 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  onLateEvent: 'start',
});
automation.registerAction({
  name: 'm6c_assign',
  module: 'tests',
  kind: 'assign',
  guards: ['record_state'],
  expiry: { dropAfterMs: 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'tests',
  pool: 'b',
  permissions: [],
  noPermissionReason: 'a test action with no real permission behind it',
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
});
const acted: string[] = []; // the entity ids the action ran for
const executor: ActionExecutor = async (_tx, req) => {
  acted.push(req.run.entityId);
};

let t: TestDb;
let A: Tenant;
let B: Tenant;
let seq = 0;
let owner: Awaited<ReturnType<TestDb['raw']>>;

const inTenant = <R>(
  tenant: Tenant,
  actor: Actor,
  fn: (tx: TenantTx, access: ReturnType<typeof createAccess>) => R | Promise<R>,
) => t.db.withTenant(tenant.tenantId, async (tx) => fn(tx, createAccess({ tx, catalogue, actor, clock })));

async function member(tenant: Tenant, permissions: string[]): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m6c-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, actor, permissions);
  return actor;
}
const refused = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => {
      if (!(e instanceof ProblemError)) return 'other';
      return e.extra?.errors?.[0]?.code ?? e.code;
    },
  );

const newField = (
  tenant: Tenant,
  input: Partial<Parameters<typeof createFieldDefinition>[4]> & { key: string },
): Promise<FieldDefinition> =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(
      tx,
      clock,
      catalogue,
      { actorType: 'system', actorId: null, correlationId: uuidv7() },
      {
        entityType: 'inquiry',
        label: input.key,
        type: 'number',
        permission: null,
        filterable: true,
        ...input,
      },
    ),
  );
/** Writes one field value of one record through the real fields module (so the typed index row is the real one). */
async function setValue(tenant: Tenant, def: FieldDefinition, recordId: string, value: unknown) {
  const writer = await member(tenant, ['sensitive_data.view']);
  await inTenant(tenant, writer, async (tx, access) =>
    applyFieldValues(tx, clock, {
      entityType: def.entityType,
      recordId,
      current: {},
      changes: { [def.id]: value },
      grants: await access.grants(),
      catalogue: await catalogueFor(tx, catalogue, def.entityType),
    }),
  );
}
const ref = (def: FieldDefinition) => catalogueId(def);
const def = (...steps: WorkflowDefinition['steps']): WorkflowDefinition => ({ steps });
const ACT = { id: 'act', type: 'action', action: 'assign' } as const;

const draftOf = (tenant: Tenant, maker: Actor, definition: WorkflowDefinition) =>
  inTenant(tenant, maker, (tx, access) =>
    createDraft(tx, { access, automation }, clock, {
      name: `m6c-${uuidv7()}`,
      triggerEvent: 'm6c.inquiry_event',
      definition,
    }),
  );
const publishAs = (tenant: Tenant, publisher: Actor, id: string) =>
  inTenant(tenant, publisher, (tx, access) =>
    publishDraft(tx, { clock, access, automation, actor: publisher, correlationId: uuidv7() }, id),
  );

async function drain() {
  for (let i = 0; i < 40; i++) {
    const got = await new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'm6c',
      concurrency: 4,
    }).runOnce();
    if (got.length === 0) return;
  }
  throw new Error('queue did not drain');
}
async function startRun(tenant: Tenant, entityId: string) {
  await t.db.withTenant(tenant.tenantId, (tx) =>
    bus.emit(tx, {
      type: 'm6c.inquiry_event',
      origin: 'user',
      entityType: 'inquiry',
      entityId,
      entityVersion: 1,
      correlationId: uuidv7(),
    }),
  );
  await drain();
}
const runOf = async (tenant: Tenant, entityId: string) =>
  (
    await t.db.withTenant(tenant.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['state', 'reason'])
        .where('entity_id', '=', entityId)
        .execute(),
    )
  )[0];

beforeAll(async () => {
  t = await createTestDb();
  createWorkflowEngine({ clock, registry, bus, automation, executor, log, notify });
  bus.subscribe({ consumer: 'm6c', eventTypes: ['m6c.inquiry_event'], kind: 'workflow.event' });
  A = await makeTenant(t.db, 'M6-04 Tenant A');
  B = await makeTenant(t.db, 'M6-04 Tenant B');
  owner = await t.raw('postgres');
}, 60_000);
afterAll(async () => t?.dispose());

describe('the condition model (no database)', () => {
  const f = 'inquiry.cf_0123456789abcdef0123456789abcdef';
  it('parses a field reference into its entity type and the definition uuid, and refuses anything else', () => {
    expect(parseFieldRef(f)).toEqual({
      entityType: 'inquiry',
      definitionId: '01234567-89ab-cdef-0123-456789abcdef',
    });
    for (const bad of [
      '',
      'inquiry',
      'inquiry.score',
      'inquiry.cf_xyz',
      'Inquiry.cf_0123456789abcdef0123456789abcdef',
    ])
      expect(parseFieldRef(bad), bad).toBeNull();
  });

  it.each([
    [
      'a plain field condition',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: 5 },
      null,
    ],
    ['presence needs no value', { id: 'c', type: 'condition', kind: 'field', field: f, op: 'is_set' }, null],
    [
      'presence takes no value',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'is_set', value: 1 },
      'value_unexpected',
    ],
    [
      'a comparison needs a value',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'eq' },
      'value_missing',
    ],
    [
      'an unknown operator',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'matches', value: 'x' }, // M16-08b: `contains` is an operator now
      'unknown_operator',
    ],
    [
      'a bad field reference',
      { id: 'c', type: 'condition', kind: 'field', field: 'score', op: 'eq', value: 1 },
      'invalid_field',
    ],
    ['an unknown kind', { id: 'c', type: 'condition', kind: 'formula' }, 'unknown_kind'],
    [
      'an extra key (no script, no formula)',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'eq', value: 1, expr: '1+1' },
      'unknown_key',
    ],
    ['business hours open', { id: 'c', type: 'condition', kind: 'business_hours', when: 'open' }, null],
    [
      'business hours, a bad when',
      { id: 'c', type: 'condition', kind: 'business_hours', when: 'often' },
      'invalid',
    ],
    [
      'a non-finite number',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: Number.NaN },
      'value_invalid',
    ],
    [
      'an over-long text value',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'eq', value: 'x'.repeat(201) }, // M16-08b: 200 characters
      'value_too_long',
    ],
    [
      'a name as an operand',
      // M16-08b: a text field takes typed text, so the SHAPE no longer decides; the field's type does, at publish (below)
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'eq', value: 'Jane Doe 2020' },
      null,
    ],
    [
      'a name with a date in it',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: 'Ravi Kumar 12 May 2020' },
      'value_invalid',
    ],
    [
      'an impossible day',
      // M16-08b: plain typed text at the shape; a DATE field refuses it at publish ("a date field refuses ..." below)
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'eq', value: '2026-13-45' },
      null,
    ],
    [
      'an instant with no zone',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: '2026-06-01T10:00' },
      'value_invalid',
    ],
    [
      'a real date',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: '2026-06-01' },
      null,
    ],
    [
      'a real instant with an offset',
      { id: 'c', type: 'condition', kind: 'field', field: f, op: 'gte', value: '2026-06-01T10:00:00+04:00' },
      null,
    ],
    [
      'an option id',
      {
        id: 'c',
        type: 'condition',
        kind: 'field',
        field: f,
        op: 'eq',
        value: '01a22684-9888-7c98-8f85-1ef52ae79664',
      },
      null,
    ],
  ])('shape: %s', (_n, step, code) => {
    expect(conditionShapeError(step as Record<string, unknown>)).toBe(code);
  });

  // M16-08b changed this test on purpose: it said "free text is only tested for presence", the rule the task replaces. Ordinary text
  // now takes typed values; sensitive and health fields, and references, keep exactly the presence tests of today.
  it('offers each field type only the operators that mean something for it; ordinary text takes typed values, sensitive and health text only "is there one"', async () => {
    const { operatorsFor } = await import('../src/platform/automation/conditions.ts');
    expect([...operatorsFor('text', 'normal', false)].sort()).toEqual(
      ['contains', 'eq', 'in', 'is_empty', 'is_set', 'neq', 'not_contains', 'not_in'].sort(),
    );
    for (const cls of ['sensitive', 'health'] as const)
      expect([...operatorsFor('text', cls, false)].sort()).toEqual(['is_empty', 'is_set']);
    expect([...operatorsFor('reference', 'normal', false)].sort()).toEqual(['is_empty', 'is_set']);
    expect(operatorsFor('boolean', 'normal', false)).not.toContain('gte');
    expect(operatorsFor('choice', 'normal', false)).not.toContain('lte');
    expect(operatorsFor('number', 'normal', false)).toContain('gte');
    expect(operatorsFor('datetime', 'normal', false)).not.toContain('eq');
  });

  it('checks the operand against the field type (a choice must be one of its live options)', () => {
    const hot = '01a22684-9888-7c98-8f85-1ef52ae79664';
    const old = '01a22684-9888-7c98-8f85-1ef52ae79665';
    const opts = [
      { id: hot, retired: false },
      { id: old, retired: true },
    ];
    expect(operandError('number', 5, [])).toBeNull();
    expect(operandError('number', '5', [])).toBe('value_invalid');
    expect(operandError('boolean', true, [])).toBeNull();
    expect(operandError('date', '2026-06-01', [])).toBeNull();
    expect(operandError('date', '1 June', [])).toBe('value_invalid');
    expect(operandError('date', '2026-13-45', [])).toBe('value_invalid'); // not a real day
    expect(operandError('datetime', '2026-06-01T10:00:00Z', [])).toBeNull();
    expect(operandError('datetime', '2026-06-01T10:00', [])).toBe('value_invalid'); // no zone: the server's own would be used
    expect(operandError('datetime', 'Jane Doe 2020', [])).toBe('value_invalid'); // Date() parses this loosely
    expect(operandError('choice', hot, opts)).toBeNull();
    expect(operandError('choice', old, opts)).toBe('value_invalid'); // retired
    expect(operandError('choice', 'nope', opts)).toBe('value_invalid');
    expect(operandError('text', 'anything', [])).toBeNull(); // M16-08b: text takes a typed operand (was: "text takes no operand")
    expect(operandError('date', 'Jane Doe 2020', [])).toBe('value_invalid'); // the field's type still decides for a date
  });

  it('lists the fields a definition names, once each', () => {
    expect(
      referencedFields({
        steps: [
          { type: 'condition', kind: 'field', field: f },
          { type: 'condition', kind: 'field', field: f },
          { type: 'condition', kind: 'business_hours' },
          { type: 'action' },
        ] as never,
      }),
    ).toEqual([f]);
  });
});

describe('business hours follow the Location, its time zone and its holidays, across a daylight-saving change', () => {
  const week = [1, 2, 3, 4, 5].map((day) => ({ day, open: '09:00', close: '17:00' }));
  const iso = (s: string) => new Date(s);

  it('northern pack (America/New_York, spring forward on 2026-03-08): 09:00 local is open on both sides of the change', () => {
    const z = 'America/New_York';
    expect(isOpenAt(iso('2026-03-06T14:00:00Z'), week, [], z)).toBe(true); // Fri 09:00 EST
    expect(isOpenAt(iso('2026-03-06T13:59:00Z'), week, [], z)).toBe(false); // 08:59 EST
    expect(isOpenAt(iso('2026-03-09T13:00:00Z'), week, [], z)).toBe(true); // Mon 09:00 EDT, an hour earlier in UTC
    expect(isOpenAt(iso('2026-03-09T12:59:00Z'), week, [], z)).toBe(false); // 08:59 EDT
    expect(isOpenAt(iso('2026-03-09T20:59:00Z'), week, [], z)).toBe(true); // 16:59 EDT
    expect(isOpenAt(iso('2026-03-09T21:00:00Z'), week, [], z)).toBe(false); // 17:00 EDT: the closing minute is closed
  });

  it('northern pack, fall back on 2026-11-01: the same wall clock again maps to the other UTC hour', () => {
    const z = 'America/New_York';
    expect(isOpenAt(iso('2026-10-30T13:00:00Z'), week, [], z)).toBe(true); // Fri 09:00 EDT
    expect(isOpenAt(iso('2026-11-02T14:00:00Z'), week, [], z)).toBe(true); // Mon 09:00 EST
    expect(isOpenAt(iso('2026-11-02T13:00:00Z'), week, [], z)).toBe(false); // 08:00 EST
  });

  it('southern pack (Australia/Sydney, daylight saving ends 2026-04-05): the same holds the other way round', () => {
    const z = 'Australia/Sydney';
    expect(isOpenAt(iso('2026-04-02T22:00:00Z'), week, [], z)).toBe(true); // Fri 09:00 AEDT (+11)
    expect(isOpenAt(iso('2026-04-05T23:00:00Z'), week, [], z)).toBe(true); // Mon 09:00 AEST (+10)
    expect(isOpenAt(iso('2026-04-05T22:00:00Z'), week, [], z)).toBe(false); // 08:00 AEST
  });

  it('a holiday closes the whole day, a weekend is closed, and a yearly holiday repeats', () => {
    const z = 'America/New_York';
    const monday = iso('2026-03-09T15:00:00Z');
    expect(isOpenAt(monday, week, [], z)).toBe(true);
    expect(isOpenAt(monday, week, [{ date: '2026-03-09', name: 'closed' }], z)).toBe(false);
    expect(isOpenAt(monday, week, [{ date: '03-09', name: 'yearly' }], z)).toBe(false);
    expect(isOpenAt(iso('2026-03-07T15:00:00Z'), week, [], z)).toBe(false); // Saturday
  });

  it("the run-time condition reads the Location's own hours, zone and holidays from the database, on the controllable clock", async () => {
    const locationId = A.locationIds[0] as string;
    await owner.query(`update platform.location set time_zone = 'America/New_York' where id = $1`, [
      locationId,
    ]);
    await owner.query(
      `update platform.location_locale set settings = jsonb_set(jsonb_set(settings, '{businessHours}', $2::jsonb), '{holidays}', $3::jsonb) where location_id = $1`,
      [locationId, JSON.stringify(week), JSON.stringify([{ date: '2026-03-10', name: 'closed that day' }])],
    );
    const at = (iso: string) => new TestClock(iso);
    const check = (c: TestClock, when: 'open' | 'closed') =>
      t.db.withTenant(A.tenantId, (tx) =>
        evaluateCondition(
          tx,
          { id: 'c', type: 'condition', kind: 'business_hours', when },
          { entityType: 'booking', entityId: uuidv7() },
          { clock: c, locationId: async () => locationId },
        ),
      );
    expect(await check(at('2026-03-09T13:00:00Z'), 'open')).toBe('true'); // Mon 09:00 EDT
    expect(await check(at('2026-03-09T12:00:00Z'), 'open')).toBe('false');
    expect(await check(at('2026-03-09T12:00:00Z'), 'closed')).toBe('true');
    expect(await check(at('2026-03-10T15:00:00Z'), 'open')).toBe('false'); // the holiday
    // a Location with no locale of its own (or another tenant's) cannot be evaluated: blocked, never "closed"
    const unknown = await t.db.withTenant(A.tenantId, (tx) =>
      evaluateCondition(
        tx,
        { id: 'c', type: 'condition', kind: 'business_hours', when: 'open' },
        { entityType: 'booking', entityId: uuidv7() },
        { clock, locationId: async () => B.locationIds[0] as string },
      ),
    );
    expect(unknown).toEqual({ blocked: 'blocked_no_location' });
  });
});

describe('M6-04 criterion 1: refused at publish when the publisher cannot read the field, or it is unknown', () => {
  it('a normal indexed field is accepted; an unknown one is refused', async () => {
    const score = await newField(A, { key: 'score_a' });
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    const ok = await draftOf(
      A,
      maker,
      def({ id: 'c', type: 'condition', kind: 'field', field: ref(score), op: 'gte', value: 5 }, ACT),
    );
    expect(await refused(publishAs(A, publisher, ok.id))).toBe('accepted');
    const ghost = `inquiry.cf_${uuidv7().replaceAll('-', '')}`;
    const bad = await draftOf(
      A,
      maker,
      def({ id: 'c', type: 'condition', kind: 'field', field: ghost, op: 'gte', value: 5 }, ACT),
    );
    expect(await refused(publishAs(A, publisher, bad.id))).toBe('unknown_field');
  });

  it('a field the publisher may not read is refused with the SAME answer as an unknown one; after the right is granted it is accepted', async () => {
    const secret = await newField(A, {
      key: 'secret_a',
      type: 'text',
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    const { id } = await draftOf(
      A,
      maker,
      def({ id: 'c', type: 'condition', kind: 'field', field: ref(secret), op: 'is_set' }, ACT),
    );
    const hidden = await refused(publishAs(A, publisher, id));
    expect(hidden).toBe('unknown_field'); // not "forbidden", not "no permission": it does not confirm the field is there
    await grantPermissions(t.db, A.tenantId, publisher, ['sensitive_data.view']);
    expect(await refused(publishAs(A, publisher, id))).toBe('accepted');
  });

  it("another tenant's field definition, and an archived one, are unknown here", async () => {
    const theirs = await newField(B, { key: 'theirs_b' });
    const mine = await newField(A, { key: 'mine_archived' });
    await t.db.withTenant(A.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        mine.id,
      ),
    );
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    for (const field of [catalogueId({ entityType: 'inquiry', id: theirs.id }), ref(mine)]) {
      const { id } = await draftOf(
        A,
        maker,
        def({ id: 'c', type: 'condition', kind: 'field', field, op: 'is_set' }, ACT),
      );
      expect(await refused(publishAs(A, publisher, id))).toBe('unknown_field');
    }
  });

  it('a field of another record type, an unindexed field, a bad operator and a bad operand are each refused with their own code', async () => {
    const contactField = await newField(A, { key: 'on_contact', entityType: 'contact' });
    const unindexed = await newField(A, { key: 'no_index', filterable: false });
    const text = await newField(A, { key: 'free_text', type: 'text' });
    const choice = await newField(A, {
      key: 'temperature',
      type: 'choice',
      options: [{ label: 'Hot' }, { label: 'Cold' }],
    });
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    const cases: [string, Record<string, unknown>][] = [
      ['wrong_entity', { field: ref(contactField), op: 'is_set' }],
      ['not_indexed', { field: ref(unindexed), op: 'is_set' }],
      ['operator_not_allowed', { field: ref(text), op: 'gte', value: '2026-06-01' }], // M16-08b: text takes eq/contains/in, never an order
      ['value_invalid', { field: ref(choice), op: 'eq', value: uuidv7() }],
    ];
    for (const [code, c] of cases) {
      const { id } = await draftOf(
        A,
        maker,
        def({ id: 'c', type: 'condition', kind: 'field', ...c } as never, ACT),
      );
      expect(await refused(publishAs(A, publisher, id)), code).toBe(code);
    }
    const hot = choice.options[0]?.id as string;
    const ok = await draftOf(
      A,
      maker,
      def({ id: 'c', type: 'condition', kind: 'field', field: ref(choice), op: 'eq', value: hot }, ACT),
    );
    expect(await refused(publishAs(A, publisher, ok.id))).toBe('accepted');
  });

  it('business hours need a booking trigger (only a booking has a Location here)', async () => {
    const maker = await member(A, ['workflows.manage']);
    const publisher = await member(A, ['workflows.publish']);
    const { id } = await draftOf(
      A,
      maker,
      def({ id: 'c', type: 'condition', kind: 'business_hours', when: 'open' }, ACT),
    );
    expect(await refused(publishAs(A, publisher, id))).toBe('not_available');
  });

  it('resume checks the fields again: a person who lost the right to read the field cannot restart the workflow', async () => {
    const secret = await newField(A, {
      key: 'secret_resume',
      type: 'text',
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const owner1 = await member(A, ['workflows.manage', 'workflows.publish', 'sensitive_data.view']);
    const { id } = await draftOf(
      A,
      owner1,
      def({ id: 'c', type: 'condition', kind: 'field', field: ref(secret), op: 'is_set' }, ACT),
    );
    await publishAs(A, owner1, id);
    await inTenant(A, owner1, (tx, access) =>
      pauseWorkflow(tx, { access, actor: owner1, correlationId: uuidv7() }, id),
    );
    const resumer = await member(A, ['workflows.publish']); // may publish, cannot read the sensitive field
    const resume = () =>
      inTenant(A, resumer, (tx, access) =>
        resumeWorkflow(
          tx,
          { access, actor: resumer, correlationId: uuidv7(), automation, clock, registry },
          id,
        ),
      );
    expect(await refused(resume())).toBe('unknown_field');
    await grantPermissions(t.db, A.tenantId, resumer, ['sensitive_data.view']);
    expect(await refused(resume())).toBe('accepted');
  });
});

describe('M6-04 criterion 2: a condition that is true lets the run act, false ends it, and one that cannot be read stops it, fail closed', () => {
  // a fresh tenant per test: every active workflow on the one trigger starts a run for every event, so tests that
  // shared a tenant would see each other's runs and actions
  let T: Tenant;
  beforeEach(async () => {
    T = await makeTenant(t.db, `M6-04 run ${++seq}`);
  });

  async function publishedOn(field: FieldDefinition, op: string, value?: unknown) {
    const maker = await member(T, ['workflows.manage']);
    const publisher = await member(T, ['workflows.publish']);
    const { id } = await draftOf(
      T,
      maker,
      def(
        {
          id: 'c',
          type: 'condition',
          kind: 'field',
          field: ref(field),
          op,
          ...(value === undefined ? {} : { value }),
        } as never,
        ACT,
      ),
    );
    await publishAs(T, publisher, id);
    return id;
  }

  it('true: the action runs; false: no action and the run ends `condition_false`; a missing value is empty, not an error', async () => {
    const score = await newField(T, { key: 'score_run' });
    await publishedOn(score, 'gte', 5);
    const high = uuidv7();
    const low = uuidv7();
    const unset = uuidv7();
    await setValue(T, score, high, 7);
    await setValue(T, score, low, 3);
    for (const id of [high, low, unset]) await startRun(T, id);
    expect(acted).toContain(high);
    expect(acted).not.toContain(low);
    expect(acted).not.toContain(unset);
    expect(await runOf(T, high)).toEqual({ state: 'completed', reason: null });
    expect(await runOf(T, low)).toEqual({ state: 'exited', reason: 'condition_false' });
    expect(await runOf(T, unset)).toEqual({ state: 'exited', reason: 'condition_false' }); // empty is below 5, not blocked
  });

  it('is_empty is true for a record that never had a value, and is_set for one that has', async () => {
    const note = await newField(T, { key: 'note_run', type: 'text' });
    await publishedOn(note, 'is_empty');
    const never = uuidv7();
    const has = uuidv7();
    await setValue(T, note, has, 'a note');
    await startRun(T, never);
    await startRun(T, has);
    expect(acted).toContain(never);
    expect(acted).not.toContain(has);
  });

  it('a blocked run reaches a PERSON: one notice a day per workflow, the reason code alone', async () => {
    const gone = await newField(T, { key: 'gone_notice' });
    const workflowId = await publishedOn(gone, 'gte', 1);
    const rec = uuidv7();
    await setValue(T, gone, rec, 9);
    await t.db.withTenant(T.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        gone.id,
      ),
    );
    notices.length = 0;
    await startRun(T, rec);
    expect(await runOf(T, rec)).toEqual({ state: 'blocked', reason: 'blocked_unknown_field' });
    const blockedNotices = notices.filter((n) => n.code === 'automation.run_blocked');
    expect(blockedNotices).toHaveLength(1);
    // codes and ids only: a step id is a value a tenant typed, so it stays out of the notice (PADR-053)
    expect(blockedNotices[0]?.data).toEqual({ reason: 'blocked_unknown_field' });
    // a blocked condition is a setup problem, so the key is the workflow, the reason and the day: a second run
    // that blocks the same way the same day is the same notice, and the front desk gets one Task, not hundreds
    expect(blockedNotices[0]?.key).toBe(
      `wf_run_blocked:${workflowId}:blocked_unknown_field:${clock.now().toISOString().slice(0, 10)}`,
    );
    // another record, blocking the same way (the field is gone, so it needs no value of its own)
    const second = uuidv7();
    await startRun(T, second);
    expect(await runOf(T, second)).toEqual({ state: 'blocked', reason: 'blocked_unknown_field' });
    const both = notices.filter((n) => n.code === 'automation.run_blocked');
    expect(both).toHaveLength(2); // the engine raises it for each run...
    expect(new Set(both.map((n) => n.key)).size).toBe(1); // ...under ONE key, so one Task is made
  });

  it('a field archived after publish BLOCKS the run: nothing is sent, the reason is a code, it is audited and logged', async () => {
    const gone = await newField(T, { key: 'gone_run' });
    const workflowId = await publishedOn(gone, 'gte', 1);
    const rec = uuidv7();
    await setValue(T, gone, rec, 9);
    await t.db.withTenant(T.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        gone.id,
      ),
    );
    await startRun(T, rec);
    expect(acted).not.toContain(rec);
    expect(await runOf(T, rec)).toEqual({ state: 'blocked', reason: 'blocked_unknown_field' });
    const audits = await t.db.withTenant(
      T.tenantId,
      async (tx) =>
        (
          await sql<{ actor_type: string; entity_id: string; data: Record<string, unknown> }>`
          select actor_type, entity_id, data from platform.audit_log where action = 'workflow.run_blocked'`.execute(
            tx.db,
          )
        ).rows,
    );
    const mine = audits.filter((a) => a.data.step === 'c' && a.data.reason === 'blocked_unknown_field');
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(mine[0]?.data ?? {}).sort()).toEqual(['reason', 'step']); // codes only
    expect(mine[0]?.actor_type).toBe('automation');
    expect(logLines.some((l) => l.includes('automation.run_blocked') && l.includes(workflowId))).toBe(true);
  });

  it('cannot be evaluated: the wrong record type, an operator the type does not offer, and a definition of another tenant', async () => {
    const text = await newField(T, { key: 'text_eval', type: 'text' });
    const num = await newField(T, { key: 'num_eval' });
    const theirs = await newField(B, { key: 'theirs_eval' });
    const run = (field: string, op: string, entityType = 'inquiry') =>
      t.db.withTenant(T.tenantId, (tx) =>
        evaluateCondition(
          tx,
          { id: 'c', type: 'condition', kind: 'field', field, op, value: 1 } as never,
          { entityType, entityId: uuidv7() },
          { clock, locationId: async () => null },
        ),
      );
    expect(await run(ref(num), 'gte', 'contact')).toEqual({ blocked: 'blocked_wrong_entity' });
    expect(await run(ref(text), 'gte')).toEqual({ blocked: 'blocked_unknown_operator' });
    expect(await run(catalogueId({ entityType: 'inquiry', id: theirs.id }), 'gte')).toEqual({
      blocked: 'blocked_unknown_field',
    });
    expect(await run(`inquiry.cf_${'0'.repeat(32)}`, 'gte')).toEqual({ blocked: 'blocked_unknown_field' });
  });

  it("tenant T's run never sees tenant B's value for a record", async () => {
    const mineF = await newField(T, { key: 'iso_a' });
    const theirsF = await newField(B, { key: 'iso_b' });
    const rec = uuidv7();
    await setValue(B, theirsF, rec, 99); // B's value on a record id T also uses
    const verdict = await t.db.withTenant(T.tenantId, (tx) =>
      evaluateCondition(
        tx,
        { id: 'c', type: 'condition', kind: 'field', field: ref(mineF), op: 'is_set' },
        { entityType: 'inquiry', entityId: rec },
        { clock, locationId: async () => null },
      ),
    );
    expect(verdict).toBe('false'); // T's field, T's tenant: no value for this record, B's row is invisible
  });
});

describe('M6-04: every field type compares correctly at run time, and a missing value is empty', () => {
  let T: Tenant;
  beforeEach(async () => {
    T = await makeTenant(t.db, `M6-04 compare ${++seq}`);
  });
  const verdict = (
    field: FieldDefinition,
    op: string,
    value: unknown,
    recordId: string,
    entityType = 'inquiry',
  ) =>
    t.db.withTenant(T.tenantId, (tx) =>
      evaluateCondition(
        tx,
        { id: 'c', type: 'condition', kind: 'field', field: ref(field), op, value } as never,
        { entityType, entityId: recordId },
        { clock, locationId: async () => null },
      ),
    );

  it.each([
    [
      'boolean',
      true,
      [
        ['eq', true, 'true'],
        ['eq', false, 'false'],
      ],
    ],
    [
      'date',
      '2026-06-10',
      [
        ['eq', '2026-06-10', 'true'],
        ['gte', '2026-06-01', 'true'],
        ['lte', '2026-06-01', 'false'],
        ['lte', '2026-06-10', 'true'],
      ],
    ],
    [
      'datetime',
      '2026-06-10T10:00:00Z',
      [
        ['gte', '2026-06-10T09:00:00Z', 'true'],
        ['lte', '2026-06-10T09:00:00Z', 'false'],
        ['gte', '2026-06-10T14:00:00+04:00', 'true'], // the same instant written in another zone
        ['lte', '2026-06-10T14:00:00+04:00', 'true'],
      ],
    ],
    [
      'number',
      7,
      [
        ['eq', 7, 'true'],
        ['neq', 7, 'false'],
        ['gte', 8, 'false'],
        ['lte', 8, 'true'],
      ],
    ],
  ] as const)('%s', async (type, stored, cases) => {
    const field = await newField(T, { key: `cmp_${type}`, type });
    const rec = uuidv7();
    await setValue(T, field, rec, stored);
    for (const [op, operand, want] of cases)
      expect(await verdict(field, op, operand, rec), `${type} ${op} ${operand}`).toBe(want);
  });

  it('a choice compares by option id', async () => {
    const field = await newField(T, {
      key: 'cmp_choice',
      type: 'choice',
      options: [{ label: 'Hot' }, { label: 'Cold' }],
    });
    const [hot, cold] = field.options.map((o) => o.id) as [string, string];
    const rec = uuidv7();
    await setValue(T, field, rec, hot);
    expect(await verdict(field, 'eq', hot, rec)).toBe('true');
    expect(await verdict(field, 'neq', hot, rec)).toBe('false');
    expect(await verdict(field, 'eq', cold, rec)).toBe('false');
    expect(await verdict(field, 'neq', cold, rec)).toBe('true');
  });

  it('a record with no value is empty: it equals nothing, is not-equal to everything, is below and above nothing', async () => {
    const field = await newField(T, { key: 'cmp_missing' });
    const rec = uuidv7();
    expect(await verdict(field, 'is_empty', undefined, rec)).toBe('true');
    expect(await verdict(field, 'is_set', undefined, rec)).toBe('false');
    expect(await verdict(field, 'eq', 5, rec)).toBe('false');
    expect(await verdict(field, 'neq', 5, rec)).toBe('true');
    expect(await verdict(field, 'gte', 5, rec)).toBe('false');
    expect(await verdict(field, 'lte', 5, rec)).toBe('false');
  });

  it('an ERASED record blocks the condition instead of reading its cleared index as "empty"', async () => {
    const field = await newField(T, { key: 'cmp_erased' });
    const rec = uuidv7();
    await setValue(T, field, rec, 9);
    expect(await verdict(field, 'is_set', undefined, rec)).toBe('true');
    // erasure clears the typed index rows and writes the ledger (ids only); the index alone would now say "empty"
    await owner.query(`delete from platform.field_value_index where record_id = $1`, [rec]);
    await owner.query(
      `insert into platform.erasure_ledger (tenant_id, entity_type, record_id, erased_at, keep_until)
       values ($1, 'inquiry', $2, now(), now() + interval '1 day')`,
      [T.tenantId, rec],
    );
    expect(await verdict(field, 'is_empty', undefined, rec)).toEqual({ blocked: 'blocked_record_gone' });
    expect(await verdict(field, 'neq', 5, rec)).toEqual({ blocked: 'blocked_record_gone' });
  });

  it('a field read only at ONE Location does not let the publisher name it (the read check is tenant-wide)', async () => {
    const secret = await newField(T, {
      key: 'cmp_loc',
      type: 'text',
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const maker = await member(T, ['workflows.manage']);
    const publisher = await member(T, ['workflows.publish']);
    await grantPermissions(t.db, T.tenantId, publisher, ['sensitive_data.view'], T.locationIds[0]);
    const { id } = await inTenant(T, maker, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `m6c-${uuidv7()}`,
        triggerEvent: 'm6c.inquiry_event',
        definition: def({ id: 'c', type: 'condition', kind: 'field', field: ref(secret), op: 'is_set' }, ACT),
      }),
    );
    expect(await refused(publishAs(T, publisher, id))).toBe('unknown_field');
  });

  it('an unreadable field and a missing one give the very same response, not just the same code', async () => {
    const secret = await newField(T, {
      key: 'cmp_body',
      type: 'text',
      classification: 'sensitive',
      permission: 'sensitive_data.view',
    });
    const maker = await member(T, ['workflows.manage']);
    const publisher = await member(T, ['workflows.publish']);
    const attempt = async (field: string) => {
      const { id } = await inTenant(T, maker, (tx, access) =>
        createDraft(tx, { access, automation }, clock, {
          name: `m6c-${uuidv7()}`,
          triggerEvent: 'm6c.inquiry_event',
          definition: def({ id: 'c', type: 'condition', kind: 'field', field, op: 'is_set' }, ACT),
        }),
      );
      try {
        await publishAs(T, publisher, id);
        return 'accepted';
      } catch (e) {
        return JSON.stringify({ code: (e as ProblemError).code, extra: (e as ProblemError).extra });
      }
    };
    const unreadable = await attempt(ref(secret));
    const missing = await attempt(`inquiry.cf_${uuidv7().replaceAll('-', '')}`);
    expect(unreadable).toBe(missing);
    expect(unreadable).not.toBe('accepted');
  });

  it('a blocked run puts no field value in its log line or its audit row', async () => {
    const field = await newField(T, { key: 'cmp_privacy' });
    const maker = await member(T, ['workflows.manage']);
    const publisher = await member(T, ['workflows.publish']);
    const { id } = await inTenant(T, maker, (tx, access) =>
      createDraft(tx, { access, automation }, clock, {
        name: `m6c-${uuidv7()}`,
        triggerEvent: 'm6c.inquiry_event',
        definition: def(
          { id: 'c', type: 'condition', kind: 'field', field: ref(field), op: 'gte', value: 4242 },
          ACT,
        ),
      }),
    );
    await publishAs(T, publisher, id);
    const rec = uuidv7();
    await setValue(T, field, rec, 31337);
    await t.db.withTenant(T.tenantId, (tx) =>
      archiveFieldDefinition(
        tx,
        clock,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        field.id,
      ),
    );
    logLines.length = 0;
    await startRun(T, rec);
    expect(logLines.some((l) => l.includes('automation.run_blocked'))).toBe(true);
    for (const l of logLines) {
      expect(l).not.toContain('31337'); // the stored value
      expect(l).not.toContain('4242'); // the operand
    }
    const rows = await t.db.withTenant(
      T.tenantId,
      async (tx) =>
        (
          await sql<{
            data: unknown;
          }>`select data from platform.audit_log where action = 'workflow.run_blocked'`.execute(tx.db)
        ).rows,
    );
    expect(JSON.stringify(rows)).not.toContain('31337');
    expect(JSON.stringify(rows)).not.toContain('4242');
  });
});

describe('M6-04: when a record is erased or merged away, its waiting runs end (05d 117)', () => {
  let T: Tenant;
  let U: Tenant;
  beforeEach(async () => {
    T = await makeTenant(t.db, `M6-04 gone ${++seq}`);
    U = await makeTenant(t.db, `M6-04 gone other ${seq}`);
  });
  async function seedRun(tenant: Tenant, entityType: string, entityId: string, state = 'waiting') {
    const maker = await member(tenant, ['workflows.manage', 'workflows.publish']);
    const wf = await draftOf(tenant, maker, def(ACT));
    await publishAs(tenant, maker, wf.id);
    await owner.query(
      `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
         trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
       values ($1, $2, 1, $3, $4, $5, 1, 'user', 0, $6, $7, now(), now())`,
      [tenant.tenantId, wf.id, entityType, entityId, uuidv7(), state, uuidv7()],
    );
  }
  const stateOf = async (tenant: Tenant, entityId: string) =>
    (
      await t.db.withTenant(tenant.tenantId, ({ db }) =>
        db
          .selectFrom('platform.workflow_run')
          .select(['state', 'reason'])
          .where('entity_id', '=', entityId)
          .execute(),
      )
    ).map((r) => `${r.state}/${r.reason}`);

  it("ends that record's waiting runs only: not another record's, not a finished run, not another tenant's run on the same id", async () => {
    const gone = uuidv7();
    const other = uuidv7();
    const done = uuidv7();
    await seedRun(T, 'contact', gone);
    await seedRun(T, 'contact', other);
    await seedRun(T, 'contact', done, 'completed');
    await seedRun(U, 'contact', gone); // another tenant, the SAME record id
    const n = await t.db.withTenant(T.tenantId, (tx) =>
      exitRunsOfRecord(tx, clock, 'contact', gone, 'record_erased'),
    );
    expect(n).toBe(1);
    expect(await stateOf(T, gone)).toEqual(['exited/record_erased']);
    expect(await stateOf(T, other)).toEqual(['waiting/null']);
    expect(await stateOf(T, done)).toEqual(['completed/null']);
    expect(await stateOf(U, gone)).toEqual(['waiting/null']);
  });

  it("only the record's own type: an inquiry with the same id keeps its run", async () => {
    const id = uuidv7();
    await seedRun(T, 'contact', id);
    await seedRun(T, 'inquiry', id);
    await t.db.withTenant(T.tenantId, (tx) => exitRunsOfRecord(tx, clock, 'contact', id, 'record_merged'));
    const rows = await t.db.withTenant(T.tenantId, ({ db }) =>
      db
        .selectFrom('platform.workflow_run')
        .select(['entity_type', 'state'])
        .where('entity_id', '=', id)
        .orderBy('entity_type')
        .execute(),
    );
    expect(rows).toEqual([
      { entity_type: 'contact', state: 'exited' },
      { entity_type: 'inquiry', state: 'waiting' },
    ]);
  });
});
