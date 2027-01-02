// Custom field definitions API (UI1-12; PADR-004, 013, 036, 040): GET/POST /v1/custom-field-definitions and
// PATCH /v1/custom-field-definitions/{id} (new permission custom_fields.manage), over HTTP, on real PostgreSQL.
// No migration (platform.field_definition serves it) and NO new Problem code: every refusal uses 400 bad_request with
// errors[].code (too_many_fields, invalid_definition, field_archived, immutable_field).
//
// Written from the UI1-12 criteria and the owner's decisions in docs/build/TASKS-UI1.md BEFORE the code. Assumed
// beyond the criteria (the builder writes these into api/openapi.yaml; change a name here only with the criterion's
// support):
//   - the routes are reachable through startApi(db, clock, { registry, permissions }) with no extra `configure` call
//     (built into buildServer like the members routes); the record routes used end to end are the contact routes;
//   - GET answers { data: CustomFieldDefinition[] } (schema CustomFieldDefinitionList); a definition is
//     { id, key, label, field_type, required, options: [{ id, label, retired }], filterable, classification, status,
//       etag } (schema CustomFieldDefinition); `etag` is the quoted-version value the PATCH needs in If-Match
//     (the header ETag is the quoted version: "1" after create, "2" after the first change);
//   - POST takes { entity_type, key, label, field_type, required?, options?: [{ label }], filterable?, classification? }
//     and answers 201 with the definition and an ETag header; PATCH takes { label?, required?, filterable?,
//     add_options?: [{ label }], retire_option_ids?: string[], status?: 'archived' } and answers 200 with the new
//     definition and the new ETag header;
//   - a classification the caller lacks the data permission for (sensitive_data.view / health_data.view) is refused
//     with 403 or 400 and nothing is stored (the criterion says "refusal" only);
//   - the 100-field limit counts every definition of the record type in that tenant, archived ones included, is
//     serialised per tenant and record type (the concurrency test below), and counts record types separately.
// A new Problem code is not used, so the oasdiff gate in GitHub CI has nothing new to flag. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerFieldIndexBackfill } from '../src/app/field-index.ts';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

interface Option {
  id: string;
  label: string;
  retired: boolean;
}
interface Def {
  id: string;
  key: string;
  label: string;
  field_type: string;
  required: boolean;
  options: Option[];
  filterable: boolean;
  classification: string;
  status: string;
  etag: string;
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let admin: string; // tenant A: custom_fields.manage + contact permissions
let adminId: string;
let adminB: string; // tenant B twin
let viewer: string; // tenant A: contacts but NOT custom_fields.manage
let plain: string; // tenant A: custom_fields.manage, no sensitive/health data permission
let clinician: string; // tenant A: custom_fields.manage + health_data.view
let sensitiveOnly: string; // tenant A: custom_fields.manage + sensitive_data.view
const logs: string[] = [];
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const MANAGE = ['custom_fields.manage', ...CONTACTS];
const ENTITIES = ['contact', 'inquiry', 'company', 'deal'] as const;
const actor = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  const ok = v(value);
  if (!ok) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
  return ok;
};

let seq = 0;
const nextKey = (p = 'f') => `${p}_${++seq}`;
async function caller(
  tenantId: string,
  perms: string[],
  label: string,
): Promise<{ cookie: string; id: string }> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return {
    id: m.membershipId,
    cookie: await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms),
  };
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  // creating a contact queues the change-feed job (as test/contact-api.test.ts registers it)
  registry.register(feedSequencerKind(clock, () => registry));
  // switching filterable on enqueues the field's index backfill (M7-12b)
  registerFieldIndexBackfill(registry);
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logs.push(l),
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Field defs A', 'AE');
  B = await makeTenant(t.db, 'Field defs B', 'IN');
  adminId = A.adminMembershipId as string;
  admin = await makeSession(t.db, A.tenantId, adminId, api.clock.now(), MANAGE);
  adminB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), MANAGE);
  viewer = (await caller(A.tenantId, CONTACTS, 'viewer')).cookie;
  plain = (await caller(A.tenantId, MANAGE, 'plain')).cookie;
  clinician = (await caller(A.tenantId, [...MANAGE, 'health_data.view'], 'clinician')).cookie;
  sensitiveOnly = (await caller(A.tenantId, [...MANAGE, 'sensitive_data.view'], 'sensitive')).cookie;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const BASE = '/v1/custom-field-definitions';
const quoted = (etag: string) => (etag.startsWith('"') ? etag : `"${etag}"`);
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
/** 400 bad_request whose errors[] hold this code */
const refused = async (res: Response, code: string) => {
  const body = await problem(res, 'bad_request');
  expect(
    (body.errors ?? []).map((e) => e.code),
    `errors[] of ${JSON.stringify(body)}`,
  ).toContain(code);
};

const list = async (cookie: string, entity: string): Promise<Def[]> => {
  const res = await read(cookie, `${BASE}?entity_type=${entity}`);
  expect(res.status).toBe(200);
  return (await res.json()).data as Def[];
};
const create = (cookie: string, body: Record<string, unknown>, extra: Record<string, string> = {}) =>
  send(
    'POST',
    cookie,
    BASE,
    { entity_type: 'contact', key: nextKey(), label: 'A field', field_type: 'text', ...body },
    extra,
  );
