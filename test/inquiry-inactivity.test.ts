// Inquiry inactivity rule (M1-11b; PADR-052, 049, 005): the tenant parameter `inquiry.inactivity_days` (platform
// bounds 7-365, dental template 90 in 30-180), a preview of what a change would close, and the apply that either
// closes going forward only (forward: the daily sweep closes by greatest(last_activity_at, effective_from)) or
// closes the previewed backlog (backlog: a paced work kind, batches of 200, origin parameter_change, no business
// events, rollups refreshed by markDirtyFor). Acceptance: the bulk preview matches what the change then does.
// Plus the five new problem codes over HTTP, the permission, isolation (404 byte-identical, forged work items, RLS,
// composite keys) and three races (5 rounds each). Synthetic data only.
//
// Written from the spec (scratchpad m1-11b-spec.md) before the code. Names it assumes beyond the spec (aligned with the
// builder's choices):
//  * ensureInactivitySweep(tx, registry, clock, correlationId): enqueues a sweep due now when none waits or ran in 24 h.
//  * registerInquiryKinds(registry, { clock, bus, reporting }) registers inquiry.inactivity_sweep and
//    inquiry.inactivity_backlog_close (like registerContactKinds); the composition root calls it in main and worker.
//  * ParameterCatalogue#checkTemplate(key, { default, min, max }) throws when a template's range is outside the
//    registered platform bounds (what "throws at startup" runs).
//  * registerInquiryRoutes mounts the inactivity routes with the dental template (90, 30-180) unless another one is
//    injected; GET /v1/inquiry-settings/inactivity answers { days, min, max, platform_min, platform_max, version, mode,
//    effective_from }.
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInactivitySweep,
  ensureInquirySetup,
  type InquiryCtx,
  inactivityBacklogKind,
  moveStage,
  registerInquiryKinds,
  registerInquiryPermissions,
  registerInquiryRoutes,
  touchInquiry,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { removeMembership } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { ParameterCatalogue } from '../src/platform/parameters/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  REPORTING_POOL,
  type Reporting,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import {
  claim,
  enqueue,
  validateKind,
  type WorkContext,
  WorkerPool,
  WorkRegistry,
} from '../src/platform/work/index.ts';
// ----------------------------------------------------------------------------------------------------------------------
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const DAY = 86_400_000;
const KEY = 'inquiry.inactivity_days';
const SWEEP = 'inquiry.inactivity_sweep';
const BACKLOG = 'inquiry.inactivity_backlog_close';
const ORDERING = 'inquiry.inactivity';
const REF_TYPE = 'inquiry_inactivity_change';
const BATCH = 200;
const NEW_CODES = {
  parameter_out_of_bounds: 422,
  preview_expired: 409,
  preview_stale: 409,
  parameter_change_in_progress: 409,
  inactivity_target_missing: 409,
} as const;
const PERMS = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'inquiries.view',
  'inquiries.manage',
  'inquiry_settings.manage',
];

let t: TestDb;
let api: ApiHarness;
let reporting: Reporting;
const clock = new TestClock('2026-11-09T08:00:00Z');
/** the runtime registry: API routes enqueue here; drains run every kind */
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
/** only the feed sequencer and the two inactivity kinds (real reporting): runs them without running recomputes */
const inqRegistry = new WorkRegistry();
/** mutation: the same kinds with a reporting whose markDirtyFor does nothing */
const mutRegistry = new WorkRegistry();
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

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
  inqRegistry.register(feedSequencerKind(clock, () => inqRegistry));
  registerInquiryKinds(inqRegistry, { clock, bus, reporting });
  const noMarks: Reporting = { ...reporting, markDirtyFor: async () => undefined };
  mutRegistry.register(feedSequencerKind(clock, () => mutRegistry));
  registerInquiryKinds(mutRegistry, { clock, bus, reporting: noMarks });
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

// ---- helpers ----------------------------------------------------------------------------------------------------------

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tenant: Tenant;
  tenantId: string;
  location: string;
  admin: string;
  cookie: string;
}

