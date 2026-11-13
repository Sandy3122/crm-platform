// Bulk change-stage of Leads (UI1-10): the cases an isolation audit found missing from test/inquiry-bulk-stage.test.ts.
// Same harness (real PostgreSQL 18, the API over HTTP, the real worker pool, TestClock). Synthetic data only.
//   M1  job and items reads are limited to the starter: another member holding inquiries.bulk + inquiries.view in ONE
//       Location only gets the same 404 as an unknown job id (also another tenant's member); the starter reads its own.
//   M2  failure handling in the worker: a transient database error (40001, 55P03, 40P01) must not mark a healthy record
//       `failed`; a failure on every record ends the job quickly and boundedly; a few failing records among many leave
//       the others changed; the handler stops between records once the work item's abort signal fires.
//   M3  retention hold: a held Contact's Inquiry is `not_found` (as an unknown id) in preview and in the job without
//       retention_hold.view; with it, it is processed.
//   L1  the last attempt ends the job `failed` with an audit row (ids and codes only); a stale attempt cannot fail a job
//       a newer attempt already finished.
// Assumptions (checked in one place each):
//   - a job that fails on every record ends either `done` with failed = planned, or `failed` (the criteria do not say
//     which; both are "never left running"); no record outcome may be `changed`;
//   - the audit row of a failed job is action `inquiry.bulk_stage.failed`, entity_id = the job id, its data holds only
//     numbers and short codes / ids (no error text);
//   - "service client" readers are not covered: no fixture for a service client holding Location-scoped grants exists.
// No new Problem code is used (the oasdiff gate in GitHub CI has nothing new to flag).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  registerInquiryKinds,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  type Reporting,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const BULK = 'inquiry.bulk_stage';
const BASE = '/v1/inquiries/bulk';
const PREVIEW = '/v1/inquiries/bulk/preview';
const JOBS = '/v1/inquiries/bulk-jobs';
const VIEW = ['locations.view', 'contacts.view', 'inquiries.view'];
const FULL = [...VIEW, 'inquiries.manage', 'inquiries.bulk'];
const SHORT_CODE = /^[a-z0-9_.:-]{1,64}$/;

let t: TestDb;
let api: ApiHarness;
let reporting: Reporting;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const bulkReg = new WorkRegistry();
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  registerInquiryKinds(registry, { clock, bus, reporting });
  bulkReg.register(feedSequencerKind(clock, () => bulkReg));
  registerInquiryKinds(bulkReg, { clock, bus, reporting });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
    },
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers (the harness of test/inquiry-bulk-stage.test.ts) -----------------------------------------------------------

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tenant: Tenant;
  tenantId: string;
  location: string;
  admin: string;
  cookie: string;
}
let seq = 0;

async function world(name: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Bulk audit ${name} ${++seq}`);
  const admin = tenant.adminMembershipId as string;
  const w: World = {
    tenant,
    tenantId: tenant.tenantId,
    location: tenant.locationIds[0] as string,
    admin,
    cookie: await makeSession(t.db, tenant.tenantId, admin, clock.now(), FULL),
  };
  await run(w, (c) => ensureInquirySetup(c));
  return w;
}
const extraLocation = (w: World, label: string) =>
  t.db
    .withTenant(w.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: label, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
    .then((r) => r.id);

interface Starter {
  id: string;
  cookie: string;
}
async function starter(
  w: World,
  all: string[],
  at: { location: string; perms: string[] }[] = [],
): Promise<Starter> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  for (const a of at)
    await grantPermissions(t.db, w.tenantId, { kind: 'membership', id }, a.perms, a.location);
  return { id, cookie: await makeSession(t.db, w.tenantId, id, clock.now(), all) };
}

const ctx = (w: World, tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: w.admin, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(w: World, fn: (c: InquiryCtx) => Promise<R>) =>
  t.db.withTenant(w.tenantId, (tx) => fn(ctx(w, tx)));
const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const count = async (w: World, query: ReturnType<typeof sql>) =>
  Number((await q<{ n: string }>(w, query))[0]?.n);

async function lead(w: World, name: string, loc = w.location): Promise<string> {
  return run(w, async (c) => {
    const p = await createContact(c as ContactCtx, { name, locationId: loc });
    return (await createInquiry(c, { contactId: p.id, locationId: loc, patientKind: 'new' })).id;
  });
}
const leads = async (w: World, prefix: string, n: number, loc = w.location) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await lead(w, `${prefix} ${i}`, loc));
  return ids;
};
/** many open Inquiries of one Contact in one statement (fixture for the big jobs; no events) */
async function fixtureLeads(w: World, n: number): Promise<string[]> {
  const owner = await run(w, (c) =>
    createContact(c as ContactCtx, { name: `Bulk Owner ${uuidv7()}`, locationId: w.location }),
  );
  const now = clock.now();
  return t.db.withTenant(w.tenantId, async ({ db }) => {
    const rows = (
      await sql<{ id: string }>`
        insert into inquiry.inquiry (contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at,
                                     created_at, updated_at)
        select ${owner.id}, ${w.location}, s.id, 'open', 'new', ${now}, ${now}, ${now}
        from generate_series(1, ${n}::int) g, inquiry.stage s where s.is_initial
        returning id`.execute(db)
    ).rows;
    await sql`
      insert into inquiry.first_touch (inquiry_id, provenance, source_category, first_touch_at, captured_at)
      select i.id, 'captured', 'unknown', ${now}, ${now} from unnest(${rows.map((r) => r.id)}::uuid[]) as i(id)`.execute(
      db,
    );
    return rows.map((r) => r.id);
  });
}
const stageId = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.stage where key = ${key}`))[0]?.id as string;
interface Row {
  id: string;
  stage_id: string;
}
const rows = (w: World, ids: string[]) =>
  q<Row>(w, sql`select id, stage_id from inquiry.inquiry where id = any(${ids}::uuid[]) order by id`);