/** a field that exists (asserts 201) */
const made = async (cookie: string, body: Record<string, unknown> = {}): Promise<Def> => {
  const res = await create(cookie, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Def;
};
const patch = (
  cookie: string,
  def: Pick<Def, 'id'>,
  body: unknown,
  ifMatch: string,
  extra: Record<string, string> = {},
) => send('PATCH', cookie, `${BASE}/${def.id}`, body, { 'if-match': ifMatch, ...extra });
/** PATCH with the definition's current etag read through the list */
const patchNow = async (cookie: string, entity: string, def: Pick<Def, 'id'>, body: unknown) => {
  const cur = (await list(cookie, entity)).find((d) => d.id === def.id);
  return patch(cookie, def, body, quoted(cur?.etag ?? '"0"'));
};
const dbRows = (tenantId: string, entity: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ id: string; key: string; status: string; version: number; label: string }>`
        select id, key, status, version, label from platform.field_definition
         where entity_type = ${entity} order by id`.execute(tx.db)
      ).rows,
  );
const auditFor = (tenantId: string, entityId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await sql<{ action: string; actor_id: string | null; data: unknown }>`
        select action, actor_id, data from platform.audit_log where entity_id = ${entityId} order by id`.execute(
          tx.db,
        )
      ).rows,
  );
/** n directly inserted definitions (a full record type without n HTTP calls) */
const seed = (tenantId: string, entity: string, n: number) =>
  t.db.withTenant(tenantId, async (tx) => {
    for (let i = 0; i < n; i++)
      await createFieldDefinition(tx, api.clock, permissions, actor, {
        entityType: entity,
        key: `seed_${i}`,
        label: `Seeded ${i}`,
        type: 'text',
        permission: 'locations.view',
      });
  });
async function freshTenant(name: string): Promise<{ tenant: Tenant; cookie: string }> {
  const tenant = await makeTenant(t.db, name, 'AE');
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    api.clock.now(),
    MANAGE,
  );
  return { tenant, cookie };
}
const postContact = (cookie: string, body: Record<string, unknown>) =>
  send('POST', cookie, '/v1/contacts', { name: 'Synthetic Person', ...body });
const getContact = (cookie: string, id: string) => read(cookie, `/v1/contacts/${id}`);

describe('the contract', () => {
  it('every custom field definition route is in api/openapi.yaml, with its schemas and its required headers', () => {
    expect(spec.paths[BASE]?.get, `GET ${BASE}`).toBeDefined();
    expect(spec.paths[BASE]?.post, `POST ${BASE}`).toBeDefined();
    expect(spec.paths[`${BASE}/{id}`]?.patch, `PATCH ${BASE}/{id}`).toBeDefined();
    for (const s of ['CustomFieldDefinition', 'CustomFieldDefinitionList'])
      expect(spec.components.schemas[s], `schema ${s}`).toBeDefined();
    const post = JSON.stringify(spec.paths[BASE]?.post);
    expect(post).toMatch(/IdempotencyKey|Idempotency-Key/);
    const op = JSON.stringify(spec.paths[`${BASE}/{id}`]?.patch);
    expect(op).toMatch(/If-Match/);
    expect(op).toMatch(/IdempotencyKey|Idempotency-Key/);
    // the contract says "required" only applies to new and edited records (existing records are not backfilled)
    expect(JSON.stringify(spec).toLowerCase()).toMatch(/not backfilled|no backfill|existing records/);
  });

  it('custom_fields.manage is a registered platform permission', () => {
    expect(platformPermissions().has('custom_fields.manage')).toBe(true);
    expect(
      platformPermissions()
        .list()
        .find((p) => p.key === 'custom_fields.manage')?.module,
    ).toBe('platform');
  });

  it('the Problem codes: the suite pins 72 (a 73rd trips the oasdiff gate in GitHub CI and needs the owner); the five of PADR-107 are in the service and the contract', () => {
    // 64 codes (M10-02 added operator_access_not_open and operator_access_conflict; M10-04 added second_factor_required; M10-05 added invalid_client, key_overlap_active, invalid_jwk):
    // a 62nd would trip the oasdiff gate in GitHub CI and needs the owner
    expect(Object.keys(PROBLEMS)).toHaveLength(72); // M15-DEL1 in_use, target_invalid, last_location, built_in, too_many_to_move; M11-09 added tenant_maintenance (owner instruction 2026-12-22); M17-16/17 operator_read_only; M17-12/14 payment_refused
    for (const code of [
      'forbidden',
      'not_found',
      'precondition_required',
      'precondition_failed',
      'bad_request',
    ] as const)
      expect(PROBLEMS[code], code).toBeDefined();
    // PADR-107 (M15-DEL1): five codes, each with the status the contract promises; the contract lists every code the
    // service can answer with, no more and no fewer (a code only in one of the two is a gap)
    const published = (
      spec.components.schemas.Problem as unknown as {
        properties: { code: { 'x-extensible-enum': string[] } };
      }
    ).properties.code['x-extensible-enum'];
    expect([...published].sort()).toEqual(Object.keys(PROBLEMS).sort());
    const added = {
      in_use: 409,
      target_invalid: 422,
      last_location: 409,
      built_in: 409,
      too_many_to_move: 409,
    } as const;
    for (const [code, status] of Object.entries(added)) {
      expect(PROBLEMS[code as keyof typeof added]?.status, code).toBe(status);
      expect(published, code).toContain(code);
    }
    // the check can fail: a code the service has and the contract lacks would show here
    expect(published).not.toContain('not_a_problem_code');
  });

  it('answers match the contract schemas (list, create, change)', async () => {
    const def = await made(admin, {
      field_type: 'choice',
      options: [{ label: 'Morning' }, { label: 'Evening' }],
    });
    expect(validate('CustomFieldDefinition', def)).toBe(true);
    const page = await (await read(admin, `${BASE}?entity_type=contact`)).json();
    expect(validate('CustomFieldDefinitionList', page)).toBe(true);
    const changed = await patch(admin, def, { label: 'Renamed slot' }, quoted(def.etag));
    expect(changed.status).toBe(200);
    expect(validate('CustomFieldDefinition', await changed.json())).toBe(true);
    expect(() => validate('CustomFieldDefinition', { id: 'x' })).toThrow(); // the validator can fail
  });
});

