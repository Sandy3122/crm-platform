// Task module (M1-12; PADR-014, 051, CR-020): a Task is a core record with an assignee, a due time, an optional
// Contact and Inquiry (a task may stand alone), a state (open, done, cancelled) and a completion note. The commands
// lock the Contact (an erased or merged Contact is refused), an Inquiry must belong to the same Contact, one execution
// key makes one task even under concurrent calls, a merge moves the tasks, erasing a Contact deletes the free text
// (title and completion note; a scan of every table finds none) and keeps type, state and dates; feed and audit carry
// ids and codes only; every row stays inside its tenant. Concurrency claims run 5 rounds each. Synthetic data only.
//
// Written from the spec (scratchpad m1-12-spec.md) before the code. Assumed beyond the spec: createTask returns the
// TaskRecord ({ id, version, state, ... }); updateTask(c, id, { title?, assigneeMembershipId?, dueAt?,
// expectedVersion? }); reopenTask(c, id) and cancelTask(c, id) take an optional third options argument; a stale
// version throws StaleTaskVersion; getTask(tx, id) answers undefined for an unknown or foreign id.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import { createInquiry, ensureInquirySetup, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import {
  cancelTask,
  completeTask,
  createTask,
  getTask,
  listTasks,
  reopenTask,
  StaleTaskVersion,
  type TaskCtx,
  taskErasureHook,
  taskMergeMover,
  updateTask,
} from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const HOUR = 3_600_000;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();
const ALL = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'inquiries.view',
    'inquiries.manage',
    'tasks.view',
    'tasks.manage',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

const ctx = (tx: TenantTx): TaskCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: TaskCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: T) => tenant.locationIds[0] as string;
const person = (tenant: T, name: string, locationId = loc(tenant)) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId }));
const inquiryOf = (tenant: T, contactId: string) =>
  run(tenant, (c) => createInquiry(c as InquiryCtx, { contactId, locationId: loc(tenant) }));
interface TaskRow {
  id: string;
  location_id: string | null;
  contact_id: string | null;
  inquiry_id: string | null;
  assignee_membership_id: string | null;
  due_at: Date | null;
  state: string;
  type_code: string;
  title: string | null;
  completion_note: string | null;
  origin: string;
  execution_key: string | null;
  booking_id: string | null;
  done_at: Date | null;
  done_by: string | null;
  cancelled_at: Date | null;
  version: number;
}
const row = async (tenant: T, id: string) =>
  (await q<TaskRow>(tenant, sql`select * from task.task where id = ${id}`))[0];
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof StaleTaskVersion) return 'stale';
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};
/** the SQLSTATE of a refused statement */
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const drainD = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'task', concurrency: 2 });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
};

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

/** A booking at the tenant's first Location (deadline tasks name the visit). */
const booking = (tenant: T, at: Date) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc(tenant),
        service_id: svc.id,
        starts_at: at,
        ends_at: new Date(at.getTime() + 30 * 60_000),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return b.id;
  });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Task A', 'AE');
  B = await makeTenant(t.db, 'Task B', 'IN');
  await run(A, (c) => ensureInquirySetup(c as InquiryCtx));
  await run(B, (c) => ensureInquirySetup(c as InquiryCtx));
});
afterAll(async () => {
  await t?.dispose();
});

