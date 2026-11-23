// M5-05 admin routes and the M5-07 hosted-form settings, over HTTP on real PostgreSQL (written with the code by the
// builder; no separate test-writer run for this slice).
//
// Criteria:
//   * hosted forms: list, create (the server makes an unguessable key), change status, origins and the two limits;
//   * field maps of a hosted form and of a Meta Page's form: list, set (checked by kind; every Location named must be
//     the tenant's), remove; mapping a field removes its listed unmapped answers;
//   * unmapped answers with counts; samples only for a caller who also holds `contacts.view` tenant-wide;
//   * A1: tenant B cannot read or change tenant A's forms, maps or unmapped answers (the same 404 as an unknown id);
//   * 403 before 400; 400 for bad values; Idempotency-Key replays, and 422 for the same key with another body;
//   * audit rows hold ids and codes only (never a key, an origin, a target or a sample).
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import { registerFormSettingsRoutes } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, recordUnmapped } from '../src/platform/inbound/form-map-store.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  grantPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const HOSTED = '/v1/integrations/hosted-forms';
const ROUTES = '/v1/integrations/lead-ads/routes';
const clock = new TestClock('2026-11-23T10:00:00Z');
let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let A: Tenant;
let B: Tenant;
let admin: string;
let reader: string; // integrations.view + contacts.view
let viewer: string; // integrations.view only
let nobody: string;
let adminB: string;
let routeA: string;

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  const runtime = composeRuntime(t.db, clock);
  api = await startApi(t.db, clock, {
    registry: runtime.registry,
    permissions: buildPermissionCatalogue(),
    rateLimit: { uiPerMinute: 100_000, preAuthPerMinute: 100_000 },
    configure: (s) => registerFormSettingsRoutes(s.app, s.pipeline, { clock }),
  });
  A = await makeTenant(t.db, 'Form Settings A', 'AE');
  B = await makeTenant(t.db, 'Form Settings B', 'IN');
  const ALL = ['integrations.view', 'integrations.manage', 'contacts.view', 'locations.view'];
  admin = await caller(A.tenantId, ALL, 'admin');
  reader = await caller(A.tenantId, ['integrations.view', 'contacts.view'], 'reader');
  viewer = await caller(A.tenantId, ['integrations.view'], 'viewer');
  nobody = await caller(A.tenantId, ['locations.view'], 'nobody');
  adminB = await caller(B.tenantId, ALL, 'adminb');
  routeA = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1510001'));
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const call = (method: string, cookie: string, path: string, body?: unknown, key: string = uuidv7()) =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': key }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (cookie: string, path: string) => call('GET', cookie, path);
const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return c.body === '' ? undefined : JSON.parse(c.body);
};
const problem = (c: Captured, status: number, code: string): Json => {
  expect(c.status, c.body).toBe(status);
  const b = JSON.parse(c.body);
  expect(b.code).toBe(code);
  return b;
};
const ORIGIN = 'https://clinic-a.example.com';
const create = async (cookie = admin, body: Json = { allowed_origins: [ORIGIN] }) =>
  ok(await call('POST', cookie, HOSTED, body), 201);

/** An inbox entry of the source with unmapped answers (a Contact id so raw values are kept). */
async function unmapped(
  tenant: Tenant,
  source: { hostedFormId: string } | { routeId: string },
  formId: string,
  rows: { fieldKey: string; values: string[]; reason: 'no_mapping' | 'unknown_option' }[],
) {
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const e = await storeInboxEntry(
      tx,
      'hostedFormId' in source
        ? {
            hostedFormId: source.hostedFormId,
            system: 'hosted_form',
            vendorEventId: `${source.hostedFormId}:${uuidv7()}`,
            eventType: 'form.submitted',
            source: 'hosted_form',
          }
        : {
            routeId: source.routeId,
            system: 'meta_leadgen',
            vendorEventId: String(Date.now()) + String(++seq),
            eventType: 'leadgen',
          },
    );
    await recordUnmapped(tx, { source, formId, inboxId: e.id, contactId: uuidv7(), unmapped: rows });
  });
}

