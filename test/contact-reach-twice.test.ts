// The rule "this caller may see this Contact" is written twice: `readableAmong` (TypeScript, one Contact at a time or a
// page) and `inReach` (SQL, in the list and in the `shared` hint of a phone or e-mail). This test ties them together: for
// every kind of caller and every kind of Contact, the page of the list, the answer of `readableAmong` and the `shared`
// read must name the same Contacts, and they must be the Contacts written down below. If somebody changes only one of the
// two rules, this fails (M12-27). Also: `treatedAmong` with more ids than PostgreSQL has parameters. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listContacts, pointsUsedByOthersInReach } from '../src/modules/contact/commands.ts';
import { placeContactHold, registerContactPermissions } from '../src/modules/contact/index.ts';
import { callerReach, readableAmong } from '../src/modules/contact/reach.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  createBreakGlassGrant,
  type Grants,
  loadGrants,
  platformPermissions,
} from '../src/platform/policy/index.ts';
import { treatedAmong } from '../src/platform/relationship/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions, grantTreatingPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { registerClient } from './support/service-client.ts';

const permissions = registerContactPermissions(platformPermissions());
const registry = new WorkRegistry();
const clock = new TestClock('2026-12-23T08:00:00Z');
type Actor = { kind: 'membership' | 'service_client'; id: string };

let t: TestDb;
let tenantId: string;
let main: string;
let branch: string;
const kinds = ['main', 'branch', 'nowhere', 'held', 'merged'] as const;
type Kind = (typeof kinds)[number];
const contact = {} as Record<Kind, string>;
const probe = {} as Record<Kind, string>;
const point = {} as Record<Kind, string>;
const callers = {} as Record<string, Actor>;

/** who may see which kind of Contact (an active one that is not on hold), written out by hand */
const EXPECTED: Record<string, Kind[]> = {
  wholeClinic: ['main', 'branch', 'nowhere'],
  oneLocation: ['main'],
  treatingDoctor: ['branch', 'nowhere'],
  doctorAndLocation: ['main', 'branch', 'nowhere'],
  serviceClient: ['main'],
  emergencyAccess: ['main'],
  noRight: [],
};