async function world(name: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Inactivity ${name}`);
  const admin = tenant.adminMembershipId as string;
  const w: World = {
    tenant,
    tenantId: tenant.tenantId,
    location: tenant.locationIds[0] as string,
    admin,
    cookie: await makeSession(t.db, tenant.tenantId, admin, clock.now(), PERMS),
  };
  // stages, lost reasons, sources and parameter version 1 (forward, 90 days)
  await run(w, (c) => ensureInquirySetup(c));
  return w;
}
/** a new session at the current clock (sessions end after an hour idle or a day overall) */
const fresh = async (w: World) => {
  w.cookie = await makeSession(t.db, w.tenantId, w.admin, clock.now(), PERMS);
  return w;
};
async function member(w: World, perms: string[]): Promise<{ id: string; cookie: string }> {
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
  return { id, cookie: await makeSession(t.db, w.tenantId, id, clock.now(), perms) };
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
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const errCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string; name?: string }).code ?? (e as Error).name;
  }
};

/** a synthetic Contact with one open Inquiry (through the module: events, feed) */
async function lead(w: World, name: string): Promise<string> {
  return run(w, async (c) => {
    const p = await createContact(c as ContactCtx, { name, locationId: w.location });
    return (await createInquiry(c, { contactId: p.id, locationId: w.location, patientKind: 'new' })).id;
  });
}
const leads = async (w: World, prefix: string, n: number) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await lead(w, `${prefix} ${i}`));
  return ids;
};
/** many open Inquiries of one Contact in one statement (fixtures for the batch tests; no events) */
async function bulk(w: World, n: number, lastActivity: Date): Promise<string[]> {
  const owner = await run(w, (c) =>
    createContact(c as ContactCtx, { name: `Bulk Owner ${uuidv7()}`, locationId: w.location }),
  );
  const now = clock.now();
  return t.db.withTenant(w.tenantId, async ({ db }) => {
    const rows = (
      await sql<{ id: string }>`
        insert into inquiry.inquiry (contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at,
                                     created_at, updated_at)
        select ${owner.id}, ${w.location}, s.id, 'open', 'new', ${lastActivity}, ${now}, ${now}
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
/** last activity N days before now (crm_app may update last_activity_at) */
const backdate = (w: World, ids: string[], daysAgo: number) =>
  q(
    w,
    sql`update inquiry.inquiry set last_activity_at = ${new Date(clock.now().getTime() - daysAgo * DAY)}
        where id = any(${ids}::uuid[])`,
  );
const stageId = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.stage where key = ${key}`))[0]?.id as string;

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
const PREVIEW = '/v1/inquiry-settings/inactivity/preview';
const APPLY = '/v1/inquiry-settings/inactivity';
const previewRes = (w: World, days: number, cookie = w.cookie) => send('POST', cookie, PREVIEW, { days });
async function preview(w: World, days: number, cookie = w.cookie) {
  const res = await previewRes(w, days, cookie);
  expect([200, 201], `preview ${days}`).toContain(res.status);
  return (await res.json()) as { preview_id: string; would_close: number; as_of: string };
}
const applyRes = (
  w: World,
  previewId: string,
  mode: 'forward' | 'backlog',
  cookie = w.cookie,
  key = uuidv7(),
) => send('POST', cookie, APPLY, { preview_id: previewId, mode }, key);
async function apply(w: World, previewId: string, mode: 'forward' | 'backlog', cookie = w.cookie) {
  const res = await applyRes(w, previewId, mode, cookie);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(202);
  return body as { id: string; version: number };
}
/** asserts a problem response: status, code, and the contract's Problem schema */
const problem = async (res: Response, code: keyof typeof NEW_CODES | 'forbidden' | 'not_found') => {
  const body = await res.json();
  const status = (PROBLEMS as Record<string, { status: number }>)[code]?.status;
  expect({ status: res.status, code: body.code }).toEqual({ status, code });
  validate('Problem', body);
};

const changeRow = async (w: World, id: string) =>
  (
    await q<{
      state: string;
      planned: number;
      closed: number;
      skipped: number;
      version: number;
      mode: string;
      preview_id: string;
    }>(
      w,
      sql`select state, planned, closed, skipped, version, mode, preview_id from inquiry.inactivity_change
          where id = ${id}`,
    )
  )[0];
const previewIds = async (w: World, previewId: string) =>
  (
    await q<{ inquiry_id: string }>(
      w,
      sql`select inquiry_id from inquiry.inactivity_preview_item where preview_id = ${previewId} order by 1`,
    )
  ).map((r) => r.inquiry_id);
/** the Inquiries this change closed, from their stage history */
const closedBy = async (w: World, changeId: string) =>
  (
    await q<{ inquiry_id: string }>(
      w,
      sql`select inquiry_id from inquiry.stage_change where inactivity_change_id = ${changeId} order by 1`,
    )
  ).map((r) => r.inquiry_id);
const inquiryRow = async (w: World, id: string) =>
  (
    await q<{
      outcome: string;
      stage_id: string;
      outcome_reason: string | null;
      outcome_rule_version: number | null;
      outcome_rule_value: number | null;
      lost_reason_id: string | null;
      closed_at: Date | null;
      version: number;
    }>(
      w,
      sql`select outcome, stage_id, outcome_reason, outcome_rule_version, outcome_rule_value, lost_reason_id,
                 closed_at, version
          from inquiry.inquiry where id = ${id}`,
    )
  )[0];
const outcomes = async (w: World, ids: string[]) =>
  (
    await q<{ outcome: string }>(
      w,
      sql`select outcome from inquiry.inquiry where id = any(${ids}::uuid[]) order by id`,
    )
  ).map((r) => r.outcome);
const count = async (w: World, query: ReturnType<typeof sql>) =>
  Number((await q<{ n: string }>(w, query))[0]?.n);
const currentVersion = async (w: World) =>
  Number(
    (
      await q<{ v: number }>(
        w,
        sql`select max(version) as v from platform.parameter_version where key = ${KEY}`,
      )
    )[0]?.v,
  );

const pool = (reg: WorkRegistry, id: string) =>
  new WorkerPool(t.db, reg, clock, { pool: 'd', workerId: id, concurrency: 2 });
const inqPool = () => pool(inqRegistry, 'inactivity');
/** run the inactivity kinds until nothing is ready now (a rescheduled batch waits for the clock) */
async function runInactivity(reg = inqRegistry): Promise<number> {
  let n = 0;
  for (let i = 0; i < 100; i++) {
    const got = await pool(reg, 'inactivity-run').runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('inactivity work did not settle');
}
/** run a backlog change to its end: each batch reschedules 2 s later */
async function finish(w: World, changeId: string, reg = inqRegistry): Promise<number> {
  for (let i = 0; i < 30; i++) {
    await runInactivity(reg);
    if ((await changeRow(w, changeId))?.state !== 'running') return i;
    clock.advance(2_100);
  }
  throw new Error('the change did not finish');
}
const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'inact-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'inact-d' });
async function drainPool(p: () => WorkerPool): Promise<number> {
  let n = 0;
  for (let i = 0; i < 3000; i++) {
    const got = await p().runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('queue did not drain');
}
/** every pool of the runtime registry (events, feed, recomputes, inactivity kinds) until quiet */
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const n = (await drainPool(poolB)) + (await drainPool(poolD));
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}
const enqueueSweep = (w: World) =>
  t.db.withTenant(w.tenantId, (tx) =>
    enqueue(tx, registry, clock, { kind: SWEEP, orderingKey: ORDERING, correlationId: uuidv7() }),
  );
const outcomeRollup = async (w: World) =>
  q<{ period: string; location_id: string; values: Record<string, unknown> }>(
    w,
    sql`select period::text as period, location_id, "values" from platform.rollup
        where kind = 'inquiry_outcome' order by period, location_id`,
  );

// ---- the work kinds and the contract ---------------------------------------------------------------------------------

describe('the two work kinds declare everything (PADR-049)', () => {
  it('inquiry.inactivity_sweep: pool d, P3, ordering key required, never expires, holds when paused, retry 5, lease 120 s, timeout 60 s, platform_operations', () => {
    const k = registry.get(SWEEP);
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({
      pool: 'd',
      priority: 3,
      orderingKey: 'required',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
      leaseMs: 120_000,
      timeoutMs: 60_000,
      deadLetterOwner: 'platform_operations',
    });
    expect((k.expiry as { reason?: string }).reason).toBeTruthy();
  });

  it('inquiry.inactivity_backlog_close: the same, retry 10, and the same ordering key family', () => {
    const k = registry.get(BACKLOG);
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({
      pool: 'd',
      priority: 3,
      orderingKey: 'required',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
      leaseMs: 120_000,
      timeoutMs: 60_000,
      deadLetterOwner: 'platform_operations',
    });
    expect((k.expiry as { reason?: string }).reason).toBeTruthy();
  });
});

describe('the contract lists the five new problem codes', () => {
  it('each new code is in the problem registry with its status and in the Problem.code enum of api/openapi.yaml (oasdiff gate in GitHub CI)', () => {
    const text = readFileSync('api/openapi.yaml', 'utf8');
    for (const [code, status] of Object.entries(NEW_CODES)) {
      expect((PROBLEMS as Record<string, { status: number }>)[code]?.status, code).toBe(status);
      expect(text, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
    }
  });
});

// ---- the parameter and its bounds -------------------------------------------------------------------------------------

describe('the parameter inquiry.inactivity_days', () => {
  it('starts at version 1 = 90 days (forward) with the dental range 30-180, readable over HTTP', async () => {
    const w = await world('start');
    const res = await read(w.cookie, APPLY);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      days: 90,
      min: 30,
      max: 180,
      platform_min: 7,
      platform_max: 365,
      version: 1,
      mode: 'forward',
    });
    expect(new Date(body.effective_from).getTime()).toBeLessThanOrEqual(clock.now().getTime());
    // the store holds exactly one version, with the template range
    expect(
      await q(
        w,
        sql`select version, value, min_value, max_value, mode from platform.parameter_version where key = ${KEY}`,
      ),
    ).toEqual([{ version: 1, value: 90, min_value: 30, max_value: 180, mode: 'forward' }]);
    // seeding again adds nothing
    await run(w, (c) => ensureInquirySetup(c));
    expect(await currentVersion(w)).toBe(1);
  });

  it('bounds are enforced: a preview outside the template range (and the platform bounds) is 422 parameter_out_of_bounds; the edges pass', async () => {
    const w = await world('bounds');
    for (const days of [6, 7, 29, 181, 365, 366, 0, -1])
      await problem(await previewRes(w, days), 'parameter_out_of_bounds');
    for (const days of [30, 180]) expect((await preview(w, days)).would_close).toBe(0);
    // a non-integer is a validation error of the request, never a stored value
    expect((await previewRes(w, 45.5)).status).toBeGreaterThanOrEqual(400);
    expect(await currentVersion(w)).toBe(1);
  });

  it('the database refuses a value outside its own min..max, a malformed key, and any update or delete (append-only)', async () => {
    const w = await world('db-bounds');
    const now = clock.now();
    const ins = (key: string, version: number, value: number) =>
      q(
        w,
        sql`insert into platform.parameter_version (key, version, value, min_value, max_value, effective_from, mode, set_at)
            values (${key}, ${version}, ${value}, 30, 180, ${now}, 'forward', ${now})`,
      );
    expect(await pgCode(ins(KEY, 50, 181))).toBe('23514'); // check (value between min_value and max_value)
    expect(await pgCode(ins(KEY, 50, 29))).toBe('23514');
    expect(await pgCode(ins('Bad-Key', 50, 90))).toBe('23514');
    expect(await pgCode(ins(KEY, 1, 90))).toBe('23505'); // (tenant, key, version) is the key
    expect(await pgCode(q(w, sql`update platform.parameter_version set value = 31 where key = ${KEY}`))).toBe(
      '42501',
    );
    expect(await pgCode(q(w, sql`delete from platform.parameter_version where key = ${KEY}`))).toBe('42501');
    // positive control: a valid row inside the range is accepted
    expect(await pgCode(ins(KEY, 50, 120))).toBe('ok');
  });

  it('a template range outside the platform bounds throws (startup refuses it); a range inside them is accepted', () => {
    const catalogue = new ParameterCatalogue();
    catalogue.register({ key: KEY, platformMin: 7, platformMax: 365, unit: 'days' });
    expect(() => catalogue.checkTemplate(KEY, { default: 90, min: 30, max: 180 })).not.toThrow();
    for (const bad of [
      { default: 90, min: 5, max: 180 }, // below the platform minimum
      { default: 90, min: 30, max: 400 }, // above the platform maximum
      { default: 20, min: 30, max: 180 }, // default outside its own range
      { default: 90, min: 120, max: 60 }, // empty range
    ])
      expect(() => catalogue.checkTemplate(KEY, bad), JSON.stringify(bad)).toThrow();
    expect(() => catalogue.checkTemplate('inquiry.unknown_key', { default: 9, min: 7, max: 10 })).toThrow();
    expect(() =>
      new ParameterCatalogue().register({ key: 'Bad Key', platformMin: 1, platformMax: 2, unit: 'days' }),
    ).toThrow();
  });
});

// ---- backlog: the preview matches what the change does ----------------------------------------------------------------

describe('backlog close: the bulk preview matches what the change then does', () => {
  it('with nothing in between, the preview id set equals the closed id set and planned = closed', async () => {
    const w = await world('exact');
    const old = await leads(w, 'Exact Old Lead', 4);
    const recent = await leads(w, 'Exact Recent Lead', 2);
    const won = await lead(w, 'Exact Won Lead');
    const wonStage = await stageId(w, 'won');
    await run(w, (c) => moveStage(c, won, { stageId: wonStage }));
    await backdate(w, [...old, won], 100);
    await backdate(w, recent, 10);
    const before = Object.fromEntries(
      await Promise.all(old.map(async (id) => [id, (await inquiryRow(w, id))?.version])),
    );

    const p = await preview(w, 60);
    expect(p.would_close).toBe(4);
    expect(await previewIds(w, p.preview_id)).toEqual([...old].sort());
    // the preview changes nothing by itself
    expect(await outcomes(w, old)).toEqual(['open', 'open', 'open', 'open']);
    expect(await currentVersion(w)).toBe(1);

    const ch = await apply(w, p.preview_id, 'backlog');
    expect(ch.version).toBe(2);
    expect(await changeRow(w, ch.id)).toMatchObject({
      state: 'running',
      planned: 4,
      closed: 0,
      skipped: 0,
      mode: 'backlog',
    });
    // the backlog kind is enqueued in the apply transaction, with its ref and ordering key; no Membership on the item
    // (lead decision: the pool would drop it when the Membership goes; the handler re-checks started_by itself)
    expect(
      await q(
        w,
        sql`select kind, ref_type, ref_id, membership_id, ordering_key from platform.work_item where ref_id = ${ch.id}`,
      ),
    ).toEqual([
      { kind: BACKLOG, ref_type: REF_TYPE, ref_id: ch.id, membership_id: null, ordering_key: ORDERING },
    ]);

    await finish(w, ch.id);
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'done', planned: 4, closed: 4, skipped: 0 });
    expect(await closedBy(w, ch.id)).toEqual(await previewIds(w, p.preview_id));
    const target = await stageId(w, 'no_response');
    for (const id of old) {
      const r = await inquiryRow(w, id);
      expect(r).toMatchObject({
        outcome: 'lost',
        stage_id: target,
        outcome_reason: 'inactivity',
        outcome_rule_version: 2,
        outcome_rule_value: 60,
        lost_reason_id: null,
      });
      expect(r?.closed_at).not.toBeNull();
      // the close is a change of the record: its version moves (an editor holding the old one gets a stale answer)
      expect(r?.version).toBe((before[id] as number) + 1);
    }
    expect(await outcomes(w, recent)).toEqual(['open', 'open']);
    expect((await inquiryRow(w, won))?.outcome).toBe('won');
    // history rows carry the change, the rule version and value
    expect(
      await q(
        w,
        sql`select distinct outcome, outcome_reason, rule_version, rule_value from inquiry.stage_change
            where inactivity_change_id = ${ch.id}`,
      ),
    ).toEqual([{ outcome: 'lost', outcome_reason: 'inactivity', rule_version: 2, rule_value: 60 }]);
    // the parameter moved to version 2, value 60, mode backlog; the HTTP views agree
    expect(await read(w.cookie, APPLY).then((r) => r.json())).toMatchObject({
      days: 60,
      version: 2,
      mode: 'backlog',
    });
    const status = await read(w.cookie, `${APPLY}/changes/${ch.id}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: 'done', planned: 4, closed: 4, skipped: 0 });
  });

  it('with stage moves and touches in between, closed + skipped = planned and every skipped id is one that changed', async () => {
    const w = await world('between');
    const ids = await leads(w, 'Between Lead', 6);
    await backdate(w, ids, 120);
    const p = await preview(w, 90);
    expect(p.would_close).toBe(6);
    const [moved, touched, won] = ids as [string, string, string];
    const contacted = await stageId(w, 'contacted');
    const wonStage = await stageId(w, 'won');
    await run(w, (c) => moveStage(c, moved, { stageId: contacted }));
    await run(w, (c) => touchInquiry(c, touched));
    await run(w, (c) => moveStage(c, won, { stageId: wonStage }));
    const ch = await apply(w, p.preview_id, 'backlog');
    await finish(w, ch.id);
    const row = await changeRow(w, ch.id);
    expect(row).toMatchObject({ state: 'done', planned: 6, closed: 3, skipped: 3 });
    expect((row?.closed ?? 0) + (row?.skipped ?? 0)).toBe(row?.planned);
    const closed = await closedBy(w, ch.id);
    const skipped = (await previewIds(w, p.preview_id)).filter((id) => !closed.includes(id));
    expect(skipped.sort()).toEqual([moved, touched, won].sort());
    expect((await inquiryRow(w, moved))?.outcome).toBe('open');
    expect((await inquiryRow(w, touched))?.outcome).toBe('open');
    expect((await inquiryRow(w, won))?.outcome).toBe('won');
  });

  it('a backlog close emits no business event; its feed entries have origin parameter_change; one audit row per batch with counts only', async () => {
    const w = await world('no-events');
    const ids = await leads(w, 'Quiet Lead', 3);
    await backdate(w, ids, 200);
    await drain();
    const events = await count(w, sql`select count(*) as n from platform.business_event`);
    const p = await preview(w, 60);
    const ch = await apply(w, p.preview_id, 'backlog');
    await finish(w, ch.id);
    await drain();
    expect(await count(w, sql`select count(*) as n from platform.business_event`)).toBe(events);
    // the close is in the change feed, as a parameter change (never a user or system edit)
    const feed = await q<{ entity_id: string; origin: string }>(
      w,
      sql`select entity_id, origin from platform.change_entry
          where entity_type = 'inquiry' and entity_id = any(${ids}::uuid[]) and origin = 'parameter_change'`,
    );
    expect(feed.map((f) => f.entity_id).sort()).toEqual([...ids].sort());
    // no per-Inquiry audit rows for the close; the batch rows hold counts, never an Inquiry id
    const perInquiry = await count(
      w,
      sql`select count(*) as n from platform.audit_log where entity_id = any(${ids}::uuid[]) and action <> 'inquiry.created'`,
    );
    expect(perInquiry).toBe(0);
    const batchRows = await q<{ data: unknown }>(
      w,
      sql`select data from platform.audit_log where entity_id = ${ch.id}`,
    );
    expect(batchRows.length).toBeGreaterThanOrEqual(1);
    for (const r of batchRows) for (const id of ids) expect(JSON.stringify(r.data)).not.toContain(id);
  });

  it('inquiry_outcome is correct after a backlog close that emitted zero events (equals a full rebuild)', async () => {
    const w = await world('rollup');
    const ids = await leads(w, 'Rollup Lead', 4);
    await drain();
    const month = `${clock.now().toISOString().slice(0, 7)}-01`;
    expect((await outcomeRollup(w)).find((r) => r.period === month)?.values).toMatchObject({
      total: 4,
      open: 4,
    });
    await backdate(w, ids.slice(0, 3), 100);
    const ch = await apply(w, (await preview(w, 60)).preview_id, 'backlog');
    await drain(); // runs the backlog close and the recomputes it marked
    expect((await changeRow(w, ch.id))?.state).toBe('done');
    const current = await outcomeRollup(w);
    expect(current.find((r) => r.period === month)?.values).toEqual({
      total: 4,
      open: 1,
      won: 0,
      lost: 3,
      lostBy: { explicit: 0, inactivity: 3, automation: 0 },
      ruleVersions: [2],
    });
    await q(w, sql`delete from platform.rollup where kind = 'inquiry_outcome'`);
    await t.db.withTenant(w.tenantId, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await outcomeRollup(w)).toEqual(current);
  });

  it('mutation: without markDirtyFor the same close leaves inquiry_outcome stale (so the test above proves the marks)', async () => {
    const w = await world('rollup-mutation');
    const ids = await leads(w, 'Stale Lead', 3);
    await drain();
    const month = `${clock.now().toISOString().slice(0, 7)}-01`;
    await backdate(w, ids, 100);
    const ch = await apply(w, (await preview(w, 60)).preview_id, 'backlog');
    await finish(w, ch.id, mutRegistry); // the kind with a no-op markDirtyFor
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'done', closed: 3 });
    await drain();
    // the source changed, the rollup did not: no event and no mark means no recompute
    expect((await outcomeRollup(w)).find((r) => r.period === month)?.values).toMatchObject({
      open: 3,
      lost: 0,
    });
    await t.db.withTenant(w.tenantId, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect((await outcomeRollup(w)).find((r) => r.period === month)?.values).toMatchObject({
      open: 0,
      lost: 3,
      lostBy: { explicit: 0, inactivity: 3, automation: 0 },
    });
  });

  it('closes in batches of 200, rescheduling 2 s later each time, and finishes with closed = planned', async () => {
    const w = await world('batches');
    const n = 2 * BATCH + 50;
    const ids = await bulk(w, n, new Date(clock.now().getTime() - 200 * DAY));
    const p = await preview(w, 60);
    expect(p.would_close).toBe(n);
    const ch = await apply(w, p.preview_id, 'backlog');
    const item = async () =>
      (
        await q<{ state: string; not_before: Date }>(
          w,
          sql`select state, not_before from platform.work_item where ref_id = ${ch.id} and kind = ${BACKLOG}`,
        )
      )[0];
    await runInactivity();
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'running', closed: BATCH, skipped: 0 });
    const next = await item();
    expect(next?.state).toBe('ready');
    expect(new Date(next?.not_before ?? 0).getTime() - clock.now().getTime()).toBeGreaterThanOrEqual(1_900);
    // not before its time: nothing more happens until the clock moves
    await runInactivity();
    expect((await changeRow(w, ch.id))?.closed).toBe(BATCH);
    clock.advance(2_100);
    await runInactivity();
    expect((await changeRow(w, ch.id))?.closed).toBe(2 * BATCH);
    clock.advance(2_100);
    await runInactivity();
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'done', planned: n, closed: n, skipped: 0 });
    expect((await item())?.state).toBe('done');
    expect(await closedBy(w, ch.id)).toEqual(await previewIds(w, p.preview_id));
    expect(new Set(await outcomes(w, ids))).toEqual(new Set(['lost']));
  });

  it('a second run of the same change (a re-delivered item) closes nothing twice: closed + skipped stays = planned', async () => {
    const w = await world('rerun');
    const n = BATCH + 10;
    await bulk(w, n, new Date(clock.now().getTime() - 200 * DAY));
    const p = await preview(w, 60);
    const ch = await apply(w, p.preview_id, 'backlog');
    await runInactivity(); // first batch
    // the same work delivered again, alongside the original
    await t.db.withTenant(w.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: BACKLOG,
        refType: REF_TYPE,
        refId: ch.id,
        orderingKey: ORDERING,
        correlationId: uuidv7(),
      }),
    );
    await finish(w, ch.id);
    clock.advance(2_100);
    await runInactivity();
    const row = await changeRow(w, ch.id);
    expect(row).toMatchObject({ state: 'done', planned: n, closed: n, skipped: 0 });
    expect(await closedBy(w, ch.id)).toEqual(await previewIds(w, p.preview_id)); // one history row each
    expect(
      await q(
        w,
        sql`select state from platform.work_item where ref_id = ${ch.id} and state in ('ready', 'claimed')`,
      ),
    ).toEqual([]);
  });

  it('the Membership that started it is removed mid-run: the change is cancelled, what was closed stays closed, a later apply works', async () => {
    const w = await world('removed');
    const starter = await member(w, PERMS);
    const ids = await bulk(w, BATCH + 30, new Date(clock.now().getTime() - 200 * DAY));
    const ch = await apply(w, (await preview(w, 60, starter.cookie)).preview_id, 'backlog', starter.cookie);
    await runInactivity();
    expect((await changeRow(w, ch.id))?.closed).toBe(BATCH);
    await t.db.withTenant(w.tenantId, (tx) => removeMembership(tx, starter.id, clock.now()));
    clock.advance(2_100);
    await runInactivity();
    const row = await changeRow(w, ch.id);
    expect(row).toMatchObject({ state: 'cancelled', closed: BATCH });
    const states = await outcomes(w, ids);
    expect(states.filter((s) => s === 'lost')).toHaveLength(BATCH);
    expect(states.filter((s) => s === 'open')).toHaveLength(30);
    // cancelled is an end state, not a failure left for operations
    expect(
      await q(
        w,
        sql`select state from platform.work_item where ref_id = ${ch.id} and state in ('ready', 'claimed', 'dead')`,
      ),
    ).toEqual([]);
    // and it does not block the setting: a later apply is accepted (not parameter_change_in_progress)
    const next = await apply(w, (await preview(w, 90)).preview_id, 'forward');
    expect(next.version).toBe(3);
  });

  it('raising N reopens nothing', async () => {
    const w = await world('raise');
    const ids = await leads(w, 'Raise Lead', 2);
    await backdate(w, ids, 100);
    const ch = await apply(w, (await preview(w, 60)).preview_id, 'backlog');
    await finish(w, ch.id);
    expect(await outcomes(w, ids)).toEqual(['lost', 'lost']);
    const up = await apply(w, (await preview(w, 180)).preview_id, 'forward');
    expect(up.version).toBe(3);
    await enqueueSweep(w);
    await runInactivity();
    expect(await outcomes(w, ids)).toEqual(['lost', 'lost']);
    for (const id of ids) expect((await inquiryRow(w, id))?.outcome_rule_version).toBe(2);
  });
});