const contactOf = async (w: World, inquiryId: string) =>
  (await q<{ contact_id: string }>(w, sql`select contact_id from inquiry.inquiry where id = ${inquiryId}`))[0]
    ?.contact_id as string;

const url = (path: string) => `${api.base}${path}`;
const send = (method: string, cookie: string, path: string, body?: unknown, key = uuidv7()) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': key,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const payload = (ids: string[], stage: string) => ({ action: 'change_stage', ids, stage_id: stage });
interface Preview {
  would_change: number;
  would_skip: number;
  reasons: Record<string, number>;
}
async function preview(cookie: string, body: unknown): Promise<Preview> {
  const res = await send('POST', cookie, PREVIEW, body);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(201);
  return out as Preview;
}
async function apply(cookie: string, body: unknown): Promise<string> {
  const res = await send('POST', cookie, BASE, body);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(202);
  return out.id as string;
}
async function job(cookie: string, id: string) {
  const res = await read(cookie, `${JOBS}/${id}`);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(200);
  return out as { state: string; planned: number; changed: number; skipped: number; failed: number };
}
interface Item {
  inquiry_id: string;
  outcome: string;
  code: string | null;
}
async function items(cookie: string, id: string): Promise<Item[]> {
  const res = await read(cookie, `${JOBS}/${id}/items?limit=200`);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(200);
  return out.data as Item[];
}
const outcomes = (list: Item[]) => Object.fromEntries(list.map((i) => [i.inquiry_id, i.outcome]));

type JobRow = {
  state: string;
  planned: number;
  changed: number;
  skipped: number;
  failed: number;
  finished_at: Date | null;
};
const jobRow = async (w: World, id: string) =>
  (
    await q<JobRow>(
      w,
      sql`select state, planned, changed, skipped, failed, finished_at from inquiry.bulk_job where id = ${id}`,
    )
  )[0] as JobRow;
/** the outcomes of a job read straight from the table (no session: the clock may have moved far) */
const itemRows = (w: World, id: string) =>
  q<Item>(
    w,
    sql`select inquiry_id, outcome, code from inquiry.bulk_job_item where job_id = ${id} order by inquiry_id`,
  );
const workStates = async (w: World) =>
  (await q<{ state: string }>(w, sql`select state from platform.work_item where kind = ${BULK}`)).map(
    (r) => r.state,
  );
const pool = (reg: WorkRegistry, id: string) =>
  new WorkerPool(t.db, reg, clock, { pool: 'd', workerId: id, concurrency: 2 });
