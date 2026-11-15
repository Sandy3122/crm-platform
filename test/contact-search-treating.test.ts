// The treating-doctor scope on POST /v1/search (M3-01 follow-up; PADR-033, 040, 053): the route must give exactly the
// reach of GET /v1/contacts. A doctor who holds contacts.view as a treating doctor only (not tenant-wide, not for a
// Location) finds, by name and by phone, the Contacts their Resource treats (a booking on a chair linked to their
// Membership creates the service relationship), and nothing else of the same Location. The relationship ends with its
// window or when it is revoked; another doctor never inherits it; another tenant's doctor never finds it.
// Contacts are created through the API, so the index writes of the Contact module fill the search index: no search
// row is written by hand. Synthetic data only. The clock reads 2026-11-14 08:00Z and moves last.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
} from '../src/modules/contact/index.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { deleteServiceRelationshipsOfContacts } from '../src/platform/relationship/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantTreatingPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { testKeys } from './support/identity.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface Hit {
  id: string;
  name: string;
  location_id: string | null;
  date_of_birth: string | null;
  phone_last4: string | null;
}

const clock = new TestClock('2026-11-14T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const idKeys: IdentityKeys = testKeys();
const MIN = 60_000;
const staffId = uuidv7();

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let locA: string;
let svcA: string;
let svcB: string;
let seq = 0;
let adminA: string;
let adminB: string;

interface Person {
  membershipId: string;
  cookie: string;
}
const people: Record<string, Person> = {};
const ids: Record<string, string> = {};

const url = (path: string) => `${api.base}${path}`;
const inTenant = <R>(tenant: Tenant, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, fn);

const createContactApi = async (cookie: string, body: Record<string, unknown>): Promise<string> => {
  const res = await fetch(url('/v1/contacts'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const search = (cookie: string, body: Record<string, unknown>) =>
  fetch(url('/v1/search'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ entity_type: 'contact', ...body }),
  });
const hits = async (cookie: string, body: Record<string, unknown>): Promise<Hit[]> => {
  const res = await search(cookie, body);
  expect(res.status).toBe(200);
  return (await res.json()).data as Hit[];
};
const foundIds = async (cookie: string, body: Record<string, unknown>) =>
  (await hits(cookie, body)).map((h) => h.id).sort();
const sorted = (xs: string[]) => [...xs].sort();
const listIds = async (cookie: string): Promise<string[]> => {
  const res = await fetch(url('/v1/contacts?limit=200'), withSession(cookie));
  expect(res.status).toBe(200);
  return (await res.json()).data.map((c: { id: string }) => c.id).sort();
};

async function staff(tenant: Tenant, label: string, treating: string[] | null): Promise<Person> {
  const m = await addStaffMember(t.db, idKeys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, api.clock.now(), []);
  if (treating)
    await grantTreatingPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: m.membershipId },
      treating,
    );
  return { membershipId: m.membershipId, cookie };
}

async function resource(tenant: Tenant, name: string, membershipId?: string): Promise<string> {
  return inTenant(tenant, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name, ...(membershipId ? { membership_id: membershipId } : {}) })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
}

const book = (tenant: Tenant, resourceId: string, contactId: string, startsAt: Date, service: string) =>
  inTenant(tenant, (tx) =>
    createBooking(
      tx,
      {
        clock,
        access: createAccess({
          tx,
          catalogue: platformPermissions(),
          actor: { kind: 'membership', id: staffId },
          clock,
        }),
        events: testEvents(),
      },
      {
        locationId: tenant.locationIds[0] as string,
        serviceId: service,
        startsAt,
        resourceIds: [resourceId],
        contactIds: [contactId],
      },
    ),
  ).then((b) => b.id);