// ---- the five problem codes and the permission ------------------------------------------------------------------------

describe('problem codes and the permission over HTTP', () => {
  it('preview_stale, parameter_change_in_progress and inactivity_target_missing (and Idempotency-Key replays the apply)', async () => {
    const w = await world('codes');
    // preview_stale: another change landed after the preview was made
    const p1 = await preview(w, 60);
    const p2 = await preview(w, 90);
    await apply(w, p2.preview_id, 'forward');
    await problem(await applyRes(w, p1.preview_id, 'forward'), 'preview_stale');
    // parameter_change_in_progress: a backlog change is still running (not drained)
    const old = await leads(w, 'Codes Old Lead', 1);
    await backdate(w, old, 200);
    const p3 = await preview(w, 60);
    const key = uuidv7();
    const first = await applyRes(w, p3.preview_id, 'backlog', w.cookie, key);
    expect(first.status).toBe(202);
    const firstBody = await first.json();
    // the same Idempotency-Key replays the answer and starts nothing new
    const replay = await applyRes(w, p3.preview_id, 'backlog', w.cookie, key);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(firstBody);
    expect(
      await count(
        w,
        sql`select count(*) as n from inquiry.inactivity_change where preview_id = ${p3.preview_id}`,
      ),
    ).toBe(1);
    const p4 = await preview(w, 90); // made after the apply: its base version is current
    await problem(await applyRes(w, p4.preview_id, 'forward'), 'parameter_change_in_progress');
    await finish(w, firstBody.id);
    // inactivity_target_missing: no active stage is the inactivity target
    await q(w, sql`update inquiry.stage set retired_at = ${clock.now()} where is_inactivity_target`);
    const p5 = await preview(w, 60);
    const before = await currentVersion(w);
    await problem(await applyRes(w, p5.preview_id, 'backlog'), 'inactivity_target_missing');
    expect(await currentVersion(w)).toBe(before); // refused as a whole: no version, no change row
  });

  it('inquiry_settings.manage is required on every inactivity route (403); the holder gets through', async () => {
    const w = await world('perm');
    const p = await preview(w, 60);
    const ch = await apply(w, p.preview_id, 'forward');
    const editor = await member(w, ['locations.view', 'contacts.view', 'inquiries.view', 'inquiries.manage']);
    await problem(await previewRes(w, 60, editor.cookie), 'forbidden');
    await problem(
      await applyRes(w, (await preview(w, 90)).preview_id, 'forward', editor.cookie),
      'forbidden',
    );
    await problem(await read(editor.cookie, APPLY), 'forbidden');
    await problem(await read(editor.cookie, `${APPLY}/changes/${ch.id}`), 'forbidden');
    expect((await read(w.cookie, `${APPLY}/changes/${ch.id}`)).status).toBe(200);
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe('isolation', () => {
  it("B cannot read A's change or apply A's preview: 404, byte-identical to an unknown id; B's own work", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const a = await leads(A, 'Iso A Lead', 1);
    await backdate(A, a, 200);
    const pa = await preview(A, 60);
    const ca = await apply(A, pa.preview_id, 'forward');
    // B's own preview and change work on the same routes
    const pb = await preview(B, 60);
    const cb = await apply(B, pb.preview_id, 'forward');
    expect((await read(B.cookie, `${APPLY}/changes/${cb.id}`)).status).toBe(200);

    const get = (id: string) => capture(url(`${APPLY}/changes/${id}`), withSession(B.cookie));
    const foreign = await get(ca.id);
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(await get(uuidv7())));
    const post = (previewId: string) =>
      capture(url(APPLY), {
        method: 'POST',
        ...withSession(B.cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify({ preview_id: previewId, mode: 'backlog' }),
      });
    const applied = await post(pa.preview_id);
    expect(applied.status).toBe(404);
    expect(stable(applied)).toEqual(stable(await post(uuidv7())));
    // nothing moved in A or B
    expect(await currentVersion(A)).toBe(2);
    expect(await currentVersion(B)).toBe(2);
    expect(await outcomes(A, a)).toEqual(['open']);
  });

  it("a forged backlog item in B pointing at A's change goes dead with a clean code and touches nothing", async () => {
    const A = await world('forge-a');
    const B = await world('forge-b');
    const a = await leads(A, 'Forge A Lead', 2);
    await backdate(A, a, 200);
    const ca = await apply(A, (await preview(A, 60)).preview_id, 'backlog');
    // hold A's real item so only the forged one can run
    const pg = await t.raw('postgres');
    await pg.query(
      `update platform.work_item set not_before = now() + interval '10 years' where tenant_id = $1 and ref_id = $2`,
      [A.tenantId, ca.id],
    );
    const forged = await t.db.withTenant(B.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: BACKLOG,
        refType: REF_TYPE,
        refId: ca.id,
        membershipId: B.admin,
        orderingKey: ORDERING,
        correlationId: uuidv7(),
      }),
    );
    const wrongRef = await t.db.withTenant(B.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: BACKLOG,
        refType: 'contact',
        refId: ca.id,
        orderingKey: `${ORDERING}.x`,
        correlationId: uuidv7(),
      }),
    );
    await runInactivity();
    for (const id of [forged, wrongRef]) {
      const [row] = await q<{ state: string; last_error_code: string | null }>(
        B,
        sql`select state, last_error_code from platform.work_item where id = ${id}`,
      );
      expect(row?.state, String(id)).toBe('dead');
      expect(row?.last_error_code ?? '').toMatch(/^[a-z][a-z_]{2,63}$/);
    }
    expect(await changeRow(A, ca.id)).toMatchObject({ state: 'running', closed: 0, skipped: 0 });
    expect(await outcomes(A, a)).toEqual(['open', 'open']);
    // positive control: A's own item, released, does the work
    await pg.query(`update platform.work_item set not_before = $3 where tenant_id = $1 and ref_id = $2`, [
      A.tenantId,
      ca.id,
      clock.now(),
    ]);
    await finish(A, ca.id);
    expect(await outcomes(A, a)).toEqual(['lost', 'lost']);
  });

  it("the kinds running in A's context touch only A", async () => {
    const A = await world('ctx-a');
    const B = await world('ctx-b');
    const a = await leads(A, 'Ctx A Lead', 2);
    const b = await leads(B, 'Ctx B Lead', 2);
    await backdate(A, a, 200);
    await backdate(B, b, 200);
    const bBefore = await q(B, sql`select row_to_json(x)::text as j from inquiry.inquiry x order by id`);
    const ca = await apply(A, (await preview(A, 60)).preview_id, 'backlog');
    await finish(A, ca.id);
    await enqueueSweep(A);
    await runInactivity();
    expect(await outcomes(A, a)).toEqual(['lost', 'lost']);
    expect(await q(B, sql`select row_to_json(x)::text as j from inquiry.inquiry x order by id`)).toEqual(
      bBefore,
    );
    expect(await currentVersion(B)).toBe(1);
    expect(
      await count(
        B,
        sql`select count(*) as n from inquiry.stage_change where inactivity_change_id is not null`,
      ),
    ).toBe(0);
  });

  it('the parameter, preview and change tables are invisible across tenants; B sees its own rows', async () => {
    const A = await world('rls-a');
    const B = await world('rls-b');
    const pa = await preview(A, 60);
    const ca = await apply(A, pa.preview_id, 'forward');
    const pb = await preview(B, 90);
    const cb = await apply(B, pb.preview_id, 'forward');
    const seen = async (w: World) => ({
      parameter: (
        await q<{ tenant_id: string }>(w, sql`select tenant_id from platform.parameter_version`)
      ).map((r) => r.tenant_id),
      preview: (await q<{ id: string }>(w, sql`select id from inquiry.inactivity_preview`)).map((r) => r.id),
      item: (
        await q<{ preview_id: string }>(w, sql`select preview_id from inquiry.inactivity_preview_item`)
      ).map((r) => r.preview_id),
      change: (await q<{ id: string }>(w, sql`select id from inquiry.inactivity_change`)).map((r) => r.id),
    });
    const inB = await seen(B);
    expect(new Set(inB.parameter)).toEqual(new Set([B.tenantId]));
    expect(inB.parameter.length).toBe(2); // its own two versions
    expect(inB.preview).toEqual([pb.preview_id]);
    expect(inB.change).toEqual([cb.id]);
    expect(inB.preview).not.toContain(pa.preview_id);
    expect(inB.item).not.toContain(pa.preview_id);
    expect(inB.change).not.toContain(ca.id);
    const inA = await seen(A);
    expect(inA.change).toEqual([ca.id]);
  });

  it("composite keys refuse a row in B that points at A's preview or change; B's own reference is accepted", async () => {
    const A = await world('fk-a');
    const B = await world('fk-b');
    const pa = await preview(A, 60);
    const ca = await apply(A, pa.preview_id, 'forward');
    const pb = await preview(B, 60);
    const later = await lead(B, 'Fk B Later Lead'); // not in B's preview
    const now = clock.now();
    const item = (previewId: string) =>
      q(
        B,
        sql`insert into inquiry.inactivity_preview_item (preview_id, inquiry_id) values (${previewId}, ${later})`,
      );
    expect(await pgCode(item(pa.preview_id))).toBe('23503');
    expect(await pgCode(item(pb.preview_id))).toBe('ok');
    const change = (previewId: string) =>
      q(
        B,
        sql`insert into inquiry.inactivity_change (preview_id, version, mode, planned, closed, skipped, state, started_by,
                                                     started_at, finished_at)
            values (${previewId}, 9, 'forward', 0, 0, 0, 'done', null, ${now}, ${now})`,
      );
    expect(await pgCode(change(pa.preview_id))).toBe('23503');
    const target = await stageId(B, 'no_response');
    const history = (changeId: string) =>
      q(
        B,
        sql`insert into inquiry.stage_change (inquiry_id, to_stage_id, outcome, outcome_reason, rule_version, rule_value,
                                              origin, changed_at, inactivity_change_id)
            values (${later}, ${target}, 'lost', 'inactivity', 2, 60, 'parameter_change', ${now}, ${changeId})`,
      );
    expect(await pgCode(history(ca.id))).toBe('23503');
    // and a row stamped with A's tenant id is refused by row level security
    expect(
      await pgCode(
        q(
          B,
          sql`insert into platform.parameter_version (tenant_id, key, version, value, min_value, max_value, effective_from, mode, set_at)
              values (${A.tenantId}, ${KEY}, 77, 90, 30, 180, ${now}, 'forward', ${now})`,
        ),
      ),
    ).toBe('42501');
  });
});

