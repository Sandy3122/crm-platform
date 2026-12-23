// Contact API (M1-05, PADR-013, 036, 040): contract, idempotency, field visibility, Location scope, and the A1 API
// pattern repeated for Contact: another tenant's id looks unknown (byte-identical 404, timing within noise);
// merged answers 301/409, erased 410. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { recordErasure } from '../src/platform/retention/index.ts';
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

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let cookieA: string;
let cookieB: string;
const registry: WorkRegistry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-04T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Contact API A', 'AE');
  B = await makeTenant(t.db, 'Contact API B', 'IN');
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const write = (
  cookie: string,
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
  key = uuidv7(),
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      'content-type': 'application/json',
      'idempotency-key': key,
      ...(method === 'PATCH' ? { 'if-match': '"1"' } : {}),
      ...extra,
    }),
    body: JSON.stringify(body),
  });
const read = (cookie: string, path: string) => fetch(url(path), withSession(cookie));
/** POST, then GET the Contact (a write returns only the id and version). `res` is the POST response. */
const create = async (cookie: string, body: Record<string, unknown>) => {
  const res = await write(cookie, 'POST', '/v1/contacts', body);
  const written = (await res.json()) as Record<string, any>;
  if (res.status !== 201) return { res, json: written };
  const got = await read(cookie, `/v1/contacts/${written.id}`);
  return { res, json: (await got.json()) as Record<string, any>, written };
};

describe('contract', () => {
  it('creates a Contact with contact points; responses match the OpenAPI schemas', async () => {
    const { res, json, written } = await create(cookieA, {
      name: 'Asha Rao',
      location_id: A.locationIds[0],
      contact_points: [
        { kind: 'phone', value: '050 123 4567', primary: true },
        { kind: 'email', value: 'Asha@Example.com' },
      ],
    });
    expect(res.status).toBe(201);
    expect(validate('ContactWritten', written)).toBe(true);
    expect(res.headers.get('location')).toBe(`/v1/contacts/${json.id}`);
    expect(validate('Contact', json)).toBe(true);
    expect(json.contact_points.map((p: any) => [p.kind, p.value, p.display])).toEqual(
      expect.arrayContaining([
        ['phone', '+971501234567', '050 123 4567'],
        ['email', 'asha@example.com', 'asha@example.com'],
      ]),
    );
    const got = await read(cookieA, `/v1/contacts/${json.id}`);
    expect(got.status).toBe(200);
    expect(validate('Contact', await got.json())).toBe(true);
    const list = await (await read(cookieA, '/v1/contacts')).json();
    expect(validate('ContactPage', list)).toBe(true);
    expect(list.data.some((c: any) => c.id === json.id)).toBe(true);
    expect(validate('Contact', { id: 'x' })).toBe(false); // the validator can fail
  });

  it('refuses an invalid phone with a field error and no value in the body', async () => {
    const { res, json } = await create(cookieA, {
      name: 'Bad Phone',
      location_id: A.locationIds[0],
      contact_points: [{ kind: 'phone', value: '12345' }],
    });
    expect(res.status).toBe(400);
    expect(validate('Problem', json)).toBe(true);
    expect(json.errors).toEqual([{ field: 'value', code: 'invalid_phone' }]);
    expect(JSON.stringify(json)).not.toContain('12345');
  });

  it('an India phone is shown in the India format', async () => {
    const { json } = await create(cookieB, {
      name: 'Ravi Test',
      location_id: B.locationIds[0],
      contact_points: [{ kind: 'phone', value: '98765 43210' }],
    });
    expect(json.contact_points[0].value).toBe('+919876543210');
    expect(json.contact_points[0].display).toBe('098765 43210');
  });

  it('a shared phone shows as shared on both Contacts', async () => {
    const mk = (name: string) =>
      create(cookieA, {
        name,
        location_id: A.locationIds[0],
        contact_points: [{ kind: 'phone', value: '0507770099' }],
      });
    const first = await mk('Family one');
    const second = await mk('Family two');
    expect(second.json.contact_points[0].shared).toBe(true);
    // the point is one, its id in an answer is one per Contact (M12-27)
    expect(second.json.contact_points[0].id).not.toBe(first.json.contact_points[0].id);
    const again = await (await read(cookieA, `/v1/contacts/${first.json.id}`)).json();
    expect(again.contact_points[0].shared).toBe(true);
  });
});

