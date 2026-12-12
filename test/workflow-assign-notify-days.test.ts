// M6-10 slice 2: the workflow `assign` (round-robin within a role and Location), `notify_staff` (an admin_alert Task) and
// `create_task` with a due date in working days (the Location's calendar). Real actions, real tables, real database.
// Synthetic data only. The calendars are set explicitly in each case, never read from a country pack's defaults.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assignAction, checkAssignParams, rotationOrder } from '../src/app/workflow-assign.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  cancelTask,
  createTask,
  createTaskAction,
  getTask,
  notifyStaffAction,
  registerTaskAutomation,
  type TaskCtx,
  updateTask,
} from '../src/modules/task/index.ts';
import { type ActionRequest, validateDefinition } from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const MIN = 60_000;
const clock = new TestClock('2026-12-04T11:00:00Z'); // a Friday, 15:00 in Dubai
const keys = testKeys();
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
let t: TestDb;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
}, 60_000);
afterAll(async () => t?.dispose());

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const ctxOf = (tx: TenantTx): TaskCtx & ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tn: Tenant, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tn.tenantId, fn);
const root = () => t.raw('postgres');
const reqOf = (
  entityType: string,
  entityId: string,
  params: Record<string, string>,
  key = uuidv7(),
): ActionRequest =>
  ({
    key,
    stepId: 's1',
    dropAfter: null,
    action: 'assign',
    params,
    run: {
      id: uuidv7(),
      workflowId: uuidv7(),
      entityType,
      entityId,
      chainDepth: 0,
      correlationId: uuidv7(),
    },
    emit: async () => '',
  }) as unknown as ActionRequest;

async function member(
  tn: Tenant,
  kind: 'staff' | 'operator' = 'staff',
  status: 'active' | 'removed' = 'active',
) {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tn.tenantId,
    email: `m610b-${++seq}.example@example.invalid`,
  });
  if (kind !== 'staff' || status !== 'active')
    await (await root()).query(
      "update iam.membership set kind = $1, status = $2, expires_at = case when $1 = 'operator' then '2099-01-01T00:00:00Z'::timestamptz end where id = $3",
      [kind, status, m.membershipId],
    );
  return m.membershipId;
}
async function role(tn: Tenant, name: string): Promise<string> {
  return run(
    tn,
    async (tx) =>
      (await tx.db.insertInto('iam.role').values({ name }).returning('id').executeTakeFirstOrThrow()).id,
  );
}
async function give(
  tn: Tenant,
  membershipId: string,
  roleId: string,
  locationId: string | null,
  expiresAt?: Date,
) {
  await run(tn, (tx) =>
    sql`insert into iam.role_assignment (membership_id, role_id, scope_type, location_id, expires_at)
        values (${membershipId}, ${roleId}, ${locationId ? 'location' : 'tenant'}, ${locationId}, ${expiresAt ?? null})`.execute(
      tx.db,
    ),
  );
}
const newTask = (tn: Tenant, locationId: string | null) =>
  run(tn, (tx) => createTask(ctxOf(tx), { typeCode: 'follow_up', locationId })).then((x) => x.id);
const assigneeOf = (tn: Tenant, taskId: string) =>
  run(tn, async (tx) => (await getTask(tx, taskId))?.assigneeMembershipId ?? null);
const act = assignAction({ clock, registry });
const assign = (tn: Tenant, taskId: string, roleId: string) =>
  run(tn, (tx) => act(tx, reqOf('task', taskId, { role_id: roleId })));