// ---- concurrency ------------------------------------------------------------------------------------------------------

describe('concurrency (5 rounds each; each fails if its lock is removed)', () => {
  it('a user stage move racing the backlog close on one Inquiry: exactly one wins and the counts reflect it', async () => {
    const w = await world('race-move');
    const contacted = await stageId(w, 'contacted');
    const seen = new Set<string>();
    for (let round = 0; round < 5; round++) {
      const [x] = await leads(w, `Race Move Lead ${round}`, 1);
      await backdate(w, [x as string], 200);
      const ch = await apply(w, (await preview(w, 60)).preview_id, 'backlog');
      const v = (await inquiryRow(w, x as string))?.version as number;
      // hold the Inquiry's row so the move and the close really meet at its lock, then let go
      const holder = await t.raw('postgres');
      await holder.query('begin');
      await holder.query('select 1 from inquiry.inquiry where tenant_id = $1 and id = $2 for update', [
        w.tenantId,
        x,
      ]);
      // even rounds queue the move at the lock first, odd rounds the close: both sides get to win
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const move = () =>
        errCode(run(w, (c) => moveStage(c, x as string, { stageId: contacted, expectedVersion: v })));
      const close = () => inqPool().runOnce();
      const racing =
        round % 2 === 0
          ? Promise.all([move(), pause(100).then(close)])
          : Promise.all([pause(100).then(move), close()]);
      await pause(250);
      await holder.query('commit');
      const [moved] = await racing;
      await finish(w, ch.id);
      const row = await changeRow(w, ch.id);
      const now = await inquiryRow(w, x as string);
      expect(row?.state, `round ${round}`).toBe('done');
      expect((row?.closed ?? 0) + (row?.skipped ?? 0), `round ${round}`).toBe(1);
      if (moved === 'ok') {
        expect([row?.closed, now?.outcome, now?.stage_id], `round ${round}`).toEqual([0, 'open', contacted]);
      } else {
        expect(row?.closed, `round ${round}: ${moved}`).toBe(1);
        expect(now?.outcome, `round ${round}`).toBe('lost');
      }
      seen.add(moved === 'ok' ? 'move' : 'close');
      if (process.env.RACE_SPLIT)
        console.log(`round ${round}: ${moved === 'ok' ? 'move' : `close (${moved})`}`);
    }
    expect(seen).toEqual(new Set(['move', 'close'])); // both orders really happened
  });

  it('two applies of the same preview: one 202, the other preview_stale or parameter_change_in_progress', async () => {
    const w = await world('race-apply');
    for (let round = 0; round < 5; round++) {
      const mode = round % 2 === 0 ? 'backlog' : 'forward';
      const before = await currentVersion(w);
      const p = await preview(w, 60 + round);
      const res = await Promise.all([applyRes(w, p.preview_id, mode), applyRes(w, p.preview_id, mode)]);
      const bodies = await Promise.all(res.map((r) => r.json()));
      expect(res.map((r) => r.status).sort(), `round ${round}`).toEqual([202, 409]);
      const loser = bodies[res.findIndex((r) => r.status === 409)];
      expect(['preview_stale', 'parameter_change_in_progress'], `round ${round}`).toContain(loser.code);
      expect(await currentVersion(w), `round ${round}`).toBe(before + 1);
      expect(
        await count(
          w,
          sql`select count(*) as n from inquiry.inactivity_change where preview_id = ${p.preview_id}`,
        ),
      ).toBe(1);
      const won = bodies[res.findIndex((r) => r.status === 202)];
      await finish(w, won.id);
    }
  });

  it('the sweep and the backlog close are never claimed together (one ordering key); another key is', async () => {
    for (let round = 0; round < 5; round++) {
      const w = await world(`race-order-${round}`);
      const old = await leads(w, `Order Lead ${round}`, 1);
      await backdate(w, old, 200);
      await enqueueSweep(w);
      await apply(w, (await preview(w, 60)).preview_id, 'backlog'); // the module enqueues the backlog close
      // positive control: an item of the same kind under another key may run beside them
      await t.db.withTenant(w.tenantId, (tx) =>
        enqueue(tx, registry, clock, {
          kind: SWEEP,
          orderingKey: `control.${round}`,
          correlationId: uuidv7(),
        }),
      );
      const opts = (workerId: string) => ({
        pool: 'd' as const,
        workerId,
        batch: 100,
        perTenantPerRound: 10,
        inflightCapPerTenant: 10,
        leaseMsByKind: new Map<string, number>([
          [SWEEP, 120_000],
          [BACKLOG, 120_000],
        ]),
        defaultLeaseMs: 60_000,
        now: clock.now(),
      });
      const [one, two] = await Promise.all([
        claim(t.db, opts(`order-1-${round}`)),
        claim(t.db, opts(`order-2-${round}`)),
      ]);
      const mine = [...one, ...two].filter((i) => i.tenantId === w.tenantId);
      const keyed = await q<{ id: string; ordering_key: string }>(
        w,
        sql`select id, ordering_key from platform.work_item where state = 'claimed'`,
      );
      expect(mine.length, `round ${round}`).toBe(keyed.length);
      expect(
        keyed.filter((k) => k.ordering_key === ORDERING),
        `round ${round}`,
      ).toHaveLength(1);
      expect(
        keyed.filter((k) => k.ordering_key === `control.${round}`),
        `round ${round}`,
      ).toHaveLength(1);
      // release the claims so later tests' drains are not held by these leases
      const pg = await t.raw('postgres');
      await pg.query(
        `update platform.work_item set state = 'dropped', finished_at = now() where tenant_id = $1 and state in ('claimed', 'ready')`,
        [w.tenantId],
      );
    }
  });
});

