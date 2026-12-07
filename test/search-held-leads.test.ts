// Held Leads at the row (M8 gap 3; PADR-042, 053): a Lead's search row carries its Contact's retention hold, so the
// ordinary search leaves a held Contact's Leads out in the query itself (tested here on findCandidates, with no route
// re-check), and a release brings them back in the same transaction. POST /v1/search/held with `entity_type: inquiry`
// lists them for a caller with `inquiries.view` at the Lead's Location and `contacts.view` + `retention_hold.view` at
// the Contact's, audited with the count only; others get 403 or nothing; another tenant never sees them. The rebuild
// rewrites a Lead row that does not follow its Contact's hold. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  placeContactHold,
  registerContactHeldSearchRoutes,
  registerContactPermissions,
  registerContactSearchRoutes,
  releaseContactHold,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  type InquiryCtx,
  inquirySearchEntity,
  inquirySearchRebuildKind,
  rebuildInquirySearchBatch,
  registerInquiryPermissions,
} from '../src/modules/inquiry/index.ts';
import { staleInquiryIds } from '../src/modules/inquiry/search-rebuild.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { findCandidates, findHeld, setHeld } from '../src/platform/search/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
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
type T = typeof A;
let admin: string;
let adminB: string;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-12-07T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
registry.register(idempotencyExpireKind(clock, () => registry));
registry.register(inquirySearchRebuildKind());
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const ALL_PERMS = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'inquiries.view',
  'inquiries.manage',
  'retention.manage',
  'retention_hold.view',
];
const ALL = new Grants(ALL_PERMS.map((permission) => ({ permission, scope: { type: 'tenant' as const } })));
const held = inquirySearchEntity.held as NonNullable<typeof inquirySearchEntity.held>;

const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(tenant: T, fn: (c: InquiryCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string, locationId: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId }));
const lead = (tenant: T, contactId: string, locationId: string) =>
  run(tenant, (c) => createInquiry(c, { contactId, locationId }));
const hold = (tenant: T, contactId: string) =>
  run(tenant, (c) =>
    placeContactHold(c as ContactCtx, contactId, { reason: 'dispute', reviewOn: '2027-01-01' }),
  );
const release = (tenant: T, contactId: string) =>
  run(tenant, (c) => releaseContactHold(c as ContactCtx, contactId, 'resolved'));

/** The search layer alone: the row filter, with no route and no re-check on the record. */
const ordinaryCandidates = (tenant: T, name: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) =>
    (
      await findCandidates(tx, inquirySearchEntity.viewer(ALL), {
        entityType: 'inquiry',
        name,
        alsoContactIn: 'all',
      })
    ).map((c) => c.recordId),
  );
const heldCandidates = (tenant: T, name: string, grants: Grants = ALL) =>
  t.db.withTenant(tenant.tenantId, async (tx) =>
    (
      await findHeld(
        tx,
        held.viewer(grants),
        {
          entityType: 'inquiry',
          name,
          alsoContactIn: held.alsoContactIn?.(grants) ?? 'all',
        },
        { actorId: uuidv7(), correlationId: uuidv7() },
        { audit: false },
      )
    ).map((c) => c.recordId),
  );
const rowHeld = (tenant: T, leadId: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) =>
    (
      await sql<{ held: boolean }>`select held from platform.search_entry
          where entity_type = 'inquiry' and record_id = ${leadId}`.execute(tx.db)
    ).rows.map((r) => r.held),
  );

const post = (path: string, cookie: string, body: unknown) =>
  fetch(`${api.base}${path}`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const ids = async (res: Response): Promise<string[]> => {
  expect(res.status).toBe(200);
  return (await res.json()).data.map((r: { id: string }) => r.id).sort();
};

async function member(perms: string[], locationId?: string): Promise<string> {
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
  if (locationId) {
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), perms);
}

