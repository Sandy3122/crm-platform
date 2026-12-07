// Custom field definitions: tests added after the isolation audit of UI1-12 (PADR-004, 013, 036, 040). The routes and
// their first tests are in test/custom-field-definitions-api.test.ts; this file pins what the audit found missing, one
// rule per describe block, and every block must be red until that rule exists:
//   M1  the data tier of a definition decides who may SEE it (list) and who may CHANGE it (PATCH): a caller with
//       custom_fields.manage but without health_data.view / sensitive_data.view gets 403 on a health / sensitive
//       definition and the list omits it (PADR-036: unreadable fields are omitted, not blanked). A foreign tenant's id
//       still answers 404 first, byte-identical to an unknown id.
//   M3  a normal custom field is read and written by whoever can read and write the record, also by a member whose
//       role is assigned for ONE Location only (the permission of a normal field must not be one that only counts when
//       held tenant-wide).
//   L3  retiring the last active option of a REQUIRED choice field is 400 bad_request, errors[] code
//       invalid_definition (a required field nobody can fill in would block every new record).
//   M2  archived values: the contract says values are kept but no longer shown on records (it must not promise they
//       stay readable); the runtime pin is here too. The accepted PADR-004 text says "readable until purge": that is a
//       gap for the owner, this file pins the real behaviour.
//   L2  contract wording of `required`: checked when a record is CREATED and when a required value is cleared.
// No new Problem code (400 bad_request with errors[] codes as before), so the oasdiff gate in GitHub CI has nothing new
// to flag. Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerFieldIndexBackfill } from '../src/app/field-index.ts';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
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
let admin: string; // tenant A: custom_fields.manage + contact permissions (no sensitive / health data permission)
let plain: string; // tenant A: custom_fields.manage, no sensitive / health data permission
let clinician: string; // tenant A: custom_fields.manage + health_data.view
let sensitiveOnly: string; // tenant A: custom_fields.manage + sensitive_data.view
let both: string; // tenant A: custom_fields.manage + health_data.view + sensitive_data.view
let clinicianB: string; // tenant B: custom_fields.manage + health_data.view
let sensitiveB: string; // tenant B: custom_fields.manage + sensitive_data.view
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const MANAGE = ['custom_fields.manage', ...CONTACTS];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, { description?: string }>>;
  components: {
    schemas: Record<string, { description?: string; properties?: Record<string, { description?: string }> }>;
  };
};

let seq = 0;
const nextKey = (p = 'f') => `${p}_${++seq}`;
async function caller(tenantId: string, perms: string[], label: string): Promise<string> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms);
}
/** a member whose role is assigned for ONE Location only (no tenant-wide permission at all) */
async function scopedMember(
  tenantId: string,
  perms: string[],
  locationId: string,
  label: string,
): Promise<string> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
  return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), []);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  // switching filterable on enqueues the field's index backfill (M7-12b)
  registerFieldIndexBackfill(registry);
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Audit tenant A', 'AE');
  B = await makeTenant(t.db, 'Audit tenant B', 'IN');
  admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), MANAGE);
  plain = await caller(A.tenantId, MANAGE, 'plain');
  clinician = await caller(A.tenantId, [...MANAGE, 'health_data.view'], 'clinician');
  sensitiveOnly = await caller(A.tenantId, [...MANAGE, 'sensitive_data.view'], 'sensitive');
  both = await caller(A.tenantId, [...MANAGE, 'health_data.view', 'sensitive_data.view'], 'both');
  clinicianB = await caller(B.tenantId, [...MANAGE, 'health_data.view'], 'clinician-b');
  sensitiveB = await caller(B.tenantId, [...MANAGE, 'sensitive_data.view'], 'sensitive-b');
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
  return body as { errors?: { field: string; code: string }[] };
};
const refused = async (res: Response, code: string) => {
  const body = await problem(res, 'bad_request');
  expect(
    (body.errors ?? []).map((e) => e.code),
    `errors[] of ${JSON.stringify(body)}`,
  ).toContain(code);
};
const list = async (cookie: string, entity = 'contact'): Promise<Def[]> => {
  const res = await read(cookie, `${BASE}?entity_type=${entity}`);
  expect(res.status).toBe(200);
  return (await res.json()).data as Def[];
};
const create = (cookie: string, body: Record<string, unknown>) =>
  send('POST', cookie, BASE, {
    entity_type: 'contact',
    key: nextKey(),
    label: 'A field',
    field_type: 'text',
    ...body,
  });