// ---- time: expiry, forward mode and the sweep (the clock only moves forward, so these come last) ---------------------

// ---- isolation-audit findings: stuck changes, wiring, arming (H1, M1, M2) ---------------------------------------------

/** a backlog change halfway: the first batch closed, the rest waits for its (rescheduled) work item */
async function halfway(name: string) {
  const w = await world(name);
  const ids = await bulk(w, BATCH + 10, new Date(clock.now().getTime() - 200 * DAY));
  const ch = await apply(w, (await preview(w, 60)).preview_id, 'backlog');
  await runInactivity();
  expect(await changeRow(w, ch.id)).toMatchObject({ state: 'running', closed: BATCH });
  return { w, ids, ch };
}
/** the change's work item ends behind the module's back: dead, dropped, or gone */
async function breakItem(w: World, changeId: string, how: 'dead' | 'dropped' | 'missing') {
  const pg = await t.raw('postgres');
  if (how === 'missing')
    await pg.query('delete from platform.work_item where tenant_id = $1 and ref_id = $2', [
      w.tenantId,
      changeId,
    ]);
  else
    await pg.query(
      `update platform.work_item set state = $3, finished_at = $4, lease_until = null, last_error_code = 'timeout'
       where tenant_id = $1 and ref_id = $2`,
      [w.tenantId, changeId, how, clock.now()],
    );
}