describe('hosted forms', () => {
  it('create: the server makes the key; list and get show it; defaults for the limits', async () => {
    const f = await create();
    expect(f.form_key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(f).toMatchObject({
      allowed_origins: [ORIGIN],
      rate_limit_per_minute: 60,
      rate_limit_per_source_per_minute: 10,
      status: 'active',
    });
    const other = await create();
    expect(other.form_key).not.toBe(f.form_key);
    const list = ok(await get(viewer, HOSTED), 200);
    expect(list.data.map((x: Json) => x.id)).toEqual(expect.arrayContaining([f.id, other.id]));
    expect(ok(await get(viewer, `${HOSTED}/${f.id}`), 200)).toEqual(f);
  });

  it('update: status, origins and limits; the key never changes', async () => {
    const f = await create();
    const body = {
      status: 'disabled',
      allowed_origins: ['https://www.clinic-a.example.com', 'http://localhost:5173'],
      rate_limit_per_minute: 30,
      rate_limit_per_source_per_minute: 3,
    };
    const u = ok(await call('PUT', admin, `${HOSTED}/${f.id}`, body), 200);
    expect(u).toEqual({ ...f, ...body });
  });

  it('refuses bad origins and limits with 400 (and stores nothing)', async () => {
    const before = ok(await get(admin, HOSTED), 200).data.length;
    for (const allowed_origins of [
      ['*'],
      ['null'],
      ['https://clinic-a.example.com/contact'],
      ['ftp://clinic-a.example.com'],
      ['http://clinic-a.example.com'],
      [ORIGIN, ORIGIN],
      [],
    ])
      problem(await call('POST', admin, HOSTED, { allowed_origins }), 400, 'bad_request');
    problem(
      await call('POST', admin, HOSTED, { allowed_origins: [ORIGIN], rate_limit_per_minute: 0 }),
      400,
      'bad_request',
    );
    problem(
      await call('POST', admin, HOSTED, { allowed_origins: [ORIGIN], form_key: 'chosen-key' }),
      400,
      'bad_request',
    );
    expect(ok(await get(admin, HOSTED), 200).data.length).toBe(before);
  });

  it('403 before 400: a viewer cannot create or change a form, even with a bad body', async () => {
    const f = await create();
    problem(await call('POST', viewer, HOSTED, { allowed_origins: [ORIGIN] }), 403, 'forbidden');
    problem(await call('POST', viewer, HOSTED, { nonsense: true }), 403, 'forbidden');
    problem(await call('PUT', viewer, `${HOSTED}/${f.id}`, { status: 'disabled' }), 403, 'forbidden');
    problem(await get(nobody, HOSTED), 403, 'forbidden');
    problem(await get(nobody, `${HOSTED}/${f.id}`), 403, 'forbidden');
  });

  it('Idempotency-Key: the same key and body replays one form; another body with that key is 422', async () => {
    const key = uuidv7();
    const before = ok(await get(admin, HOSTED), 200).data.length;
    const body = { allowed_origins: ['https://replay.example.com'] };
    const first = await call('POST', admin, HOSTED, body, key);
    const again = await call('POST', admin, HOSTED, body, key);
    expect(again.status).toBe(201);
    expect(again.headers.find(([k]) => k === 'idempotent-replayed')?.[1]).toBe('true');
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
    expect(ok(await get(admin, HOSTED), 200).data.length).toBe(before + 1);
    problem(
      await call('POST', admin, HOSTED, { allowed_origins: ['https://other.example.com'] }, key),
      422,
      'idempotency_key_reused',
    );
    const noKey = await capture(`${api.base}${HOSTED}`, {
      method: 'POST',
      ...withSession(admin, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
    problem(noKey, 400, 'idempotency_key_required');
  });
});

describe('field maps', () => {
  it('a hosted form: set (each kind), list, remove; a Location of another tenant is refused', async () => {
    const f = await create();
    const base = `${HOSTED}/${f.id}/field-maps`;
    const loc = A.locationIds[0] as string;
    // an Inquiry field an integration may fill (normal, no permission of its own), and a restricted one
    const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
    await t.db.withTenant(A.tenantId, async (tx) => {
      const permissions = buildPermissionCatalogue();
      await createFieldDefinition(tx, new TestClock(), permissions, actor, {
        entityType: 'inquiry',
        key: 'treatment',
        label: 'Treatment',
        type: 'text',
        permission: null,
      });
      await createFieldDefinition(tx, new TestClock(), permissions, actor, {
        entityType: 'inquiry',
        key: 'pain_note',
        label: 'Pain note',
        type: 'text',
        permission: 'health_data.view',
        classification: 'health',
      });
    });
    const set = (key: string, body: Json, cookie = admin) => call('PUT', cookie, `${base}/${key}`, body);
    expect(ok(await set('mobile', { kind: 'contact', target: { field: 'phone' } }), 200)).toMatchObject({
      form_id: HOSTED_FORM_ID,
      field_key: 'mobile',
      kind: 'contact',
      target: { field: 'phone' },
    });
    ok(
      await set('treatment', {
        kind: 'inquiry_field',
        target: { field_key: 'treatment', options: { Implants: 'implants' } },
      }),
      200,
    );
    ok(await set('clinic', { kind: 'location', target: { values: { Marina: loc } } }), 200);
    // a restricted (health) field and an unknown field are refused: their answers would bypass field visibility
    for (const fieldKey of ['pain_note', 'no_such_field']) {
      const r = await set('q_restricted', { kind: 'inquiry_field', target: { field_key: fieldKey } });
      expect(r.status).toBe(400);
    }
    ok(
      await set('whatsapp_optin', { kind: 'consent', target: { channel: 'whatsapp', purpose: 'marketing' } }),
      200,
    );
    ok(await set('comments', { kind: 'ignore' }), 200);
    const list = ok(await get(viewer, base), 200).data;
    expect(list.map((m: Json) => [m.field_key, m.kind])).toEqual([
      ['clinic', 'location'],
      ['comments', 'ignore'],
      ['mobile', 'contact'],
      ['treatment', 'inquiry_field'],
      ['whatsapp_optin', 'consent'],
    ]);
    expect(list.find((m: Json) => m.field_key === 'treatment').target).toEqual({
      field_key: 'treatment',
      options: { Implants: 'implants' },
    });

    // another tenant's Location (and an unknown one) is refused; a target that does not fit its kind too
    const bad = problem(
      await set('clinic', { kind: 'location', target: { values: { Marina: B.locationIds[0] } } }),
      400,
      'bad_request',
    );
    expect(bad.errors).toEqual([{ field: 'target.values', code: 'unknown_location' }]);
    problem(
      await set('clinic', { kind: 'location', target: { values: { Marina: uuidv7() } } }),
      400,
      'bad_request',
    );
    problem(await set('mobile', { kind: 'contact', target: { field: 'date_of_birth' } }), 400, 'bad_request');
    problem(
      await set('x', { kind: 'consent', target: { channel: 'whatsapp', purpose: 'care' } }),
      400,
      'bad_request',
    );
    problem(await set('x', { kind: 'whatever' }), 400, 'bad_request');
    expect(ok(await get(viewer, base), 200).data.find((m: Json) => m.field_key === 'clinic').target).toEqual({
      values: { Marina: loc },
    });

    // 403 before 400
    problem(await set('mobile', { kind: 'nonsense' }, viewer), 403, 'forbidden');
    problem(await call('DELETE', viewer, `${base}/mobile`), 403, 'forbidden');

    expect(ok(await call('DELETE', admin, `${base}/mobile`), 204)).toBeUndefined();
    problem(await call('DELETE', admin, `${base}/mobile`), 404, 'not_found');
    expect(ok(await get(viewer, base), 200).data.map((m: Json) => m.field_key)).not.toContain('mobile');
  });

  it('a Meta Page form: maps are kept per form id; a malformed form id or route id is 404', async () => {
    const base = `${ROUTES}/${routeA}/forms/2510001/field-maps`;
    ok(
      await call('PUT', admin, `${base}/whatsapp_optin`, {
        kind: 'consent',
        target: { channel: 'whatsapp', purpose: 'marketing' },
      }),
      200,
    );
    expect(ok(await get(viewer, base), 200).data).toMatchObject([
      { form_id: '2510001', field_key: 'whatsapp_optin', kind: 'consent' },
    ]);
    expect(ok(await get(viewer, `${ROUTES}/${routeA}/forms/2510002/field-maps`), 200).data).toEqual([]);
    problem(await get(viewer, `${ROUTES}/${routeA}/forms/bad%20form/field-maps`), 404, 'not_found');
    problem(await get(viewer, `${ROUTES}/not-a-uuid/forms/2510001/field-maps`), 404, 'not_found');
    // a hosted form id is not a route (and the other way round)
    const f = await create();
    problem(await get(viewer, `${ROUTES}/${f.id}/forms/2510001/field-maps`), 404, 'not_found');
    problem(await get(viewer, `${HOSTED}/${routeA}/field-maps`), 404, 'not_found');
  });

  it('mapping a field removes its listed unmapped answers (other fields stay)', async () => {
    const f = await create();
    await unmapped(A, { hostedFormId: f.id }, HOSTED_FORM_ID, [
      { fieldKey: 'best_time', values: ['After 5'], reason: 'no_mapping' },
      { fieldKey: 'clinic', values: ['Marina'], reason: 'unknown_option' },
    ]);
    const path = `${HOSTED}/${f.id}/unmapped-answers`;
    expect(
      ok(await get(reader, path), 200)
        .data.map((u: Json) => u.field_key)
        .sort(),
    ).toEqual(['best_time', 'clinic']);
    ok(await call('PUT', admin, `${HOSTED}/${f.id}/field-maps/best_time`, { kind: 'ignore' }), 200);
    expect(ok(await get(reader, path), 200).data.map((u: Json) => u.field_key)).toEqual(['clinic']);
  });
});

describe('unmapped answers', () => {
  it('are counted; samples only for a caller who also holds contacts.view tenant-wide', async () => {
    const f = await create();
    for (const v of ['Marina', 'Jumeirah', 'Marina'])
      await unmapped(A, { hostedFormId: f.id }, HOSTED_FORM_ID, [
        { fieldKey: 'clinic', values: [v], reason: 'unknown_option' },
      ]);
    const path = `${HOSTED}/${f.id}/unmapped-answers`;
    const full = ok(await get(reader, path), 200).data;
    expect(full).toHaveLength(1);
    expect(full[0]).toMatchObject({
      form_id: 'hosted',
      field_key: 'clinic',
      reason: 'unknown_option',
      count: 3,
    });
    expect([...full[0].samples].sort()).toEqual(['Jumeirah', 'Marina']);
    const bare = ok(await get(viewer, path), 200).data;
    expect(bare[0]).toMatchObject({ count: 3, samples: [] });
    problem(await get(nobody, path), 403, 'forbidden');
  });

  it('for a Meta Page: listed by form id', async () => {
    await unmapped(A, { routeId: routeA }, '2510009', [
      { fieldKey: 'best_time', values: ['Evening'], reason: 'no_mapping' },
    ]);
    const data = ok(await get(reader, `${ROUTES}/${routeA}/unmapped-answers`), 200).data;
    expect(data).toEqual([
      expect.objectContaining({ form_id: '2510009', field_key: 'best_time', reason: 'no_mapping', count: 1 }),
    ]);
  });
});

describe('long field keys and Location-scoped contact read', () => {
  it('a 150-character field key can be mapped, listed and removed', async () => {
    const f = await create();
    const key = `q_${'a'.repeat(148)}`;
    const path = `${HOSTED}/${f.id}/field-maps/${key}`;
    expect(ok(await call('PUT', admin, path, { kind: 'ignore' }), 200).field_key).toBe(key);
    expect(
      ok(await get(viewer, `${HOSTED}/${f.id}/field-maps`), 200).data.map((m: Json) => m.field_key),
    ).toEqual([key]);
    ok(await call('DELETE', admin, path), 204);
    problem(
      await call('PUT', admin, `${HOSTED}/${f.id}/field-maps/${'b'.repeat(201)}`, { kind: 'ignore' }),
      400,
      'bad_request',
    );
  });

  it('contacts.view for one Location only shows no samples (tenant-wide only)', async () => {
    const m = await addStaffMember(t.db, keys, {
      tenantId: A.tenantId,
      email: `local-${++seq}@example.invalid`,
    });
    const cookie = await makeSession(t.db, A.tenantId, m.membershipId, clock.now(), ['integrations.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['contacts.view'],
      A.locationIds[0],
    );
    const f = await create();
    await unmapped(A, { hostedFormId: f.id }, HOSTED_FORM_ID, [
      { fieldKey: 'clinic', values: ['Marina'], reason: 'unknown_option' },
    ]);
    const path = `${HOSTED}/${f.id}/unmapped-answers`;
    expect(ok(await get(reader, path), 200).data[0].samples).toEqual(['Marina']);
    expect(ok(await get(cookie, path), 200).data[0]).toMatchObject({ count: 1, samples: [] });
  });
});

describe('A1: tenant B cannot read or change tenant A', () => {
  it("A's form, maps and unmapped answers answer B exactly like unknown ids; nothing of A changes", async () => {
    const f = await create();
    ok(
      await call('PUT', admin, `${HOSTED}/${f.id}/field-maps/mobile`, {
        kind: 'contact',
        target: { field: 'phone' },
      }),
      200,
    );
    await unmapped(A, { hostedFormId: f.id }, HOSTED_FORM_ID, [
      { fieldKey: 'clinic', values: ['Marina'], reason: 'unknown_option' },
    ]);
    const unknown = uuidv7();
    const same = async (method: string, a: string, u: string, body?: Json) => {
      const x = await call(method, adminB, a, body);
      const y = await call(method, adminB, u, body);
      expect(x.status).toBe(404);
      expect(stable(x)).toEqual(stable(y));
    };
    await same('GET', `${HOSTED}/${f.id}`, `${HOSTED}/${unknown}`);
    await same('GET', `${HOSTED}/${f.id}/field-maps`, `${HOSTED}/${unknown}/field-maps`);
    await same('GET', `${HOSTED}/${f.id}/unmapped-answers`, `${HOSTED}/${unknown}/unmapped-answers`);
    await same('GET', `${ROUTES}/${routeA}/unmapped-answers`, `${ROUTES}/${unknown}/unmapped-answers`);
    await same(
      'GET',
      `${ROUTES}/${routeA}/forms/2510001/field-maps`,
      `${ROUTES}/${unknown}/forms/2510001/field-maps`,
    );
    const settings = {
      status: 'disabled',
      allowed_origins: ['https://evil.example.com'],
      rate_limit_per_minute: 1,
      rate_limit_per_source_per_minute: 1,
    };
    await same('PUT', `${HOSTED}/${f.id}`, `${HOSTED}/${unknown}`, settings);
    await same('PUT', `${HOSTED}/${f.id}/field-maps/mobile`, `${HOSTED}/${unknown}/field-maps/mobile`, {
      kind: 'ignore',
    });
    await same('DELETE', `${HOSTED}/${f.id}/field-maps/mobile`, `${HOSTED}/${unknown}/field-maps/mobile`);
    await same(
      'PUT',
      `${ROUTES}/${routeA}/forms/2510001/field-maps/x`,
      `${ROUTES}/${unknown}/forms/2510001/field-maps/x`,
      { kind: 'ignore' },
    );
    // B's own list does not show A's forms
    const listB = ok(await get(adminB, HOSTED), 200).data;
    expect(listB.map((x: Json) => x.id)).not.toContain(f.id);
    // A's form, map and unmapped answers are unchanged
    expect(ok(await get(admin, `${HOSTED}/${f.id}`), 200)).toEqual(f);
    expect(ok(await get(admin, `${HOSTED}/${f.id}/field-maps`), 200).data).toMatchObject([
      { field_key: 'mobile', kind: 'contact' },
    ]);
    expect(ok(await get(reader, `${HOSTED}/${f.id}/unmapped-answers`), 200).data).toHaveLength(1);
  });
});

describe('audit', () => {
  it('ids and codes only: never a key, an origin, a target or a sample', async () => {
    const f = await create(admin, { allowed_origins: ['https://audit.example.com'] });
    ok(
      await call('PUT', admin, `${HOSTED}/${f.id}/field-maps/clinic`, {
        kind: 'location',
        target: { values: { 'Audit Marina': A.locationIds[0] } },
      }),
      200,
    );
    ok(await call('DELETE', admin, `${HOSTED}/${f.id}/field-maps/clinic`), 204);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'entity_type', 'entity_id', 'data'])
        .where('entity_id', '=', f.id)
        .orderBy('id')
        .execute(),
    );
    expect(rows.map((r) => r.action)).toEqual([
      'integration.hosted_form.created',
      'integration.form_map.set',
      'integration.form_map.removed',
    ]);
    const text = JSON.stringify(rows);
    for (const secret of [f.form_key, 'audit.example.com', 'Audit Marina', 'clinic'])
      expect(text).not.toContain(secret);
  });
});
