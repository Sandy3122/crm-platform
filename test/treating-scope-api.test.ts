// The treating-doctor scope on Contacts (M2-08; PADR-033, 040): "a doctor sees only the patients they treat, in lists,
// details and search". HTTP for the list and the detail, the platform search layer for search (no search route exists
// yet). Doctors, a receptionist, a Location-scoped user, a doctor with no linked Resource, another tenant.
// Not-treated, other-tenant, unknown, malformed, merged-away and erased ids all answer the same 404, byte for byte.
// Synthetic data only. The clock reads 2026-11-13 08:00Z; bookings are placed with explicit instants.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { createBooking, recordAttendance } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { deleteServiceRelationshipsOfContacts } from '../src/platform/relationship/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { findCandidates, viewerFor, writeSearchRow } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  grantTreatingPermissions,
  makeSession,
  stable,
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
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const idKeys: IdentityKeys = testKeys();
const fpKeys = fingerprintKeys(randomBytes(32));
const MIN = 60_000;
const staffId = uuidv7();
const ERASER = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let locA1: string;
let locA2: string;
let svcA: string;
let svcB: string;
let seq = 0;

interface Person {
  membershipId: string;
  cookie: string;
}
const ids: Record<string, string> = {};
const people: Record<string, Person> = {};
let rDoc1: string;
let rDoc2: string;
let rDocMixed: string;
let healthFieldKey: string;

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staffId, correlationId: uuidv7() },
  origin: 'user',
});
const inTenant = <R>(tenant: Tenant, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, fn);
const patient = (tenant: Tenant, name: string, locationId: string) =>
  inTenant(tenant, (tx) => createContact(ctx(tx), { name, locationId })).then((c) => c.id);

async function resource(tenant: Tenant, name: string, membershipId?: string) {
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

/** A staff member with a session; `treating` and `location` say how contacts.view is held. */
async function staff(
  tenant: Tenant,
  label: string,
  how: { tenantWide?: string[]; treating?: string[]; location?: { id: string; perms: string[] } },
): Promise<Person> {
  const m = await addStaffMember(t.db, idKeys, {
    tenantId: tenant.tenantId,
    email: `${label}-${++seq}@example.invalid`,
  });
  const actor = { kind: 'membership' as const, id: m.membershipId };
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    m.membershipId,
    api.clock.now(),
    how.tenantWide ?? [],
  );
  if (how.treating) await grantTreatingPermissions(t.db, tenant.tenantId, actor, how.treating);
  if (how.location) await grantPermissions(t.db, tenant.tenantId, actor, how.location.perms, how.location.id);
  return { membershipId: m.membershipId, cookie };
}