describe('creating tasks', () => {
  it('a task may stand alone; with a Contact it takes the Contact’s Location; feed and audit carry ids and codes only', async () => {
    const alone = await run(A, (c) => createTask(c, { typeCode: 'manual', title: 'Order Zorblic gloves' }));
    expect(alone).toMatchObject({ state: 'open', version: 1 });
    expect(await row(A, alone.id)).toMatchObject({
      contact_id: null,
      inquiry_id: null,
      location_id: null,
      type_code: 'manual',
      title: 'Order Zorblic gloves',
      origin: 'user',
      state: 'open',
      done_at: null,
      cancelled_at: null,
    });

    const p = await person(A, 'Task Contact Quenmarrow');
    const due = new Date(clock.now().getTime() + 48 * HOUR);
    const withContact = await run(A, (c) =>
      createTask(c, {
        typeCode: 'follow_up',
        title: 'Ring about the Quenmarrow aligner',
        contactId: p.id,
        assigneeMembershipId: A.adminMembershipId as string,
        dueAt: due,
      }),
    );
    expect(await row(A, withContact.id)).toMatchObject({
      contact_id: p.id,
      location_id: loc(A),
      assignee_membership_id: A.adminMembershipId,
      type_code: 'follow_up',
    });
    expect((await row(A, withContact.id))?.due_at?.getTime()).toBe(due.getTime());
    expect(await t.db.withTenant(A.tenantId, (tx) => getTask(tx, withContact.id))).toMatchObject({
      id: withContact.id,
    });

    const feed = await q<{ entity_type: string; op: string }>(
      A,
      sql`select entity_type, op from platform.change_entry where entity_id = ${withContact.id}`,
    );
    expect(feed).toEqual([{ entity_type: 'task', op: 'created' }]);
    const audit = await q<{ action: string; data: unknown }>(
      A,
      sql`select action, data from platform.audit_log where entity_id = ${withContact.id}`,
    );
    expect(audit.map((a) => a.action)).toEqual(['task.created']);
    // the title is free text about a person: never in the feed or the audit
    const all = await q(
      A,
      sql`select row_to_json(x)::text as j from platform.change_entry x where entity_id in (${alone.id}, ${withContact.id})
          union all
          select row_to_json(y)::text from platform.audit_log y where entity_id in (${alone.id}, ${withContact.id})`,
    );
    expect(JSON.stringify(all)).not.toMatch(/Quenmarrow|Zorblic/);
  });

  it('refuses an erased, a merged or an unknown Contact, an unknown Inquiry and a free-text type code', async () => {
    const gone = await person(A, 'Task Erased Velloran');
    await run(A, (c) =>
      eraseContact(c as ContactCtx, gone.id, { keys, grants: ALL, hooks: [taskErasureHook] }),
    );
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: gone.id })))).toBe(
      'record_erased',
    );
    const dup = await person(A, 'Task Merge Dup Ostrel');
    const keep = await person(A, 'Task Merge Keep Ostrel');
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [taskMergeMover] }));
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: dup.id })))).toBe(
      'record_merged',
    );
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: uuidv7() })))).toBe(
      'not_found',
    );
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'follow_up', inquiryId: uuidv7() })))).toBe(
      'not_found',
    );
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'Call Mrs Velloran' })))).toBe('bad_request');
    expect(await code(run(A, (c) => createTask(c, { typeCode: 'manual', title: 'x'.repeat(201) })))).toBe(
      'bad_request',
    );
  });

  it('an Inquiry must belong to the task’s Contact (task_subject_mismatch); its own Contact’s Inquiry is accepted', async () => {
    const p = await person(A, 'Subject Owner Draventh');
    const other = await person(A, 'Subject Other Draventh');
    const own = await inquiryOf(A, p.id);
    const foreign = await inquiryOf(A, other.id);
    const ok = await run(A, (c) =>
      createTask(c, { typeCode: 'follow_up', contactId: p.id, inquiryId: own.id }),
    );
    expect(await row(A, ok.id)).toMatchObject({ contact_id: p.id, inquiry_id: own.id });
    expect(
      await code(
        run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: p.id, inquiryId: foreign.id })),
      ),
    ).toBe('task_subject_mismatch');
    expect((await q(A, sql`select id from task.task where inquiry_id = ${foreign.id}`)).length).toBe(0);
  });

  it('a repeated execution key returns the existing task, not a second one or an error', async () => {
    const key = `run-${uuidv7()}|step|-`;
    const first = await run(A, (c) => createTask(c, { typeCode: 'follow_up', executionKey: key }));
    const again = await run(A, (c) => createTask(c, { typeCode: 'follow_up', executionKey: key }));
    expect(again.id).toBe(first.id);
    expect(await q(A, sql`select id from task.task where execution_key = ${key}`)).toEqual([
      { id: first.id },
    ]);
    // the same key in another tenant is another task (the unique index includes the tenant)
    const inB = await run(B, (c) => createTask(c, { typeCode: 'follow_up', executionKey: key }));
    expect(inB.id).not.toBe(first.id);
  });
});

