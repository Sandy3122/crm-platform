// GET /v1/reports/workflows (M7-11; PADR-052, 051): workflow runs grouped by month, workflow and version, state, reason,
// origin and chain depth, from the published run-fact view. Tenant-wide permissions (reports.view and workflows.view),
// ids and codes only, the group cap, tenant isolation. Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WORKFLOW_REPORT_MAX_ROWS } from '../src/platform/reporting/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let C: Tenant; // many groups
let keys: IdentityKeys;
let loc1: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const JUNE = '2026-06-01';
const JULY = '2026-07-01';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const people: Record<string, string> = {};
let seq = 0;
async function member(
  tenantId: string,
  label: string,
  tenantWide: string[],
  atLocation?: { id: string; perms: string[] },
) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (atLocation)
    await grantPermissions(
      t.db,
      tenantId,
      { kind: 'membership', id: m.membershipId },
      atLocation.perms,
      atLocation.id,
    );
  people[label] = await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), tenantWide);
}

interface RunSpec {
  version: number;
  state: 'waiting' | 'completed' | 'exited' | 'dropped';
  reason?: string;
  origin: string;
  depth?: number;
  at: string;
  n: number;
}
/** Runs written as the owner role (bypassing the engine), as the test support for waiting runs does. */
async function seedRuns(tenant: Tenant, name: string, runs: RunSpec[]): Promise<string> {
  const owner = await t.raw('postgres');
  try {
    const wf = await owner.query(
      `insert into platform.workflow (tenant_id, name, trigger_event, definition, created_at)
       values ($1, $2, 'seed.event', '{"steps":[]}'::jsonb, now()) returning id`,
      [tenant.tenantId, name],
    );
    const workflowId = wf.rows[0].id as string;
    for (const r of runs)
      for (let i = 0; i < r.n; i++)
        await owner.query(
          `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id,
             trigger_event_id, trigger_entity_version, origin, chain_depth, state, reason, correlation_id, created_at, updated_at)
           values ($1, $2, $3, 'booking', $4, $5, 1, $6, $7, $8, $9, $10, $11, $11)`,
          [
            tenant.tenantId,
            workflowId,
            r.version,
            uuidv7(),
            uuidv7(),
            r.origin,
            r.depth ?? 0,
            r.state,
            r.reason ?? null,
            uuidv7(),
            r.at,
          ],
        );
    return workflowId;
  } finally {
    await owner.end();
  }
}