const made = async (cookie: string, body: Record<string, unknown> = {}): Promise<Def> => {
  const res = await create(cookie, body);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return (await res.json()) as Def;
};
const patch = (
  cookie: string,
  id: string,
  body: unknown,
  ifMatch: string,
  extra: Record<string, string> = {},
) => send('PATCH', cookie, `${BASE}/${id}`, body, { 'if-match': ifMatch, ...extra });

interface Stored {
  label: string;
  status: string;
  version: number;
  required: boolean;
  options: Option[];
}
/** the stored definition, read straight from the table (so it does not depend on what the list shows the caller) */
const stored = (tenantId: string, id: string): Promise<Stored> =>
  t.db.withTenant(tenantId, async (tx) => {
    const r = (
      await sql<Stored>`select label, status, version, required, options from platform.field_definition where id = ${id}`.execute(
        tx.db,
      )
    ).rows[0];
    return r as Stored;
  });
/** a PATCH with the current stored version as If-Match */
const patchNow = async (cookie: string, tenantId: string, id: string, body: unknown) =>
  patch(cookie, id, body, `"${(await stored(tenantId, id)).version}"`);

const postContact = (cookie: string, body: Record<string, unknown>) =>
  send('POST', cookie, '/v1/contacts', { name: 'Synthetic Person', ...body });
const getContact = (cookie: string, id: string) => read(cookie, `/v1/contacts/${id}`);

