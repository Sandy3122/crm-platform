// Erasure API (M1-09; PADR-029, 042, 013): POST /v1/contacts/{id}/erasure over HTTP. 202 with the erased ids; the id then
// answers 410 for the erasure lag and 404 after; a held Contact answers 409; another tenant's Contact answers like an
// unknown one; the response matches the OpenAPI schema. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from './support/api.ts';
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
let records: string; // retention.manage + retention_hold.view
let staffA: string; // contacts only
let managerNoView: string; // retention.manage without retention_hold.view
let cookieB: string;
const registry = new WorkRegistry();
const keys = fingerprintKeys(Buffer.alloc(32, 7));
const permissions = registerContactPermissions(platformPermissions());
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

async function member(tenantId: string, perms: string[]): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return makeSession(t.db, tenantId, membershipId, api.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-06T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, { clock, registry });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, { clock, registry, keys });
    },
  });
  A = await makeTenant(t.db, 'Retention API A', 'AE');
  B = await makeTenant(t.db, 'Retention API B', 'IN');
  records = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
    ...CONTACTS,
    'retention.manage',
    'retention_hold.view',
  ]);
  staffA = await member(A.tenantId, CONTACTS);
  managerNoView = await member(A.tenantId, [...CONTACTS, 'retention.manage']);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), [
    ...CONTACTS,
    'retention.manage',
    'retention_hold.view',
  ]);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const post = (cookie: string, path: string, body: unknown = {}, key = uuidv7()) =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': key }),
    body: JSON.stringify(body),
  });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const contact = async (cookie: string, tenant: typeof A, name: string) => {
  const res = await post(cookie, '/v1/contacts', { name, location_id: tenant.locationIds[0] });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const HOLD = { reason: 'legal_request', review_on: '2027-06-01' };

let erasedId = '';

describe('erasure over HTTP', () => {
  it('erases (202), then 410 during the lag and 404 after it; a replay with the same key answers the same', async () => {
    const id = await contact(staffA, A, 'Http Erased Zyvrane');
    // without retention.manage the call is refused before any lookup
    expect((await post(staffA, `/v1/contacts/${id}/erasure`)).status).toBe(403);
    const key = uuidv7();
    const res = await post(records, `/v1/contacts/${id}/erasure`, {}, key);
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(validate('ContactErasure', body)).toBe(true);
    expect(body.erased_ids).toEqual([id]);
    expect(
      (await post(records, `/v1/contacts/${id}/erasure`, {}, key)).headers.get('idempotent-replayed'),
    ).toBe('true');

    const gone = await read(records, `/v1/contacts/${id}`);
    expect(gone.status).toBe(410);
    expect((await gone.json()).code).toBe('record_erased');
    const patch = await fetch(url(`/v1/contacts/${id}`), {
      method: 'PATCH',
      ...withSession(records, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'x' }),
    });
    expect(patch.status).toBe(410);
    expect((await post(records, `/v1/contacts/${id}/erasure`)).status).toBe(410);
    // the name is nowhere in the list, and a second erasure is refused
    const list = JSON.stringify(await (await read(records, '/v1/contacts?limit=200')).json());
    expect(list).not.toContain('Zyvrane');

    erasedId = id;
  });

  it('refuses a held Contact (409 record_held) and needs retention_hold.view as well', async () => {
    const id = await contact(staffA, A, 'Http Held Erase');
    expect(
      (
        await post(records, `/v1/contacts/${id}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    const refused = await post(records, `/v1/contacts/${id}/erasure`);
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('record_held');
    expect((await post(managerNoView, `/v1/contacts/${id}/erasure`)).status).toBe(403);
    expect(
      (await post(records, `/v1/contacts/${id}/retention-hold/release`, { reason: 'resolved' })).status,
    ).toBe(200);
    expect((await post(records, `/v1/contacts/${id}/erasure`)).status).toBe(202);
  });

  it("another tenant's Contact answers like an unknown or malformed id", async () => {
    const id = await contact(staffA, A, 'Http Foreign Erase');
    const foreign = await capture(url(`/v1/contacts/${id}/erasure`), {
      method: 'POST',
      ...withSession(cookieB, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: '{}',
    });
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}/erasure`), {
      method: 'POST',
      ...withSession(cookieB, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: '{}',
    });
    const malformed = await capture(url('/v1/contacts/not-an-id/erasure'), {
      method: 'POST',
      ...withSession(cookieB, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: '{}',
    });
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    expect((await read(staffA, `/v1/contacts/${id}`)).status).toBe(200);
  });

  // last: the clock only moves forward, and every earlier session ends with the jump
  it('after the 35-day erasure lag the id answers like an unknown one (404)', async () => {
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      'retention.manage',
      'retention_hold.view',
    ]);
    const late = await capture(url(`/v1/contacts/${erasedId}`), withSession(later));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}`), withSession(later));
    expect(late.status).toBe(404);
    expect(stable(late)).toEqual(stable(unknown));
  });
});