const day = (d: string, h = 9) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00Z`);

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerContactSearchRoutes(server.app, server.pipeline, { clock });
    },
  });
  A = await makeTenant(t.db, 'Treat Search A', 'AE');
  B = await makeTenant(t.db, 'Treat Search B', 'IN');
  locA = A.locationIds[0] as string;
  const mkService = (tenant: Tenant) =>
    inTenant(tenant, async ({ db }) => {
      const s = await db
        .insertInto('platform.booking_service')
        .values({ name: 'Consult', duration_minutes: 30 })
        .returning('id')
        .executeTakeFirstOrThrow();
      return s.id;
    });
  svcA = await mkService(A);
  svcB = await mkService(B);

  const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];
  adminA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  adminB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);

  // doctors hold contacts.view in the treating scope ONLY (no tenant-wide and no Location grant)
  people.doc1 = await staff(A, 'doc1', ['contacts.view']);
  people.doc2 = await staff(A, 'doc2', ['contacts.view']);
  people.docHealth = await staff(A, 'dochealth', ['contacts.view', 'health_data.view']);
  people.docPlain = await staff(A, 'docplain', ['contacts.view']);
  people.noLink = await staff(A, 'nolink', ['contacts.view']);
  people.docB = await staff(B, 'docb', ['contacts.view']);
  const rDoc1 = await resource(A, 'Dr One', people.doc1.membershipId);
  const rDoc2 = await resource(A, 'Dr Two', people.doc2.membershipId);
  const rHealth = await resource(A, 'Dr Health', people.docHealth.membershipId);
  const rPlain = await resource(A, 'Dr Plain', people.docPlain.membershipId);
  const rDocB = await resource(B, 'Dr Bee', people.docB.membershipId);

  // Contacts through the API: the module's index writes fill the search index. Names share the word "Treatwick".
  const phone = (v: string) => [{ kind: 'phone', value: v, primary: true }];
  ids.one = await createContactApi(adminA, {
    name: 'Treatwick Alder',
    location_id: locA,
    contact_points: phone('050 555 0142'),
  }); // treated by Dr One
  ids.untreated = await createContactApi(adminA, {
    name: 'Treatwick Bramble',
    location_id: locA,
    contact_points: phone('050 555 0277'),
  }); // same Location, nobody treats
  ids.two = await createContactApi(adminA, {
    name: 'Treatwick Cedar',
    location_id: locA,
    contact_points: phone('050 555 0388'),
  }); // treated by Dr Two
  ids.revoked = await createContactApi(adminA, { name: 'Treatwick Dogwood', location_id: locA }); // treated by Dr One, then revoked
  ids.soon = await createContactApi(adminA, { name: 'Treatwick Elmwood', location_id: locA }); // Dr One, one booking that ends soon
  ids.shared = await createContactApi(adminA, { name: 'Treatwick Fernley', location_id: locA }); // Dr Health and Dr Plain
  ids.bee = await createContactApi(adminB, {
    name: 'Treatwick Alder',
    location_id: B.locationIds[0] as string,
    contact_points: phone('+971 50 555 0142'),
  }); // tenant B: same name and phone as ids.one, treated by Dr Bee

  await book(A, rDoc1, ids.one as string, day('2026-12-01'), svcA);
  await book(A, rDoc2, ids.two as string, day('2026-12-01', 10), svcA);
  await book(A, rDoc1, ids.revoked as string, day('2026-12-02'), svcA);
  await book(A, rDoc1, ids.soon as string, new Date('2026-11-14T09:00:00Z'), svcA);
  await book(A, rHealth, ids.shared as string, day('2026-12-03'), svcA);
  await book(A, rPlain, ids.shared as string, day('2026-12-03', 11), svcA);
  await book(B, rDocB, ids.bee as string, day('2026-12-01'), svcB);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('a treating doctor finds the Contacts they treat, and only those', () => {
  it('by name: the treated Contact is found, the same Location untreated Contact is not (control: the admin finds both)', async () => {
    const doc = people.doc1?.cookie as string;
    // the control: the index holds the untreated Contact, so its absence below is the scope and not an empty index
    expect(await foundIds(adminA, { name: 'treatwick' })).toEqual(
      expect.arrayContaining([ids.one, ids.untreated, ids.two] as string[]),
    );
    const got = await hits(doc, { name: 'treatwick' });
    const gotIds = got.map((h) => h.id);
    expect(gotIds).toContain(ids.one as string);
    expect(gotIds).not.toContain(ids.untreated as string);
    expect(gotIds).not.toContain(ids.two as string);
    expect(got.find((h) => h.id === ids.one)).toEqual({
      id: ids.one,
      name: 'Treatwick Alder',
      location_id: locA,
      date_of_birth: null,
      phone_last4: expect.stringMatching(/^[0-9]{4}$/),
    });
    // the exact name of the untreated Contact finds nothing for this doctor
    expect(await foundIds(doc, { name: 'treatwick bramble' })).toEqual([]);
  });

  it('by phone: the treated Contact is found, the untreated one is not (control: the admin finds it)', async () => {
    const doc = people.doc1?.cookie as string;
    expect(await foundIds(adminA, { phone: '5550277' })).toEqual([ids.untreated]);
    expect(await foundIds(doc, { phone: '5550277' })).toEqual([]);
    expect(await foundIds(doc, { phone: '5550142' })).toEqual([ids.one]);
    expect(await foundIds(doc, { phone: '+971 50 555 0142' })).toEqual([ids.one]);
    // the other doctor's patient by phone is not found either
    expect(await foundIds(doc, { phone: '5550388' })).toEqual([]);
  });

  it('the route has the reach of GET /v1/contacts: every hit is in the list, and every Treatwick in the list is a hit', async () => {
    for (const who of ['doc1', 'doc2', 'docHealth', 'docPlain']) {
      const cookie = people[who]?.cookie as string;
      const list = await listIds(cookie);
      const found = await foundIds(cookie, { name: 'treatwick' });
      expect(found.length, who).toBeGreaterThan(0);
      expect(list, who).toEqual(expect.arrayContaining(found));
      expect(found, who).toEqual(list.filter((id) => Object.values(ids).includes(id)).sort());
    }
  });

  it('a doctor whose Membership has no linked Resource gets 200 with an empty page (not 403), like the list', async () => {
    const res = await search(people.noLink?.cookie as string, { name: 'treatwick' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], next_cursor: null });
    expect(await listIds(people.noLink?.cookie as string)).toEqual([]);
  });

  it('paging works through the treating scope: limit 1 reaches every treated Contact once', async () => {
    // Dr Health treats one Contact; add paging evidence over the admin-visible set with the doctor of two: Dr One
    const doc = people.doc1?.cookie as string;
    const all = await foundIds(doc, { name: 'treatwick' });
    expect(all.length).toBeGreaterThan(1); // one, revoked, soon
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res: Response = await search(doc, { name: 'treatwick', limit: 1, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      const body = await res.json();
      seen.push(...body.data.map((h: Hit) => h.id));
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    expect(sorted(seen)).toEqual(all);
  });
});

describe('the answer is the same slim reference for every tier of caller', () => {
  it('a doctor with health_data.view and one without see the same {id, name, location_id, date_of_birth, phone_last4} for a Contact both treat; the admin too', async () => {
    const shape = (h: Hit | undefined) => ({ keys: Object.keys(h ?? {}).sort(), h });
    const expected = {
      id: ids.shared,
      name: 'Treatwick Fernley',
      location_id: locA,
      date_of_birth: null,
      phone_last4: null,
    };
    for (const cookie of [people.docHealth?.cookie as string, people.docPlain?.cookie as string, adminA]) {
      const h = (await hits(cookie, { name: 'fernley' })).find((x) => x.id === ids.shared);
      expect(shape(h)).toEqual({
        keys: ['date_of_birth', 'id', 'location_id', 'name', 'phone_last4'],
        h: expected,
      });
    }
  });

  it('a health grant opens nothing extra: Dr Health does not find the Contacts of other doctors', async () => {
    const docHealth = people.docHealth?.cookie as string;
    expect(await foundIds(docHealth, { name: 'treatwick' })).toEqual([ids.shared]);
    expect(await foundIds(people.docPlain?.cookie as string, { name: 'treatwick' })).toEqual([ids.shared]);
  });
});

describe("one doctor never inherits another doctor's Contacts", () => {
  it('a Contact treated by doctor 1 is not found by doctor 2, and the other way round (each finds their own)', async () => {
    const d1 = people.doc1?.cookie as string;
    const d2 = people.doc2?.cookie as string;
    expect(await foundIds(d2, { name: 'treatwick' })).toEqual([ids.two]);
    expect(await foundIds(d2, { name: 'alder' })).toEqual([]);
    expect(await foundIds(d2, { phone: '5550142' })).toEqual([]);
    expect(await foundIds(d1, { name: 'cedar' })).toEqual([]);
    expect(await foundIds(d1, { phone: '5550388' })).toEqual([]);
    expect(await foundIds(d1, { name: 'alder' })).toEqual([ids.one]);
    expect(await foundIds(d2, { name: 'cedar' })).toEqual([ids.two]);
  });
});

describe("tenant isolation: another tenant's doctor never finds the Contact", () => {
  it("tenant B's doctor finds only tenant B's Contact for the same name and phone; tenant A's doctor never finds tenant B's", async () => {
    const dB = people.docB?.cookie as string;
    expect(await foundIds(dB, { name: 'alder' })).toEqual([ids.bee]); // B sees its own: not vacuous
    expect(await foundIds(dB, { phone: '5550142' })).toEqual([ids.bee]);
    expect(await foundIds(dB, { name: 'treatwick' })).toEqual([ids.bee]);
    for (const [name, other] of [
      ['bramble', ids.untreated],
      ['cedar', ids.two],
    ] as const)
      expect(await foundIds(dB, { name }), name).not.toContain(other as string);
    expect(await foundIds(people.doc1?.cookie as string, { name: 'alder' })).not.toContain(ids.bee as string);
    expect(await foundIds(people.doc1?.cookie as string, { phone: '5550142' })).toEqual([ids.one]);
    // tenant B's admin (tenant-wide) does not see tenant A's untreated Contact either
    expect(await foundIds(adminB, { name: 'treatwick' })).toEqual([ids.bee]);
  });
});

describe('the relationship ends: the Contact is no longer found', () => {
  it("a revoked relationship removes the Contact from the doctor's search at once, and only for that Contact", async () => {
    const doc = people.doc1?.cookie as string;
    expect(await foundIds(doc, { name: 'dogwood' })).toEqual([ids.revoked]);
    expect(await listIds(doc)).toContain(ids.revoked as string);
    const removed = await inTenant(A, (tx) =>
      deleteServiceRelationshipsOfContacts(tx, [ids.revoked as string]),
    );
    expect(removed).toBeGreaterThan(0);
    expect(await foundIds(doc, { name: 'dogwood' })).toEqual([]);
    expect(await listIds(doc)).not.toContain(ids.revoked as string);
    // the other Contacts of the same doctor are still found, and the admin still finds the revoked one
    expect(await foundIds(doc, { name: 'alder' })).toEqual([ids.one]);
    expect(await foundIds(adminA, { name: 'dogwood' })).toEqual([ids.revoked]);
  });
});

// last: this moves the clock, which ends every session made before it
describe('expiry at access time', () => {
  it('the relationship ends with its window: once the clock passes it the Contact is no longer found', async () => {
    const doc = people.doc1?.cookie as string;
    expect(await foundIds(doc, { name: 'elmwood' })).toEqual([ids.soon]); // still valid today
    clock.advance(2 * 24 * 60 * MIN); // past the end of the only booking (2026-11-14 09:30)
    const fresh = (who: string, tenant: Tenant = A) =>
      makeSession(t.db, tenant.tenantId, people[who]?.membershipId as string, api.clock.now(), []);
    const doc1 = await fresh('doc1');
    expect(await foundIds(doc1, { name: 'elmwood' })).toEqual([]);
    expect(await listIds(doc1)).not.toContain(ids.soon as string);
    // bookings further out keep their Contact visible; the new session proves the doctor still searches
    expect(await foundIds(doc1, { name: 'alder' })).toEqual([ids.one]);
    // the admin still finds the expired Contact: the index row is there, the doctor's reach ended
    const admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      'locations.view',
      'contacts.view',
      'contacts.manage',
    ]);
    expect(await foundIds(admin, { name: 'elmwood' })).toEqual([ids.soon]);
  });
});