// ---------------------------------------------------------------------------------------------------------
describe('M1: the data tier of a definition decides who may see it and who may change it (PADR-036)', () => {
  it('PATCH of a health definition needs health_data.view: rename, add options, retire options, required, filterable and archive are each 403 and nothing changes', async () => {
    const def = await made(clinician, {
      classification: 'health',
      field_type: 'choice',
      label: 'Health tier original',
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    });
    const before = await stored(A.tenantId, def.id);
    const changes: [string, unknown][] = [
      ['rename', { label: 'Renamed by the wrong caller' }],
      ['add options', { add_options: [{ label: 'Gamma' }] }],
      ['retire options', { retire_option_ids: [def.options[0]?.id] }],
      ['required', { required: true }],
      ['filterable', { filterable: true }],
      ['archive', { status: 'archived' }],
    ];
    for (const [name, body] of changes) {
      await problem(await patch(plain, def.id, body, quoted(def.etag)), 'forbidden');
      expect(await stored(A.tenantId, def.id), `after the refused ${name}`).toEqual(before); // not even the version moved
    }
    // sensitive_data.view is the wrong tier permission for a health field
    await problem(await patch(sensitiveOnly, def.id, { label: 'Wrong tier' }, quoted(def.etag)), 'forbidden');
    expect(await stored(A.tenantId, def.id)).toEqual(before);
  });

  it('PATCH of a sensitive definition needs sensitive_data.view: the same changes are 403 for a caller without it, and nothing changes', async () => {
    const def = await made(sensitiveOnly, {
      classification: 'sensitive',
      field_type: 'choice',
      label: 'Sensitive tier original',
      options: [{ label: 'One' }, { label: 'Two' }],
    });
    const before = await stored(A.tenantId, def.id);
    const changes: [string, unknown][] = [
      ['rename', { label: 'Renamed by the wrong caller' }],
      ['add options', { add_options: [{ label: 'Three' }] }],
      ['retire options', { retire_option_ids: [def.options[0]?.id] }],
      ['archive', { status: 'archived' }],
    ];
    for (const [name, body] of changes) {
      await problem(await patch(plain, def.id, body, quoted(def.etag)), 'forbidden');
      expect(await stored(A.tenantId, def.id), `after the refused ${name}`).toEqual(before);
    }
    // health_data.view is the wrong tier permission for a sensitive field
    await problem(await patch(clinician, def.id, { label: 'Wrong tier' }, quoted(def.etag)), 'forbidden');
    expect(await stored(A.tenantId, def.id)).toEqual(before);
  });

  it('the caller who holds the data permission changes the definition (positive control: the 403s above are the rule, not a broken route)', async () => {
    const health = await made(clinician, {
      classification: 'health',
      field_type: 'choice',
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    });
    const renamed = await patch(clinician, health.id, { label: 'Health renamed' }, quoted(health.etag));
    expect(renamed.status).toBe(200);
    const added = await patch(clinician, health.id, { add_options: [{ label: 'Gamma' }] }, '"2"');
    expect(added.status).toBe(200);
    expect(
      (await patch(clinician, health.id, { retire_option_ids: [health.options[0]?.id] }, '"3"')).status,
    ).toBe(200);
    expect((await patch(clinician, health.id, { status: 'archived' }, '"4"')).status).toBe(200);
    expect((await stored(A.tenantId, health.id)).status).toBe('archived');

    const sensitive = await made(sensitiveOnly, { classification: 'sensitive', label: 'Sensitive own' });
    expect((await patch(sensitiveOnly, sensitive.id, { label: 'Sensitive renamed' }, '"1"')).status).toBe(
      200,
    );
    // a caller holding both permissions changes either tier
    const other = await made(both, { classification: 'health' });
    expect((await patch(both, other.id, { filterable: true }, '"1"')).status).toBe(200);
    // and a normal field needs no data permission at all
    const normal = await made(plain, { label: 'Normal field' });
    expect((await patch(plain, normal.id, { label: 'Normal renamed' }, '"1"')).status).toBe(200);
  });

  it("another tenant's health or sensitive definition still answers 404 first, byte-identical to an unknown id, for a caller without the data permission", async () => {
    const foreignHealth = await made(clinicianB, { classification: 'health', label: 'B health secret' });
    const foreignSensitive = await made(sensitiveB, {
      classification: 'sensitive',
      label: 'B sensitive secret',
    });
    const own = await made(clinician, { classification: 'health', label: 'A health own' });
    const init = (id: string) =>
      capture(url(`${BASE}/${id}`), {
        method: 'PATCH',
        ...withSession(plain, {
          'content-type': 'application/json',
          'idempotency-key': uuidv7(),
          'if-match': '"1"',
        }),
        body: JSON.stringify({ label: 'Nope' }),
      });
    const unknown = await init(uuidv7());
    expect(unknown.status).toBe(404);
    expect(stable(await init(foreignHealth.id))).toEqual(stable(unknown));
    expect(stable(await init(foreignSensitive.id))).toEqual(stable(unknown));
    // the caller's OWN tenant's health definition is a different answer (403): the 404 is not a broken route, and the
    // 403 never reaches a caller for an id that is not in their tenant
    const mine = await init(own.id);
    expect(mine.status).toBe(403);
    expect(await stored(B.tenantId, foreignHealth.id)).toMatchObject({
      label: 'B health secret',
      version: 1,
    });
    // tenant B's own callers can change their own definitions (isolation control)
    expect((await patch(clinicianB, foreignHealth.id, { label: 'B health renamed' }, '"1"')).status).toBe(
      200,
    );
  });

  it('GET omits the definitions whose tier the caller lacks (no blank entry), and shows them to the caller who holds the permission', async () => {
    const normal = await made(admin, { label: 'Tier list normal Zulu' });
    const sensitive = await made(sensitiveOnly, {
      classification: 'sensitive',
      label: 'Tier list sensitive Zulu',
    });
    const health = await made(clinician, { classification: 'health', label: 'Tier list health Zulu' });
    const archivedHealth = await made(clinician, {
      classification: 'health',
      label: 'Tier list archived health Zulu',
    });
    expect((await patch(clinician, archivedHealth.id, { status: 'archived' }, '"1"')).status).toBe(200);

    const ids = async (cookie: string) => (await list(cookie)).map((d) => d.id);
    // no data permission: only the normal field, and no trace of the others (not by id, not by label)
    const forPlain = await list(plain);
    expect(forPlain.map((d) => d.id)).toContain(normal.id);
    for (const hidden of [sensitive, health, archivedHealth])
      expect(
        forPlain.map((d) => d.id),
        hidden.id,
      ).not.toContain(hidden.id);
    expect(JSON.stringify(forPlain)).not.toContain('sensitive Zulu');
    expect(JSON.stringify(forPlain)).not.toContain('health Zulu');
    expect(forPlain.every((d) => d.label !== '' && d.key !== '')).toBe(true); // omitted, not blanked
    expect((await ids(admin)).includes(health.id)).toBe(false);
    // the wrong tier permission does not unlock the other tier
    expect(await ids(sensitiveOnly)).toContain(sensitive.id);
    expect(await ids(sensitiveOnly)).not.toContain(health.id);
    expect(await ids(clinician)).toContain(health.id);
    expect(await ids(clinician)).toContain(archivedHealth.id);
    expect(await ids(clinician)).not.toContain(sensitive.id);
    // positive control: a caller holding both sees all four, so the omissions above are the rule
    const all = await ids(both);
    for (const d of [normal, sensitive, health, archivedHealth]) expect(all).toContain(d.id);
    // the stored rows are all there: the omission is a view, not a loss
    for (const d of [normal, sensitive, health, archivedHealth])
      expect((await stored(A.tenantId, d.id)).label).toBe(d.label);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('M3: a normal custom field is visible and writable to a Location-scoped member of the record', () => {
  const RECORD = ['locations.view', 'contacts.view', 'contacts.manage'];
  let S: Tenant;
  let adminS: string; // tenant-wide: custom_fields.manage + contacts
  let clinicianS: string; // tenant-wide, health_data.view
  let locOne: string;
  let locTwo: string;

  beforeAll(async () => {
    S = await makeTenant(t.db, 'Scoped tenant', 'AE');
    locOne = (S.locationIds as string[])[0] as string;
    locTwo = await t.db.withTenant(S.tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('platform.location')
        .values({ name: 'Second site', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    adminS = await makeSession(t.db, S.tenantId, S.adminMembershipId as string, api.clock.now(), MANAGE);
    clinicianS = await caller(S.tenantId, [...MANAGE, 'health_data.view'], 'clinician-s');
  });

  it('a member scoped to ONE Location reads a normal custom field value on a Contact of that Location (GET one and list)', async () => {
    const def = await made(adminS, { key: 'greeting_note', label: 'Greeting note' });
    const saved = await postContact(adminS, {
      location_id: locOne,
      custom_fields: { greeting_note: 'Hello synthetic' },
    });
    expect(saved.status).toBe(201);
    const id = (await saved.json()).id as string;
    expect(def.classification).toBe('normal');

    // the tenant-wide admin sees the value (so the scoped member's missing value below is the rule, not a missing write)
    expect((await (await getContact(adminS, id)).json()).custom_fields.greeting_note).toBe('Hello synthetic');

    for (const [name, perms] of [
      ['locations.view + contacts.view + contacts.manage', RECORD],
      ['contacts.view + contacts.manage only', ['contacts.view', 'contacts.manage']],
    ] as const) {
      const scoped = await scopedMember(S.tenantId, [...perms], locOne, 'scoped-read');
      const one = await getContact(scoped, id);
      expect(one.status, name).toBe(200);
      expect((await one.json()).custom_fields, name).toEqual({ greeting_note: 'Hello synthetic' });
      const page = (await (await read(scoped, '/v1/contacts')).json()).data as {
        id: string;
        custom_fields: Record<string, unknown>;
      }[];
      expect(page.find((c) => c.id === id)?.custom_fields, name).toEqual({
        greeting_note: 'Hello synthetic',
      });
    }
  });

  it('a member scoped to ONE Location writes a normal custom field on create and on change of a Contact of that Location', async () => {
    await made(adminS, { key: 'visit_count', label: 'Visit count', field_type: 'number' });
    const scoped = await scopedMember(S.tenantId, RECORD, locOne, 'scoped-write');
    const created = await postContact(scoped, { location_id: locOne, custom_fields: { visit_count: 3 } });
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(201);
    const { id, version } = (await created.json()) as { id: string; version: number };
    expect((await (await getContact(scoped, id)).json()).custom_fields.visit_count).toBe(3);
    const changed = await send(
      'PATCH',
      scoped,
      `/v1/contacts/${id}`,
      { custom_fields: { visit_count: 4 } },
      { 'if-match': `"${version}"` },
    );
    expect(changed.status, JSON.stringify(await changed.clone().json())).toBe(200);
    expect((await (await getContact(adminS, id)).json()).custom_fields.visit_count).toBe(4);
    // the same write from a member with no custom-field-relevant extra permission, only contacts.manage for this Location
    const bare = await scopedMember(S.tenantId, ['contacts.view', 'contacts.manage'], locOne, 'scoped-bare');
    const bareCreate = await postContact(bare, { location_id: locOne, custom_fields: { visit_count: 5 } });
    expect(bareCreate.status).toBe(201);
  });

  it('a member with no access to the Contact still gets nothing: 404 like an unknown id, no value in any answer, and no write', async () => {
    await made(adminS, { key: 'room_note', label: 'Room note' });
    const secret = 'synthetic-room-note-7421';
    const saved = await postContact(adminS, { location_id: locOne, custom_fields: { room_note: secret } });
    expect(saved.status).toBe(201);
    const id = (await saved.json()).id as string;
    const mineTwo = await postContact(adminS, {
      location_id: locTwo,
      custom_fields: { room_note: 'second-site-value' },
    });
    expect(mineTwo.status).toBe(201);
    const twoId = (await mineTwo.json()).id as string;

    const elsewhere = await scopedMember(S.tenantId, RECORD, locTwo, 'scoped-elsewhere');
    const hidden = await capture(url(`/v1/contacts/${id}`), withSession(elsewhere));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(elsewhere));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    expect(hidden.body).not.toContain(secret);
    const page = await (await read(elsewhere, '/v1/contacts')).text();
    expect(page).not.toContain(secret);
    expect(page).toContain(twoId); // the member sees their own Location (the answers above are not a broken route)
    expect(JSON.parse(page).data.find((c: { id: string }) => c.id === twoId).custom_fields).toEqual({
      room_note: 'second-site-value',
    }); // ... including the value of the normal field
    // writing to the other Location is refused, and nothing is stored
    const write = await postContact(elsewhere, {
      location_id: locOne,
      custom_fields: { room_note: 'sneaky' },
    });
    expect(write.status).toBe(403);
    const patched = await send(
      'PATCH',
      elsewhere,
      `/v1/contacts/${id}`,
      { custom_fields: { room_note: 'sneaky' } },
      { 'if-match': '"1"' },
    );
    expect(patched.status).toBe(404);
    expect((await (await getContact(adminS, id)).json()).custom_fields.room_note).toBe(secret);
    // a member with no contact permission at all: forbidden
    const nobody = await caller(S.tenantId, ['locations.view'], 'nobody');
    await problem(await getContact(nobody, id), 'forbidden');
  });

  it('negative control: a health field is NOT opened by the fix: the scoped member neither reads nor writes it, the clinician does', async () => {
    const health = await made(clinicianS, {
      key: 'dental_history',
      label: 'Dental history',
      classification: 'health',
    });
    await made(adminS, { key: 'front_desk_note', label: 'Front desk note' });
    const saved = await postContact(clinicianS, {
      location_id: locOne,
      custom_fields: { dental_history: 'synthetic history', front_desk_note: 'synthetic desk note' },
    });
    expect(saved.status).toBe(201);
    const id = (await saved.json()).id as string;
    expect(health.classification).toBe('health');
    const scoped = await scopedMember(S.tenantId, RECORD, locOne, 'scoped-health');
    const got = await getContact(scoped, id);
    expect(got.status).toBe(200);
    const body = await got.json();
    expect(body.custom_fields).not.toHaveProperty('dental_history'); // omitted, not blank
    expect(JSON.stringify(body)).not.toContain('synthetic history');
    expect(body.custom_fields.front_desk_note).toBe('synthetic desk note'); // the normal field IS there
    const write = await send(
      'PATCH',
      scoped,
      `/v1/contacts/${id}`,
      { custom_fields: { dental_history: 'overwritten' } },
      { 'if-match': '"1"' },
    );
    expect(write.status).toBe(403);
    expect((await (await getContact(clinicianS, id)).json()).custom_fields.dental_history).toBe(
      'synthetic history',
    );
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('L3: retiring the last active option of a required choice field is refused', () => {
  // its own tenant: a required field would reach every later contact create of a shared tenant
  let L: Tenant;
  let adminL: string;
  beforeAll(async () => {
    L = await makeTenant(t.db, 'Required options tenant', 'AE');
    adminL = await makeSession(t.db, L.tenantId, L.adminMembershipId as string, api.clock.now(), MANAGE);
  });

  it('a required choice field keeps one active option: retiring the last one (alone or with the others at once) is 400 invalid_definition and nothing changes', async () => {
    const def = await made(adminL, {
      field_type: 'choice',
      required: true,
      label: 'Required choice',
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    });
    const [alpha, beta] = def.options as [Option, Option];
    // one active option remains: allowed
    const first = await patch(adminL, def.id, { retire_option_ids: [alpha.id] }, quoted(def.etag));
    expect(first.status).toBe(200);
    const afterFirst = await stored(L.tenantId, def.id);
    // the last active option: refused, nothing changes (not even the version)
    await refused(
      await patchNow(adminL, L.tenantId, def.id, { retire_option_ids: [beta.id] }),
      'invalid_definition',
    );
    expect(await stored(L.tenantId, def.id)).toEqual(afterFirst);
    expect(afterFirst.options.filter((o) => !o.retired).map((o) => o.id)).toEqual([beta.id]);

    // all of them in one request on a fresh required field
    const two = await made(adminL, {
      field_type: 'choice',
      required: true,
      options: [{ label: 'Gold' }, { label: 'Silver' }],
    });
    const beforeTwo = await stored(L.tenantId, two.id);
    await refused(
      await patch(adminL, two.id, { retire_option_ids: two.options.map((o) => o.id) }, quoted(two.etag)),
      'invalid_definition',
    );
    expect(await stored(L.tenantId, two.id)).toEqual(beforeTwo);

    // a required choice field with a single option cannot retire it either
    const single = await made(adminL, {
      field_type: 'choice',
      required: true,
      options: [{ label: 'Only' }],
    });
    await refused(
      await patch(adminL, single.id, { retire_option_ids: [single.options[0]?.id] }, quoted(single.etag)),
      'invalid_definition',
    );
    expect((await stored(L.tenantId, single.id)).options.every((o) => !o.retired)).toBe(true);
  });

  it('switching required on in the same request does not get round it: required + retiring every option is refused', async () => {
    const def = await made(adminL, { field_type: 'choice', options: [{ label: 'Red' }, { label: 'Blue' }] });
    const before = await stored(L.tenantId, def.id);
    await refused(
      await patch(
        adminL,
        def.id,
        { required: true, retire_option_ids: def.options.map((o) => o.id) },
        quoted(def.etag),
      ),
      'invalid_definition',
    );
    expect(await stored(L.tenantId, def.id)).toEqual(before);
  });

  it('allowed when the field is not required, and when an active option remains or is added in the same request', async () => {
    const optional = await made(adminL, {
      field_type: 'choice',
      required: false,
      options: [{ label: 'Left' }, { label: 'Right' }],
    });
    const all = await patch(
      adminL,
      optional.id,
      { retire_option_ids: optional.options.map((o) => o.id) },
      quoted(optional.etag),
    );
    expect(all.status).toBe(200);
    expect(((await all.json()) as Def).options.every((o) => o.retired)).toBe(true);

    const req = await made(adminL, { field_type: 'choice', required: true, options: [{ label: 'Old' }] });
    const swap = await patch(
      adminL,
      req.id,
      { add_options: [{ label: 'New' }], retire_option_ids: [req.options[0]?.id] },
      quoted(req.etag),
    );
    expect(swap.status).toBe(200); // the field ends with an active option
    const end = ((await swap.json()) as Def).options;
    expect(end.map((o) => [o.label, o.retired])).toEqual([
      ['Old', true],
      ['New', false],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('M2: archived values are kept, but no longer shown on records', () => {
  const sentencesAbout = (text: string, word: RegExp) =>
    text
      .replace(/\s+/g, ' ')
      .split(/(?<=[.;:])\s+/)
      .filter((s) => word.test(s))
      .join(' ');

  it('the PATCH description says archived values are kept but no longer shown on records, and does not promise they stay readable', () => {
    const description = (spec.paths[`${BASE}/{id}`]?.patch?.description ?? '').replace(/\s+/g, ' ');
    expect(description.length).toBeGreaterThan(0);
    const archive = sentencesAbout(description, /archive/i);
    expect(archive).toMatch(
      /\b(kept|stay stored|stays stored|remain stored|remains stored|not deleted|retained)\b/i,
    );
    expect(archive).toMatch(/no longer (shown|visible|displayed|returned|appear|listed)/i);
    expect(archive).toMatch(/record/i);
    // the promise the code does not keep: the archived field's values are not readable on records
    expect(archive).not.toMatch(/(stay|stays|remain|remains|still|keep|keeps)\s+(be\s+)?readable/i);
    expect(archive).not.toMatch(/values? (can|may) (still )?be read/i);
    // the validator can fail: the old wording is caught by the same pattern
    expect('the field stays listed, its stored values stay readable, and it takes no new values').toMatch(
      /(stay|stays|remain|remains|still|keep|keeps)\s+(be\s+)?readable/i,
    );
  });

  it('after archiving, the value is absent from GET /v1/contacts/{id} custom_fields but still stored in the Contact row (end to end)', async () => {
    const def = await made(admin, { key: nextKey('arch_note'), label: 'Archive note' });
    const VALUE = 'synthetic-archived-value-9137';
    const saved = await postContact(admin, { custom_fields: { [def.key]: VALUE } });
    expect(saved.status).toBe(201);
    const id = (await saved.json()).id as string;
    expect((await (await getContact(admin, id)).json()).custom_fields[def.key]).toBe(VALUE); // shown while active

    expect((await patch(admin, def.id, { status: 'archived' }, quoted(def.etag))).status).toBe(200);
    const after = await getContact(admin, id);
    expect(after.status).toBe(200);
    const body = await after.json();
    expect(body.custom_fields).not.toHaveProperty(def.key);
    expect(JSON.stringify(body)).not.toContain(VALUE);
    const page = await (await read(admin, '/v1/contacts')).text();
    expect(page).not.toContain(VALUE);
    // kept: the value is still in the row, by definition id (read outside the API)
    const raw = await t.raw('postgres');
    const row = await raw.query(
      'select custom_values from contact.contact where id = $1 and tenant_id = $2',
      [id, A.tenantId],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].custom_values).toEqual({ [def.id]: VALUE });
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('L2: the contract says when "required" is checked', () => {
  const clean = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ');
  const places: [string, () => string][] = [
    ['POST description', () => clean(spec.paths[BASE]?.post?.description)],
    ['PATCH description', () => clean(spec.paths[`${BASE}/{id}`]?.patch?.description)],
    [
      'CustomFieldDefinition.required',
      () => clean(spec.components.schemas.CustomFieldDefinition?.properties?.required?.description),
    ],
  ];

  for (const [name, text] of places) {
    it(`${name}: required is checked when a record is created and when a required value is cleared, not on "edited records" in general`, () => {
      const t = text();
      expect(t.length, name).toBeGreaterThan(0);
      expect(t).not.toMatch(/edited records/i);
      expect(t).toMatch(/\bcreated\b/i);
      expect(t).toMatch(/\b(cleared|clearing|clears)\b/i);
    });
  }
});