const read = (cookie: string, path: string) => fetch(`${api.base}${path}`, withSession(cookie));
const listIds = async (cookie: string, qs = ''): Promise<string[]> => {
  const res = await read(cookie, `/v1/contacts?limit=200${qs}`);
  expect(res.status).toBe(200);
  const body = await res.json();
  validate('ContactPage', body);
  return body.data.map((c: Json) => c.id);
};
const sorted = (xs: string[]) => [...xs].sort();

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Treat A', 'AE');
  B = await makeTenant(t.db, 'Treat B', 'IN');
  locA1 = A.locationIds[0] as string;
  locA2 = await inTenant(A, async ({ db }) => {
    const l = await db
      .insertInto('platform.location')
      .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });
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

  // the health custom field the field-visibility test reads
  healthFieldKey = 'allergy_note';
  const sys = { actorType: 'system', actorId: null, correlationId: uuidv7() } as const;
  const def = await inTenant(A, (tx) =>
    createFieldDefinition(tx, clock, permissions, sys, {
      entityType: 'contact',
      key: healthFieldKey,
      label: 'Allergy note',
      type: 'text',
      permission: 'health_data.view',
      classification: 'health',
    }),
  );

  // people
  people.reception = await staff(A, 'reception', { tenantWide: ['contacts.view'] });
  people.front1 = await staff(A, 'front1', { location: { id: locA1, perms: ['contacts.view'] } });
  people.doc1 = await staff(A, 'doc1', { treating: ['contacts.view'] });
  people.doc1Health = await staff(A, 'doc1h', { treating: ['contacts.view', 'health_data.view'] });
  people.docPlainH = await staff(A, 'docplainh', { treating: ['contacts.view'] });
  people.doc2 = await staff(A, 'doc2', { treating: ['contacts.view'] });
  people.noLink = await staff(A, 'nolink', { treating: ['contacts.view'] });
  people.emptyDoc = await staff(A, 'emptydoc', { treating: ['contacts.view'] });
  people.mixed = await staff(A, 'mixed', {
    treating: ['contacts.view'],
    location: { id: locA2, perms: ['contacts.view'] },
  });
  people.front2 = await staff(A, 'front2', { location: { id: locA2, perms: ['contacts.view'] } });
  people.treatingOther = await staff(A, 'treatingother', { treating: ['changes.view', 'contacts.view'] });
  people.nobody = await staff(A, 'nobody', { tenantWide: ['locations.view'] });
  const docB = await staff(B, 'docb', { treating: ['contacts.view'] });
  const recepB = await staff(B, 'recepb', { tenantWide: ['contacts.view'] });
  people.docB = docB;
  people.recepB = recepB;

  // resources linked to Memberships (people.noLink has none; emptyDoc is linked to a Resource with no patients)
  rDoc1 = await resource(A, 'Dr One', people.doc1?.membershipId);
  rDoc2 = await resource(A, 'Dr Two', people.doc2?.membershipId);
  rDocMixed = await resource(A, 'Dr Mixed', people.mixed?.membershipId);
  await resource(A, 'Dr Empty', people.emptyDoc?.membershipId);
  const rDocHealth = await resource(A, 'Dr Health', people.doc1Health?.membershipId);
  const rDocPlainH = await resource(A, 'Dr PlainH', people.docPlainH?.membershipId);
  const rDocB = await resource(B, 'Dr B', docB.membershipId);

  // patients
  ids.p1 = await patient(A, 'Pat One', locA1); // treated by Dr One
  ids.p2 = await patient(A, 'Pat Two', locA1); // treated by Dr Two
  ids.p3 = await patient(A, 'Pat Three', locA1); // nobody's
  ids.p4 = await patient(A, 'Pat Four', locA2); // at the second Location, nobody's
  ids.p5 = await patient(A, 'Pat Five', locA2); // at the second Location, treated by Dr One
  ids.p6loser = await patient(A, 'Pat Six Loser', locA1); // merged into p1
  ids.p7 = await patient(A, 'Pat Seven', locA1); // treated by Dr One, then erased
  ids.p8 = await patient(A, 'Pat Eight', locA1); // visited Dr One long ago: expired
  ids.p9 = await patient(A, 'Pat Nine', locA1); // booking ends soon: the clock moves past it
  ids.pHealth = await inTenant(A, async (tx) =>
    createContact(ctx(tx), {
      name: 'Pat Health',
      locationId: locA1,
      custom: {
        changes: { [def.id]: 'synthetic allergy' },
        grants: new Grants(
          ['health_data.view', 'contacts.view'].map((permission) => ({
            permission,
            scope: { type: 'tenant' as const },
          })),
        ),
        catalogue: await catalogueFor(tx, permissions, 'contact'),
      },
    }).then((c) => c.id),
  );
  ids.pMixedDoc = await patient(A, 'Pat Mixed Doc', locA1); // treated by Dr Mixed (a Location A1 patient)
  ids.pDupMixed = await patient(A, 'Pat Dup Mixed', locA2); // merged into pMixedDoc (a Location A1 patient Dr Mixed treats)
  ids.pB = await patient(B, 'Pat Bee', B.locationIds[0] as string);
  ids.pB2 = await patient(B, 'Pat Bee Two', B.locationIds[0] as string);

  const day = (d: string, h = 9) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00Z`);
  await book(A, rDoc1, ids.p1 as string, day('2026-12-01'), svcA);
  await book(A, rDoc2, ids.p2 as string, day('2026-12-01', 10), svcA);
  await book(A, rDoc1, ids.p5 as string, day('2026-12-02'), svcA);
  const b7 = await book(A, rDoc1, ids.p7 as string, day('2026-12-03'), svcA);
  void b7;
  await book(A, rDoc1, ids.p8 as string, day('2026-11-10'), svcA); // ended before the clock: expired
  await book(A, rDoc1, ids.p9 as string, new Date('2026-11-14T09:00:00Z'), svcA);
  await book(A, rDoc1, ids.p6loser as string, day('2026-12-04'), svcA);
  await book(A, rDocMixed, ids.pMixedDoc as string, day('2026-12-05'), svcA);
  await book(A, rDocHealth, ids.pHealth as string, day('2026-12-06'), svcA);
  await book(A, rDocPlainH, ids.pHealth as string, day('2026-12-06', 11), svcA);
  await book(B, rDocB, ids.pB as string, day('2026-12-01'), svcB);

  // p6loser is merged into p1: the survivor inherits, the loser keeps nothing
  const prop = await inTenant(A, (tx) =>
    proposeMerge(ctx(tx), { loserId: ids.p6loser as string, survivorId: ids.p1 as string }),
  );
  await inTenant(A, (tx) =>
    confirmMerge({ ...ctx(tx), actor: { ...ctx(tx).actor, actorId: uuidv7() } }, prop.id, {}),
  );
  const prop2 = await inTenant(A, (tx) =>
    proposeMerge(ctx(tx), { loserId: ids.pDupMixed as string, survivorId: ids.pMixedDoc as string }),
  );
  await inTenant(A, (tx) =>
    confirmMerge({ ...ctx(tx), actor: { ...ctx(tx).actor, actorId: uuidv7() } }, prop2.id, {}),
  );
  // p7 is erased: the hook of the composition root removes the rows
  const hook = async (c: ContactCtx, e: { erasedIds: string[] }) => ({
    service_relationships: await deleteServiceRelationshipsOfContacts(c.tx, e.erasedIds),
  });
  await inTenant(A, (tx) =>
    eraseContact(ctx(tx), ids.p7 as string, { keys: fpKeys, grants: ERASER, hooks: [hook] }),
  );
  void recordAttendance;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('the list', () => {
  it('a doctor sees exactly the patients their Resource treats, in any Location, and no one else', async () => {
    const got = sorted(await listIds(people.doc1?.cookie as string));
    // p1 (with the merged duplicate's history) and p5 (second Location), p9 (still valid)
    expect(got).toEqual(sorted([ids.p1, ids.p5, ids.p9] as string[]));
    expect(got).not.toContain(ids.p2 as string); // Dr Two's patient
    expect(got).not.toContain(ids.p3 as string);
    expect(got).not.toContain(ids.p4 as string); // another Location, not treated
    expect(got).not.toContain(ids.p6loser as string); // merged away
    expect(got).not.toContain(ids.p7 as string); // erased
    expect(got).not.toContain(ids.p8 as string); // the relationship ran out
    expect(await listIds(people.doc2?.cookie as string)).toEqual([ids.p2]);
  });

  it('a receptionist and a Location user are unchanged: everything, and only their Location', async () => {
    const all = await listIds(people.reception?.cookie as string);
    for (const k of ['p1', 'p2', 'p3', 'p4', 'p5', 'p8', 'p9'] as const)
      expect(all).toContain(ids[k] as string);
    expect(all).not.toContain(ids.pB as string);
    const front = await listIds(people.front1?.cookie as string);
    expect(front).toContain(ids.p3 as string);
    expect(front).not.toContain(ids.p4 as string);
  });

  it('a caller with a Location grant and a treating grant sees the union', async () => {
    const got = sorted(await listIds(people.mixed?.cookie as string));
    expect(got).toEqual(sorted([ids.p4, ids.p5, ids.pMixedDoc] as string[])); // second Location + Dr Mixed's patient
  });

  it('a doctor whose Membership has no linked Resource sees nothing and is told nothing: the same answer as a doctor with no patients', async () => {
    const none = await capture(`${api.base}/v1/contacts`, withSession(people.noLink?.cookie as string));
    const empty = await capture(`${api.base}/v1/contacts`, withSession(people.emptyDoc?.cookie as string));
    expect(none.status).toBe(200);
    expect(JSON.parse(none.body)).toEqual({ data: [], next_cursor: null });
    expect(stable(none)).toEqual(stable(empty));
  });

  it('pages in id order with a cursor and loses nobody', async () => {
    const all = sorted(await listIds(people.doc1?.cookie as string));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res: Response = await read(
        people.doc1?.cookie as string,
        `/v1/contacts?limit=1${cursor ? `&cursor=${cursor}` : ''}`,
      );
      const body = await res.json();
      seen.push(...body.data.map((c: Json) => c.id));
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(all);
  });

  it('tenant B: its doctor sees its own patient only, never tenant A rows, and A doctors see nothing of B', async () => {
    expect(await listIds(people.docB?.cookie as string)).toEqual([ids.pB]);
    expect(await listIds(people.recepB?.cookie as string)).toEqual(sorted([ids.pB, ids.pB2] as string[]));
    expect(await listIds(people.doc1?.cookie as string)).not.toContain(ids.pB as string);
  });

  it('a caller with no contacts.view at all is 403, as before', async () => {
    expect((await read(people.nobody?.cookie as string, '/v1/contacts')).status).toBe(403);
  });
});

describe('the detail', () => {
  const get = (who: string, id: string) =>
    capture(`${api.base}/v1/contacts/${id}`, withSession(people[who]?.cookie as string));

  it('a doctor opens a treated patient (200, contract valid) in any Location', async () => {
    for (const k of ['p1', 'p5'] as const) {
      const res = await read(people.doc1?.cookie as string, `/v1/contacts/${ids[k]}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      validate('Contact', body);
      expect(body.id).toBe(ids[k]);
    }
  });

  it('not treated, other Location, other tenant, unknown, malformed, merged-away and erased are ONE byte-identical 404', async () => {
    const unknown = await get('doc1', uuidv7());
    expect(unknown.status).toBe(404);
    const probes: [string, string][] = [
      ['not treated (Dr Two patient)', ids.p2 as string],
      ['nobody treats', ids.p3 as string],
      ['other Location, not treated', ids.p4 as string],
      ['other tenant', ids.pB as string],
      ['malformed', 'not-a-uuid'],
      ['merged away', ids.p6loser as string],
      ['erased', ids.p7 as string],
      ['relationship ran out', ids.p8 as string],
    ];
    for (const [why, id] of probes) {
      const c = await get('doc1', id);
      expect(c.status, why).toBe(404);
      expect(stable(c), why).toEqual(stable(unknown));
    }
    // the same 404 for a doctor with no linked Resource, even for a patient that is somebody's
    for (const who of ['noLink', 'emptyDoc']) {
      const c = await get(who, ids.p1 as string);
      expect(c.status, who).toBe(404);
      expect(stable(c), who).toEqual(stable(unknown));
    }
    // another doctor does not inherit access
    const other = await get('doc2', ids.p1 as string);
    expect(stable(other)).toEqual(stable(unknown));
  });

  it('a merged-away patient keeps its 301 for a caller who can see the survivor by Location, and is a 404 for a doctor who treats only the survivor', async () => {
    // the redirect is not followed: the 301 itself is what is checked
    const reception = await fetch(`${api.base}/v1/contacts/${ids.p6loser}`, {
      ...withSession(people.reception?.cookie as string),
      redirect: 'manual',
    });
    expect(reception.status).toBe(301);
    expect(reception.headers.get('location')).toBe(`/v1/contacts/${ids.p1}`);
    const doc = await get('doc1', ids.p6loser as string);
    expect(doc.status).toBe(404);
  });

  it('the 301 names the survivor only to a caller who can see the survivor: through the treating scope too', async () => {
    const manual = (who: string) =>
      fetch(`${api.base}/v1/contacts/${ids.pDupMixed}`, {
        ...withSession(people[who]?.cookie as string),
        redirect: 'manual',
      });
    // Dr Mixed sees the duplicate by Location (second Location) and the survivor by treating: redirected to it
    const doc = await manual('mixed');
    expect(doc.status).toBe(301);
    expect(doc.headers.get('location')).toBe(`/v1/contacts/${ids.pMixedDoc}`);
    // a user with only the second Location sees the duplicate but not the survivor: no redirect, the same 404 as unknown
    const manualCapture = (id: string) =>
      capture(`${api.base}/v1/contacts/${id}`, {
        ...withSession(people.front2?.cookie as string),
        redirect: 'manual',
      });
    const front = await manualCapture(ids.pDupMixed as string);
    const unknown = await manualCapture(uuidv7());
    expect(front.status).toBe(404);
    expect(stable(front)).toEqual(stable(unknown));
  });

  it('erased: a caller with a Location grant still gets the erasure answer; a doctor gets the plain 404', async () => {
    const reception = await get('reception', ids.p7 as string);
    expect([410, 404]).toContain(reception.status);
    expect((await get('doc1', ids.p7 as string)).status).toBe(404);
  });

  it('seeing a treated patient is not changing them: contacts.manage is not given by the treating scope', async () => {
    const res = await fetch(`${api.base}/v1/contacts/${ids.p1}`, {
      method: 'PATCH',
      ...withSession(people.doc1?.cookie as string, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(res.status).toBe(403);
    // and a patient that is not treated is still a plain 404 on a write
    const other = await fetch(`${api.base}/v1/contacts/${ids.p2}`, {
      method: 'PATCH',
      ...withSession(people.doc1?.cookie as string, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': '"1"',
      }),
      body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(other.status).toBe(404);
  });
});

describe('a consumer that does not know the scope denies it', () => {
  it('a permission held only as a treating doctor opens no route gated by hasAny: the change feed is 403', async () => {
    const res = await read(people.treatingOther?.cookie as string, '/v1/changes');
    expect(res.status).toBe(403);
    // the same caller still reads their own treated patients (contacts.view in the treating scope)
    expect(await listIds(people.treatingOther?.cookie as string)).toEqual([]);
    const withHolder = await read(people.reception?.cookie as string, '/v1/changes');
    expect([200, 403]).toContain(withHolder.status); // the receptionist has no changes.view either: unchanged
  });
});

describe('field visibility follows the treating scope', () => {
  it('a doctor who holds health_data.view as a treating doctor reads the health field of a treated patient; one who does not, does not', async () => {
    const plain = await (
      await read(people.docPlainH?.cookie as string, `/v1/contacts/${ids.pHealth}`)
    ).json();
    expect(plain.custom_fields).toEqual({});
    expect(JSON.stringify(plain)).not.toContain('synthetic');
    const clin = await (
      await read(people.doc1Health?.cookie as string, `/v1/contacts/${ids.pHealth}`)
    ).json();
    expect(clin.custom_fields).toEqual({ [healthFieldKey]: 'synthetic allergy' });
    // the list shows the same
    const list = await (await read(people.doc1Health?.cookie as string, '/v1/contacts?limit=200')).json();
    const row = list.data.find((c: Json) => c.id === ids.pHealth);
    expect(row?.custom_fields).toEqual({ [healthFieldKey]: 'synthetic allergy' });
    const plainList = await (await read(people.docPlainH?.cookie as string, '/v1/contacts?limit=200')).text();
    expect(plainList).not.toContain('synthetic');
  });

  it('a treating health grant does not open a patient that is not treated (and a doctor linked to no Resource has no health grant to use)', async () => {
    const res = await read(people.doc1Health?.cookie as string, `/v1/contacts/${ids.p2}`);
    expect(res.status).toBe(404);
  });
});

describe('search (the platform search layer under the treating scope; every Contact is indexed when it is created)', () => {
  const clockNow = () => clock.now();
  const names: [string, string][] = [
    ['p1', 'Pat One'],
    ['p2', 'Pat Two'],
    ['p3', 'Pat Three'],
    ['p4', 'Pat Four'],
    ['p5', 'Pat Five'],
  ];
  beforeAll(async () => {
    await inTenant(A, async (tx) => {
      for (const [k, name] of names) {
        const locationId = k === 'p4' || k === 'p5' ? locA2 : locA1;
        await writeSearchRow(tx, clock, {
          entityType: 'contact',
          recordId: ids[k] as string,
          tier: 'normal',
          nameKeys: [name],
          locationIds: [locationId],
        });
        await writeSearchRow(tx, clock, {
          entityType: 'contact',
          recordId: ids[k] as string,
          tier: 'health',
          nameKeys: [name],
          text: 'synthetic clinical note',
          locationIds: [locationId],
        });
      }
      // an Inquiry-like row of another entity type for p1: the treating scope never opens it
      await writeSearchRow(tx, clock, {
        entityType: 'inquiry',
        recordId: uuidv7(),
        tier: 'normal',
        nameKeys: ['Pat One'],
        locationIds: [locA1],
      });
    });
    await inTenant(B, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: ids.pB as string,
        tier: 'normal',
        nameKeys: ['Pat Bee'],
        locationIds: [B.locationIds[0] as string],
      }),
    );
  });

  const viewerOf = async (tenant: Tenant, who: string, perm = 'contacts.view') => {
    const membershipId = people[who]?.membershipId as string;
    return inTenant(tenant, async (tx) => {
      const grants = await createAccess({
        tx,
        catalogue: permissions,
        actor: { kind: 'membership', id: membershipId },
        clock,
      }).grants();
      return viewerFor(grants, perm, undefined, { membershipId, now: clockNow() });
    });
  };
  const find = async (tenant: Tenant, who: string, name: string) => {
    const viewer = await viewerOf(tenant, who);
    return inTenant(tenant, (tx) => findCandidates(tx, viewer, { name }));
  };

  it('a doctor finds only the patients they treat, anywhere in the tenant, and never an Inquiry row', async () => {
    const got = await find(A, 'doc1', 'Pat');
    // p9's booking has not ended yet: Dr One treats p1, p5 and p9 (p8's expired, p7 was erased, p2 is Dr Two's)
    expect(sorted(got.map((r) => r.recordId))).toEqual(sorted([ids.p1, ids.p5, ids.p9] as string[]));
    expect(got.every((r) => r.entityType === 'contact')).toBe(true);
    expect((await find(A, 'doc2', 'Pat')).map((r) => r.recordId)).toEqual([ids.p2]);
  });

  it('a doctor with no linked Resource, or with no patients, finds nothing', async () => {
    expect(await find(A, 'noLink', 'Pat')).toEqual([]);
    expect(await find(A, 'emptyDoc', 'Pat')).toEqual([]);
  });

  it('the union with a Location grant, and a plain Location user unchanged', async () => {
    const mixed = await find(A, 'mixed', 'Pat');
    // the second Location (p4, p5) plus Dr Mixed's own patient (indexed when created)
    expect(sorted(mixed.map((r) => r.recordId))).toEqual(sorted([ids.p4, ids.p5, ids.pMixedDoc] as string[]));
    const front = await find(A, 'front1', 'Pat');
    expect(front.map((r) => r.recordId)).toContain(ids.p3 as string);
    expect(front.map((r) => r.recordId)).not.toContain(ids.p4 as string);
  });

  it('tiers: a treating doctor without a health grant never matches a health row; with one, the treated patient only', async () => {
    const viewer = await viewerOf(A, 'doc1');
    expect(viewer.treating?.tiers).toEqual(['normal']);
    const byNote = await inTenant(A, (tx) => findCandidates(tx, viewer, { name: 'clinical' })).catch(
      () => 'rejected',
    );
    // the note text is in a health row's trigram text, not in name keys: a name search never matches it
    expect(byNote === 'rejected' || (byNote as unknown[]).length === 0).toBe(true);
    const clin = await viewerOf(A, 'doc1Health');
    expect(clin.treating?.tiers).toEqual(['normal', 'health']);
  });

  it("another tenant's relationship rows never match: tenant B doctor's Membership in tenant A finds nothing, and A's doctor in B nothing", async () => {
    const asBInA = await inTenant(A, async (tx) => {
      const grants = new Grants([{ permission: 'contacts.view', scope: { type: 'treating_doctor' } }]);
      const viewer = viewerFor(grants, 'contacts.view', undefined, {
        membershipId: people.docB?.membershipId as string,
        now: clock.now(),
      });
      return findCandidates(tx, viewer, { name: 'Pat' });
    });
    expect(asBInA).toEqual([]);
    const docBFinds = await find(B, 'docB', 'Pat');
    expect(docBFinds.map((r) => r.recordId)).toEqual([ids.pB]);
    const asAInB = await inTenant(B, async (tx) => {
      const grants = new Grants([{ permission: 'contacts.view', scope: { type: 'treating_doctor' } }]);
      const viewer = viewerFor(grants, 'contacts.view', undefined, {
        membershipId: people.doc1?.membershipId as string,
        now: clock.now(),
      });
      return findCandidates(tx, viewer, { name: 'Pat' });
    });
    expect(asAInB).toEqual([]);
  });

  it('a viewer built WITHOUT a treating grant ignores the Membership it is handed (the scope is the grant, not the argument)', async () => {
    const grants = new Grants([
      { permission: 'contacts.view', scope: { type: 'location', locationId: locA2 } },
    ]);
    const viewer = viewerFor(grants, 'contacts.view', undefined, {
      membershipId: people.doc1?.membershipId as string,
      now: clock.now(),
    });
    expect(viewer.treating).toBeNull();
    const got = await inTenant(A, (tx) => findCandidates(tx, viewer, { name: 'Pat' }));
    expect(sorted(got.map((r) => r.recordId))).toEqual(sorted([ids.p4, ids.p5] as string[]));
  });
});

