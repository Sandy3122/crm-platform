// Company API (M1-10; PADR-013, 014, 036, 040): CRUD with ETag and If-Match, custom fields by key with field
// visibility, a Contact in several Companies, held Contacts hidden from Company lists, archived Companies refusing
// links, merged and erased Contacts refused, the contract schemas, and another tenant's records answering like unknown
// ones. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../src/modules/company/index.ts';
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
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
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
let manager: string; // companies.manage + contacts + retention
let viewer: string; // companies.view + contacts.view
let noCompanies: string; // contacts only
let cookieB: string;
const registry = new WorkRegistry();
const permissions = registerCompanyPermissions(registerContactPermissions(platformPermissions()));
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RETENTION = ['retention.manage', 'retention_hold.view'];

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
  const clock = new TestClock('2026-11-09T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, { clock, registry, mergeMovers: [companyMergeMover] });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, { clock, registry, keys: undefined });
      registerCompanyRoutes(server.app, server.pipeline, { clock, registry, permissions });
    },
  });
  A = await makeTenant(t.db, 'Company API A', 'AE');
  B = await makeTenant(t.db, 'Company API B', 'IN');
  const all = [...CONTACTS, ...RETENTION, 'companies.view', 'companies.manage'];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  viewer = await member(A.tenantId, [...CONTACTS, 'companies.view']);
  noCompanies = await member(A.tenantId, CONTACTS);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), all);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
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
const post = (cookie: string, path: string, body: unknown = {}) => send('POST', cookie, path, body);
/** the whole answer: status, headers (apart from Date and X-Correlation-Id) and body */
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const company = async (name: string, extra: Record<string, unknown> = {}) => {
  const res = await post(manager, '/v1/companies', { name, ...extra });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const contact = async (tenant: typeof A, name: string, cookie = manager) => {
  const res = await post(cookie, '/v1/contacts', { name, location_id: tenant.locationIds[0] });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};

describe('Companies over HTTP', () => {
  it('creates, reads with an ETag, changes with If-Match, archives, and lists', async () => {
    const created = await post(manager, '/v1/companies', { name: 'Http Brightwater Clinic' });
    expect(created.status).toBe(201);
    const w = await created.json();
    expect(validate('ContactWritten', w)).toBe(true);
    expect(created.headers.get('location')).toBe(`/v1/companies/${w.id}`);

    const got = await read(viewer, `/v1/companies/${w.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe('"1"');
    const body = await got.json();
    expect(validate('Company', body)).toBe(true);
    expect(body).toMatchObject({ name: 'Http Brightwater Clinic', status: 'active', version: 1 });

    expect((await send('PATCH', manager, `/v1/companies/${w.id}`, { name: 'x' })).status).toBe(428);
    const stale = await send('PATCH', manager, `/v1/companies/${w.id}`, { name: 'x' }, { 'if-match': '"9"' });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');
    const ok = await send(
      'PATCH',
      manager,
      `/v1/companies/${w.id}`,
      { name: 'Http Brightwater Group' },
      { 'if-match': '"1"' },
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: w.id, version: 2 });
    const arch = await send(
      'PATCH',
      manager,
      `/v1/companies/${w.id}`,
      { archived: true },
      { 'if-match': '"2"' },
    );
    expect(arch.status).toBe(200);

    const list = await (await read(viewer, '/v1/companies?limit=200')).json();
    expect(validate('CompanyPage', list)).toBe(true);
    expect(list.data.map((c: { id: string }) => c.id)).not.toContain(w.id);
    const all = await (await read(viewer, '/v1/companies?include_archived=true&limit=200')).json();
    expect(all.data.map((c: { id: string }) => c.id)).toContain(w.id);
  });

  it('needs companies.manage to change and companies.view to read; an unknown or malformed id is 404', async () => {
    const id = await company('Http Permissions Co');
    expect((await post(viewer, '/v1/companies', { name: 'nope' })).status).toBe(403);
    expect(
      (await send('PATCH', viewer, `/v1/companies/${id}`, { name: 'x' }, { 'if-match': '"1"' })).status,
    ).toBe(403);
    expect((await read(noCompanies, `/v1/companies/${id}`)).status).toBe(403);
    expect((await read(noCompanies, '/v1/companies')).status).toBe(403);
    const unknown = await capture(url(`/v1/companies/${uuidv7()}`), withSession(manager));
    const malformed = await capture(url('/v1/companies/not-a-uuid'), withSession(manager));
    expect(unknown.status).toBe(404);
    expect(stable(malformed)).toEqual(stable(unknown));
    expect((await post(manager, '/v1/companies', { name: '' })).status).toBe(400);
  });

  it('custom fields: written and read by key, hidden from a caller who may not read the field', async () => {
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        api.clock,
        permissions,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'company',
          key: 'account_tier',
          label: 'Account tier',
          type: 'text',
          permission: 'revenue.view',
        },
      ),
    );
    expect(def.key).toBe('account_tier');
    const revenue = await member(A.tenantId, [
      ...CONTACTS,
      'companies.view',
      'companies.manage',
      'revenue.view',
    ]);
    const created = await post(revenue, '/v1/companies', {
      name: 'Http Custom Co',
      custom_fields: { account_tier: 'gold' },
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    expect((await (await read(revenue, `/v1/companies/${id}`)).json()).custom_fields).toEqual({
      account_tier: 'gold',
    });
    // the manager does not hold revenue.view: the value is omitted, not null
    expect((await (await read(manager, `/v1/companies/${id}`)).json()).custom_fields).toEqual({});
    expect(
      (await post(manager, '/v1/companies', { name: 'x', custom_fields: { account_tier: 'gold' } })).status,
    ).toBe(403);
    expect(
      (await post(revenue, '/v1/companies', { name: 'x', custom_fields: { not_a_field: 1 } })).status,
    ).toBe(400);
  });
});

describe('Contacts of a Company', () => {
  it('links, lists, changes the role, removes; one Contact in two Companies; the contract schemas hold', async () => {
    const p = await contact(A, 'Http Member Orlavine');
    const c1 = await company('Http Link One');
    const c2 = await company('Http Link Two');
    const linked = await post(manager, `/v1/companies/${c1}/contacts`, { contact_id: p, role: 'employee' });
    expect(linked.status).toBe(201);
    expect(validate('CompanyLink', await linked.json())).toBe(true);
    expect((await post(manager, `/v1/companies/${c2}/contacts`, { contact_id: p })).status).toBe(201);
    expect(
      (await post(manager, `/v1/companies/${c1}/contacts`, { contact_id: p, role: 'owner' })).status,
    ).toBe(201);
    expect(
      (await post(manager, `/v1/companies/${c1}/contacts`, { contact_id: p, role: 'Not A Code' })).status,
    ).toBe(400);

    const list = await (await read(viewer, `/v1/companies/${c1}/contacts`)).json();
    expect(validate('CompanyContactList', list)).toBe(true);
    expect(list.data).toEqual([{ company_id: c1, contact_id: p, role: 'owner' }]);
    const mine = await (await read(viewer, `/v1/contacts/${p}/companies`)).json();
    expect(validate('CompanyList', mine)).toBe(true);
    expect(mine.data.map((c: { id: string }) => c.id).sort()).toEqual([c1, c2].sort());

    expect((await send('DELETE', manager, `/v1/companies/${c1}/contacts/${p}`)).status).toBe(200);
    expect((await send('DELETE', manager, `/v1/companies/${c1}/contacts/${p}`)).status).toBe(404);
    expect((await post(viewer, `/v1/companies/${c2}/contacts`, { contact_id: p })).status).toBe(403);
  });

  it('refuses an archived Company (409), a merged Contact (409), an erased one (410); a merge moves the links', async () => {
    const arch = await company('Http Archived Co');
    expect(
      (await send('PATCH', manager, `/v1/companies/${arch}`, { archived: true }, { 'if-match': '"1"' }))
        .status,
    ).toBe(200);
    const p = await contact(A, 'Http Archived Member');
    const refused = await post(manager, `/v1/companies/${arch}/contacts`, { contact_id: p });
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('company_archived');

    const co = await company('Http Merge Co');
    const dup = await contact(A, 'Http Merge Dup');
    const keep = await contact(A, 'Http Merge Keep');
    expect(
      (await post(manager, `/v1/companies/${co}/contacts`, { contact_id: dup, role: 'billing' })).status,
    ).toBe(201);
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    expect((await (await read(manager, `/v1/companies/${co}/contacts`)).json()).data).toEqual([
      { company_id: co, contact_id: keep, role: 'billing' },
    ]);
    const merged = await post(manager, `/v1/companies/${co}/contacts`, { contact_id: dup });
    expect(merged.status).toBe(409);
    expect((await merged.json()).code).toBe('record_merged');

    const gone = await contact(A, 'Http Erased Member');
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    const erased = await post(manager, `/v1/companies/${co}/contacts`, { contact_id: gone });
    expect(erased.status).toBe(410);
  });

  // M1-21: a merged Contact answers 301 to the survivor's list on every GET that is keyed by the Contact
  it('GET /v1/contacts/{id}/companies on a merged Contact answers 301 to the survivor, never 409', async () => {
    const co = await company('Redirect Co');
    const keep = await contact(A, 'Redirect Keep');
    const dup = await contact(A, 'Redirect Dup');
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: keep })).status).toBe(201);
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    const res = await read(manager, `/v1/contacts/${dup}/companies`);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(`/v1/contacts/${keep}/companies`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.code).toBe('record_merged');
    expect(body.merged_into).toBe(keep);
    // the survivor's own list is a normal 200
    const own = await read(manager, `/v1/contacts/${keep}/companies`);
    expect(own.status).toBe(200);
    expect((await own.json()).data.map((c: { id: string }) => c.id)).toEqual([co]);
    // a caller who cannot see the survivor is not told where it went: the record answers like an unknown one
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}/companies`), withSession(manager));
    expect(unknown.status).toBe(404);
  });

  it('a held Contact is hidden from the Company’s list and cannot be linked by a caller who may not see held records', async () => {
    const co = await company('Http Held Co');
    const p = await contact(A, 'Http Held Member');
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: p })).status).toBe(201);
    expect(
      (
        await post(manager, `/v1/contacts/${p}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    expect((await (await read(viewer, `/v1/companies/${co}/contacts`)).json()).data).toEqual([]);
    expect((await (await read(manager, `/v1/companies/${co}/contacts`)).json()).data).toHaveLength(1);
    expect((await read(viewer, `/v1/contacts/${p}/companies`)).status).toBe(404);
    expect((await post(viewer, `/v1/companies/${co}/contacts`, { contact_id: p })).status).toBe(403);
    const unlink = await capture(url(`/v1/companies/${co}/contacts/${p}`), {
      method: 'DELETE',
      ...withSession(manager, { 'idempotency-key': uuidv7() }),
    });
    expect(unlink.status).toBe(200); // the manager holds retention_hold.view
  });
});

describe('isolation', () => {
  it("another tenant's Company, Contact and links answer like unknown ones on every route", async () => {
    const co = await company('Http Foreign Co');
    const p = await contact(A, 'Http Foreign Member');
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: p })).status).toBe(201);
    const cases: [string, string, unknown?][] = [
      ['GET', `/v1/companies/${co}`],
      ['PATCH', `/v1/companies/${co}`, { name: 'x' }],
      ['GET', `/v1/companies/${co}/contacts`],
      ['POST', `/v1/companies/${co}/contacts`, { contact_id: p }],
      ['DELETE', `/v1/companies/${co}/contacts/${p}`],
      ['GET', `/v1/contacts/${p}/companies`],
    ];
    for (const [method, path, body] of cases) {
      const init = (u: string) => ({
        method,
        ...withSession(cookieB, {
          ...(body ? { 'content-type': 'application/json' } : {}),
          'idempotency-key': uuidv7(),
          'if-match': '"1"',
        }),
        ...(body ? { body: JSON.stringify(body) } : {}),
        _u: u,
      });
      const foreign = await capture(url(path), init(path));
      const unknownPath = path.replaceAll(co, uuidv7()).replaceAll(p, uuidv7());
      const unknown = await capture(url(unknownPath), init(unknownPath));
      expect(foreign.status, `${method} ${path}`).toBe(404);
      expect(stable(foreign), `${method} ${path}`).toEqual(stable(unknown));
      // a malformed id (in either position) answers the same as an unknown one
      for (const bad of [
        path.replace(/[0-9a-f-]{36}/, 'not-a-uuid'),
        path.replace(/[0-9a-f-]{36}(?!.*[0-9a-f-]{36})/, 'not-a-uuid'),
      ]) {
        const malformed = await capture(url(bad), init(bad));
        expect(stable(malformed), `${method} ${bad}`).toEqual(stable(unknown));
      }
    }
    const list = await (await read(cookieB, '/v1/companies?include_archived=true&limit=200')).json();
    expect(list.data).toEqual([]);
    // B cannot link its own Contact to A's Company
    const pb = await contact(B, 'Http Foreign B Member', cookieB);
    const linkForeign = await post(cookieB, `/v1/companies/${co}/contacts`, { contact_id: pb });
    const linkUnknown = await post(cookieB, `/v1/companies/${uuidv7()}/contacts`, { contact_id: pb });
    expect(linkForeign.status).toBe(404);
    expect(await whole(linkForeign)).toEqual(await whole(linkUnknown));
    expect((await (await read(manager, `/v1/companies/${co}/contacts`)).json()).data).toHaveLength(1);
  });
});

describe('Location scope and the erasure lag', () => {
  it('a caller limited to one Location cannot see, list or link a Contact of another Location', async () => {
    const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const here = await contact(A, 'Scope Here Member');
    const res = await post(manager, '/v1/contacts', { name: 'Scope There Member', location_id: loc2.id });
    expect(res.status).toBe(201);
    const there = (await res.json()).id as string;
    const co = await company('Scope Co');
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: here })).status).toBe(201);
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: there })).status).toBe(201);

    const identityId = uuidv7();
    await t.db.withPlatform(async (tx) => {
      await tx.db
        .insertInto('iam.identity')
        .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
        .execute();
    });
    const membershipId = await t.db.withTenant(A.tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('iam.membership')
        .values({ identity_id: identityId })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const actor = { kind: 'membership' as const, id: membershipId };
    await grantPermissions(t.db, A.tenantId, actor, ['companies.view', 'companies.manage']);
    await grantPermissions(
      t.db,
      A.tenantId,
      actor,
      ['locations.view', 'contacts.view', 'contacts.manage'],
      A.locationIds[0],
    );
    const limited = await makeSession(t.db, A.tenantId, membershipId, api.clock.now(), []);

    const listed = await (await read(limited, `/v1/companies/${co}/contacts`)).json();
    expect(listed.data.map((l: { contact_id: string }) => l.contact_id)).toEqual([here]);
    const hidden = await capture(url(`/v1/contacts/${there}/companies`), withSession(limited));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}/companies`), withSession(limited));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const link = await post(limited, `/v1/companies/${co}/contacts`, { contact_id: there });
    expect(link.status).toBe(404);
    const del = await send('DELETE', limited, `/v1/companies/${co}/contacts/${there}`);
    expect(del.status).toBe(404);
    expect((await (await read(manager, `/v1/companies/${co}/contacts`)).json()).data).toHaveLength(2);
  });

  it('pages the Contacts of a Company with a cursor', async () => {
    const co = await company('Paged Co');
    for (const n of ['One', 'Two', 'Three']) {
      const id = await contact(A, `Paged Member ${n}`);
      expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: id })).status).toBe(201);
    }
    const first = await (await read(manager, `/v1/companies/${co}/contacts?limit=2`)).json();
    expect(validate('CompanyContactList', first)).toBe(true);
    expect(first.data).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();
    const second = await (
      await read(manager, `/v1/companies/${co}/contacts?limit=2&cursor=${first.next_cursor}`)
    ).json();
    expect(second.data).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
  });

  // last: the clock only moves forward, and every earlier session ends with the jump
  it('after the 35-day erasure lag an erased Contact is 404 on the Company routes too, not 410', async () => {
    const co = await company('Lag Co');
    const gone = await contact(A, 'Lag Erased Member');
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    expect((await post(manager, `/v1/companies/${co}/contacts`, { contact_id: gone })).status).toBe(410);
    expect((await read(manager, `/v1/contacts/${gone}/companies`)).status).toBe(410);
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      ...RETENTION,
      'companies.view',
      'companies.manage',
    ]);
    expect((await post(later, `/v1/companies/${co}/contacts`, { contact_id: gone })).status).toBe(404);
    expect((await read(later, `/v1/contacts/${gone}/companies`)).status).toBe(404);
  });
});