describe('idempotency, versions, updates', () => {
  it('requires an Idempotency-Key; a repeated key replays and creates one Contact', async () => {
    const missing = await fetch(url('/v1/contacts'), {
      method: 'POST',
      ...withSession(cookieA, { 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'No key' }),
    });
    expect(missing.status).toBe(400);
    const key = uuidv7();
    const a = await write(cookieA, 'POST', '/v1/contacts', { name: 'Once only' }, key);
    const b = await write(cookieA, 'POST', '/v1/contacts', { name: 'Once only' }, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect((await a.json()).id).toBe((await b.json()).id);
    const changed = await write(cookieA, 'POST', '/v1/contacts', { name: 'Other body' }, key);
    expect(changed.status).toBe(422);
  });

  it('updates with If-Match, bumps the version, and clears a nullable field with null', async () => {
    const { json } = await create(cookieA, { name: 'Update Me', preferred_language: 'ar' });
    const up = await write(cookieA, 'PATCH', `/v1/contacts/${json.id}`, {
      name: 'Updated',
      preferred_language: null,
    });
    expect(up.status).toBe(200);
    const body = await up.json();
    expect(validate('ContactWritten', body)).toBe(true);
    expect(body).toEqual({ id: json.id, version: 2 });
    const got = await read(cookieA, `/v1/contacts/${json.id}`);
    expect(got.headers.get('etag')).toBe('"2"');
    expect(await got.json()).toMatchObject({ name: 'Updated', preferred_language: null, version: 2 });
    const empty = await write(cookieA, 'PATCH', `/v1/contacts/${json.id}`, {}, uuidv7(), {
      'if-match': '"2"',
    });
    expect(empty.status).toBe(400);
  });

  it('If-Match is required (428), a stale one is 412 with the current ETag, and a bad one is 400', async () => {
    const { json } = await create(cookieA, { name: 'Match test' });
    const path = `/v1/contacts/${json.id}`;
    const none = await fetch(url(path), {
      method: 'PATCH',
      ...withSession(cookieA, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({ name: 'x' }),
    });
    expect(none.status).toBe(428);
    expect((await none.json()).code).toBe('precondition_required');
    expect((await write(cookieA, 'PATCH', path, { name: 'ok' })).status).toBe(200); // version 1 -> 2
    const stale = await write(cookieA, 'PATCH', path, { name: 'late' }); // still sends "1"
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"2"');
    expect(validate('Problem', await stale.json())).toBe(true);
    const bad = await write(cookieA, 'PATCH', path, { name: 'x' }, uuidv7(), { 'if-match': 'abc' });
    expect(bad.status).toBe(400);
    expect((await read(cookieA, path).then((r) => r.json())).name).toBe('ok');
  });
});

describe('permissions and Location scope', () => {
  it('needs contacts.view to read and contacts.manage to change', async () => {
    const m = await t.db.withTenant(A.tenantId, async () => A.adminMembershipId as string);
    expect(m).toBeTruthy();
    const { json } = await create(cookieA, { name: 'Perm test' });
    // a second membership would need an identity; use a service-client style check through grants instead
    const none = await fetch(url('/v1/contacts'), withSession(await makeOther(A, ['locations.view'])));
    expect(none.status).toBe(403);
    const viewOnly = await makeOther(A, ['locations.view', 'contacts.view']);
    expect((await read(viewOnly, `/v1/contacts/${json.id}`)).status).toBe(200);
    const denied = await write(viewOnly, 'PATCH', `/v1/contacts/${json.id}`, { name: 'x' });
    expect(denied.status).toBe(403);
    const denied2 = await write(viewOnly, 'POST', '/v1/contacts', { name: 'x' });
    expect(denied2.status).toBe(403);
  });

  it('a user limited to one Location sees only that Location, and a Contact elsewhere answers like an unknown one', async () => {
    const second = await t.db.withTenant(A.tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('platform.location')
        .values({ name: 'Second site', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const one = (await create(cookieA, { name: 'Site one', location_id: A.locationIds[0] })).json;
    const two = (await create(cookieA, { name: 'Site two', location_id: second })).json;
    const scoped = await makeOther(A, ['locations.view', 'contacts.view', 'contacts.manage'], second);
    const list = (await (await read(scoped, '/v1/contacts')).json()).data.map((c: any) => c.id);
    expect(list).toContain(two.id);
    expect(list).not.toContain(one.id);
    const hidden = await capture(url(`/v1/contacts/${one.id}`), withSession(scoped));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(scoped));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const move = await write(scoped, 'PATCH', `/v1/contacts/${two.id}`, { location_id: A.locationIds[0] });
    expect(move.status).toBe(403);
  });
});

describe('field visibility (PADR-036)', () => {
  it('a hidden custom field is left out for a viewer without permission, and a write to it is 403', async () => {
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, api.clock, permissions, actor, {
        entityType: 'contact',
        key: 'allergy_note',
        label: 'Allergy note',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      }),
    );
    const clinician = await makeOther(A, [...ALL, 'health_data.view']);
    const staff = await makeOther(A, ALL);
    const made = await write(clinician, 'POST', '/v1/contacts', {
      name: 'Field test',
      custom_fields: { allergy_note: 'synthetic' },
    });
    expect(made.status).toBe(201);
    const id = (await made.json()).id;
    expect((await (await read(clinician, `/v1/contacts/${id}`)).json()).custom_fields).toEqual({
      allergy_note: 'synthetic',
    });
    const seen = await (await read(staff, `/v1/contacts/${id}`)).json();
    expect(seen.custom_fields).toEqual({});
    expect(JSON.stringify(seen)).not.toContain('synthetic');
    const listBody = await (await read(staff, '/v1/contacts')).text();
    expect(listBody).not.toContain('synthetic');
    const denied = await write(staff, 'PATCH', `/v1/contacts/${id}`, {
      custom_fields: { allergy_note: 'x' },
    });
    expect(denied.status).toBe(403);
    expect((await denied.json()).code).toBe('field_not_permitted');
    const unknownKey = await write(staff, 'PATCH', `/v1/contacts/${id}`, { custom_fields: { nope: 1 } });
    expect(unknownKey.status).toBe(400);
    expect(await unknownKey.text()).not.toContain('nope');
  });
});

describe('idempotent replay never serves hidden data', () => {
  it('a write returns only the id and version, and a replay after a grant is revoked shows nothing more', async () => {
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, api.clock, permissions, actor, {
        entityType: 'contact',
        key: 'secret_note',
        label: 'Secret note',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      }),
    );
    const clinician = await makeOther(A, [...ALL, 'health_data.view']);
    const key = uuidv7();
    const body = {
      name: 'Replay test',
      custom_fields: { secret_note: 'synthetic-secret' },
      contact_points: [{ kind: 'email', value: 'replay@example.com' }],
    };
    const first = await write(clinician, 'POST', '/v1/contacts', body, key);
    const firstText = await first.text();
    expect(Object.keys(JSON.parse(firstText)).sort()).toEqual(['id', 'version']);
    expect(firstText).not.toContain('synthetic-secret');
    expect(firstText).not.toContain('replay@example.com');
    // the stored record in the idempotency table holds no personal data either
    const raw = await t.raw('postgres');
    const stored = await raw.query(
      'select response_body::text as b from platform.idempotency_record where tenant_id = $1',
      [A.tenantId],
    );
    expect(stored.rows.map((r) => r.b).join()).not.toContain('synthetic-secret');
    expect(stored.rows.map((r) => r.b).join()).not.toContain('replay@example.com');
    await raw.query("delete from iam.role_permission where permission = 'health_data.view'");
    const replay = await write(clinician, 'POST', '/v1/contacts', body, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.text()).toBe(firstText);
  });
});