describe('GET /v1/custom-field-definitions', () => {
  it('lists the definitions of one record type, archived ones included, in creation order, with every column of the criterion', async () => {
    const { tenant, cookie } = await freshTenant('Order tenant');
    const one = await made(cookie, { entity_type: 'deal', key: 'zeta_first', label: 'Zeta first' });
    const two = await made(cookie, {
      entity_type: 'deal',
      key: 'alpha_second',
      label: 'Alpha second',
      field_type: 'choice',
      options: [{ label: 'Gold' }, { label: 'Silver' }],
      required: true,
      filterable: true,
    });
    const three = await made(cookie, { entity_type: 'deal', key: 'mid_third', field_type: 'boolean' });
    expect((await patchNow(cookie, 'deal', one, { status: 'archived' })).status).toBe(200);
    await made(cookie, { entity_type: 'company', key: 'other_type' }); // another record type is not listed
    const rows = await list(cookie, 'deal');
    expect(rows.map((r) => r.id)).toEqual([one.id, two.id, three.id]); // creation order, not key or label order
    expect(rows.map((r) => r.status)).toEqual(['archived', 'active', 'active']);
    const row = rows[1] as Def;
    expect(row).toMatchObject({
      id: two.id,
      key: 'alpha_second',
      label: 'Alpha second',
      field_type: 'choice',
      required: true,
      filterable: true,
      classification: 'normal',
      status: 'active',
    });
    expect(row.options.map((o) => [o.label, o.retired])).toEqual([
      ['Gold', false],
      ['Silver', false],
    ]);
    for (const o of row.options) expect(typeof o.id).toBe('string');
    expect(typeof row.etag).toBe('string');
    expect(row.etag.length).toBeGreaterThan(0);
    expect((await dbRows(tenant.tenantId, 'deal')).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it('needs entity_type, one of contact, inquiry, company, deal: anything else is 400 bad_request', async () => {
    for (const e of ENTITIES) expect((await read(admin, `${BASE}?entity_type=${e}`)).status).toBe(200);
    for (const qs of [
      '',
      '?entity_type=',
      '?entity_type=patient',
      '?entity_type=datetime',
      '?entity_type=Contact',
      '?entity_type=contact&entity_type=deal',
    ])
      await problem(await read(admin, `${BASE}${qs}`), 'bad_request');
  });

  it('needs custom_fields.manage: contacts permissions alone and no permission answer 403 forbidden', async () => {
    expect((await read(admin, `${BASE}?entity_type=contact`)).status).toBe(200);
    await problem(await read(viewer, `${BASE}?entity_type=contact`), 'forbidden');
    const none = (await caller(A.tenantId, ['locations.view'], 'none')).cookie;
    await problem(await read(none, `${BASE}?entity_type=contact`), 'forbidden');
  });

  it("isolation: tenant B lists only its own definitions, never tenant A's, and A never sees B's", async () => {
    const mineA = await made(admin, {
      entity_type: 'inquiry',
      key: nextKey('a_only'),
      label: 'A only label',
    });
    const mineB = await made(adminB, {
      entity_type: 'inquiry',
      key: nextKey('b_only'),
      label: 'B only label',
    });
    const b = await list(adminB, 'inquiry');
    expect(b.map((d) => d.id)).toContain(mineB.id); // B sees its own: not an empty answer
    expect(b.map((d) => d.id)).not.toContain(mineA.id);
    expect(JSON.stringify(b)).not.toContain('A only label');
    const a = await list(admin, 'inquiry');
    expect(a.map((d) => d.id)).toContain(mineA.id);
    expect(a.map((d) => d.id)).not.toContain(mineB.id);
    expect(JSON.stringify(a)).not.toContain('B only label');
  });
});

describe('POST /v1/custom-field-definitions', () => {
  it('creates each of the five types: 201, the definition, ETag "1", stored, listed, audited', async () => {
    for (const field_type of ['text', 'number', 'date', 'boolean'] as const) {
      const res = await create(admin, { field_type, filterable: true }); // never `required`: it would reach later contact creates in this tenant
      expect(res.status, field_type).toBe(201);
      const def = (await res.json()) as Def;
      expect(def).toMatchObject({
        field_type,
        status: 'active',
        classification: 'normal',
        options: [],
        filterable: true,
      });
      expect(res.headers.get('etag')).toBe('"1"');
      expect(quoted(def.etag)).toBe('"1"');
      expect((await list(admin, 'contact')).map((d) => d.id)).toContain(def.id);
    }
    const res = await create(admin, {
      field_type: 'choice',
      options: [{ label: 'Online' }, { label: 'Walk-in' }, { label: 'Referral' }],
    });
    expect(res.status).toBe(201);
    const choice = (await res.json()) as Def;
    expect(choice.options.map((o) => [o.label, o.retired])).toEqual([
      ['Online', false],
      ['Walk-in', false],
      ['Referral', false],
    ]);
    expect(new Set(choice.options.map((o) => o.id)).size).toBe(3);
    const audits = await auditFor(A.tenantId, choice.id);
    expect(audits.map((r) => r.action)).toEqual(['field_definition.created']);
    expect(audits[0]?.actor_id).toBe(adminId);
    for (const entity of ENTITIES.filter((e) => e !== 'contact')) {
      const other = await create(admin, { entity_type: entity });
      expect(other.status, entity).toBe(201);
      expect((await list(admin, entity)).map((d) => d.id)).toContain(((await other.json()) as Def).id);
    }
  });

  it('needs custom_fields.manage (403, nothing stored) and an Idempotency-Key (400)', async () => {
    const key = nextKey('nope');
    await problem(await create(viewer, { key }), 'forbidden');
    expect((await dbRows(A.tenantId, 'contact')).map((r) => r.key)).not.toContain(key);
    const noKey = await fetch(url(BASE), {
      method: 'POST',
      ...withSession(admin, { 'content-type': 'application/json' }),
      body: JSON.stringify({ entity_type: 'contact', key: nextKey('nokey'), label: 'x', field_type: 'text' }),
    });
    await problem(noKey, 'idempotency_key_required');
  });

  it('refuses datetime, reference and any other type; a bad key, label, record type or option list; each with 400 and nothing stored', async () => {
    const before = (await dbRows(A.tenantId, 'contact')).length;
    const cases: [string, Record<string, unknown>][] = [
      ['datetime type', { field_type: 'datetime' }],
      ['reference type', { field_type: 'reference' }],
      ['unknown type', { field_type: 'file' }],
      ['no type', { field_type: undefined }],
      ['record type outside the four', { entity_type: 'patient' }],
      ['no record type', { entity_type: undefined }],
      ['key with a capital', { key: 'Bad_key' }],
      ['key starting with a digit', { key: '1bad' }],
      ['key with a dash', { key: 'bad-key' }],
      ['key of 41 characters', { key: `k${'a'.repeat(40)}` }],
      ['empty key', { key: '' }],
      ['empty label', { label: '' }],
      ['label of 121 characters', { label: 'x'.repeat(121) }],
      ['no label', { label: undefined }],
      ['choice without options', { field_type: 'choice' }],
      ['choice with an empty option list', { field_type: 'choice', options: [] }],
      ['options on a text field', { field_type: 'text', options: [{ label: 'x' }] }],
      ['an option without a label', { field_type: 'choice', options: [{}] }],
      ['an option with an empty label', { field_type: 'choice', options: [{ label: '' }] }],
      ['options that are not a list', { field_type: 'choice', options: 'Yes,No' }],
      [
        'two options with the same id',
        {
          field_type: 'choice',
          options: [
            { id: 'same', label: 'a' },
            { id: 'same', label: 'b' },
          ],
        },
      ],
      [
        '101 options',
        { field_type: 'choice', options: Array.from({ length: 101 }, (_, i) => ({ label: `Option ${i}` })) },
      ],
      ['required that is not a boolean', { required: 'yes' }],
      ['an unknown classification', { classification: 'secret' }],
    ];
    for (const [name, patchBody] of cases) {
      const key = nextKey('refused');
      const body = { entity_type: 'contact', key, label: 'A field', field_type: 'text', ...patchBody };
      const res = await send('POST', admin, BASE, body);
      expect(res.status, name).toBe(400);
      const p = await res.json();
      expect(p.code, name).toBe('bad_request');
      validate('Problem', p);
    }
    expect((await dbRows(A.tenantId, 'contact')).length).toBe(before);
    // 100 options are fine: the limit is on the 101st
    expect(
      (
        await create(admin, {
          field_type: 'choice',
          options: Array.from({ length: 100 }, (_, i) => ({ label: `Option ${i}` })),
        })
      ).status,
    ).toBe(201);
  });

  it('refuses unknown properties (including the ones a client might try to smuggle in) with 400', async () => {
    for (const extra of [
      { permission: 'locations.view' },
      { unique: true },
      { searchable: true },
      { status: 'archived' },
      { id: uuidv7() },
      { etag: '"9"' },
      { validation: { maxLength: 5 } },
      { external_owner: 'unite' },
      { tenant_id: B.tenantId },
      { surprise: 1 },
    ])
      await problem(await create(admin, { key: nextKey('extra'), ...extra }), 'bad_request');
  });

  it('a duplicate key is 400 invalid_definition, also against an archived field; the same key in another record type or tenant is fine', async () => {
    const first = await made(admin, { key: 'dup_key', label: 'First' });
    await refused(await create(admin, { key: 'dup_key', label: 'Second' }), 'invalid_definition');
    expect((await patchNow(admin, 'contact', first, { status: 'archived' })).status).toBe(200);
    await refused(
      await create(admin, { key: 'dup_key', label: 'Reuse after archive' }),
      'invalid_definition',
    );
    expect((await dbRows(A.tenantId, 'contact')).filter((r) => r.key === 'dup_key')).toHaveLength(1);
    // keys are unique per tenant AND record type: these are different rows
    expect((await create(admin, { entity_type: 'company', key: 'dup_key' })).status).toBe(201);
    expect((await create(adminB, { key: 'dup_key' })).status).toBe(201);
  });

  it('a classification needs the matching data permission: the caller without it is refused and nothing is stored', async () => {
    for (const classification of ['sensitive', 'health'] as const) {
      const key = nextKey(`tier_${classification}`);
      const res = await create(plain, { key, classification });
      expect([400, 403], classification).toContain(res.status);
      validate('Problem', await res.json());
      expect((await dbRows(A.tenantId, 'contact')).map((r) => r.key)).not.toContain(key);
    }
    // the right permission for the wrong tier is not enough
    const wrongTier = await create(clinician, { key: nextKey('wrong'), classification: 'sensitive' });
    expect([400, 403]).toContain(wrongTier.status);
    const wrongTier2 = await create(sensitiveOnly, { key: nextKey('wrong'), classification: 'health' });
    expect([400, 403]).toContain(wrongTier2.status);
    // and the caller who holds it succeeds, so the refusals above are the rule and not a broken route
    const health = await create(clinician, { classification: 'health' });
    expect(health.status).toBe(201);
    expect(((await health.json()) as Def).classification).toBe('health');
    const sens = await create(sensitiveOnly, { classification: 'sensitive' });
    expect(sens.status).toBe(201);
    expect(((await sens.json()) as Def).classification).toBe('sensitive');
  });

  it('the 101st field of a record type is 400 too_many_fields; other record types and other tenants are counted separately', async () => {
    const { tenant, cookie } = await freshTenant('Limit tenant');
    await seed(tenant.tenantId, 'contact', 99);
    expect((await dbRows(tenant.tenantId, 'contact')).length).toBe(99);
    const hundredth = await create(cookie, { key: 'the_hundredth' }); // the 100th is allowed
    expect(hundredth.status).toBe(201);
    const key = nextKey('over');
    await refused(await create(cookie, { key }), 'too_many_fields');
    expect((await dbRows(tenant.tenantId, 'contact')).length).toBe(100);
    expect((await dbRows(tenant.tenantId, 'contact')).map((r) => r.key)).not.toContain(key);
    // a second attempt over the limit is refused the same way
    await refused(await create(cookie, { key: nextKey('over') }), 'too_many_fields');
    // the other record types of the same tenant are counted separately
    for (const entity of ['inquiry', 'company', 'deal'])
      expect((await create(cookie, { entity_type: entity, key: 'first_of_type' })).status, entity).toBe(201);
    // the other tenant's full record type does not count against this one
    expect((await create(adminB, { key: nextKey('b_free') })).status).toBe(201);
  });

  it('the limit holds when several creates race for the last place (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      const { tenant, cookie } = await freshTenant(`Race limit ${round}`);
      await seed(tenant.tenantId, 'deal', 99);
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => create(cookie, { entity_type: 'deal', key: `racer_${i}` })),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses, `round ${round}`).toEqual([201, 400, 400, 400, 400, 400]);
      expect((await dbRows(tenant.tenantId, 'deal')).length, `round ${round}`).toBe(100);
    }
  });

  it('two creates of the same key at once: exactly one 201, the other 400 invalid_definition (repeated)', async () => {
    for (let round = 0; round < 5; round++) {
      const key = nextKey('twin');
      const [x, y] = await Promise.all([create(admin, { key }), create(admin, { key })]);
      expect([x.status, y.status].sort(), `round ${round}`).toEqual([201, 400]);
      await refused(x.status === 400 ? x : y, 'invalid_definition');
      expect((await dbRows(A.tenantId, 'contact')).filter((r) => r.key === key)).toHaveLength(1);
    }
  });

  it('the same Idempotency-Key and body replays the answer with no second field; a different body is 422', async () => {
    const idem = uuidv7();
    const body = { entity_type: 'contact', key: nextKey('replay'), label: 'Replayed', field_type: 'text' };
    const first = await send('POST', admin, BASE, body, { 'idempotency-key': idem });
    expect(first.status).toBe(201);
    const firstText = await first.text();
    const replay = await send('POST', admin, BASE, body, { 'idempotency-key': idem });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.text()).toBe(firstText);
    expect((await dbRows(A.tenantId, 'contact')).filter((r) => r.key === body.key)).toHaveLength(1);
    await problem(
      await send('POST', admin, BASE, { ...body, label: 'Changed' }, { 'idempotency-key': idem }),
      'idempotency_key_reused',
    );
    expect((await dbRows(A.tenantId, 'contact')).filter((r) => r.key === body.key)).toHaveLength(1);
  });
});