describe('the state machine', () => {
  it('update with a version, complete (note, who, when), reopen clears it, cancel; a stale version is refused', async () => {
    const tk = await run(A, (c) => createTask(c, { typeCode: 'manual', title: 'Restock trays' }));
    const updated = await run(A, (c) =>
      updateTask(c, tk.id, { title: 'Restock trays twice', expectedVersion: 1 }),
    );
    expect(updated.version).toBe(2);
    expect(await code(run(A, (c) => updateTask(c, tk.id, { title: 'lost', expectedVersion: 1 })))).toBe(
      'stale',
    );
    expect((await row(A, tk.id))?.title).toBe('Restock trays twice');

    clock.advance(HOUR);
    const done = await run(A, (c) => completeTask(c, tk.id, { note: 'Done by the Plimworth desk' }));
    expect(done).toMatchObject({ state: 'done', version: 3 });
    const d = await row(A, tk.id);
    expect(d).toMatchObject({ state: 'done', done_by: staff, completion_note: 'Done by the Plimworth desk' });
    expect(d?.done_at?.getTime()).toBe(clock.now().getTime());

    const reopened = await run(A, (c) => reopenTask(c, tk.id));
    expect(reopened).toMatchObject({ state: 'open', version: 4 });
    expect(await row(A, tk.id)).toMatchObject({ state: 'open', done_at: null, done_by: null });

    expect(await code(run(A, (c) => completeTask(c, tk.id, { expectedVersion: 1 })))).toBe('stale');
    const cancelled = await run(A, (c) => cancelTask(c, tk.id));
    expect(cancelled).toMatchObject({ state: 'cancelled', version: 5 });
    expect((await row(A, tk.id))?.cancelled_at?.getTime()).toBe(clock.now().getTime());

    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${tk.id} order by id`,
    );
    expect(feed.map((f) => f.op)).toEqual(['created', 'updated', 'updated', 'updated', 'updated']);
    const audit = await q<{ action: string }>(
      A,
      sql`select action from platform.audit_log where entity_id = ${tk.id} order by at, id`,
    );
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['task.created', 'task.updated', 'task.completed', 'task.cancelled']),
    );
    expect(JSON.stringify(audit)).not.toMatch(/Restock|Plimworth/);
  });

  it('the database keeps state and its timestamps together, and the type code and length checks (each fails on purpose)', async () => {
    const now = clock.now();
    const insert = (cols: {
      state: string;
      done_at: Date | null;
      cancelled_at: Date | null;
      type_code?: string;
      title?: string;
    }) =>
      pgCode(
        q(
          A,
          sql`insert into task.task (type_code, title, origin, state, done_at, cancelled_at, version, created_at, updated_at)
              values (${cols.type_code ?? 'manual'}, ${cols.title ?? null}, 'user', ${cols.state}, ${cols.done_at},
                      ${cols.cancelled_at}, 1, ${now}, ${now})`,
        ),
      );
    expect(await insert({ state: 'open', done_at: null, cancelled_at: null })).toBe('ok');
    expect(await insert({ state: 'done', done_at: null, cancelled_at: null })).toBe('23514');
    expect(await insert({ state: 'open', done_at: now, cancelled_at: null })).toBe('23514');
    expect(await insert({ state: 'cancelled', done_at: null, cancelled_at: null })).toBe('23514');
    expect(await insert({ state: 'open', done_at: null, cancelled_at: now })).toBe('23514');
    expect(await insert({ state: 'paused', done_at: null, cancelled_at: null })).toBe('23514');
    expect(await insert({ state: 'open', done_at: null, cancelled_at: null, type_code: 'Free Text' })).toBe(
      '23514',
    );
    expect(await insert({ state: 'open', done_at: null, cancelled_at: null, title: 'y'.repeat(201) })).toBe(
      '23514',
    );
    // how a task came to be is never rewritten by the application role (no column grant)
    const tk = await run(A, (c) => createTask(c, { typeCode: 'manual', executionKey: `k-${uuidv7()}` }));
    for (const column of ['origin', 'execution_key', 'type_code', 'workflow_run_id', 'created_at'])
      expect(
        await pgCode(
          q(
            A,
            sql`update task.task set ${sql.ref(column)} = ${column === 'created_at' ? now : column === 'workflow_run_id' ? uuidv7() : 'automation'} where id = ${tk.id}`,
          ),
        ),
        column,
      ).toBe('42501');
  });

  it('lists by assignee, state, due before and Contact, in id order with a cursor, inside the given Locations', async () => {
    const p = await person(A, 'List Owner Taskwell');
    const soon = new Date(clock.now().getTime() + 2 * HOUR);
    const later = new Date(clock.now().getTime() + 200 * HOUR);
    const a1 = await run(A, (c) =>
      createTask(c, {
        typeCode: 'follow_up',
        contactId: p.id,
        assigneeMembershipId: A.adminMembershipId as string,
        dueAt: soon,
      }),
    );
    const a2 = await run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: p.id, dueAt: later }));
    await run(A, (c) => completeTask(c, a2.id, {}));
    const ids = async (f: Partial<Parameters<typeof listTasks>[1]>) =>
      (await t.db.withTenant(A.tenantId, (tx) => listTasks(tx, { limit: 500, locations: 'all', ...f }))).map(
        (x) => x.id,
      );
    expect(await ids({ contactId: p.id })).toEqual([a1.id, a2.id]);
    expect(await ids({ contactId: p.id, state: 'open' })).toEqual([a1.id]);
    expect(await ids({ contactId: p.id, state: 'done' })).toEqual([a2.id]);
    expect(await ids({ contactId: p.id, assignee: A.adminMembershipId as string })).toEqual([a1.id]);
    expect(await ids({ contactId: p.id, dueBefore: new Date(clock.now().getTime() + 10 * HOUR) })).toEqual([
      a1.id,
    ]);
    expect(await ids({ contactId: p.id, limit: 1 })).toEqual([a1.id]);
    expect(await ids({ contactId: p.id, after: a1.id })).toEqual([a2.id]);
    expect(await ids({ contactId: p.id, locations: [] })).toEqual([]);
    expect(await ids({ contactId: p.id, locations: [loc(A)] })).toEqual([a1.id, a2.id]);
  });
});

describe('merge and erasure', () => {
  it('a merge moves the loser’s tasks to the survivor and counts them', async () => {
    const dup = await person(A, 'Mover Dup Calquorn');
    const keep = await person(A, 'Mover Keep Calquorn');
    const t1 = await run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: dup.id }));
    const t2 = await run(A, (c) => createTask(c, { typeCode: 'manual', contactId: dup.id }));
    const t3 = await run(A, (c) => createTask(c, { typeCode: 'manual', contactId: keep.id }));
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    const done = await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [taskMergeMover] }));
    expect(done.moved).toMatchObject({ tasks: 2 });
    for (const id of [t1.id, t2.id, t3.id]) expect((await row(A, id))?.contact_id).toBe(keep.id);
    expect(await q(A, sql`select id from task.task where contact_id = ${dup.id}`)).toEqual([]);
  });

  it('erasure deletes title and completion note (a scan of every table finds none) and keeps type, state and dates', async () => {
    const p = await person(A, 'Erase Owner Halvisk');
    const other = await person(A, 'Erase Bystander Halvisk');
    const due = new Date(clock.now().getTime() + 30 * HOUR);
    const open = await run(A, (c) =>
      createTask(c, {
        typeCode: 'follow_up',
        title: 'Discuss Pyrrhoquint veneers',
        contactId: p.id,
        dueAt: due,
      }),
    );
    const closed = await run(A, (c) =>
      createTask(c, { typeCode: 'manual', title: 'Send Pyrrhoquint estimate', contactId: p.id }),
    );
    await run(A, (c) => completeTask(c, closed.id, { note: 'patient mentioned quillometric pain' }));
    const kept = await run(A, (c) =>
      createTask(c, { typeCode: 'manual', title: 'Bystander Glenmorrow task', contactId: other.id }),
    );
    const before = await row(A, closed.id);
    const needles = ['Pyrrhoquint', 'quillometric'];
    // the scan is trusted because it finds the values first, and only in the task table (not feed, audit, logs)
    expect(await scan(needles)).toEqual({ 'task.task': 2 });

    await run(A, (c) => eraseContact(c as ContactCtx, p.id, { keys, grants: ALL, hooks: [taskErasureHook] }));
    await drainD();
    expect(await scan(needles)).toEqual({});
    expect(await row(A, open.id)).toMatchObject({ type_code: 'follow_up', state: 'open', title: null });
    expect((await row(A, open.id))?.due_at?.getTime()).toBe(due.getTime());
    const after = await row(A, closed.id);
    expect(after).toMatchObject({ type_code: 'manual', state: 'done', title: null, completion_note: null });
    expect(after?.done_at?.getTime()).toBe(before?.done_at?.getTime());
    // another Contact's task keeps its text
    expect((await row(A, kept.id))?.title).toBe('Bystander Glenmorrow task');
    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${open.id} order by id`,
    );
    expect(feed.at(-1)?.op).toBe('updated');
    const audit = await q<{ data: unknown }>(
      A,
      sql`select data from platform.audit_log where action = 'contact.erasure_hooks'`,
    );
    expect(JSON.stringify(audit)).toMatch(/task/);
  });
});