async function runWorker(reg = bulkReg): Promise<number> {
  let n = 0;
  for (let i = 0; i < 100; i++) {
    const got = await pool(reg, 'bulk-audit-run').runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('bulk work did not settle');
}
/** run the job until it is not running, moving the clock past any retry delay each round */
async function finishFar(w: World, id: string, reg = bulkReg, rounds = 8): Promise<JobRow> {
  for (let i = 0; i < rounds; i++) {
    await runWorker(reg);
    const row = await jobRow(w, id);
    if (row.state !== 'running') return row;
    clock.advance(600_000);
  }
  throw new Error('the job did not end');
}
const auditRows = (w: World, action: string) =>
  q<{ action: string; entity_type: string | null; entity_id: string | null; data: unknown }>(
    w,
    sql`select action, entity_type, entity_id, data from platform.audit_log where action = ${action} order by id`,
  );

/**
 * A trigger made by the superuser on a table, to make a statement fail or slow down on purpose. `when` is a plpgsql
 * boolean over NEW, `action` plpgsql statements. Returns the function that drops it. A sequence counts the calls (it
 * is not rolled back with the transaction).
 */
async function arm(table: string, when: string, action: string, event = 'update') {
  const pg = await t.raw('postgres');
  const tag = `audit_${++seq}_${uuidv7().replaceAll('-', '').slice(0, 10)}`;
  await pg.query(`create sequence public.${tag}_n`);
  await pg.query(`grant usage, select on sequence public.${tag}_n to public`);
  // the application role has no USAGE on schema public: the sequence is called by its oid, not by name
  const oid = (await pg.query<{ oid: string }>(`select 'public.${tag}_n'::regclass::oid::text as oid`))
    .rows[0]?.oid;
  await pg.query(`create function public.${tag}() returns trigger language plpgsql as $f$
    begin
      if ${when} then
        perform nextval(${oid}::oid::regclass);
        ${action}
      end if;
      return new;
    end $f$`);
  await pg.query(
    `create trigger ${tag} before ${event} on ${table} for each row execute function public.${tag}()`,
  );
  return {
    calls: async () => {
      const r = await pg.query<{ last_value: string; is_called: boolean }>(
        `select last_value::text, is_called from public.${tag}_n`,
      );
      return r.rows[0]?.is_called ? Number(r.rows[0].last_value) : 0;
    },
    drop: async () => {
      await pg.query(`drop trigger if exists ${tag} on ${table}`);
      await pg.query(`drop function if exists public.${tag}()`);
      await pg.query(`drop sequence if exists public.${tag}_n`);
    },
  };
}
const raise = (code: string, text = 'synthetic failure for a test') =>
  `raise exception '${text}' using errcode = '${code}';`;

// ---- M1: reads of a job are limited to the starter ----------------------------------------------------------------------

describe('M1 job and items reads are limited to the starter', () => {
  it('a member with inquiries.bulk + inquiries.view in one Location who did not start the job gets the 404 of an unknown id on the job and its items; the starter reads both', async () => {
    const w = await world('m1');
    const L2 = await extraLocation(w, 'Bulk audit second place');
    const l1Ids = await leads(w, 'M1 First Lead', 2);
    const l2Ids = await leads(w, 'M1 Second Lead', 2, L2);
    const contacted = await stageId(w, 'contacted');
    // the starter is an all-Locations admin; the job covers Locations L1 and L2
    const id = await apply(w.cookie, payload([...l1Ids, ...l2Ids], contacted));
    await finishFar(w, id);
    expect(await job(w.cookie, id)).toMatchObject({ state: 'done', planned: 4, changed: 4 }); // starter control
    expect(await items(w.cookie, id)).toHaveLength(4);

    // another member: the three permissions in L1 only (and bulk + manage there, so a 403 cannot be the reason)
    const other = await starter(
      w,
      ['locations.view', 'contacts.view'],
      [{ location: w.location, perms: ['inquiries.view', 'inquiries.manage', 'inquiries.bulk'] }],
    );
    // control: it can use the feature (preview of its own L1 record answers 201), so a 403/404 below is not a broken session
    expect((await preview(other.cookie, payload(l1Ids, contacted))).would_skip).toBe(2);
    for (const suffix of ['', '/items', '/items?limit=1']) {
      const get = (jobId: string) => capture(url(`${JOBS}/${jobId}${suffix}`), withSession(other.cookie));
      const real = await get(id);
      const unknown = await get(uuidv7());
      expect(unknown.status, `unknown id ${suffix}`).toBe(404);
      expect(real.status, `job of another starter ${suffix}: ${real.body}`).toBe(404);
      expect(stable(real), suffix).toEqual(stable(unknown));
      // no counters and no item ids in the answer
      expect(real.body).not.toMatch(/planned|changed|skipped|inquiry_id|outcome/);
      for (const i of [...l1Ids, ...l2Ids]) expect(real.body).not.toContain(i);
    }
    // the starter still reads its own job and items after all that
    expect((await job(w.cookie, id)).planned).toBe(4);
    expect(await items(w.cookie, id)).toHaveLength(4);
  });

  it('each member reads its own job: the one-Location member starts a job over its Location and reads it; the all-Locations admin, not its starter, gets the unknown-id 404', async () => {
    const w = await world('m1-own');
    const mine = await leads(w, 'M1 Own Lead', 2);
    const contacted = await stageId(w, 'contacted');
    const member = await starter(
      w,
      ['locations.view', 'contacts.view'],
      [{ location: w.location, perms: ['inquiries.view', 'inquiries.manage', 'inquiries.bulk'] }],
    );
    const id = await apply(member.cookie, payload(mine, contacted));
    await finishFar(w, id);
    expect(await job(member.cookie, id)).toMatchObject({ state: 'done', planned: 2, changed: 2 });
    expect(await items(member.cookie, id)).toHaveLength(2);
    for (const suffix of ['', '/items']) {
      const get = (jobId: string) => capture(url(`${JOBS}/${jobId}${suffix}`), withSession(w.cookie));
      const notMine = await get(id);
      expect(notMine.status, `admin reading a job it did not start ${suffix}: ${notMine.body}`).toBe(404);
      expect(stable(notMine)).toEqual(stable(await get(uuidv7())));
    }
  });

  it("another tenant's member gets the same 404 for the job and its items; that tenant's own job reads 200", async () => {
    const A = await world('m1-a');
    const B = await world('m1-b');
    const aIds = await leads(A, 'M1 A Lead', 1);
    const bIds = await leads(B, 'M1 B Lead', 1);
    const ja = await apply(A.cookie, payload(aIds, await stageId(A, 'contacted')));
    const jb = await apply(B.cookie, payload(bIds, await stageId(B, 'contacted')));
    await finishFar(A, ja);
    await finishFar(B, jb);
    expect((await job(B.cookie, jb)).state).toBe('done'); // B sees its own
    for (const suffix of ['', '/items']) {
      const get = (jobId: string) => capture(url(`${JOBS}/${jobId}${suffix}`), withSession(B.cookie));
      const foreign = await get(ja);
      expect(foreign.status).toBe(404);
      expect(stable(foreign)).toEqual(stable(await get(uuidv7())));
    }
  });
});

// ---- M2: failure handling in the worker ----------------------------------------------------------------------------------

describe('M2 failure handling in the worker', () => {
  it.each([
    ['40001', 'serialization_failure'],
    ['55P03', 'lock_not_available'],
    ['40P01', 'deadlock_detected'],
  ])(
    'a transient database error %s (%s) on one record does not mark that healthy record failed: the batch is retried and the record is changed once the error is gone',
    async (code) => {
      const w = await world(`m2a-${code}`);
      const ids = await leads(w, 'M2a Lead', 3);
      const contacted = await stageId(w, 'contacted');
      const flaky = ids[1] as string;
      const id = await apply(w.cookie, payload(ids, contacted));
      const trigger = await arm(
        'inquiry.inquiry',
        `new.id = '${flaky}'::uuid`,
        raise(code, 'synthetic transient'),
      );
      try {
        await runWorker();
        // retried later, not ended: the job is running, nothing is recorded as failed, the item waits for its retry
        const mid = await jobRow(w, id);
        expect(mid.state, 'a transient error must retry the batch, not end the job').toBe('running');
        expect(mid.failed).toBe(0);
        expect((await itemRows(w, id)).filter((i) => i.outcome === 'failed')).toEqual([]);
        expect(await workStates(w)).toEqual(['ready']);
        expect((await trigger.calls()) > 0, 'the trigger really fired').toBe(true);
      } finally {
        await trigger.drop();
      }
      clock.advance(600_000);
      const end = await finishFar(w, id);
      expect(end).toMatchObject({ state: 'done', planned: 3, changed: 3, failed: 0 });
      expect(outcomes(await itemRows(w, id))).toEqual(Object.fromEntries(ids.map((i) => [i, 'changed'])));
      expect((await rows(w, ids)).every((r) => r.stage_id === contacted)).toBe(true);
    },
  );

  it('every record failing with an ordinary error: the job ends (never left running) within 20 s of real time, no record is changed, and the failures are not retried one transaction per record', async () => {
    const w = await world('m2b');
    const ids = await fixtureLeads(w, 200);
    const contacted = await stageId(w, 'contacted');
    const before = await rows(w, ids);
    const trigger = await arm('inquiry.inquiry', `new.tenant_id = '${w.tenantId}'::uuid`, raise('XX000'));
    const started = performance.now();
    let end: JobRow;
    try {
      const id = await apply(w.cookie, payload(ids, contacted));
      end = await finishFar(w, id);
      const elapsed = performance.now() - started;
      expect(elapsed, `wall-clock ms for a job where every record fails`).toBeLessThan(20_000);
      expect(end.state).not.toBe('running');
      expect(['done', 'failed']).toContain(end.state);
      if (end.state === 'done') expect(end).toMatchObject({ planned: 200, changed: 0, failed: 200 });
      else expect(end.changed).toBe(0);
      const list = await itemRows(w, id);
      expect(list.filter((i) => i.outcome === 'changed')).toEqual([]);
      for (const i of list) expect(i.code ?? '').toMatch(SHORT_CODE);
      expect(JSON.stringify(list)).not.toContain('synthetic');
      expect(await rows(w, ids)).toEqual(before);
      // the work item reached an end state too (nothing left ready or claimed to run again later)
      expect((await workStates(w)).filter((s) => s === 'ready' || s === 'claimed')).toEqual([]);
      // bounded: a record that fails is not found by trying the records one transaction at a time (200 statements
      // that fail); a small bounded number of failing statements ends the batch
      expect(await trigger.calls(), 'failing statements issued for 200 records').toBeLessThan(100);
    } finally {
      await trigger.drop();
    }
  }, 60_000);

  it('a few failing records among many: the others are changed, exactly those fail with a short code and no error text, the counters add up', async () => {
    const w = await world('m2c');
    const ids = (await fixtureLeads(w, 60)).sort();
    const contacted = await stageId(w, 'contacted');
    const bad = [ids[3], ids[11], ids[27], ids[40], ids[59]] as string[];
    const trigger = await arm(
      'inquiry.inquiry',
      `new.id = any('{${bad.join(',')}}'::uuid[])`,
      raise('XX000', 'synthetic few failures'),
    );
    try {
      const id = await apply(w.cookie, payload(ids, contacted));
      const end = await finishFar(w, id);
      expect(end).toMatchObject({ state: 'done', planned: 60, changed: 55, failed: 5, skipped: 0 });
      expect(end.changed + end.skipped + end.failed).toBe(60);
      const list = await itemRows(w, id);
      expect(list).toHaveLength(60);
      expect(new Set(list.filter((i) => i.outcome === 'failed').map((i) => i.inquiry_id))).toEqual(
        new Set(bad),
      );
      expect(list.filter((i) => i.outcome === 'changed')).toHaveLength(55);
      for (const i of list.filter((x) => x.outcome === 'failed')) expect(i.code).toMatch(SHORT_CODE);
      expect(JSON.stringify(list)).not.toContain('synthetic');
      expect(JSON.stringify(await auditRows(w, 'inquiry.bulk_stage.item'))).not.toContain('synthetic');
      const after = await rows(w, ids);
      for (const r of after) expect(r.stage_id === contacted, r.id).toBe(!bad.includes(r.id));
    } finally {
      await trigger.drop();
    }
  });

  it('the handler stops between records when the work item aborts (the kind timeout): it does not keep moving records after the worker gave up on it', async () => {
    const w = await world('m2d');
    const ids = await fixtureLeads(w, 200);
    const contacted = await stageId(w, 'contacted');
    // a worker side with a short timeout on the same kind (its own registry, so no other test is affected)
    const fast = new WorkRegistry();
    fast.register(feedSequencerKind(clock, () => fast));
    registerInquiryKinds(fast, { clock, bus, reporting });
    Object.assign(fast.get(BULK), { timeoutMs: 1_000, leaseMs: 10_000 });
    expect(fast.get(BULK).timeoutMs).toBe(1_000); // the setting took
    // each record's update takes ~20 ms: 200 records need seconds, the timeout is 1 s
    const trigger = await arm(
      'inquiry.inquiry',
      `new.tenant_id = '${w.tenantId}'::uuid`,
      'perform pg_sleep(0.02);',
    );
    try {
      const id = await apply(w.cookie, payload(ids, contacted));
      await runWorker(fast); // returns once the worker has recorded the timeout
      const seen = await trigger.calls();
      expect(seen, 'some records were moved before the timeout').toBeGreaterThan(0);
      // wait until the background work stops moving records (no new call for 1.2 s), at most 25 s
      let last = -1;
      let idleSince = performance.now();
      const until = performance.now() + 25_000;
      while (performance.now() < until && performance.now() - idleSince < 1_200) {
        await new Promise((r) => setTimeout(r, 200));
        const now = await trigger.calls();
        if (now !== last) {
          last = now;
          idleSince = performance.now();
        }
      }
      expect(last, 'records still processed after the work item timed out').toBeLessThan(150);
      expect(
        (await jobRow(w, id)).state,
        'the aborted batch must not finish the job behind the worker',
      ).not.toBe('done');
    } finally {
      await trigger.drop();
    }
    // clean up: the retried work now completes with the normal worker
    clock.advance(600_000);
    const id = (await q<{ id: string }>(w, sql`select id from inquiry.bulk_job`))[0]?.id as string;
    expect(await finishFar(w, id)).toMatchObject({ state: 'done', changed: 200 });
  }, 90_000);
});

// ---- M3: retention hold --------------------------------------------------------------------------------------------------

describe('M3 retention hold', () => {
  const hold = (w: World, contactId: string) =>
    q(
      w,
      sql`insert into platform.retention_hold (entity_type, record_id, reason, review_on, placed_at)
          values ('contact', ${contactId}, 'dispute', '2027-06-01', ${clock.now()})`,
    );

  it("a held Contact's Inquiry is not_found like an unknown id in preview and in the job, never changed, without retention_hold.view; with it the record is processed", async () => {
    const w = await world('m3');
    const heldLead = await lead(w, 'M3 Held Lead');
    const openLead = await lead(w, 'M3 Open Lead');
    await hold(w, await contactOf(w, heldLead));
    const unknown = uuidv7();
    const contacted = await stageId(w, 'contacted');
    const initial = await stageId(w, 'new');
    const noHold = await starter(w, FULL);
    const ids = [heldLead, openLead, unknown];

    expect(await preview(noHold.cookie, payload(ids, contacted))).toMatchObject({
      would_change: 1, // the open one: not vacuous
      would_skip: 2,
      reasons: { not_found: 2 }, // the held one counts as an unknown id, not as not_permitted
    });
    const id = await apply(noHold.cookie, payload(ids, contacted));
    expect(await finishFar(w, id)).toMatchObject({ state: 'done', planned: 3, changed: 1, skipped: 2 });
    const list = await items(noHold.cookie, id);
    expect(outcomes(list)).toEqual({
      [heldLead]: 'not_found',
      [openLead]: 'changed',
      [unknown]: 'not_found',
    });
    const held = list.find((i) => i.inquiry_id === heldLead);
    const gone = list.find((i) => i.inquiry_id === unknown);
    expect({ outcome: held?.outcome, code: held?.code }).toEqual({
      outcome: gone?.outcome,
      code: gone?.code,
    });
    expect((await rows(w, [heldLead]))[0]?.stage_id).toBe(initial); // never changed
    expect((await rows(w, [openLead]))[0]?.stage_id).toBe(contacted);

    // with retention_hold.view the same record is processed like any other
    const holder = await starter(w, [...FULL, 'retention_hold.view']);
    expect(await preview(holder.cookie, payload([heldLead], contacted))).toMatchObject({
      would_change: 1,
      would_skip: 0,
    });
    const id2 = await apply(holder.cookie, payload([heldLead], contacted));
    expect(await finishFar(w, id2)).toMatchObject({ state: 'done', planned: 1, changed: 1 });
    expect(outcomes(await items(holder.cookie, id2))).toEqual({ [heldLead]: 'changed' });
    expect((await rows(w, [heldLead]))[0]?.stage_id).toBe(contacted);
  });

  it('the hold is checked again when the work runs: a hold placed after the apply makes the record not_found and unchanged', async () => {
    const w = await world('m3-late');
    const [a, b] = await leads(w, 'M3 Late Lead', 2);
    const noHold = await starter(w, FULL);
    const contacted = await stageId(w, 'contacted');
    const id = await apply(noHold.cookie, payload([a as string, b as string], contacted));
    await hold(w, await contactOf(w, a as string)); // placed between apply and run
    expect(await finishFar(w, id)).toMatchObject({ state: 'done', planned: 2, changed: 1, skipped: 1 });
    expect(outcomes(await items(noHold.cookie, id))).toEqual({
      [a as string]: 'not_found',
      [b as string]: 'changed',
    });
    expect((await rows(w, [a as string]))[0]?.stage_id).not.toBe(contacted);
  });
});

// ---- L1: the last attempt and stale attempts -----------------------------------------------------------------------------

describe('L1 a failed job leaves an audit row; a stale attempt cannot fail a finished job', () => {
  const FAILED = 'inquiry.bulk_stage.failed';

  it('when the last attempt fails the job, one audit row inquiry.bulk_stage.failed exists: entity = the job id, ids and codes only, no error text', async () => {
    const w = await world('l1');
    const ids = await leads(w, 'L1 Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const id = await apply(w.cookie, payload(ids, contacted));
    // every progress write of the job fails, except ending it `failed` (the technique of the last-attempt test)
    const trigger = await arm(
      'inquiry.bulk_job',
      `new.tenant_id = '${w.tenantId}'::uuid and new.state <> 'failed'`,
      raise('XX000', 'synthetic stop'),
    );
    try {
      await runWorker();
      expect((await jobRow(w, id)).state).toBe('running');
      expect(await auditRows(w, FAILED), 'no failed audit row before the last attempt').toEqual([]);
      const pg = await t.raw('postgres');
      const last = registry.get(BULK).retry.maxAttempts - 1;
      await pg.query(
        'update platform.work_item set failures = $3, attempt = $3, not_before = $4 where tenant_id = $1 and kind = $2',
        [w.tenantId, BULK, last, clock.now()],
      );
      await runWorker();
      expect((await jobRow(w, id)).state).toBe('failed');
      const log = await auditRows(w, FAILED);
      expect(log, `audit rows ${FAILED}`).toHaveLength(1);
      expect(log[0]?.entity_id).toBe(id);
      // ids and codes only: every value is a number or a short code / id, nothing like an error message
      const leaves: unknown[] = [];
      const walk = (v: unknown): void => {
        if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
        else leaves.push(v);
      };
      walk(log[0]?.data);
      for (const v of leaves) {
        expect(typeof v === 'number' || (typeof v === 'string' && SHORT_CODE.test(v)), String(v)).toBe(true);
      }
      expect(JSON.stringify(log)).not.toContain('synthetic');
    } finally {
      await trigger.drop();
    }
  });

  it('a stale attempt cannot fail a job a newer attempt already finished: the job stays done, with its counters and end time, and no failed audit row is written', async () => {
    const w = await world('l1-stale');
    const ids = await leads(w, 'L1 Stale Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const id = await apply(w.cookie, payload(ids, contacted));
    const done = await finishFar(w, id);
    expect(done).toMatchObject({ state: 'done', changed: 3 }); // the newer attempt finished it
    // the older attempt comes back as the LAST attempt and fails (completing its item is made to fail)
    const pg = await t.raw('postgres');
    const last = registry.get(BULK).retry.maxAttempts - 1;
    const trigger = await arm(
      'platform.work_item',
      `new.tenant_id = '${w.tenantId}'::uuid and new.kind = '${BULK}' and new.state = 'done'`,
      raise('XX000', 'synthetic stale'),
    );
    try {
      const reset = await pg.query(
        `update platform.work_item set state = 'ready', not_before = $3, claimed_by = null, claimed_at = null,
                lease_until = null, finished_at = null, failures = $4, attempt = $4
          where tenant_id = $1 and kind = $2`,
        [w.tenantId, BULK, clock.now(), last],
      );
      expect(reset.rowCount).toBe(1);
      await runWorker();
      expect(
        await trigger.calls(),
        'the stale attempt really reached its failing completion',
      ).toBeGreaterThan(0);
    } finally {
      await trigger.drop();
    }
    expect(await jobRow(w, id)).toEqual(done);
    expect(await auditRows(w, FAILED)).toEqual([]);
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job_item where job_id = ${id}`)).toBe(3);
    expect((await job(w.cookie, id)).state).toBe('done');
  });
});