/** A Membership with each list of permissions granted at its own Location. */
async function memberAt(grants: [string[], string][]): Promise<string> {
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
  for (const [perms, locationId] of grants) {
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
  }
  return makeSession(t.db, A.tenantId, membershipId, api.clock.now(), []);
}

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactSearchRoutes(server.app, server.pipeline, {
        clock,
        permissions,
        entities: [inquirySearchEntity],
      });
      registerContactHeldSearchRoutes(server.app, server.pipeline, {
        clock,
        entities: [inquirySearchEntity],
      });
    },
  });
  A = await makeTenant(t.db, 'Held Leads A', 'AE');
  B = await makeTenant(t.db, 'Held Leads B', 'IN');
  loc1 = A.locationIds[0] as string;
  loc2 = (
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
  ).id;
  admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL_PERMS);
  adminB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL_PERMS);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('held Leads are left out by the row', () => {
  it('a hold moves the Lead row in the same transaction: the search layer alone leaves it out, a release brings it back', async () => {
    const p = await person(A, 'Zenobia Quillfeather', loc1);
    const i = await lead(A, p.id, loc1);
    expect(await ordinaryCandidates(A, 'zenobia')).toEqual([i.id]);
    await hold(A, p.id);
    expect(await rowHeld(A, i.id)).toEqual([true]);
    // no route, no re-check on the record: the query itself leaves the held Lead out
    expect(await ordinaryCandidates(A, 'zenobia')).toEqual([]);
    expect(await heldCandidates(A, 'zenobia')).toEqual([i.id]);
    await release(A, p.id);
    expect(await rowHeld(A, i.id)).toEqual([false]);
    expect(await ordinaryCandidates(A, 'zenobia')).toEqual([i.id]);
    expect(await heldCandidates(A, 'zenobia')).toEqual([]);
  });

  it('a Lead created for an already held Contact is written held', async () => {
    const p = await person(A, 'Ottoline Brackwater', loc1);
    await hold(A, p.id);
    const i = await lead(A, p.id, loc1);
    expect(await rowHeld(A, i.id)).toEqual([true]);
    expect(await ordinaryCandidates(A, 'ottoline')).toEqual([]);
    expect(await ids(await post('/v1/search', admin, { entity_type: 'inquiry', name: 'ottoline' }))).toEqual(
      [],
    );
  });

  it('the rebuild rewrites a Lead row that does not follow its Contact’s hold (an older row)', async () => {
    const p = await person(A, 'Perpetua Gallowmere', loc1);
    const i = await lead(A, p.id, loc1);
    await hold(A, p.id);
    // a row as written before the marker existed: no held_by key and the flag not set
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.search_entry set held = false,
            field_values = array(select v from unnest(field_values) v where v not like 'held_by=%')
          where entity_type = 'inquiry' and record_id = ${i.id}`.execute(tx.db),
    );
    expect(await ordinaryCandidates(A, 'perpetua')).toEqual([i.id]);
    // until the rebuild, the route's re-check on the record still keeps the older row out of the ordinary search
    expect(await ids(await post('/v1/search', admin, { entity_type: 'inquiry', name: 'perpetua' }))).toEqual(
      [],
    );
    expect(await t.db.withTenant(A.tenantId, (tx) => staleInquiryIds(tx, 50))).toContain(i.id);
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 50));
    expect(await rowHeld(A, i.id)).toEqual([true]);
    expect(await ordinaryCandidates(A, 'perpetua')).toEqual([]);
    expect(await t.db.withTenant(A.tenantId, (tx) => staleInquiryIds(tx, 50))).not.toContain(i.id);
  });
});

describe('setHeld looks for followers only when the hold changes', () => {
  it('a re-index with an unchanged hold leaves the Lead rows alone; a placed hold moves them', async () => {
    const p = await person(A, 'Isadora Pelmanby', loc1);
    const i = await lead(A, p.id, loc1);
    // a drifted follower row: setHeld with the Contact's flag unchanged must not touch it (no tenant-wide scan)
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.search_entry set held = true where entity_type = 'inquiry' and record_id = ${i.id}`.execute(
        tx.db,
      ),
    );
    await t.db.withTenant(A.tenantId, (tx) => setHeld(tx, clock, 'contact', p.id, false));
    expect(await rowHeld(A, i.id)).toEqual([true]);
    // the hourly rebuild puts the drift right
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 50));
    expect(await rowHeld(A, i.id)).toEqual([false]);
    // a changed flag moves the follower
    await hold(A, p.id);
    expect(await rowHeld(A, i.id)).toEqual([true]);
  });
});