describe('M6-10 assign: round-robin within a role and Location', () => {
  it('spreads 12 assignments evenly over 3 people of one Location and never picks an inactive one, an operator or an expired one', async () => {
    const tn = await makeTenant(t.db, 'Assign A');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const [a, b, c] = [await member(tn), await member(tn), await member(tn)];
    const gone = await member(tn, 'staff', 'removed');
    const op = await member(tn, 'operator');
    const expired = await member(tn);
    for (const m of [a, b, c, gone, op]) await give(tn, m, r, loc);
    await give(tn, expired, r, loc, new Date('2026-01-01T00:00:00Z'));
    const counts = new Map<string, number>();
    for (let i = 0; i < 12; i++) {
      const id = await newTask(tn, loc);
      expect(await assign(tn, id, r)).toBeUndefined();
      const who = (await assigneeOf(tn, id)) as string;
      counts.set(who, (counts.get(who) ?? 0) + 1);
      clock.advance(MIN);
    }
    expect([...counts.entries()].sort()).toEqual([a, b, c].sort().map((m) => [m, 4]));
  });

  it('a person who joins later gets one turn and then waits their place (no catch-up flood)', async () => {
    const tn = await makeTenant(t.db, 'Assign Join');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const [a, b] = [await member(tn), await member(tn)];
    for (const m of [a, b]) await give(tn, m, r, loc);
    for (let i = 0; i < 6; i++) {
      await assign(tn, await newTask(tn, loc), r);
      clock.advance(MIN);
    }
    const late = await member(tn);
    await give(tn, late, r, loc);
    const next: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await newTask(tn, loc);
      await assign(tn, id, r);
      next.push((await assigneeOf(tn, id)) as string);
      clock.advance(MIN);
    }
    expect(next[0]).toBe(late); // the first turn
    expect(next.filter((m) => m === late)).toHaveLength(2); // then an even share: 2 of the 6, not all
  });

  it('a tenant-wide role assignment counts at every Location; a Location assignment only at its own', async () => {
    const tn = await provisionTenant(t.db, {
      name: 'Assign Scope',
      countryCode: 'AE',
      locations: [
        { name: 'Assign Scope one', countryCode: 'AE' },
        { name: 'Assign Scope two', countryCode: 'AE' },
      ],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: 'admin-of-assign-scope' },
    });
    const [loc, other] = tn.locationIds as [string, string];
    const r = await role(tn, 'Reception');
    const wide = await member(tn);
    const here = await member(tn);
    await give(tn, wide, r, null);
    await give(tn, here, r, loc);
    expect(await run(tn, (tx) => rotationOrder(tx, r, loc, clock.now()))).toEqual([wide, here].sort());
    expect(await run(tn, (tx) => rotationOrder(tx, r, other, clock.now()))).toEqual([wide]); // `here` is not eligible at the other
  });

  it('a record that already has an assignee is left alone; no Location, an unknown role and nobody eligible each stop with a code', async () => {
    const tn = await makeTenant(t.db, 'Assign Stops');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const lone = await member(tn);
    await give(tn, lone, r, loc);
    // already assigned
    const taken = await run(tn, (tx) =>
      createTask(ctxOf(tx), { typeCode: 'follow_up', locationId: loc, assigneeMembershipId: lone }),
    );
    expect(await assign(tn, taken.id, r)).toEqual({ skipped: 'already_assigned' });
    // no Location (tenant-wide Task)
    expect(await assign(tn, await newTask(tn, null), r)).toEqual({ stopped: 'no_location' });
    // a role that does not exist in this tenant
    expect(await assign(tn, await newTask(tn, loc), uuidv7())).toEqual({ stopped: 'role_unknown' });
    // a role with nobody at the Location
    const empty = await role(tn, 'Nobody');
    const id = await newTask(tn, loc);
    expect(await assign(tn, id, empty)).toEqual({ stopped: 'no_assignee' });
    expect(await assigneeOf(tn, id)).toBeNull(); // stays unassigned at its Location: the staff queue
  });

  it("another tenant's role and people are never used: the role id is unknown there, and its own people are invisible", async () => {
    const a = await makeTenant(t.db, 'Assign Iso A');
    const b = await makeTenant(t.db, 'Assign Iso B');
    const ra = await role(a, 'Reception');
    const rb = await role(b, 'Reception');
    await give(a, await member(a), ra, a.locationIds[0] as string);
    await give(b, await member(b), rb, b.locationIds[0] as string);
    const task = await newTask(b, b.locationIds[0] as string);
    expect(await assign(b, task, ra)).toEqual({ stopped: 'role_unknown' }); // A's role id, in B's transaction
    expect(await run(b, (tx) => rotationOrder(tx, ra, b.locationIds[0] as string, clock.now()))).toEqual([]);
  });

  it('two runs at the same moment never pick the same person (the per-Location, per-role lock)', async () => {
    const tn = await makeTenant(t.db, 'Assign Race');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    for (let i = 0; i < 3; i++) await give(tn, await member(tn), r, loc);
    for (let round = 0; round < 3; round++) {
      const [x, y] = [await newTask(tn, loc), await newTask(tn, loc)];
      await Promise.all([assign(tn, x, r), assign(tn, y, r)]);
      const [px, py] = [await assigneeOf(tn, x), await assigneeOf(tn, y)];
      expect(px).not.toBeNull();
      expect(py).not.toBeNull();
      expect(px).not.toBe(py);
      clock.advance(MIN);
    }
  });

  it('writes an audit row with ids only', async () => {
    const tn = await makeTenant(t.db, 'Assign Audit');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const m = await member(tn);
    await give(tn, m, r, loc);
    const id = await newTask(tn, loc);
    await assign(tn, id, r);
    const rows = await run(
      tn,
      async (tx) =>
        (
          await sql<{ data: Record<string, string>; actor_type: string }>`
          select data, actor_type from platform.audit_log where action = 'workflow.assigned'`.execute(tx.db)
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_type).toBe('automation');
    expect(rows[0]?.data).toEqual({ membership_id: m, role_id: r, location_id: loc });
  });

  it('publish checks: a role must be an id; nothing else is a param', () => {
    expect(checkAssignParams({ role_id: uuidv7() })).toBeNull();
    expect(checkAssignParams({})).toBe('role_required');
    expect(checkAssignParams({ role_id: 'Reception' })).toBe('role_required');
    expect(checkAssignParams({ role_id: uuidv7(), name: 'x' })).toBe('param_unknown');
  });
});