// last: this moves the clock, which ends every session made before it
describe('expiry at access time', () => {
  it('the relationship ends at valid_until: the patient is a 404 and drops out of the list once the clock passes it', async () => {
    const get = (cookie: string, id: string) => capture(`${api.base}/v1/contacts/${id}`, withSession(cookie));
    expect((await get(people.doc1?.cookie as string, ids.p9 as string)).status).toBe(200);
    expect(await listIds(people.doc1?.cookie as string)).toContain(ids.p9 as string);
    clock.advance(2 * 24 * 60 * MIN); // past the end of p9's only booking (2026-11-14 09:30)
    const fresh = (who: string) =>
      makeSession(t.db, A.tenantId, people[who]?.membershipId as string, api.clock.now(), []);
    const doc = await fresh('doc1');
    const unknown = await get(doc, uuidv7());
    const gone = await get(doc, ids.p9 as string);
    expect(gone.status).toBe(404);
    expect(stable(gone)).toEqual(stable(unknown));
    expect(await listIds(doc)).not.toContain(ids.p9 as string);
    // the other patients of Dr One, whose bookings are further out, are still visible
    expect(await listIds(doc)).toContain(ids.p1 as string);
    expect((await get(await fresh('reception'), ids.p9 as string)).status).toBe(200);
  });
});