describe('POST /v1/search/held with entity_type inquiry', () => {
  it('lists the held Lead for an allowed caller, audited with the count only', async () => {
    const p = await person(A, 'Leocadia Thornbury', loc1);
    const i = await lead(A, p.id, loc1);
    await hold(A, p.id);
    const res = await post('/v1/search/held', admin, { entity_type: 'inquiry', name: 'leocadia' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual([
      expect.objectContaining({ id: i.id, entity_type: 'inquiry', contact_id: p.id, location_id: loc1 }),
    ]);
    expect(json.next_cursor).toBeNull();
    const audits = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (
          await sql<{ entity_type: string; data: Record<string, unknown> }>`
            select entity_type, data from platform.audit_log where action = 'search.held_read'
            order by id desc limit 1`.execute(tx.db)
        ).rows,
    );
    expect(audits).toEqual([{ entity_type: 'inquiry', data: { results: 1 } }]);
    expect(JSON.stringify(audits)).not.toContain('leocadia');
    // the ordinary search does not return it
    expect(await ids(await post('/v1/search', admin, { entity_type: 'inquiry', name: 'leocadia' }))).toEqual(
      [],
    );
  });

  it('refuses or hides it for callers without the read rule of a held Contact’s Lead', async () => {
    const p = await person(A, 'Cressida Wolvercote', loc1);
    await lead(A, p.id, loc1);
    await hold(A, p.id);
    const body = { entity_type: 'inquiry', name: 'cressida' };
    // no retention_hold.view: 403
    const plain = await member(['contacts.view', 'inquiries.view']);
    expect((await post('/v1/search/held', plain, body)).status).toBe(403);
    // no inquiries.view: 403
    const noLeads = await member(['contacts.view', 'retention_hold.view']);
    expect((await post('/v1/search/held', noLeads, body)).status).toBe(403);
    // every permission, but only at the other Location: nothing
    const elsewhere = await member(['contacts.view', 'inquiries.view', 'retention_hold.view'], loc2);
    expect(await ids(await post('/v1/search/held', elsewhere, body))).toEqual([]);
    // the Lead's Location by inquiries.view, but retention_hold.view only at the other Location: nothing, in the
    // query itself as well as in the re-check
    const grants = new Grants([
      { permission: 'inquiries.view', scope: { type: 'tenant' } },
      { permission: 'contacts.view', scope: { type: 'tenant' } },
      { permission: 'retention_hold.view', scope: { type: 'location', locationId: loc2 } },
    ]);
    expect(await heldCandidates(A, 'cressida', grants)).toEqual([]);
  });

  it('the Lead at one Location and its Contact at another: allowed with retention_hold.view only at the Contact’s', async () => {
    const p = await person(A, 'Belisama Corrowdale', loc2);
    const i = await lead(A, p.id, loc1);
    await hold(A, p.id);
    const split = await memberAt([
      [['inquiries.view'], loc1],
      [['contacts.view', 'retention_hold.view'], loc2],
    ]);
    expect(
      await ids(await post('/v1/search/held', split, { entity_type: 'inquiry', name: 'belisama' })),
    ).toEqual([i.id]);
    // the same caller never gets it from the ordinary search
    expect(await ids(await post('/v1/search', split, { entity_type: 'inquiry', name: 'belisama' }))).toEqual(
      [],
    );
  });

  it('another tenant never sees A’s held Lead', async () => {
    const p = await person(A, 'Hermione Ashcombe', loc1);
    const i = await lead(A, p.id, loc1);
    await hold(A, p.id);
    expect(
      await ids(await post('/v1/search/held', adminB, { entity_type: 'inquiry', name: 'hermione' })),
    ).toEqual([]);
    expect(await heldCandidates(B, 'hermione')).toEqual([]);
    expect(await heldCandidates(A, 'hermione')).toEqual([i.id]);
  });
});