describe('M6-10 create_task: due in working days (the Location calendar)', () => {
  const MON_FRI = Array.from({ length: 5 }, (_, i) => ({ day: i + 1, open: '09:00', close: '18:00' }));
  async function calendar(tn: Tenant, locationId: string, holidays: { date: string; name: string }[] = []) {
    await (await root()).query(
      `update platform.location_locale set settings = settings || jsonb_build_object('businessHours', $1::jsonb, 'holidays', $2::jsonb)
        where location_id = $3`,
      [JSON.stringify(MON_FRI), JSON.stringify(holidays), locationId],
    );
  }
  // its own clock: the other tests move the shared one, and these dates are fixed (a Friday, 15:00 in Dubai)
  const dayClock = new TestClock('2026-12-04T11:00:00Z');
  const createAct = createTaskAction({ clock: dayClock, registry });
  const dueOf = async (tn: Tenant, params: Record<string, string>, contactId: string) => {
    const key = uuidv7();
    const out = await run(tn, (tx) =>
      createAct(tx, { ...reqOf('contact', contactId, params, key), action: 'create_task' }),
    );
    const task = await run(
      tn,
      async (tx) =>
        (
          await sql<{
            due_at: Date | null;
          }>`select due_at from task.task where execution_key = ${key}`.execute(tx.db)
        ).rows[0],
    );
    return { out, due: task?.due_at ? new Date(task.due_at).toISOString() : null };
  };
  const person = (tn: Tenant, withLocation = true) =>
    run(tn, (tx) =>
      createContact(ctxOf(tx), {
        name: 'Uma Test',
        ...(withLocation ? { locationId: tn.locationIds[0] as string } : {}),
      }),
    ).then((c) => c.id);

  it('"in 1 working day" on a Friday is the Monday at the same local time; a Monday holiday makes it the Tuesday', async () => {
    const tn = await makeTenant(t.db, 'Days A'); // Dubai: Friday 15:00 local = 11:00Z now
    await calendar(tn, tn.locationIds[0] as string);
    const c = await person(tn);
    expect((await dueOf(tn, { due_in_working_days: '1' }, c)).due).toBe('2026-12-07T11:00:00.000Z');
    await calendar(tn, tn.locationIds[0] as string, [{ date: '2026-12-07', name: 'x' }]);
    expect((await dueOf(tn, { due_in_working_days: '1' }, c)).due).toBe('2026-12-08T11:00:00.000Z');
  });

  it('a Contact with no Location, or a Location with no working day, stops the step with a code and makes no Task', async () => {
    const tn = await makeTenant(t.db, 'Days B');
    await calendar(tn, tn.locationIds[0] as string);
    const none = await person(tn, false);
    const r1 = await dueOf(tn, { due_in_working_days: '1' }, none);
    expect(r1.out).toEqual({ stopped: 'no_location_calendar' });
    expect(r1.due).toBeNull();
    await (await root()).query(
      'update platform.location_locale set settings = settings || \'{"businessHours": []}\'::jsonb where location_id = $1',
      [tn.locationIds[0]],
    );
    const c = await person(tn);
    expect((await dueOf(tn, { due_in_working_days: '1' }, c)).out).toEqual({ stopped: 'no_working_day' });
  });

  it('due_in_hours still works, and the two cannot be mixed (refused at publish)', async () => {
    const tn = await makeTenant(t.db, 'Days C');
    await calendar(tn, tn.locationIds[0] as string);
    const c = await person(tn);
    expect((await dueOf(tn, { due_in_hours: '24' }, c)).due).toBe('2026-12-05T11:00:00.000Z');
    const automation = new AutomationRegistry();
    automation.registerTrigger({
      name: 'contact.created',
      module: 'contacts',
      eventType: 'contact.created',
      guards: ['record_state'],
      expiry: { dropAfterMs: 86_400_000 },
      idempotencyKey: 'run_step_anchor',
      entityType: 'contact',
      onLateEvent: 'start',
    });
    registerTaskAutomation(automation, { clock, registry });
    const publish = (params: Record<string, string>) =>
      validateDefinition(
        { steps: [{ id: 'a', type: 'action', action: 'create_task', params }] },
        'contact.created',
        automation,
      );
    expect(() => publish({ due_in_working_days: '2' })).not.toThrow();
    expect(() => publish({ due_in_hours: '2', due_in_working_days: '2' })).toThrow();
    expect(() => publish({ due_in_working_days: '400' })).toThrow();
    expect(() => publish({ due_in_working_days: 'soon' })).toThrow();
  });
});