describe('a change whose work item is gone is reconciled to failed (audit H1)', () => {
  for (const how of ['dead', 'dropped', 'missing'] as const) {
    it(`item ${how}: the next apply marks the change failed and goes through (no 409 parameter_change_in_progress); closed stays closed`, async () => {
      const { w, ids, ch } = await halfway(`stuck-apply-${how}`);
      await breakItem(w, ch.id, how);
      const next = await apply(w, (await preview(w, 90)).preview_id, 'forward');
      expect(next.version).toBe(3);
      expect(await changeRow(w, ch.id)).toMatchObject({ state: 'failed', closed: BATCH });
      const states = await outcomes(w, ids);
      expect(states.filter((s) => s === 'lost')).toHaveLength(BATCH);
      expect(states.filter((s) => s === 'open')).toHaveLength(10);
      const status = await read(w.cookie, `${APPLY}/changes/${ch.id}`);
      expect(await status.json()).toMatchObject({ state: 'failed', closed: BATCH }); // visible to the admin
    });

    it(`item ${how}: ensureInactivitySweep marks the change failed; a new preview and apply then succeed`, async () => {
      const { w, ids, ch } = await halfway(`stuck-ensure-${how}`);
      await breakItem(w, ch.id, how);
      await t.db.withTenant(w.tenantId, (tx) => ensureInactivitySweep(tx, registry, clock, uuidv7()));
      expect(await changeRow(w, ch.id)).toMatchObject({ state: 'failed', closed: BATCH });
      expect((await apply(w, (await preview(w, 90)).preview_id, 'forward')).version).toBe(3);
      expect((await outcomes(w, ids)).filter((s) => s === 'lost')).toHaveLength(BATCH);
    });
  }

  it('positive control: a change whose item is only waiting (rescheduled) is NOT failed by an apply attempt or ensure', async () => {
    const { w, ch } = await halfway('stuck-control');
    await t.db.withTenant(w.tenantId, (tx) => ensureInactivitySweep(tx, registry, clock, uuidv7()));
    await problem(
      await applyRes(w, (await preview(w, 90)).preview_id, 'forward'),
      'parameter_change_in_progress',
    );
    expect((await changeRow(w, ch.id))?.state).toBe('running');
    await finish(w, ch.id);
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'done', closed: BATCH + 10 });
  });

  it('the last attempt fails before the handler knows its change (details() throws): the change ends failed, not running', async () => {
    const { w, ch } = await halfway('stuck-details');
    // the real backlog kind, run by the real pool, with a context whose details() throws
    const reg = new WorkRegistry();
    reg.register(feedSequencerKind(clock, () => reg));
    const real = inactivityBacklogKind({ clock, registry: reg, bus, reporting });
    reg.register({
      ...real,
      handler: (ctx: WorkContext) =>
        real.handler(
          new Proxy(ctx, {
            get(target, prop) {
              if (prop === 'details') return () => Promise.reject(new Error('details unavailable'));
              const v = Reflect.get(target, prop, target);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          }),
        ),
    });
    // this delivery is the last one the kind allows
    const pg = await t.raw('postgres');
    await pg.query(
      'update platform.work_item set failures = $3, attempt = $3, not_before = $4 where tenant_id = $1 and ref_id = $2',
      [w.tenantId, ch.id, real.retry.maxAttempts - 1, clock.now()],
    );
    clock.advance(2_100);
    await runInactivity(reg);
    const [item] = await q<{ state: string }>(
      w,
      sql`select state from platform.work_item where ref_id = ${ch.id}`,
    );
    expect(item?.state).toBe('dead');
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'failed', closed: BATCH });
  });
});