describe('isolation', () => {
  it('tenant B sees none of A’s tasks and sees its own; B’s commands on A’s ids answer like unknown ones', async () => {
    const pa = await person(A, 'Iso Task Owner A');
    const ia = await inquiryOf(A, pa.id);
    const ta = await run(A, (c) =>
      createTask(c, { typeCode: 'follow_up', title: 'Iso A title', contactId: pa.id, inquiryId: ia.id }),
    );
    const pb = await person(B, 'Iso Task Owner B');
    const tb = await run(B, (c) => createTask(c, { typeCode: 'follow_up', contactId: pb.id }));

    const own = await q<{ n: number }>(B, sql`select count(*)::int as n from task.task`);
    const foreign = await q<{ n: number }>(
      B,
      sql`select count(*)::int as n from task.task where tenant_id <> ${B.tenantId}`,
    );
    expect(own[0]?.n).toBeGreaterThan(0);
    expect(foreign[0]?.n).toBe(0);
    expect(await t.db.withTenant(B.tenantId, (tx) => getTask(tx, ta.id))).toBeUndefined();
    expect(await t.db.withTenant(B.tenantId, (tx) => getTask(tx, tb.id))).toMatchObject({ id: tb.id });
    const listB = await t.db.withTenant(B.tenantId, (tx) => listTasks(tx, { limit: 500, locations: 'all' }));
    expect(listB.map((x) => x.id)).toContain(tb.id);
    expect(listB.map((x) => x.id)).not.toContain(ta.id);
    expect(
      await t.db.withTenant(B.tenantId, (tx) =>
        listTasks(tx, { limit: 500, locations: 'all', contactId: pa.id }),
      ),
    ).toEqual([]);

    const attempts: [string, () => Promise<unknown>][] = [
      ['update', () => run(B, (c) => updateTask(c, ta.id, { title: 'x' }))],
      ['complete', () => run(B, (c) => completeTask(c, ta.id, {}))],
      ['reopen', () => run(B, (c) => reopenTask(c, ta.id))],
      ['cancel', () => run(B, (c) => cancelTask(c, ta.id))],
      ['create on A Contact', () => run(B, (c) => createTask(c, { typeCode: 'manual', contactId: pa.id }))],
      ['create on A Inquiry', () => run(B, (c) => createTask(c, { typeCode: 'manual', inquiryId: ia.id }))],
    ];
    for (const [name, attempt] of attempts) expect(await code(attempt()), name).toBe('not_found');
    expect(await row(A, ta.id)).toMatchObject({ version: 1, state: 'open', title: 'Iso A title' });
  });

  it('a write for another tenant is refused by the policy; composite keys refuse cross-tenant pointers', async () => {
    const pa = await person(A, 'Key Task A');
    const ia = await inquiryOf(A, pa.id);
    const ba = await booking(A, new Date(clock.now().getTime() + 72 * HOUR));
    const now = clock.now();
    await expect(
      q(
        B,
        sql`insert into task.task (tenant_id, type_code, origin, version, created_at, updated_at)
            values (${A.tenantId}, 'manual', 'user', 1, ${now}, ${now})`,
      ),
    ).rejects.toThrow(/row-level security/);
    const fk = '23503';
    const pointers: [string, ReturnType<typeof sql>][] = [
      [
        'contact',
        sql`insert into task.task (type_code, origin, contact_id, version, created_at, updated_at) values ('manual', 'user', ${pa.id}, 1, ${now}, ${now})`,
      ],
      [
        'inquiry',
        sql`insert into task.task (type_code, origin, inquiry_id, version, created_at, updated_at) values ('manual', 'user', ${ia.id}, 1, ${now}, ${now})`,
      ],
      [
        'location',
        sql`insert into task.task (type_code, origin, location_id, version, created_at, updated_at) values ('manual', 'user', ${loc(A)}, 1, ${now}, ${now})`,
      ],
      [
        'booking',
        sql`insert into task.task (type_code, origin, booking_id, version, created_at, updated_at) values ('deadline', 'system', ${ba}, 1, ${now}, ${now})`,
      ],
      [
        'assignee',
        sql`insert into task.task (type_code, origin, assignee_membership_id, version, created_at, updated_at) values ('manual', 'user', ${A.adminMembershipId}, 1, ${now}, ${now})`,
      ],
    ];
    for (const [name, stmt] of pointers) expect(await pgCode(q(B, stmt)), name).toBe(fk);
    // the same statements in tenant A are accepted (the refusals above are the keys, not a broken statement)
    for (const [name, stmt] of pointers) expect(await pgCode(q(A, stmt)), `A ${name}`).toBe('ok');
  });

  it('a merge and an erasure in tenant A touch nothing in tenant B', async () => {
    const pb = await person(B, 'Untouched Task B');
    await run(B, (c) =>
      createTask(c, { typeCode: 'manual', title: 'Untouched Brennick note', contactId: pb.id }),
    );
    const bBefore = await q(B, sql`select row_to_json(x)::text as j from task.task x order by id`);
    const dup = await person(A, 'Cross Task Dup');
    const keep = await person(A, 'Cross Task Keep');
    await run(A, (c) => createTask(c, { typeCode: 'manual', title: 'Cross title', contactId: dup.id }));
    const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [taskMergeMover] }));
    await run(A, (c) =>
      eraseContact(c as ContactCtx, keep.id, { keys, grants: ALL, hooks: [taskErasureHook] }),
    );
    await drainD();
    expect(await q(B, sql`select row_to_json(x)::text as j from task.task x order by id`)).toEqual(bBefore);
  });
});