describe('M6-10 notify_staff: the in-product notice is an admin_alert Task', () => {
  it('makes one Task per step key (a retry makes none more), titled with the step’s own notice code, scoped to the record', async () => {
    const tn = await makeTenant(t.db, 'Notify A');
    const c = await run(tn, (tx) =>
      createContact(ctxOf(tx), { name: 'Vera Test', locationId: tn.locationIds[0] as string }),
    );
    const act2 = notifyStaffAction({ clock, registry });
    const key = uuidv7();
    for (let i = 0; i < 2; i++)
      await run(tn, (tx) =>
        act2(tx, {
          ...reqOf('contact', c.id, { notice: 'new_lead_waiting' }, key),
          action: 'notify_staff',
        } as never),
      );
    const rows = await run(
      tn,
      async (tx) =>
        (
          await sql<{ type_code: string; title: string; contact_id: string | null }>`
          select type_code, title, contact_id from task.task where execution_key = ${key}`.execute(tx.db)
        ).rows,
    );
    expect(rows).toEqual([{ type_code: 'admin_alert', title: 'new_lead_waiting', contact_id: c.id }]);
  });

  it('a notice that is not a code is refused at publish, and at run time', async () => {
    const automation = new AutomationRegistry();
    automation.registerTrigger({
      name: 'contact.created',
      module: 'contacts',
      eventType: 'contact.created',
      guards: ['record_state'],
      expiry: { dropAfterMs: 86_400_000 },
      idempotencyKey: 'run_step_anchor',
      entityType: 'contact',
      onLateEvent: 'start',
    });
    registerTaskAutomation(automation, { clock, registry });
    const publish = (params: Record<string, string>) =>
      validateDefinition(
        { steps: [{ id: 'a', type: 'action', action: 'notify_staff', params }] },
        'contact.created',
        automation,
      );
    expect(() => publish({ notice: 'new_lead_waiting' })).not.toThrow();
    expect(() => publish({})).toThrow();
    expect(() => publish({ notice: 'Call Mrs Oxbury' })).toThrow();
  });
});