describe('PATCH /v1/custom-field-definitions/{id}: preconditions and permissions', () => {
  it('needs If-Match (428), refuses a stale one (412, current ETag in the header) and needs an Idempotency-Key (400)', async () => {
    const def = await made(admin);
    const path = `${BASE}/${def.id}`;
    await problem(await send('PATCH', admin, path, { label: 'No header' }), 'precondition_required');
    const stale = await send('PATCH', admin, path, { label: 'Stale' }, { 'if-match': '"7"' });
    await problem(stale, 'precondition_failed');
    expect(stale.headers.get('etag')).toBe('"1"');
    const noKey = await fetch(url(path), {
      method: 'PATCH',
      ...withSession(admin, { 'content-type': 'application/json', 'if-match': '"1"' }),
      body: JSON.stringify({ label: 'No key' }),
    });
    await problem(noKey, 'idempotency_key_required');
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)).toMatchObject({
      label: 'A field',
      version: 1,
    }); // none of the refusals changed it
  });

  it('the version and the ETag move by one with every change; a response and the next list agree; the old ETag is then stale', async () => {
    const def = await made(admin, { label: 'Before' });
    expect(def.etag).toBeDefined();
    const r1 = await patch(admin, def, { label: 'After one' }, quoted(def.etag));
    expect(r1.status).toBe(200);
    expect(r1.headers.get('etag')).toBe('"2"');
    const b1 = (await r1.json()) as Def;
    expect(b1).toMatchObject({ label: 'After one', status: 'active' });
    expect(quoted(b1.etag)).toBe('"2"');
    const r2 = await patch(admin, def, { filterable: true }, '"2"');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('etag')).toBe('"3"');
    const row = (await list(admin, 'contact')).find((d) => d.id === def.id) as Def;
    expect(quoted(row.etag)).toBe('"3"');
    expect(row).toMatchObject({ label: 'After one', filterable: true });
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)?.version).toBe(3);
    await problem(await patch(admin, def, { label: 'Too late' }, quoted(def.etag)), 'precondition_failed');
  });

  it('needs custom_fields.manage (403 for contacts permissions alone), and the permission is checked BEFORE the lookup', async () => {
    const def = await made(admin);
    await problem(await patch(viewer, def, { label: 'Nope' }, '"1"'), 'forbidden');
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)?.label).toBe('A field');
    // the same refusal whether the id is real, another tenant's, unknown or malformed: the caller learns nothing
    const foreign = await made(adminB, { entity_type: 'contact' });
    const init = (id: string) =>
      capture(url(`${BASE}/${id}`), {
        method: 'PATCH',
        ...withSession(viewer, {
          'content-type': 'application/json',
          'idempotency-key': uuidv7(),
          'if-match': '"1"',
        }),
        body: JSON.stringify({ label: 'Nope' }),
      });
    const real = await init(def.id);
    const other = await init(foreign.id);
    const unknown = await init(uuidv7());
    const malformed = await init('not-a-uuid');
    expect(real.status).toBe(403);
    expect(stable(other)).toEqual(stable(real));
    expect(stable(unknown)).toEqual(stable(real));
    expect(stable(malformed)).toEqual(stable(real));
  });

  it("isolation: another tenant's definition, an unknown id and a malformed id all answer the same 404; B's own definition works", async () => {
    const mine = await made(admin, { label: 'Tenant A label' });
    const own = await made(adminB, { label: 'Tenant B label' });
    // B's own definition works through the same route (the 404s cannot come from a broken route)
    expect((await patch(adminB, own, { label: 'B renamed' }, quoted(own.etag))).status).toBe(200);
    const init = (cookie: string, body: unknown) => ({
      method: 'PATCH',
      ...withSession(cookie, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify(body),
    });
    for (const body of [{ label: 'Hijacked' }, { status: 'archived' }, { required: true }]) {
      const foreign = await capture(url(`${BASE}/${mine.id}`), init(adminB, body));
      const unknown = await capture(url(`${BASE}/${uuidv7()}`), init(adminB, body));
      const malformed = await capture(url(`${BASE}/not-a-uuid`), init(adminB, body));
      expect(foreign.status, JSON.stringify(body)).toBe(404);
      expect(stable(foreign)).toEqual(stable(unknown));
      expect(stable(malformed)).toEqual(stable(unknown));
    }
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === mine.id)).toMatchObject({
      label: 'Tenant A label',
      status: 'active',
      version: 1,
    });
    // an unknown id answers 404 before a stale If-Match could be reported
    expect((await patch(admin, { id: uuidv7() }, { label: 'x' }, '"1"')).status).toBe(404);
  });
});