let w1: string;
let w2: string;
beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock);
  A = await makeTenant(t.db, 'Runs A', 'AE');
  B = await makeTenant(t.db, 'Runs B', 'AE');
  C = await makeTenant(t.db, 'Runs C', 'AE');
  loc1 = A.locationIds[0] as string;
  w1 = await seedRuns(A, 'Reminder 24h', [
    { version: 1, state: 'completed', origin: 'user', at: '2026-06-05T08:00:00Z', n: 3 },
    {
      version: 1,
      state: 'dropped',
      reason: 'expired',
      origin: 'automation',
      at: '2026-06-06T08:00:00Z',
      n: 1,
    },
    { version: 2, state: 'completed', origin: 'user', at: '2026-06-20T08:00:00Z', n: 2 },
    { version: 2, state: 'completed', origin: 'user', at: '2026-07-03T08:00:00Z', n: 4 },
  ]);
  w2 = await seedRuns(A, 'Confirm by reply', [
    {
      version: 1,
      state: 'exited',
      reason: 'guard_failed',
      origin: 'integration',
      depth: 1,
      at: '2026-06-09T08:00:00Z',
      n: 1,
    },
  ]);
  await seedRuns(B, 'Other tenant flow', [
    { version: 1, state: 'completed', origin: 'user', at: '2026-06-05T08:00:00Z', n: 9 },
  ]);
  // more groups than the cap: one run per version
  const owner = await t.raw('postgres');
  try {
    const wf = await owner.query(
      `insert into platform.workflow (tenant_id, name, trigger_event, definition, created_at)
       values ($1, 'Many versions', 'seed.event', '{"steps":[]}'::jsonb, now()) returning id`,
      [C.tenantId],
    );
    await owner.query(
      `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id,
         trigger_event_id, trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
       select $1, $2, v, 'booking', gen_random_uuid(), gen_random_uuid(), 1, 'user', 0, 'completed', gen_random_uuid(),
              '2026-06-05T08:00:00Z', '2026-06-05T08:00:00Z' from generate_series(1, $3::int) v`,
      [C.tenantId, wf.rows[0].id, WORKFLOW_REPORT_MAX_ROWS + 5],
    );
  } finally {
    await owner.end();
  }

  const both = ['reports.view', 'workflows.view'];
  await member(A.tenantId, 'viewer', both);
  await member(A.tenantId, 'reports-only', ['reports.view']);
  await member(A.tenantId, 'workflows-only', ['workflows.view']);
  await member(A.tenantId, 'loc-scoped', ['workflows.view'], { id: loc1, perms: ['reports.view'] });
  await member(B.tenantId, 'viewer-b', both);
  await member(C.tenantId, 'viewer-c', both);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const runs = async (who: string, from = JUNE, to = JULY): Promise<Json> => {
  const res = await get(who, `/v1/reports/workflows?from=${from}&to=${to}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('WorkflowRunReport', body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const find = (body: Json, period: string, workflowId: string, version: number, state: string) =>
  body.data.find(
    (r: Json) =>
      r.period === period &&
      r.workflow_id === workflowId &&
      r.workflow_version === version &&
      r.state === state,
  );

describe('GET /v1/reports/workflows', () => {
  it('groups the runs by month, workflow and version, state, reason, origin and chain depth', async () => {
    const r = await runs('viewer');
    expect(find(r, JUNE, w1, 1, 'completed')).toEqual({
      period: JUNE,
      workflow_id: w1,
      workflow_name: 'Reminder 24h',
      workflow_version: 1,
      state: 'completed',
      reason: null,
      origin: 'user',
      chain_depth: 0,
      runs: 3,
    });
    expect(find(r, JUNE, w1, 1, 'dropped')).toMatchObject({
      reason: 'expired',
      origin: 'automation',
      runs: 1,
    });
    expect(find(r, JUNE, w1, 2, 'completed')?.runs).toBe(2);
    expect(find(r, JULY, w1, 2, 'completed')?.runs).toBe(4);
    expect(find(r, JUNE, w2, 1, 'exited')).toMatchObject({
      reason: 'guard_failed',
      origin: 'integration',
      chain_depth: 1,
    });
    // the counts add up to the runs in the table for the same months
    expect(r.data.reduce((n: number, x: Json) => n + x.runs, 0)).toBe(3 + 1 + 2 + 4 + 1);
    expect(r.truncated).toBe(false);
    // and equal to the runs in the table for the same months, counted directly
    const pg = await t.raw('postgres');
    try {
      const n = await pg.query(
        `select count(*)::int as n from platform.workflow_run
         where tenant_id = $1 and created_at >= '2026-06-01' and created_at < '2026-08-01'`,
        [A.tenantId],
      );
      expect(r.data.reduce((sum: number, x: Json) => sum + x.runs, 0)).toBe(n.rows[0].n);
    } finally {
      await pg.end();
    }
  });

  it('keeps to the months asked for, and says from which month run facts are kept', async () => {
    const june = await runs('viewer', JUNE, JUNE);
    expect(june.data.every((x: Json) => x.period === JUNE)).toBe(true);
    expect(june.data.reduce((n: number, x: Json) => n + x.runs, 0)).toBe(7);
    expect(june.data_as_of).toBe(clock.now().toISOString());
    expect(june.retained_from).toBe('2025-10-01'); // 13 months back from the clock's month
    expect((await runs('viewer', '2025-01-01', '2025-02-01')).data).toEqual([]);
  });

  it('carries ids, codes and counts only: no record id from the runs', async () => {
    const text = JSON.stringify(await runs('viewer'));
    expect(text).not.toMatch(/entity|booking|correlation|trigger/i);
  });

  it('needs reports.view AND workflows.view, both for the whole tenant', async () => {
    await problem(await get('reports-only', `/v1/reports/workflows?from=${JUNE}&to=${JULY}`), 'forbidden');
    await problem(await get('workflows-only', `/v1/reports/workflows?from=${JUNE}&to=${JULY}`), 'forbidden');
    // reports.view for one Location only is not enough: a workflow has no Location
    await problem(await get('loc-scoped', `/v1/reports/workflows?from=${JUNE}&to=${JULY}`), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/workflows?from=${JUNE}&to=${JULY}`)).status).toBe(401);
  });

  it('refuses a bad range with 400', async () => {
    for (const q of [
      'from=2026-06-15&to=2026-07-01',
      `from=${JULY}&to=${JUNE}`,
      `from=${JUNE}`,
      'from=2020-01-01&to=2026-06-01', // more than 36 months
    ])
      await problem(await get('viewer', `/v1/reports/workflows?${q}`), 'bad_request');
  });

  it("never shows another tenant's runs, in either direction", async () => {
    const b = await runs('viewer-b');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ workflow_name: 'Other tenant flow', runs: 9 });
    expect(JSON.stringify(await runs('viewer'))).not.toContain('Other tenant flow');
  });

  it('cuts at the group cap and says so', async () => {
    const c = await runs('viewer-c', JUNE, JUNE);
    expect(c.truncated).toBe(true);
    expect(c.data).toHaveLength(WORKFLOW_REPORT_MAX_ROWS);
  });
});