describe('M6-10 assign (audit fixes): a decision made while the run waited is respected', () => {
  const lockKey = (loc: string, r: string) =>
    sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ':assign:' || ${loc} || ':' || ${r}, 0))`;
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  /** Holds the Location-and-role lock, lets `during` happen, then lets the waiting assign go. */
  async function whileWaiting(tn: Tenant, loc: string, r: string, id: string, during: () => Promise<void>) {
    let release!: () => void;
    const hold = new Promise<void>((done) => {
      release = done;
    });
    const holder = run(tn, async (tx) => {
      await lockKey(loc, r).execute(tx.db);
      await hold;
    });
    await pause(150); // the holder has the lock
    const racer = assign(tn, id, r); // reads the record, then waits for the lock
    await pause(250);
    await during();
    release();
    await holder;
    return racer;
  }

  it('a person who assigned the record by hand while the run waited keeps their choice', async () => {
    const tn = await makeTenant(t.db, 'Assign Wait A');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const [robin, manual] = [await member(tn), await member(tn)];
    await give(tn, robin, r, loc);
    await give(tn, manual, r, loc);
    const id = await newTask(tn, loc);
    const out = await whileWaiting(tn, loc, r, id, () =>
      run(tn, (tx) => updateTask(ctxOf(tx), id, { assigneeMembershipId: manual })).then(() => undefined),
    );
    expect(out).toEqual({ skipped: 'already_assigned' });
    expect(await assigneeOf(tn, id)).toBe(manual);
    // and the manual choice used no one's turn: no audit row
    const n = await run(tn, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.audit_log where action = 'workflow.assigned'`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(n).toBe(0);
  });

  it('a record that left its Location while the run waited is not given to that Location’s rotation', async () => {
    const tn = await makeTenant(t.db, 'Assign Wait B');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    await give(tn, await member(tn), r, loc);
    const id = await newTask(tn, loc);
    const out = await whileWaiting(tn, loc, r, id, () =>
      run(tn, (tx) => updateTask(ctxOf(tx), id, { locationId: null })).then(() => undefined),
    );
    expect(out).toEqual({ stopped: 'record_moved' });
    expect(await assigneeOf(tn, id)).toBeNull();
  });

  it('a Membership whose own expiry has passed is skipped even though its role assignment is valid', async () => {
    const tn = await makeTenant(t.db, 'Assign Expiry');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const [lapsed, fine] = [await member(tn), await member(tn)];
    for (const m of [lapsed, fine]) await give(tn, m, r, loc);
    await (await root()).query('update iam.membership set expires_at = $1 where id = $2', [
      new Date(clock.now().getTime() - 1000),
      lapsed,
    ]);
    for (let i = 0; i < 3; i++) {
      const id = await newTask(tn, loc);
      await assign(tn, id, r);
      expect(await assigneeOf(tn, id)).toBe(fine);
    }
  });

  it('"expired" is judged by the platform clock, not the database clock', async () => {
    const tn = await makeTenant(t.db, 'Assign Clock');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    const [late, ok] = [await member(tn), await member(tn)];
    // valid for the database (its real now is before 2035) but over for a clock in 2040
    await give(tn, late, r, loc, new Date('2035-01-01T00:00:00Z'));
    await give(tn, ok, r, loc);
    const future = assignAction({ clock: new TestClock('2040-01-01T00:00:00Z'), registry });
    const id = await newTask(tn, loc);
    await run(tn, (tx) => future(tx, reqOf('task', id, { role_id: r })));
    expect(await assigneeOf(tn, id)).toBe(ok);
  });

  it('a finished Task is skipped and takes no one’s turn', async () => {
    const tn = await makeTenant(t.db, 'Assign Closed');
    const loc = tn.locationIds[0] as string;
    const r = await role(tn, 'Reception');
    await give(tn, await member(tn), r, loc);
    const id = await newTask(tn, loc);
    await run(tn, (tx) => cancelTask(ctxOf(tx), id));
    expect(await assign(tn, id, r)).toEqual({ skipped: 'record_closed' });
    expect(await assigneeOf(tn, id)).toBeNull();
  });
});

describe('M6-10 (audit fixes): a missing record is an error, and notify_staff is for the records it can serve', () => {
  it('a due date in working days on a record that does not exist throws (PADR-019), never "no calendar"', async () => {
    const tn = await makeTenant(t.db, 'Missing');
    const createAct = createTaskAction({ clock, registry });
    await expect(
      run(tn, (tx) =>
        createAct(tx, { ...reqOf('contact', uuidv7(), { due_in_working_days: '1' }), action: 'create_task' }),
      ),
    ).rejects.toThrow(/contact_not_found/);
  });

  it('notify_staff on a trigger about another record type is refused at publish', () => {
    const automation = new AutomationRegistry();
    automation.registerTrigger({
      name: 'task.created',
      module: 'tasks',
      eventType: 'task.created',
      guards: ['record_state'],
      expiry: { dropAfterMs: 86_400_000 },
      idempotencyKey: 'run_step_anchor',
      entityType: 'task',
      onLateEvent: 'start',
    });
    registerTaskAutomation(automation, { clock, registry });
    expect(() =>
      validateDefinition(
        { steps: [{ id: 'a', type: 'action', action: 'notify_staff', params: { notice: 'ping' } }] },
        'task.created',
        automation,
      ),
    ).toThrow();
  });
});