describe('PATCH /v1/custom-field-definitions/{id}: what can change', () => {
  it('changes label, required and filterable together and alone', async () => {
    const def = await made(admin, { label: 'Original', required: false, filterable: false });
    const all = await patch(admin, def, { label: 'Renamed', required: true, filterable: true }, '"1"');
    expect(all.status).toBe(200);
    expect(await all.json()).toMatchObject({
      label: 'Renamed',
      required: true,
      filterable: true,
      key: def.key,
      field_type: 'text',
    });
    const off = await patch(admin, def, { required: false }, '"2"'); // merge patch: only what is sent changes
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ label: 'Renamed', required: false, filterable: true });
  });

  it('refuses key, type, record type, classification and permission with 400 immutable_field, and any unknown field with 400; nothing moves', async () => {
    const def = await made(clinician, {
      field_type: 'text',
      classification: 'health',
      key: nextKey('frozen'),
    });
    // the clinician reads the health definition (a caller without `health_data.view` no longer lists it); the immutable and
    // body checks still come BEFORE the tier check, so the admin's 400s below do not depend on it
    const before = (await list(clinician, 'contact')).find((d) => d.id === def.id) as Def;
    for (const sneaky of [
      { key: 'renamed_key' },
      { field_type: 'number' },
      { entity_type: 'deal' },
      { classification: 'normal' },
      { permission: 'locations.view' },
    ])
      await refused(await patch(admin, def, sneaky, quoted(before.etag)), 'immutable_field');
    for (const unknown of [
      { id: uuidv7() },
      { etag: '"9"' },
      { unique: true },
      { searchable: true },
      { validation: {} },
      { surprise: 1 },
    ])
      await problem(await patch(admin, def, unknown, quoted(before.etag)), 'bad_request');
    for (const notMerge of [
      { label: null },
      { label: '' },
      { label: 'x'.repeat(121) },
      { required: 'yes' },
      { filterable: null },
    ])
      await problem(await patch(admin, def, notMerge, quoted(before.etag)), 'bad_request');
    // archive is one way: there is no restore
    await problem(await patch(admin, def, { status: 'active' }, quoted(before.etag)), 'bad_request');
    await problem(await patch(admin, def, { status: 'purged' }, quoted(before.etag)), 'bad_request');
    expect((await list(clinician, 'contact')).find((d) => d.id === def.id)).toEqual(before); // not even the version moved
  });

  it('adds options after the existing ones (new ids, not retired), keeps the old options, and refuses what is not a choice', async () => {
    const def = await made(admin, { field_type: 'choice', options: [{ label: 'Red' }, { label: 'Blue' }] });
    const res = await patch(
      admin,
      def,
      { add_options: [{ label: 'Green' }, { label: 'Amber' }] },
      quoted(def.etag),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Def;
    expect(body.options.map((o) => [o.label, o.retired])).toEqual([
      ['Red', false],
      ['Blue', false],
      ['Green', false],
      ['Amber', false],
    ]);
    expect(body.options.slice(0, 2).map((o) => o.id)).toEqual(def.options.map((o) => o.id));
    expect(new Set(body.options.map((o) => o.id)).size).toBe(4);
    const text = await made(admin, { field_type: 'text' });
    await refused(
      await patch(admin, text, { add_options: [{ label: 'x' }] }, quoted(text.etag)),
      'invalid_definition',
    );
    await refused(
      await patch(admin, text, { retire_option_ids: [uuidv7()] }, quoted(text.etag)),
      'invalid_definition',
    );
    await problem(await patch(admin, def, { add_options: [{}] }, '"2"'), 'bad_request');
    await problem(await patch(admin, def, { add_options: [{ label: '' }] }, '"2"'), 'bad_request');
    await problem(await patch(admin, def, { add_options: 'Green' }, '"2"'), 'bad_request');
    // an option id that is not on this field cannot be retired
    await refused(await patch(admin, def, { retire_option_ids: [uuidv7()] }, '"2"'), 'invalid_definition');
    // 100 options at most, adding is no way round it
    const full = await made(admin, {
      field_type: 'choice',
      options: Array.from({ length: 100 }, (_, i) => ({ label: `O${i}` })),
    });
    await refused(
      await patch(admin, full, { add_options: [{ label: 'One too many' }] }, quoted(full.etag)),
      'invalid_definition',
    );
    expect(((await list(admin, 'contact')).find((d) => d.id === full.id) as Def).options).toHaveLength(100);
  });

  it('retires options without removing them: the option stays listed with retired true', async () => {
    const def = await made(admin, { field_type: 'choice', options: [{ label: 'Keep' }, { label: 'Drop' }] });
    const drop = def.options[1] as Option;
    const res = await patch(admin, def, { retire_option_ids: [drop.id] }, quoted(def.etag));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Def).options.map((o) => [o.label, o.retired])).toEqual([
      ['Keep', false],
      ['Drop', true],
    ]);
    const row = (await list(admin, 'contact')).find((d) => d.id === def.id) as Def;
    expect(row.options.map((o) => o.id)).toEqual(def.options.map((o) => o.id)); // never removed
  });

  it('a retired option keeps stored record values readable and refuses new selection; an active option is still accepted (end to end, contacts)', async () => {
    const def = await made(admin, {
      key: 'preferred_slot',
      label: 'Preferred slot',
      field_type: 'choice',
      options: [{ label: 'Morning' }, { label: 'Evening' }],
    });
    const [morning, evening] = def.options as [Option, Option];
    const saved = await postContact(admin, { custom_fields: { preferred_slot: morning.id } });
    expect(saved.status).toBe(201);
    const contactId = (await saved.json()).id as string;
    expect((await patch(admin, def, { retire_option_ids: [morning.id] }, quoted(def.etag))).status).toBe(200);
    // stored value stays readable
    const got = await getContact(admin, contactId);
    expect(got.status).toBe(200);
    expect((await got.json()).custom_fields.preferred_slot).toBe(morning.id);
    // no new selection of the retired option, on create or on change
    const refusedNew = await postContact(admin, { custom_fields: { preferred_slot: morning.id } });
    expect(refusedNew.status).toBe(400);
    const other = await postContact(admin, { custom_fields: { preferred_slot: evening.id } });
    expect(other.status).toBe(201); // the active option is accepted: the refusal is about the retired one
    const otherId = (await other.json()).id as string;
    const change = await send(
      'PATCH',
      admin,
      `/v1/contacts/${otherId}`,
      { custom_fields: { preferred_slot: morning.id } },
      { 'if-match': '"1"' },
    );
    expect(change.status).toBe(400);
    expect((await (await getContact(admin, otherId)).json()).custom_fields.preferred_slot).toBe(evening.id);
  });

  it('archiving: the field stays listed as archived, its ETag moves, and a record holding a value of it can still be read (end to end, contacts)', async () => {
    const def = await made(admin, { key: 'visit_reason', label: 'Visit reason', field_type: 'text' });
    const saved = await postContact(admin, { custom_fields: { visit_reason: 'synthetic reason text' } });
    expect(saved.status).toBe(201);
    const contactId = (await saved.json()).id as string;
    const res = await patch(admin, def, { status: 'archived' }, quoted(def.etag));
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"2"');
    expect(((await res.json()) as Def).status).toBe('archived');
    const row = (await list(admin, 'contact')).find((d) => d.id === def.id) as Def;
    expect(row.status).toBe('archived'); // still listed
    expect(quoted(row.etag)).toBe('"2"');
    expect((await getContact(admin, contactId)).status).toBe(200); // the record still reads
    expect((await read(admin, '/v1/contacts')).status).toBe(200);
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)?.status).toBe('archived'); // never deleted
    // a new write to the archived field is not accepted
    const write = await postContact(admin, { custom_fields: { visit_reason: 'again' } });
    expect(write.status).toBeGreaterThanOrEqual(400);
    expect(write.status).toBeLessThan(500);
  });

  it('an archived field cannot be changed: every change is 400 field_archived and nothing moves', async () => {
    const def = await made(admin, { field_type: 'choice', options: [{ label: 'One' }, { label: 'Two' }] });
    expect((await patch(admin, def, { status: 'archived' }, quoted(def.etag))).status).toBe(200);
    const before = (await list(admin, 'contact')).find((d) => d.id === def.id) as Def;
    for (const change of [
      { label: 'Revived' },
      { required: true },
      { filterable: true },
      { add_options: [{ label: 'Three' }] },
      { retire_option_ids: [def.options[0]?.id] },
    ])
      await refused(await patch(admin, def, change, quoted(before.etag)), 'field_archived');
    expect((await list(admin, 'contact')).find((d) => d.id === def.id)).toEqual(before);
  });

  it('two changes at once with the same If-Match: exactly one wins (200) and the other gets 412 (repeated)', async () => {
    for (let round = 0; round < 6; round++) {
      const def = await made(admin, { label: 'Race' });
      const go = (label: string) => patch(admin, def, { label }, '"1"');
      const [x, y] = await Promise.all([go('Winner X'), go('Winner Y')]);
      expect([x.status, y.status].sort(), `round ${round}`).toEqual([200, 412]);
      const row = (await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id);
      expect(row?.version, `round ${round}`).toBe(2);
      expect(['Winner X', 'Winner Y'], `round ${round}`).toContain(row?.label);
    }
  });

  it('the same Idempotency-Key and body replays the answer and changes nothing more; a different body is 422', async () => {
    const def = await made(admin, { label: 'Replay me' });
    const idem = uuidv7();
    const run = (body: unknown) => patch(admin, def, body, '"1"', { 'idempotency-key': idem });
    const first = await run({ label: 'Replayed once' });
    expect(first.status).toBe(200);
    const firstText = await first.text();
    const replay = await run({ label: 'Replayed once' });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.text()).toBe(firstText);
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)?.version).toBe(2); // one change, not two
    await problem(await run({ label: 'A different body' }), 'idempotency_key_reused');
    expect((await dbRows(A.tenantId, 'contact')).find((r) => r.id === def.id)?.label).toBe('Replayed once');
  });
});