beforeAll(async () => {
  t = await createTestDb();
  registry.register(feedSequencerKind(clock, () => registry));
  const A = await makeTenant(t.db, 'Reach Twice', 'AE');
  tenantId = A.tenantId;
  main = A.locationIds[0] as string;
  const person = async (label: string) =>
    (await addStaffMember(t.db, testKeys(), { tenantId, email: `${label}@example.invalid` })).membershipId;
  const member = async (label: string): Promise<Actor> => ({ kind: 'membership', id: await person(label) });

  branch = await t.db.withTenant(tenantId, async ({ db }) => {
    const l = await db
      .insertInto('platform.location')
      .values({ name: 'Branch', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });

  // one Contact of each kind, each with a number that a second ("probe") Contact also uses
  const now = clock.now();
  await t.db.withTenant(tenantId, async ({ db }) => {
    for (const [i, k] of kinds.entries()) {
      const place = k === 'branch' ? branch : k === 'nowhere' ? null : main;
      for (const [who, store] of [
        ['x', contact],
        ['p', probe],
      ] as const) {
        const id = uuidv7();
        store[k] = id;
        await db
          .insertInto('contact.contact')
          .values({
            id,
            name: `${who}-${k}`,
            location_id: who === 'x' ? place : main,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
      const p = await db
        .insertInto('contact.contact_point')
        .values({ kind: 'phone', value: `+97150888000${i}`, created_at: now })
        .returning('id')
        .executeTakeFirstOrThrow();
      point[k] = p.id;
      for (const id of [contact[k], probe[k]])
        await db
          .insertInto('contact.contact_point_link')
          .values({ contact_id: id, contact_point_id: p.id, created_at: now })
          .execute();
    }
    await db
      .updateTable('contact.contact')
      .set({ status: 'merged', merged_into: contact.main })
      .where('id', '=', contact.merged)
      .execute();
  });
  await t.db.withTenant(tenantId, (tx) =>
    placeContactHold(
      {
        tx,
        clock,
        registry,
        actor: { actorType: 'membership', actorId: A.adminMembershipId as string, correlationId: uuidv7() },
        origin: 'user',
      },
      contact.held,
      { reason: 'other', reviewOn: '2027-01-01' },
    ),
  );

  callers.wholeClinic = await member('whole');
  await grantPermissions(t.db, tenantId, callers.wholeClinic, ['contacts.view']);
  callers.oneLocation = await member('one-location');
  await grantPermissions(t.db, tenantId, callers.oneLocation, ['contacts.view'], main);
  callers.noRight = await member('no-right');

  const doctor = async (label: string, plusLocation: boolean) => {
    const a = await member(label);
    await grantTreatingPermissions(t.db, tenantId, a, ['contacts.view']);
    if (plusLocation) await grantPermissions(t.db, tenantId, a, ['contacts.view'], main);
    await t.db.withTenant(tenantId, async ({ db }) => {
      const r = await db
        .insertInto('platform.bookable_resource')
        .values({ name: `Dr ${label}`, membership_id: a.id })
        .returning('id')
        .executeTakeFirstOrThrow();
      // treated: the branch Contact, the one without a Location, the held one and the merged one
      for (const k of ['branch', 'nowhere', 'held', 'merged'] as const)
        await db
          .insertInto('iam.service_relationship')
          .values({ resource_id: r.id, contact_id: contact[k], source: 'staff_assigned', valid_from: now })
          .execute();
    });
    return a;
  };
  callers.treatingDoctor = await doctor('doctor', false);
  callers.doctorAndLocation = await doctor('doctor-location', true);

  const client = await registerClient(t.db, A);
  callers.serviceClient = { kind: 'service_client', id: client.id };
  await grantPermissions(t.db, tenantId, callers.serviceClient, ['contacts.view'], main);

  // emergency access: the Location of `main`, and an open break-glass grant on the branch Contact and on the held one
  callers.emergencyAccess = await member('emergency');
  await grantPermissions(t.db, tenantId, callers.emergencyAccess, ['contacts.view', 'break_glass.use'], main);
  await t.db.withTenant(tenantId, async (tx) => {
    for (const k of ['branch', 'held'] as const)
      await createBreakGlassGrant(tx, clock, {
        membershipId: callers.emergencyAccess?.id as string,
        contactId: contact[k],
        reasonCode: 'emergency',
        note: 'synthetic',
        minutes: 60,
      });
  });
}, 120_000);
afterAll(async () => {
  await t?.dispose();
});

describe('the visibility rule written twice answers the same', () => {
  for (const [name, expected] of Object.entries(EXPECTED))
    it(`${name}: the list, readableAmong and the shared hint name the same Contacts`, async () => {
      const actor = callers[name] as Actor;
      const answers = await t.db.withTenant(tenantId, async (tx) => {
        const grants: Grants = await loadGrants(tx, permissions, actor, clock.now());
        const reach = callerReach(grants, actor, clock);
        const mine = kinds.map((k) => ({ k, id: contact[k] }));
        const asKind = (ids: Set<string>) => mine.filter((m) => ids.has(m.id)).map((m) => m.k);

        const listed = new Set((await listContacts(tx, { limit: 1000, ...reach })).map((c) => c.id));
        const recs = await tx.db
          .selectFrom('contact.contact')
          .select(['id', 'location_id as locationId', 'status'])
          .where(
            'id',
            'in',
            mine.map((m) => m.id),
          )
          .execute();
        const readable = await readableAmong(tx, clock, grants, actor, recs);
        const readableActive = new Set(
          recs.filter((r) => r.status === 'active' && readable.has(r.id)).map((r) => r.id),
        );
        const sharedKeys = await pointsUsedByOthersInReach(
          tx,
          reach,
          kinds.map((k) => probe[k]),
        );
        const shared = new Set(
          mine.filter((m) => sharedKeys.has(`${probe[m.k]}:${point[m.k]}`)).map((m) => m.id),
        );
        return {
          listed: asKind(listed),
          readable: asKind(readableActive),
          shared: asKind(shared),
        };
      });
      expect(answers.readable).toEqual(expected);
      expect(answers.listed).toEqual(expected);
      expect(answers.shared).toEqual(expected);
    });
});

describe('treatedAmong with more ids than PostgreSQL has parameters', () => {
  it('answers for 70,000 ids, and still finds the one the doctor treats', async () => {
    const doctor = callers.treatingDoctor as Actor;
    const ids = Array.from({ length: 70_000 }, () => uuidv7());
    ids.push(contact.branch);
    const found = await t.db.withTenant(tenantId, (tx) => treatedAmong(tx, doctor.id, ids, clock.now()));
    expect(found).toEqual([contact.branch]);
  });
});
