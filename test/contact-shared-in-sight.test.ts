// `shared` on a phone or e-mail (M12-27; PADR-029, 040, 053): it says that ANOTHER Contact this caller may see has the
// same one. A Contact on hold, or at a Location outside the caller's, never shows through it; neither does another clinic.
// Read through GET /v1/contacts and GET /v1/contacts/{id}, the two answers that carry the field. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  placeContactHold,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  grantTreatingPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { registerClient } from './support/service-client.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Headers = { headers: Record<string, string> };
interface Point {
  id: string;
  value: string;
  shared: boolean;
}

const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const FAMILY = '+971507770011'; // one Contact at each Location
const HOLD = '+971507770022'; // two at the main Location, one of them on hold
const TWO = '+971507770033'; // two at the main Location
const CLINICS = '+971507770044'; // one here, one in another clinic
const GONE = '+971507770055'; // two at the main Location, one of them merged away
const AGE = '+971507770066'; // first used by a Contact at the branch, then by one at the main Location
const FRESH = '+971507770077'; // a number nobody had before
const BULK = '+971507770088'; // 66,000 Contacts at the branch
const BULK_COUNT = 66_000;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let main: string;
let branch: string;
/** the callers: whole clinic, main Location only (a person and a client), whole clinic as a client, a treating doctor */
const callers: Record<'owner' | 'mainPerson' | 'mainClient' | 'client' | 'doctor' | 'holder', Headers> =
  {} as never;
const ids: Record<string, string> = {};