describe('audit and privacy', () => {
  it('audit rows (created, updated, archived) hold ids and codes only: no label, option label or record value', async () => {
    const LABEL = 'Secret-ish Label Zulu';
    const OPT1 = 'Option Alpha Synthetic';
    const OPT2 = 'Option Bravo Synthetic';
    const VALUE = 'synthetic-record-value-4711';
    const def = await made(admin, {
      key: 'audit_probe',
      label: LABEL,
      field_type: 'choice',
      options: [{ label: OPT1 }],
    });
    const added = await patch(
      admin,
      def,
      { add_options: [{ label: OPT2 }], label: `${LABEL} 2` },
      quoted(def.etag),
    );
    expect(added.status).toBe(200);
    const optionIds = ((await added.json()) as Def).options.map((o) => o.id);
    expect((await patch(admin, def, { retire_option_ids: [optionIds[0]] }, '"2"')).status).toBe(200);
    const saved = await postContact(admin, { custom_fields: { audit_probe: optionIds[1] } });
    expect(saved.status).toBe(201);
    const text = await made(admin, { key: 'audit_text', label: 'Audit text' });
    expect((await postContact(admin, { custom_fields: { audit_text: VALUE } })).status).toBe(201);
    expect((await patch(admin, text, { status: 'archived' }, quoted(text.etag))).status).toBe(200);
    expect((await patch(admin, def, { status: 'archived' }, '"3"')).status).toBe(200);

    const rows = await auditFor(A.tenantId, def.id);
    expect(rows.map((r) => r.action)).toEqual([
      'field_definition.created',
      'field_definition.updated',
      'field_definition.updated',
      'field_definition.archived',
    ]);
    expect(rows.every((r) => r.actor_id === adminId)).toBe(true);
    const textRows = await auditFor(A.tenantId, text.id);
    expect(textRows.map((r) => r.action)).toEqual(['field_definition.created', 'field_definition.archived']);
    // the whole audit log of the tenant: no label, no option label and no value, from these routes or the record routes
    const everything = await t.db.withTenant(A.tenantId, async (tx) =>
      (await sql<{ r: string }>`select a::text as r from platform.audit_log a`.execute(tx.db)).rows
        .map((r) => r.r)
        .join('\n'),
    );
    for (const secret of [LABEL, OPT1, OPT2, VALUE, 'Audit text'])
      expect(everything, secret).not.toContain(secret);
    expect(everything).toContain(def.id); // the scan is meaningful: the rows are there, by id
    expect(JSON.stringify(rows.map((r) => r.data))).not.toMatch(/label/i);
    // no record value in the stored idempotency answers or the logs either
    const raw = await t.raw('postgres');
    const stored = await raw.query(
      'select response_body::text as b from platform.idempotency_record where tenant_id = $1',
      [A.tenantId],
    );
    expect(stored.rows.map((r) => r.b).join()).not.toContain(VALUE);
    expect(logs.join('\n')).not.toContain(VALUE);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("a refused request audits nothing about the target: tenant B's attempt on A's definition leaves A's audit unchanged", async () => {
    const def = await made(admin, { label: 'Untouched' });
    const before = (await auditFor(A.tenantId, def.id)).length;
    const res = await patch(adminB, def, { label: 'Hijacked' }, '"1"');
    expect(res.status).toBe(404);
    expect((await auditFor(A.tenantId, def.id)).length).toBe(before);
    expect((await auditFor(B.tenantId, def.id)).length).toBe(0);
  });
});