// M1-21 (isolation audit): the 301 to a survivor is shown only to a caller who may see the survivor; otherwise the
// merged Contact answers like an unknown one (404, no Location, no merged_into). Each case has a control that
// still gets the 301, so it cannot pass by seeing nothing.
describe('GET /v1/contacts/{id}/companies on a merged Contact: a survivor the caller cannot see is not revealed', () => {
  const HOLD = { reason: 'legal_request', review_on: '2027-06-01' };
  // earlier tests move the platform clock past the sessions made in beforeAll: this block signs in afresh
  let manager: string;
  let viewer: string;
  beforeAll(async () => {
    const all = [...CONTACTS, ...RETENTION, 'companies.view', 'companies.manage'];
    manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
    viewer = await member(A.tenantId, [...CONTACTS, 'companies.view']);
  });
  const manual = (cookie: string) => ({ ...withSession(cookie), redirect: 'manual' as const });
  const merge = async (loser: string, survivor: string) => {
    const p = await (
      await post(manager, '/v1/contact-merges', { loser_id: loser, survivor_id: survivor })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${p.id}/confirm`)).status).toBe(200);
  };
  const noReveal = async (cookie: string, loser: string) => {
    const hidden = await capture(url(`/v1/contacts/${loser}/companies`), manual(cookie));
    const unknown = await capture(url(`/v1/contacts/${uuidv7()}/companies`), manual(cookie));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    expect(hidden.headers.map(([k]) => k)).not.toContain('location');
    expect(hidden.body).not.toContain('merged_into');
  };

  it('a survivor in a Location the caller has no contacts.view in: 404 like an unknown id; the same caller still gets 301 to a survivor in their own Location', async () => {
    const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({
          name: 'Redirect second place',
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const mk = async (name: string, locationId: string) => {
      const res = await post(manager, '/v1/contacts', { name, location_id: locationId });
      expect(res.status).toBe(201);
      return (await res.json()).id as string;
    };
    const here = A.locationIds[0] as string;
    const loserThere = await mk('Redirect Scope Loser One', here);
    const survivorThere = await mk('Redirect Scope Survivor Elsewhere', loc2.id);
    const loserHere = await mk('Redirect Scope Loser Two', here);
    const survivorHere = await mk('Redirect Scope Survivor Local', here);
    await merge(loserThere, survivorThere);
    await merge(loserHere, survivorHere);

    const identityId = uuidv7();
    await t.db.withPlatform(async (tx) => {
      await tx.db
        .insertInto('iam.identity')
        .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
        .execute();
    });
    const membershipId = await t.db.withTenant(A.tenantId, async (tx) => {
      const row = await tx.db
        .insertInto('iam.membership')
        .values({ identity_id: identityId })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const actor = { kind: 'membership' as const, id: membershipId };
    await grantPermissions(t.db, A.tenantId, actor, ['companies.view']);
    await grantPermissions(t.db, A.tenantId, actor, CONTACTS, here);
    const limited = await makeSession(t.db, A.tenantId, membershipId, api.clock.now(), []);

    await noReveal(limited, loserThere);
    // control: the survivor in the caller's own Location is shown, with the right Location
    const ok = await fetch(url(`/v1/contacts/${loserHere}/companies`), manual(limited));
    expect(ok.status).toBe(301);
    expect(ok.headers.get('location')).toBe(`/v1/contacts/${survivorHere}/companies`);
    expect((await ok.json()).merged_into).toBe(survivorHere);
    // control: a caller with every Location sees the redirect to the far survivor
    const all = await fetch(url(`/v1/contacts/${loserThere}/companies`), manual(manager));
    expect(all.status).toBe(301);
    expect(all.headers.get('location')).toBe(`/v1/contacts/${survivorThere}/companies`);
  });

  it('a survivor under a retention hold, for a caller without retention_hold.view: 404 like an unknown id; a holder still gets 301', async () => {
    const loser = await contact(A, 'Redirect Held Loser', manager);
    const survivor = await contact(A, 'Redirect Held Survivor', manager);
    await merge(loser, survivor);
    expect((await read(viewer, `/v1/contacts/${loser}/companies`)).status).toBe(301); // before the hold: visible
    expect((await post(manager, `/v1/contacts/${survivor}/retention-hold`, HOLD)).status).toBe(201);

    await noReveal(viewer, loser);
    const holder = await fetch(url(`/v1/contacts/${loser}/companies`), manual(manager));
    expect(holder.status).toBe(301);
    expect(holder.headers.get('location')).toBe(`/v1/contacts/${survivor}/companies`);
  });
});