const create = async (as: Headers, name: string, locationId: string, phone: string): Promise<string> => {
  const res = await fetch(`${api.base}/v1/contacts`, {
    method: 'POST',
    headers: { ...as.headers, 'content-type': 'application/json', 'idempotency-key': uuidv7() },
    body: JSON.stringify({
      name,
      location_id: locationId,
      contact_points: [{ kind: 'phone', value: phone, primary: true }],
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};

/** `shared` of the one phone, from the single read; the list must say the same. */
const sharedOf = async (as: Headers, id: string): Promise<boolean | undefined> => {
  const one = await fetch(`${api.base}/v1/contacts/${id}`, as);
  expect(one.status).toBe(200);
  const single = ((await one.json()) as { contact_points: Point[] }).contact_points[0]?.shared;
  const list = await fetch(`${api.base}/v1/contacts?limit=200`, as);
  expect(list.status).toBe(200);
  const page = (await list.json()) as { data: { id: string; contact_points: Point[] }[] };
  expect(page.data.find((c) => c.id === id)?.contact_points[0]?.shared).toBe(single);
  return single;
};

const person = async (label: string, wholeClinic: string[]) => {
  const m = await addStaffMember(t.db, testKeys(), {
    tenantId: A.tenantId,
    email: `${label}@example.invalid`,
  });
  const cookie = await makeSession(t.db, A.tenantId, m.membershipId, api.clock.now(), wholeClinic);
  return { membershipId: m.membershipId, as: withSession(cookie) };
};

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-12-23T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
  A = await makeTenant(t.db, 'Shared Sight A', 'AE');
  const B = await makeTenant(t.db, 'Shared Sight B', 'AE');
  main = A.locationIds[0] as string;
  branch = await t.db.withTenant(A.tenantId, async ({ db }) => {
    const l = await db
      .insertInto('platform.location')
      .values({ name: 'Branch', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });

  const ALL = ['contacts.view', 'contacts.manage'];
  callers.owner = withSession(
    await makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), ALL),
  );
  const ownerB = withSession(
    await makeSession(t.db, B.tenantId, B.adminMembershipId as string, clock.now(), ALL),
  );
  const mainPerson = await person('main-only', []);
  callers.mainPerson = mainPerson.as;
  await grantPermissions(
    t.db,
    A.tenantId,
    { kind: 'membership', id: mainPerson.membershipId },
    ['contacts.view'],
    main,
  );
  callers.holder = (await person('holder', ['contacts.view', 'retention_hold.view'])).as;
  const doctor = await person('doctor', []);
  callers.doctor = doctor.as;
  await grantTreatingPermissions(t.db, A.tenantId, { kind: 'membership', id: doctor.membershipId }, [
    'contacts.view',
  ]);
  const bearer = async (clientId: string) => ({
    headers: { authorization: `Bearer ${await api.token({ tenantId: A.tenantId, clientId })}` },
  });
  const limited = await registerClient(t.db, A);
  await grantPermissions(
    t.db,
    A.tenantId,
    { kind: 'service_client', id: limited.id },
    ['contacts.view'],
    main,
  );
  callers.mainClient = await bearer(limited.clientId);
  callers.client = await bearer((await registerClient(t.db, A, { permissions: ['contacts.view'] })).clientId);

  ids.familyMain = await create(callers.owner, 'Family Main', main, FAMILY);
  ids.familyBranch = await create(callers.owner, 'Family Branch', branch, FAMILY);
  ids.beside = await create(callers.owner, 'Beside Held', main, HOLD);
  ids.held = await create(callers.owner, 'Held Person', main, HOLD);
  ids.twoA = await create(callers.owner, 'Two A', main, TWO);
  ids.twoB = await create(callers.owner, 'Two B', main, TWO);
  ids.here = await create(callers.owner, 'Here', main, CLINICS);
  await create(ownerB, 'Elsewhere', B.locationIds[0] as string, CLINICS);
  ids.stays = await create(callers.owner, 'Stays', main, GONE);
  ids.gone = await create(callers.owner, 'Gone', main, GONE);
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    await db
      .updateTable('contact.contact')
      .set({ status: 'merged', merged_into: ids.here as string })
      .where('id', '=', ids.gone as string)
      .execute();
  });
  ids.hiddenFirst = await create(callers.owner, 'Hidden First', branch, AGE);
  await new Promise((r) => setTimeout(r, 20));
  ids.visibleLater = await create(callers.owner, 'Visible Later', main, AGE);
  ids.fresh = await create(callers.owner, 'Fresh', main, FRESH);
  await t.db.withTenant(A.tenantId, (tx) =>
    placeContactHold(
      {
        tx,
        clock,
        registry,
        actor: { actorType: 'membership', actorId: A.adminMembershipId as string, correlationId: uuidv7() },
        origin: 'user',
      },
      ids.held as string,
      { reason: 'other', reviewOn: '2027-01-01' },
    ),
  );
  // the doctor treats one of the family (the one at the main Location) and both of the pair
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: 'Dr Sight', membership_id: doctor.membershipId })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const contact_id of [ids.familyMain, ids.twoA, ids.twoB] as string[])
      await db
        .insertInto('iam.service_relationship')
        .values({ resource_id: r.id, contact_id, source: 'staff_assigned', valid_from: clock.now() })
        .execute();
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('`shared` counts only the Contacts the caller may see', () => {
  it('a person and a client for one Location do not learn of a Contact at another Location', async () => {
    expect(await sharedOf(callers.mainPerson, ids.familyMain as string)).toBe(false);
    expect(await sharedOf(callers.mainClient, ids.familyMain as string)).toBe(false);
    // and still see it for two Contacts of their own Location
    expect(await sharedOf(callers.mainPerson, ids.twoA as string)).toBe(true);
    expect(await sharedOf(callers.mainClient, ids.twoB as string)).toBe(true);
  });

  it('a treating doctor learns only of the Contacts they treat', async () => {
    expect(await sharedOf(callers.doctor, ids.familyMain as string)).toBe(false);
    expect(await sharedOf(callers.doctor, ids.twoA as string)).toBe(true);
  });

  it('a Contact on hold does not show through the number, for any caller', async () => {
    for (const as of [callers.owner, callers.client, callers.mainPerson, callers.holder])
      expect(await sharedOf(as, ids.beside as string)).toBe(false);
  });

  it('a caller for the whole clinic sees every other shared number as before', async () => {
    for (const as of [callers.owner, callers.client])
      for (const id of [ids.familyMain, ids.familyBranch, ids.twoA, ids.twoB])
        expect(await sharedOf(as, id as string)).toBe(true);
  });

  it('a Contact of another clinic never counts', async () => {
    for (const as of [callers.owner, callers.client, callers.mainPerson])
      expect(await sharedOf(as, ids.here as string)).toBe(false);
  });
});

