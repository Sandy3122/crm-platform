// Resource-to-Membership link (M2-08; PADR-033): PATCH /v1/scheduling/resources/{id} takes `membership_id` and
// `no_crm_user`, the GET shows both, and the list has the setup check `crm_link=missing`. Over HTTP on real PostgreSQL.
// Synthetic data only. No new Problem code: refusals are 400 bad_request with errors[].code.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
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
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let locA1: string;
let locUnite: string;
let admin: string;
let mgr1: string;
let viewer: string;
let adminB: string;
let adminMembership: string;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(platformPermissions());
const BOTH = ['scheduling.view', 'scheduling.manage'];
const BASE = '/v1/scheduling';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let seq = 0;
async function staff(tenant: Tenant, perms: string[], label: string, locationId?: string) {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  if (locationId)
    await grantPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: m.membershipId },
      perms,
      locationId,
    );
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    m.membershipId,
    api.clock.now(),
    locationId ? [] : perms,
  );
  return { membershipId: m.membershipId, cookie };
}
const person = async (tenant: Tenant = A) => (await staff(tenant, ['locations.view'], 'doc')).membershipId;

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerSchedulingRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      }),
  });
  A = await makeTenant(t.db, 'Link A', 'AE');
  B = await makeTenant(t.db, 'Link B', 'IN');
  locA1 = A.locationIds[0] as string;
  locUnite = await t.db.withTenant(A.tenantId, async ({ db }) => {
    const u = await db
      .insertInto('platform.location')
      .values({ name: 'Unite clinic', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: u.id, provider: 'unite' })
      .execute();
    return u.id;
  });
  const adminPerson = await staff(A, BOTH, 'admin');
  admin = adminPerson.cookie;
  adminMembership = adminPerson.membershipId;
  viewer = (await staff(A, ['scheduling.view'], 'viewer')).cookie;
  mgr1 = (await staff(A, BOTH, 'mgr1', locA1)).cookie;
  adminB = (await staff(B, BOTH, 'adminb')).cookie;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const call = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => call('GET', cookie, path);
const newResource = async (body: Json = {}): Promise<Json> => {
  const res = await call('POST', admin, `${BASE}/resources`, { name: `Dr ${++seq}`, ...body });
  expect(res.status).toBe(201);
  return res.json();
};
const patchWith = (cookie: string, r: Json, body: unknown, ifMatch = `"${r.version}"`) =>
  call('PATCH', cookie, `${BASE}/resources/${r.id}`, body, { 'if-match': ifMatch });
const patch = (r: Json, body: unknown) => patchWith(admin, r, body);
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  return body as { errors?: { field: string; code: string }[] };
};
const refused = async (res: Response, code: string) =>
  expect(((await problem(res, 'bad_request')).errors ?? []).map((e) => e.code)).toContain(code);
const auditOf = (resourceId: string) =>
  t.db.withTenant(A.tenantId, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .select(['action', 'data'])
      .where('entity_id', '=', resourceId)
      .orderBy('id')
      .execute(),
  );