describe('merged and erased', () => {
  it('a merged Contact reads as 301 to the survivor and refuses changes with 409; an erased one is 410', async () => {
    const keep = (await create(cookieA, { name: 'Survivor' })).json;
    const gone = (await create(cookieA, { name: 'Merged away' })).json;
    const erased = (await create(cookieA, { name: 'Erased one' })).json;
    await t.db.withTenant(A.tenantId, async (tx) => {
      await tx.db
        .updateTable('contact.contact')
        .set({ status: 'merged', merged_into: keep.id })
        .where('id', '=', gone.id)
        .execute();
      await tx.db
        .updateTable('contact.contact')
        .set({ status: 'erased' })
        .where('id', '=', erased.id)
        .execute();
      // the live ledger keeps the id for the erasure lag, which is what makes it 410 (then 404; M1-09)
      await recordErasure(
        { tx, clock: api.clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        undefined,
        { entityType: 'contact', recordId: erased.id },
      );
    });
    const g = await fetch(url(`/v1/contacts/${gone.id}`), { ...withSession(cookieA), redirect: 'manual' });
    expect(g.status).toBe(301);
    expect(g.headers.get('location')).toBe(`/v1/contacts/${keep.id}`);
    const gb = await g.json();
    expect(gb).toMatchObject({ code: 'record_merged', merged_into: keep.id, status: 301 });
    expect(validate('Problem', gb)).toBe(true);
    const w = await write(cookieA, 'PATCH', `/v1/contacts/${gone.id}`, { name: 'nope' });
    expect(w.status).toBe(409);
    expect((await w.json()).code).toBe('record_merged');
    const e = await read(cookieA, `/v1/contacts/${erased.id}`);
    expect(e.status).toBe(410);
    expect((await e.json()).code).toBe('record_erased');
    expect((await write(cookieA, 'PATCH', `/v1/contacts/${erased.id}`, { name: 'x' })).status).toBe(410);
    const list = await (await read(cookieA, '/v1/contacts?limit=200')).json();
    expect(list.data.map((c: any) => c.id)).not.toContain(gone.id);
  });
  it('the survivor id is shown only when the caller may see the survivor; a viewer without manage gets 403, not the status', async () => {
    const second = await t.db.withTenant(A.tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('platform.location')
        .values({ name: 'Merge site', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const survivor = (await create(cookieA, { name: 'Far survivor', location_id: A.locationIds[0] })).json;
    const loser = (await create(cookieA, { name: 'Near loser', location_id: second })).json;
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .updateTable('contact.contact')
        .set({ status: 'merged', merged_into: survivor.id })
        .where('id', '=', loser.id)
        .execute(),
    );
    const scoped = await makeOther(A, ['locations.view', 'contacts.view', 'contacts.manage'], second);
    const read1 = await fetch(url(`/v1/contacts/${loser.id}`), {
      ...withSession(scoped),
      redirect: 'manual',
    });
    expect(read1.status).toBe(404); // the survivor is outside this user's Location
    const w = await write(scoped, 'PATCH', `/v1/contacts/${loser.id}`, { name: 'x' });
    expect(w.status).toBe(409);
    expect(await w.json()).not.toHaveProperty('merged_into');
    const viewOnly = await makeOther(A, ['locations.view', 'contacts.view']);
    expect((await write(viewOnly, 'PATCH', `/v1/contacts/${loser.id}`, { name: 'x' })).status).toBe(403);
  });
});

describe('A1 API pattern for Contact: cross-tenant ids look unknown', () => {
  let mine: string;
  beforeAll(async () => {
    mine = (
      await create(cookieA, {
        name: 'Tenant A person',
        contact_points: [{ kind: 'email', value: 'a-person@example.com' }],
      })
    ).json.id;
  });

  it("tenant A's Contact id, an unknown id and a malformed id give byte-identical 404s to tenant B (read and write)", async () => {
    const foreign = await capture(url(`/v1/contacts/${mine}`), withSession(cookieB));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(cookieB));
    const malformed = await capture(url('/v1/contacts/not-an-id'), withSession(cookieB));
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    expect(foreign.body).not.toContain(mine);
    expect(foreign.body).not.toContain(A.tenantId);
    const patch = async (id: string) => {
      const res = await write(cookieB, 'PATCH', `/v1/contacts/${id}`, { name: 'hijack' });
      return stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
    };
    const pf = await patch(mine);
    const pu = await patch(uuidv7());
    expect(pf).toEqual(pu); // status, headers (apart from Date and X-Correlation-Id) and body
    expect(await patch('not-an-id')).toEqual(pu);
    expect(pf.status).toBe(404);
    // the Contact is untouched
    expect((await (await read(cookieA, `/v1/contacts/${mine}`)).json()).name).toBe('Tenant A person');
  });

  it("a list never holds another tenant's rows; a write cannot place a Contact in another tenant's Location", async () => {
    const list = await (await read(cookieB, '/v1/contacts?limit=200')).text();
    expect(list).not.toContain(mine);
    expect(list).not.toContain('a-person@example.com');
    const whole = async (res: Response) =>
      stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
    const res = await write(cookieB, 'POST', '/v1/contacts', {
      name: 'Wrong site',
      location_id: A.locationIds[0],
    });
    // refused like a Location that does not exist (same status, headers and body), never "it belongs to someone else"
    const unknown = await write(cookieB, 'POST', '/v1/contacts', {
      name: 'Wrong site',
      location_id: uuidv7(),
    });
    expect(res.status).toBe(400);
    expect(await whole(res)).toEqual(await whole(unknown));
    // the control: tenant B's own Location is accepted on the same route
    const own = await write(cookieB, 'POST', '/v1/contacts', {
      name: 'Right site',
      location_id: B.locationIds[0],
    });
    expect(own.status).toBe(201);
  });

  it('the median timing of the 404 cases stays within 5 ms of each other', async () => {
    const time = async (u: string) => {
      const t0 = performance.now();
      await (await fetch(u, withSession(cookieB))).arrayBuffer();
      return performance.now() - t0;
    };
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
    const foreignUrl = url(`/v1/contacts/${mine}`);
    const foreign: number[] = [];
    const unknown: number[] = [];
    const malformed: number[] = [];
    for (let i = 0; i < 5; i++) await time(foreignUrl);
    for (let i = 0; i < 40; i++) {
      foreign.push(await time(foreignUrl));
      unknown.push(await time(url(`/v1/contacts/${uuidv7()}`)));
      malformed.push(await time(url('/v1/contacts/not-an-id')));
    }
    expect(Math.abs(median(foreign) - median(unknown))).toBeLessThan(5);
    expect(Math.abs(median(malformed) - median(unknown))).toBeLessThan(5);
  });
});

/** A second Membership with its own session and these permissions (tenant-wide, or for one Location). */
async function makeOther(
  tenant: Awaited<ReturnType<typeof makeTenant>>,
  perms: string[],
  locationId?: string,
): Promise<string> {
  const identityId = await newIdentity();
  const membershipId = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: membershipId },
      perms,
      locationId,
    );
    return makeSession(t.db, tenant.tenantId, membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenant.tenantId, membershipId, api.clock.now(), perms);
}

async function newIdentity(): Promise<string> {
  const id = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${id}` })
      .execute();
  });
  return id;
}