describe('the active Contacts only, and no id that tells who had the number first', () => {
  it('a Contact that was merged away does not count', async () => {
    for (const as of [callers.owner, callers.client, callers.mainPerson])
      expect(await sharedOf(as, ids.stays as string)).toBe(false);
  });

  /** the point as the client reads it, and the clinic's own id of it from the database */
  const pointOf = async (as: Headers, contactId: string): Promise<Point> => {
    const res = await fetch(`${api.base}/v1/contacts/${contactId}`, as);
    expect(res.status).toBe(200);
    return ((await res.json()) as { contact_points: Point[] }).contact_points[0] as Point;
  };
  const realIdOf = (value: string) =>
    t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await db
            .selectFrom('contact.contact_point')
            .select('id')
            .where('value', '=', value)
            .executeTakeFirstOrThrow()
        ).id,
    );
  const version = (id: string) => id[14];

  it('the point id in an answer is one per Contact, holds no time, and is never the clinic-wide id', async () => {
    const real = await realIdOf(AGE);
    const seen = await pointOf(callers.mainClient, ids.visibleLater as string);
    const control = await pointOf(callers.mainClient, ids.fresh as string);
    // a hidden Contact that had the number first changes nothing in what the caller reads, compared with a fresh number
    expect(seen.shared).toBe(false);
    expect(control.shared).toBe(false);
    expect(seen.id).not.toBe(real);
    expect(version(seen.id)).toBe('8');
    expect(version(control.id)).toBe('8');
    // the same Contact and point always read the same id (single read and list), another Contact reads another one
    expect(await pointOf(callers.mainClient, ids.visibleLater as string)).toEqual(seen);
    const list = await fetch(`${api.base}/v1/contacts?limit=200`, callers.owner);
    const page = (await list.json()) as { data: { id: string; contact_points: Point[] }[] };
    const mine = page.data.find((c) => c.id === ids.visibleLater)?.contact_points[0];
    const theirs = page.data.find((c) => c.id === ids.hiddenFirst)?.contact_points[0];
    expect(mine?.id).toBe(seen.id);
    expect(theirs?.id).not.toBe(seen.id);
    expect(theirs?.id).not.toBe(real);
  });

  it('a page whose number 66,000 other Contacts share still answers, and says shared only for what the caller sees', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      const point = await db
        .insertInto('contact.contact_point')
        .values({ kind: 'phone', value: BULK, created_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      await sql`insert into contact.contact_point_link (contact_id, contact_point_id, created_at)
                values (${ids.twoA}::uuid, ${point.id}::uuid, now())`.execute(db);
      await sql`insert into contact.contact (id, name, location_id, created_at, updated_at)
                select uuidv7(), 'Bulk ' || g, ${branch}::uuid, now(), now() from generate_series(1, ${BULK_COUNT}::int) g`.execute(
        db,
      );
      await sql`insert into contact.contact_point_link (contact_id, contact_point_id, created_at)
                select c.id, ${point.id}::uuid, now() from contact.contact c where c.name like 'Bulk %'`.execute(
        db,
      );
    });
    const bulkOf = async (as: Headers) => {
      const res = await fetch(`${api.base}/v1/contacts?limit=50`, as);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; contact_points: Point[] }[] };
      return body.data.find((c) => c.id === ids.twoA)?.contact_points.find((x) => x.value === BULK)?.shared;
    };
    // the treating doctor sees the page (and none of the 66,000 at the branch); the Location person too (main only)
    expect(await bulkOf(callers.doctor)).toBe(false);
    expect(await bulkOf(callers.mainPerson)).toBe(false);
    // the whole clinic sees the first of them
    expect(await bulkOf(callers.owner)).toBe(true);
  }, 120_000);
});