describe('linking a person to their Membership', () => {
  it('a new resource has no link; PATCH sets it, bumps the version and shows it in GET', async () => {
    const r = await newResource();
    validate('BookableResource', r);
    expect(r).toMatchObject({ membership_id: null, no_crm_user: false, version: 1 });
    const m = await person();
    const res = await patch(r, { membership_id: m });
    expect(res.status).toBe(200);
    const after = await res.json();
    validate('BookableResource', after);
    expect(after).toMatchObject({ membership_id: m, no_crm_user: false, version: 2 });
    expect(res.headers.get('etag')).toBe('"2"');
    const read = await (await get(viewer, `${BASE}/resources/${r.id}`)).json();
    expect(read).toMatchObject({ membership_id: m, no_crm_user: false, version: 2 });
  });

  it('can be cleared with null, and a person can be marked "no CRM user"', async () => {
    const m = await person();
    const r = await newResource();
    const linked = await (await patch(r, { membership_id: m })).json();
    const cleared = await (await patch(linked, { membership_id: null })).json();
    expect(cleared).toMatchObject({ membership_id: null, no_crm_user: false });
    const marked = await (await patch(cleared, { no_crm_user: true })).json();
    expect(marked).toMatchObject({ membership_id: null, no_crm_user: true });
    // switching from the mark to a link in one request
    const m2 = await person();
    const switched = await (await patch(marked, { no_crm_user: false, membership_id: m2 })).json();
    expect(switched).toMatchObject({ membership_id: m2, no_crm_user: false });
  });

  it('refuses a Membership and "no CRM user" together, in one body or against the stored state', async () => {
    const m = await person();
    const r = await newResource();
    await refused(await patch(r, { membership_id: m, no_crm_user: true }), 'link_conflict');
    const marked = await (await patch(r, { no_crm_user: true })).json();
    await refused(await patch(marked, { membership_id: m }), 'link_conflict');
    // the refusals stored nothing: the person can still be linked
    expect((await patch(marked, { no_crm_user: false, membership_id: m })).status).toBe(200);
  });

  it('refuses a Membership that is already linked to another resource', async () => {
    const m = await person();
    const a = await newResource();
    const b = await newResource();
    expect((await patch(a, { membership_id: m })).status).toBe(200);
    await refused(await patch(b, { membership_id: m }), 'already_exists');
  });

  it('unknown, malformed, other-tenant, removed and non-staff Memberships are one and the same 400', async () => {
    const r = await newResource();
    const other = await person(B);
    const removed = await person();
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ status: 'removed', removed_at: new Date() })
        .where('id', '=', removed)
        .execute();
    });
    const tryWith = (membership_id: string) =>
      capture(`${api.base}${BASE}/resources/${r.id}`, {
        method: 'PATCH',
        ...withSession(admin, {
          'content-type': 'application/json',
          'idempotency-key': uuidv7(),
          'if-match': `"${r.version}"`,
        }),
        body: JSON.stringify({ membership_id }),
      });
    const unknown = await tryWith(uuidv7());
    expect(unknown.status).toBe(400);
    for (const id of [other, removed, 'not-a-uuid']) {
      const c = await tryWith(id);
      expect(c.status).toBe(400);
      expect(stable(c)).toEqual(stable(unknown));
    }
    expect(JSON.stringify(stable(unknown))).toContain('unknown_reference');
    const after = await (await get(admin, `${BASE}/resources/${r.id}`)).json();
    expect(after).toMatchObject({ membership_id: null, version: 1 }); // nothing stored
  });
});

