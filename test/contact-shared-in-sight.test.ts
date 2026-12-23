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
  value: string;
  shared: boolean;
}

const registry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const FAMILY = '+971507770011'; // one Contact at each Location
const HOLD = '+971507770022'; // two at the main Location, one of them on hold
const TWO = '+971507770033'; // two at the main Location
const CLINICS = '+971507770044'; // one here, one in another clinic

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