describe('composition root wiring (audit M1, M2; source checks: the app entry points cannot be started in a test)', () => {
  // the API's composition is src/app/compose.ts (main.ts only starts it: checked below)
  const main = readFileSync('src/app/compose.ts', 'utf8');
  const worker = readFileSync('src/app/worker.ts', 'utf8');

  it('the API and the worker both register the inactivity kinds; the worker arms the sweeps', () => {
    expect(readFileSync('src/app/main.ts', 'utf8')).toMatch(/composeApi\(/);
    expect(main).toMatch(/registerInquiryKinds\(/);
    expect(worker).toMatch(/registerInquiryKinds\(/);
    expect(worker).toMatch(/ensureInactivitySweep\b/);
  });

  it('one shared InactivityConfig: built once, handed to the routes and to the kinds in both processes', () => {
    // one construction site in src/app (a small shared module both entry points import counts as one)
    const built = readdirSync('src/app')
      .filter((f) => f.endsWith('.ts'))
      .reduce(
        (n, f) => n + [...readFileSync(`src/app/${f}`, 'utf8').matchAll(/\binactivityConfig\(/g)].length,
        0,
      );
    expect(built).toBe(1);
    for (const [name, text] of [
      ['main', main],
      ['worker', worker],
    ] as const) {
      const call = text.slice(text.indexOf('registerInquiryKinds('));
      expect(call.slice(0, call.indexOf(');')), `${name}: registerInquiryKinds gets the config`).toMatch(
        /\binactivity\b/,
      );
    }
    const routes = main.slice(main.indexOf('registerInquiryRoutes('));
    expect(routes.slice(0, routes.indexOf(');'))).toMatch(/\binactivity\b/);
  });

  it('arming sweeps tenant by tenant: one tenant that throws does not stop the others (try/catch per tenant, logged code)', () => {
    const src = [worker, readFileSync('src/modules/inquiry/inactivity-kinds.ts', 'utf8')].join('\n');
    const loop = /for\s*\([^)]*\)\s*\{[\s\S]{0,600}?try\s*\{[\s\S]{0,600}?ensureInactivitySweep\(/;
    expect(src).toMatch(loop);
    expect(src).toMatch(/catch[\s\S]{0,300}inquiry\.inactivity_arm_failed/);
  });
});

describe('previews expire', () => {
  it('a preview older than 24 h answers 409 preview_expired; the sweep deletes it and its items, a fresh one stays', async () => {
    const w = await world('expiry');
    const old = await leads(w, 'Expiry Lead', 2);
    await backdate(w, old, 200);
    const stale = await preview(w, 60);
    expect(stale.would_close).toBe(2);
    clock.advance(DAY + 3_600_000);
    await fresh(w);
    await problem(await applyRes(w, stale.preview_id, 'backlog'), 'preview_expired');
    const kept = await preview(w, 60);
    await enqueueSweep(w);
    await runInactivity();
    expect(await q(w, sql`select id from inquiry.inactivity_preview order by id`)).toEqual([
      { id: kept.preview_id },
    ]);
    expect(await previewIds(w, stale.preview_id)).toEqual([]);
    expect((await previewIds(w, kept.preview_id)).length).toBe(2);
  });
});

describe('forward mode: going forward only', () => {
  it('ensureInactivitySweep keeps one sweep per tenant per day: due now, none while one waits or ran in the last 24 h', async () => {
    const w = await world('daily');
    const ensure = () =>
      t.db.withTenant(w.tenantId, (tx) => ensureInactivitySweep(tx, registry, clock, uuidv7()));
    const waiting = () =>
      q<{ not_before: Date }>(
        w,
        sql`select not_before from platform.work_item where kind = ${SWEEP} and state in ('ready', 'claimed')`,
      );
    // two workers at once: exactly one enqueues
    expect((await Promise.all([ensure(), ensure()])).sort()).toEqual([false, true]);
    const due = await waiting();
    expect(due).toHaveLength(1);
    expect(new Date(due[0]?.not_before as Date).getTime()).toBeLessThanOrEqual(clock.now().getTime()); // due now
    expect(await ensure()).toBe(false); // one is waiting
    await runInactivity();
    // the sweep completes; it does not park itself until tomorrow (it would hold the ordering key)
    expect(await waiting()).toEqual([]);
    expect(await ensure()).toBe(false); // ran within the last 24 h
    clock.advance(DAY + 60_000);
    expect(await ensure()).toBe(true); // the next day
    expect(await waiting()).toHaveLength(1);
    await runInactivity();
  });

  it('a sweep that went dead within 24 h is not enqueued again until the day has passed (audit L6)', async () => {
    const w = await world('dead-sweep');
    const ensure = () =>
      t.db.withTenant(w.tenantId, (tx) => ensureInactivitySweep(tx, registry, clock, uuidv7()));
    expect(await ensure()).toBe(true);
    const pg = await t.raw('postgres');
    await pg.query(
      `update platform.work_item set state = 'dead', finished_at = $3, last_error_code = 'timeout', lease_until = null
       where tenant_id = $1 and kind = $2 and state = 'ready'`,
      [w.tenantId, SWEEP, clock.now()],
    );
    expect(await ensure()).toBe(false); // a dead sweep within the day counts: no retry storm
    clock.advance(DAY + 60_000);
    expect(await ensure()).toBe(true);
    await runInactivity();
  });

  it('closes nothing now; the sweep later closes only by greatest(last_activity_at, effective_from), emitting events', async () => {
    const w = await world('forward');
    const [longAgo, lately, touchedLater] = (await leads(w, 'Forward Lead', 3)) as [string, string, string];
    await backdate(w, [longAgo], 200);
    await backdate(w, [lately], 10);
    const p = await preview(w, 60);
    expect(p.would_close).toBe(1); // what a backlog close would do
    const ch = await apply(w, p.preview_id, 'forward');
    expect(await changeRow(w, ch.id)).toMatchObject({ state: 'done', mode: 'forward', closed: 0 });
    expect(await q(w, sql`select id from platform.work_item where ref_id = ${ch.id}`)).toEqual([]); // nothing enqueued
    // the sweep right away: nothing is older than N days counted from effective_from (mutation guard: a sweep that
    // ignored effective_from would close longAgo here)
    await enqueueSweep(w);
    await runInactivity();
    expect(await outcomes(w, [longAgo, lately, touchedLater].sort())).toEqual(['open', 'open', 'open']);
    // counted before the clock moves: a sweep that re-armed itself becomes due with the jump and may run first
    const events = await count(
      w,
      sql`select count(*) as n from platform.business_event where type = 'inquiry.stage_changed'`,
    );
    clock.advance(5 * DAY);
    await run(w, (c) => touchInquiry(c, touchedLater));
    clock.advance(56 * DAY + 3_600_000); // now - 60 days = effective_from + 1 day 1 hour
    await enqueueSweep(w);
    await runInactivity();
    for (const id of [longAgo, lately])
      expect(await inquiryRow(w, id)).toMatchObject({
        outcome: 'lost',
        outcome_reason: 'inactivity',
        outcome_rule_version: 2,
        outcome_rule_value: 60,
        lost_reason_id: null,
        stage_id: await stageId(w, 'no_response'),
      });
    expect((await inquiryRow(w, touchedLater))?.outcome).toBe('open');
    // daily closes are ordinary changes: business events (on-lost automations may fire), feed origin system
    expect(
      await count(
        w,
        sql`select count(*) as n from platform.business_event where type = 'inquiry.stage_changed'`,
      ),
    ).toBe(events + 2);
    const feed = await q<{ origin: string }>(
      w,
      sql`select distinct origin from platform.change_entry
          where entity_id = any(${[longAgo, lately]}::uuid[]) and origin <> 'user'`,
    );
    expect(feed).toEqual([{ origin: 'system' }]);

    // raising N afterwards reopens nothing, and the sweep under the new value closes nothing new today
    await fresh(w);
    await apply(w, (await preview(w, 180)).preview_id, 'forward');
    await enqueueSweep(w);
    await runInactivity();
    expect(await outcomes(w, [longAgo, lately])).toEqual(['lost', 'lost']);
    expect((await inquiryRow(w, touchedLater))?.outcome).toBe('open');
  });
});