describe('who may change the link', () => {
  it('nobody links a resource to their own Membership: 403, nothing stored', async () => {
    const r = await newResource();
    await problem(await patch(r, { membership_id: adminMembership }), 'forbidden');
    const read = await (await get(admin, `${BASE}/resources/${r.id}`)).json();
    expect(read).toMatchObject({ membership_id: null, version: 1 });
    // another person's Membership is fine
    expect((await patch(r, { membership_id: await person() })).status).toBe(200);
  });

  it('tenant-wide scheduling.manage only: a Location manager may rename the resource but not link it; a viewer may do neither', async () => {
    const m = await person();
    const r = await newResource({ location_id: locA1 });
    const renamed = await patchWith(mgr1, r, { name: 'Chair renamed' });
    expect(renamed.status).toBe(200);
    const r2 = await renamed.json();
    await problem(await patchWith(mgr1, r2, { membership_id: m }), 'forbidden');
    await problem(await patchWith(mgr1, r2, { no_crm_user: true }), 'forbidden');
    await problem(await patchWith(viewer, r2, { membership_id: m }), 'forbidden');
    const read = await (await get(admin, `${BASE}/resources/${r.id}`)).json();
    expect(read).toMatchObject({ membership_id: null, no_crm_user: false });
    expect((await patchWith(admin, r2, { membership_id: m })).status).toBe(200);
  });

  it("another tenant's resource and an unknown one answer the same 404; a stale or missing If-Match is 412 and 428", async () => {
    const m = await person();
    const r = await newResource();
    const asB = await capture(`${api.base}${BASE}/resources/${r.id}`, {
      method: 'PATCH',
      ...withSession(adminB, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ membership_id: m }),
    });
    const unknown = await capture(`${api.base}${BASE}/resources/${uuidv7()}`, {
      method: 'PATCH',
      ...withSession(adminB, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ membership_id: m }),
    });
    expect(asB.status).toBe(404);
    expect(stable(asB)).toEqual(stable(unknown));
    await problem(
      await patch(r, { membership_id: m }).then(() => patchWith(admin, r, { no_crm_user: true })),
      'precondition_failed',
    );
    await problem(
      await call('PATCH', admin, `${BASE}/resources/${r.id}`, { no_crm_user: true }),
      'precondition_required',
    );
  });

  it('a resource at an external (Unite) Location answers 422 and stores nothing', async () => {
    const m = await person();
    const r = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.bookable_resource')
        .values({ location_id: locUnite, name: `Unite chair ${++seq}` })
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow(),
    );
    await problem(await patch(r, { membership_id: m }), 'field_owned_by_external_system');
    const row = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.bookable_resource')
        .select('membership_id')
        .where('id', '=', r.id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.membership_id).toBeNull();
  });
});

describe('audit, feed and the setup check', () => {
  it('writes one audit row of ids and codes (no name) and a feed entry, and the version moves like any change', async () => {
    const m = await person();
    const r = await newResource({ name: 'Dr Auditable Name' });
    await patch(r, { membership_id: m });
    const rows = (await auditOf(r.id)).filter((x) => x.action === 'scheduling.resource.person_link_changed');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toEqual({ version: 2, membership_id: m, no_crm_user: 'false' });
    expect(JSON.stringify(rows)).not.toContain('Auditable');
    const feed = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'entity_version'])
        .where('entity_id', '=', r.id)
        .orderBy('entity_version')
        .execute(),
    );
    expect(feed.map((f) => [f.entity_type, Number(f.entity_version)])).toEqual([
      ['bookable_resource', 1],
      ['bookable_resource', 2],
    ]);
  });

  it('crm_link lists the resources that are neither linked nor marked (missing), the linked and the marked', async () => {
    const m = await person();
    const missing = await newResource({ name: 'Unlinked person' });
    const linked = await (await patch(await newResource(), { membership_id: m })).json();
    const marked = await (await patch(await newResource(), { no_crm_user: true })).json();
    const ids = async (q: string) => {
      const res = await get(viewer, `${BASE}/resources?limit=200&crm_link=${q}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      validate('BookableResourcePage', body);
      return body.data.map((x: Json) => x.id);
    };
    expect(await ids('missing')).toContain(missing.id);
    expect(await ids('missing')).not.toContain(linked.id);
    expect(await ids('missing')).not.toContain(marked.id);
    expect(await ids('linked')).toEqual(expect.arrayContaining([linked.id]));
    expect(await ids('linked')).not.toContain(marked.id);
    expect(await ids('none')).toEqual(expect.arrayContaining([marked.id]));
    expect(await ids('none')).not.toContain(missing.id);
    await problem(await get(viewer, `${BASE}/resources?crm_link=bogus`), 'bad_request');
  });

  it("the setup check never lists another tenant's resources", async () => {
    const bOnly = await (async () => {
      const res = await call('POST', adminB, `${BASE}/resources`, { name: 'B person' });
      return res.json();
    })();
    const seen = await (await get(viewer, `${BASE}/resources?limit=200&crm_link=missing`)).json();
    expect(seen.data.map((x: Json) => x.id)).not.toContain(bOnly.id);
  });
});
