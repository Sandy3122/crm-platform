// GET /v1/reports/lost-reasons (M7-15; PADR-052 05d, 034): lost leads by the reason code staff chose or the workflow version that
// closed them. Route behaviour over stored rows: the key split into a reason or a workflow, rows with nothing lost left out,
// a key this build does not know not drawn, "data as of", pending cells matched per key, the viewer's Location scope, the
// validator (304), tenant isolation and no personal data. The numbers' correctness on real commands is in the A6 proof
// file (A6.12). Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { INQUIRY_LOST, parseLostKey } from '../src/platform/reporting/index.ts';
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
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const JUNE = '2026-06-01';
const AS_OF_OLD = new Date('2026-11-10T03:00:00Z');
const AS_OF = new Date('2026-11-19T06:00:00Z');
const WF = '01900000-0000-7000-8000-00000000aaaa';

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

async function put(tenant: Tenant, locationId: string, dimension: string, lost: number, asOf: Date) {
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.rollup')
      .values({
        kind: INQUIRY_LOST.name,
        definition_version: INQUIRY_LOST.definitionVersion,
        period: JUNE,
        location_id: locationId,
        dimension,
        values: JSON.stringify({ lost }),
        data_as_of: asOf,
      })
      .execute();
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  api = await startApi(t.db, clock);
  A = await makeTenant(t.db, 'Lost A', 'AE');
  B = await makeTenant(t.db, 'Lost B', 'AE');
  loc1 = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  await put(A, loc1, 'reason:too_expensive', 5, AS_OF_OLD);
  await put(A, loc1, 'reason:no_answer', 0, AS_OF_OLD); // nothing lost any more: not drawn
  await put(A, loc1, `workflow:${WF}:3`, 2, AS_OF_OLD);
  await put(A, loc1, 'something_new:x', 9, AS_OF_OLD); // a key this build does not know: not drawn
  await put(A, loc2, 'reason:too_expensive', 4, AS_OF);
  await put(B, B.locationIds[0] as string, 'reason:other_tenant_reason', 99, AS_OF);

  await member(A.tenantId, 'viewer', ['reports.view']);
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: ['reports.view'] });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'viewer-b', ['reports.view']);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string, headers) });
const LOST = `/v1/reports/lost-reasons?from=${JUNE}&to=${JUNE}`;
const read = async (who: string, path = LOST): Promise<Json> => {
  const res = await get(who, path);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('LostReasonsReport', body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};

describe('parseLostKey', () => {
  it('reads a reason or a workflow version and nothing else', () => {
    expect(parseLostKey('reason:too_expensive')).toEqual({ reasonKey: 'too_expensive', workflow: null });
    expect(parseLostKey(`workflow:${WF}:3`)).toEqual({ reasonKey: null, workflow: { id: WF, version: 3 } });
    for (const bad of [
      '',
      'reason',
      'reason:',
      'reason:Bad Code',
      'workflow:x:1',
      `workflow:${WF}:`,
      'other:thing',
    ])
      expect(parseLostKey(bad)).toBeNull();
  });
});

describe('GET /v1/reports/lost-reasons', () => {
  it('splits the key into a reason or a workflow, leaves out empty and unknown keys, and says "data as of"', async () => {
    const r = await read('viewer');
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString());
    expect(r.data).toContainEqual({
      period: JUNE,
      location_id: loc1,
      reason_key: 'too_expensive',
      workflow: null,
      lost: 5,
      pending: false,
    });
    expect(r.data).toContainEqual({
      period: JUNE,
      location_id: loc1,
      reason_key: null,
      workflow: { id: WF, version: 3 },
      lost: 2,
      pending: false,
    });
    expect(r.data).toHaveLength(3); // two at the first Location, one at the second; the 0 and the unknown key are out
    expect(JSON.stringify(r)).not.toMatch(/revenue|amount|label|name/i);
  });

  it('covers only the Locations the viewer may report on, and their oldest time', async () => {
    const r = await read('loc2-viewer');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(r.data_as_of).toBe(AS_OF.toISOString());
  });

  it('marks only the key whose recompute is waiting', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: INQUIRY_LOST.name,
          definition_version: INQUIRY_LOST.definitionVersion,
          period: JUNE,
          location_id: loc1,
          dimension: 'reason:too_expensive',
          marked_at: clock.now(),
        })
        .execute();
    });
    const r = await read('viewer');
    const pending = r.data.filter((x: Json) => x.pending);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ reason_key: 'too_expensive', location_id: loc1 });
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
  });

  it('says null when there are no rows, and refuses without reports.view or with a bad range', async () => {
    expect(await read('viewer', '/v1/reports/lost-reasons?from=2025-01-01&to=2025-02-01')).toEqual({
      data_as_of: null,
      data: [],
    });
    await problem(await get('nobody', LOST), 'forbidden');
    expect((await fetch(`${api.base}${LOST}`)).status).toBe(401);
    await problem(
      await get('viewer', '/v1/reports/lost-reasons?from=2026-06-15&to=2026-06-15'),
      'bad_request',
    );
  });

  it("never shows another tenant's rows, in either direction", async () => {
    const b = await read('viewer-b');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ reason_key: 'other_tenant_reason', lost: 99 });
    expect(JSON.stringify(await read('viewer'))).not.toContain('other_tenant_reason');
  });

  it('answers 304 to a matching If-None-Match, and the validator differs for another scope', async () => {
    const tag = (await get('viewer', LOST)).headers.get('etag') as string;
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    const again = await get('viewer', LOST, { 'if-none-match': tag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect((await get('loc2-viewer', LOST)).headers.get('etag')).not.toBe(tag);
    expect((await get('nobody', LOST, { 'if-none-match': tag })).status).toBe(403);
  });
});