describe('concurrency (5 rounds each; each fails if its lock or unique key is removed)', () => {
  it('two concurrent createTask calls with one execution key make one task and both answer it', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await person(A, `Race Key Owner ${round}`);
      const key = `race-${uuidv7()}|make_task|-`;
      const [x, y] = await Promise.all([
        run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: p.id, executionKey: key })),
        run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: p.id, executionKey: key })),
      ]);
      expect(x.id, `round ${round}`).toBe(y.id);
      expect(await q(A, sql`select id from task.task where execution_key = ${key}`)).toHaveLength(1);
    }
  });

  it('two completions with the same expected version: exactly one wins', async () => {
    for (let round = 0; round < 5; round++) {
      const tk = await run(A, (c) => createTask(c, { typeCode: 'manual' }));
      const outcomes = await Promise.all([
        code(run(A, (c) => completeTask(c, tk.id, { note: 'first', expectedVersion: 1 }))),
        code(run(A, (c) => completeTask(c, tk.id, { note: 'second', expectedVersion: 1 }))),
      ]);
      expect(outcomes.sort(), `round ${round}`).toEqual(['ok', 'stale']);
      expect((await row(A, tk.id))?.version).toBe(2);
    }
  });

  it('a task created while its Contact is erased never keeps a title behind', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Erase Task ${round}`);
      const [made, erased] = await Promise.all([
        code(
          run(A, (c) =>
            createTask(c, { typeCode: 'follow_up', title: `Zimbrasque race ${round}`, contactId: victim.id }),
          ),
        ),
        code(
          run(A, (c) =>
            eraseContact(c as ContactCtx, victim.id, { keys, grants: ALL, hooks: [taskErasureHook] }),
          ),
        ),
      ]);
      expect(erased).toBe('ok');
      expect(['ok', 'record_erased', 'not_found']).toContain(made);
      expect(
        await q(A, sql`select id from task.task where contact_id = ${victim.id} and title is not null`),
        `round ${round}`,
      ).toEqual([]);
    }
  });

  it('a task created while its Contact is merged away never stays on the loser', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await person(A, `Race Merge Task Dup ${round}`);
      const keep = await person(A, `Race Merge Task Keep ${round}`);
      const m = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
      const [made, merged] = await Promise.all([
        code(run(A, (c) => createTask(c, { typeCode: 'follow_up', contactId: dup.id }))),
        code(run(A, (c) => confirmMerge(c as ContactCtx, m.id, { movers: [taskMergeMover] }))),
      ]);
      expect(merged).toBe('ok');
      expect(['ok', 'record_merged']).toContain(made);
      expect(
        await q(A, sql`select id from task.task where contact_id = ${dup.id}`),
        `round ${round}`,
      ).toEqual([]);
    }
  });
});
