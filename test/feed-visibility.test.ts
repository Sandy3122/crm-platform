// M12-11 (PADR-043, 036, 040): the change feed shows a caller the entries of the records their own GET answers, and no
// other. (A held record is hidden from holders too.) The main test asks both, over HTTP on the real composed API, for every record in the feed and nine kinds of
// caller. Then: gone records, the survivor of a merge, pages with nothing visible, a role taken away, the fixed number of
// statements, and one entry at a time as webhook delivery will ask (M12-13). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { feedRules } from '../src/app/feed-rules.ts';
import { createCompany } from '../src/modules/company/index.ts';
import {
  addContactPoint,
  type ContactCtx,
  confirmMerge,
  createContact,
  createRelationship,
  eraseContact,
  placeContactHold,
  proposeMerge,
  recordConsent,
  releaseContactHold,
} from '../src/modules/contact/index.ts';
import { createConversation } from '../src/modules/conversation/index.ts';
import { createDeal } from '../src/modules/deal/index.ts';
import { createInquiry, createReferrer, ensureInquirySetup } from '../src/modules/inquiry/index.ts';
import { createTask } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { type FeedEntityType, recordChanges, sequence, visibleEntries } from '../src/platform/feed/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { Grants, loadGrants, type PermissionCatalogue } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import type { WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions, grantTreatingPermissions, makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { registerClient } from './support/service-client.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface Entry {
  resource_type: string;
  id: string;
  change_type: string;
  merged_into?: string | null;
}
interface Page {
  data: Entry[];
  next_cursor: string | null;
  resume_cursor: string;
}

const clock = new TestClock('2026-12-23T08:00:00Z');
const idKeys = testKeys();
const VIEWS = [
  'contacts.view',
  'companies.view',
  'inquiries.view',
  'deals.view',
  'tasks.view',
  'conversations.view',
  'bookings.view',
  'scheduling.view',
  'integrations.view',
];
const HOLD = 'retention_hold.view';
const GONE = ['erased', 'merged', 'removed_from_scope'];

let t: TestDb;
let server: ApiServer;
let base = '';
let registry: WorkRegistry;
let permissions: PermissionCatalogue;
let A: Tenant;
let B: Tenant;
let loc1: string;
let loc2: string;
let seq = 0;
const id: Record<string, string> = {};
const callers: Record<string, { cookie: string; membershipId: string }> = {};

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: A.adminMembershipId as string, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(fn: (c: ContactCtx) => Promise<R>, tenant = A) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));

async function staff(tenant: Tenant, tenantWide: string[]) {
  const m = await addStaffMember(t.db, idKeys, {
    tenantId: tenant.tenantId,
    email: `feed-${++seq}@example.invalid`,
  });
  const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), tenantWide);
  return { cookie, membershipId: m.membershipId };
}
const get = (cookie: string, path: string) =>
  fetch(`${base}${path}`, { ...withSession(cookie), redirect: 'manual' });
async function page(cookie: string, cursor?: string | null, limit = 200): Promise<Page> {
  const res = await get(
    cookie,
    `/v1/changes?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}
async function feed(cookie: string, limit = 200): Promise<Entry[]> {
  const out: Entry[] = [];
  let p = await page(cookie, undefined, limit);
  out.push(...p.data);
  while (p.next_cursor !== null) {
    p = await page(cookie, p.next_cursor, limit);
    out.push(...p.data);
  }
  return out;
}
async function number(tenant: Tenant): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await t.db.withTenant(tenant.tenantId, (tx) => sequence(tx, clock))).waiting > 0) {
    if (Date.now() > deadline) throw new Error('entries are still waiting for a number');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const write = (type: FeedEntityType, ids: string[], tenant = A) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    recordChanges(
      tx,
      registry,
      clock,
      ids.map((entityId) => ({
        entityType: type,
        entityId,
        entityVersion: 1,
        op: 'updated',
        origin: 'user',
      })),
      uuidv7(),
    ),
  );
const contact = (name: string, locationId: string | null, tenant = A) =>
  run((c) => createContact(c, { name, ...(locationId ? { locationId } : {}) }), tenant).then((c) => c.id);
const merge = async (loserId: string, survivorId: string) => {
  const m = await run((c) => proposeMerge(c, { loserId, survivorId }));
  await run((c) => confirmMerge(c, m.id));
  return m.id;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  const loaded = loadConfig({ ...process.env, CRM_HTTP_PORT: '0' } as NodeJS.ProcessEnv);
  const many = { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 };
  const config = { ...loaded, http: { ...loaded.http, rateLimit: many } };
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  const log = logger.with({ tenantId: 'platform', correlationId: 'test' });
  const app = composeApi({ db: t.db, config, log, logger, clock });
  server = app.server;
  registry = app.runtime.registry;
  permissions = app.permissions;
  base = `http://127.0.0.1:${await server.listen()}`;
  A = await makeTenant(t.db, 'Feed sight A', 'AE');
  B = await makeTenant(t.db, 'Feed sight B', 'AE');
  loc1 = A.locationIds[0] as string;
  loc2 = await run(async ({ tx }) => {
    const l = await tx.db
      .insertInto('platform.location')
      .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });

  // people: in each Location, in none, held, treated by the doctor, merged into a visible and a hidden survivor, erased
  for (const [name, loc] of [
    ['one', loc1],
    ['two', loc2],
    ['nowhere', null],
    ['held1', loc1],
    ['held2', loc2],
    ['treated', loc2],
    ['treatedHeld', loc2],
    ['treatedMerged', loc2],
    ['keep1', loc1],
    ['keep2', loc2],
    ['dupHere', loc1],
    ['dupAway', loc1],
    ['open1', loc1],
    ['gone1', loc1],
    ['gone2', loc2],
  ] as const)
    id[name] = await contact(`Person ${name}`, loc);

  const doctorId = (await staff(A, ['changes.view'])).membershipId;
  await run(async ({ tx }) => {
    const res = await tx.db
      .insertInto('platform.bookable_resource')
      .values({ name: 'Dr Synthetic', membership_id: doctorId })
      .returning('id')
      .executeTakeFirstOrThrow();
    id.doctor = res.id;
    await tx.db
      .insertInto('iam.service_relationship')
      .values(
        ['treated', 'treatedHeld', 'treatedMerged'].map((n) => ({
          resource_id: res.id,
          contact_id: id[n] as string,
          source: 'staff_assigned' as const,
          valid_from: new Date('2026-01-01T00:00:00Z'),
          valid_until: null,
        })),
      )
      .execute();
  });

  // each record type, for people in both Locations and for held ones
  await run((c) => ensureInquirySetup(c));
  for (const n of ['one', 'two', 'held1', 'held2', 'treated', 'gone1']) {
    const contactId = id[n] as string;
    const i = await run((c) =>
      createInquiry(c, { contactId, locationId: n.endsWith('1') || n === 'one' ? loc1 : loc2 }),
    );
    await run((c) => createDeal(c, { inquiryId: i.id, amountMinor: 1000, currency: 'AED' } as never));
    await run((c) => createTask(c as never, { typeCode: 'call_back', contactId }));
    await run((c) => createConversation(c as never, { channel: 'whatsapp', contactId }));
    if (n !== 'gone1') await run((c) => createReferrer(c, { contactId }));
    const point = await run((c) =>
      addContactPoint(c, contactId, { kind: 'email', value: `${n}@example.invalid` }),
    );
    await run((c) =>
      recordConsent(c, {
        contactPointId: point.id,
        contactId,
        channel: 'email',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'staff',
      }),
    );
  }
  await run((c) => createTask(c as never, { typeCode: 'call_back', locationId: null }));
  await run((c) => createTask(c as never, { typeCode: 'call_back', locationId: loc1 }));
  await run((c) => createConversation(c as never, { channel: 'whatsapp', locationId: loc2 }));
  const co = await run((c) => createCompany(c, { name: 'Synthetic Co' }));
  await run((c) => createReferrer(c, { companyId: co.id }));
  for (const [from, to] of [
    ['one', 'keep1'],
    ['one', 'two'],
    ['held1', 'one'],
  ])
    await run((c) =>
      createRelationship(c, {
        fromContactId: id[from as string] as string,
        toContactId: id[to as string] as string,
        type: 'spouse_of',
      }),
    );

  // scheduling, bookings and the external connection: no command is needed to ask who sees them
  await run(async ({ tx }) => {
    const { db } = tx;
    const one = (q: { returning(c: 'id'): { executeTakeFirstOrThrow(): Promise<{ id: string }> } }) =>
      q.returning('id').executeTakeFirstOrThrow();
    const type = await one(db.insertInto('platform.resource_type').values({ name: 'Chair' }) as never);
    const svc = await one(
      db.insertInto('platform.booking_service').values({ name: 'Consult', duration_minutes: 30 }) as never,
    );
    const rooms = [];
    for (const [name, location_id] of [
      ['Room 1', loc1],
      ['Room 2', loc2],
      ['Dr Both', null],
      ['Dr Nowhere', null],
    ] as const)
      rooms.push(
        await one(db.insertInto('platform.bookable_resource').values({ name, location_id }) as never),
      );
    await db
      .insertInto('platform.resource_working_hours')
      .values({
        resource_id: rooms[2]?.id as string,
        location_id: loc1,
        weekday: 1,
        starts_at: '09:00',
        ends_at: '12:00',
      })
      .execute();
    const bookings = [];
    for (const location_id of [loc1, loc2])
      bookings.push(
        await one(
          db.insertInto('platform.booking').values({
            location_id,
            service_id: svc.id,
            starts_at: new Date('2027-01-04T06:00:00Z'),
            ends_at: new Date('2027-01-04T06:30:00Z'),
            capacity: 1,
            cancel_reason: null,
            rebooked_booking_id: null,
            updated_at: clock.now(),
          } as never) as never,
        ),
      );
    const conn = await one(
      db.insertInto('platform.unite_connection').values({ name: 'Link', credential_ref: 'ref' }) as never,
    );
    const item = await one(
      db.insertInto('platform.sync_attention_item').values({
        unite_connection_id: conn.id,
        location_id: loc1,
        kind: 'missing',
        appointment_id: 'appt-1',
        booking_id: bookings[0]?.id as string,
      }) as never,
    );
    const all: [FeedEntityType, string[]][] = [
      ['resource_type', [type.id]],
      ['booking_service', [svc.id]],
      ['bookable_resource', [...rooms.map((r) => r.id), id.doctor as string]],
      ['booking', bookings.map((b) => b.id)],
      ['location_schedule', [loc1, loc2]],
      ['unite_connection', [conn.id]],
      ['sync_attention_item', [item.id]],
      ['external_operation', [uuidv7()]],
      ['contact', [uuidv7()]], // a record nobody has
    ];
    for (const [entityType, ids] of all)
      await recordChanges(
        tx,
        registry,
        clock,
        ids.map((entityId) => ({ entityType, entityId, entityVersion: 1, op: 'updated', origin: 'user' })),
        uuidv7(),
      );
  });

  id.mergeHere = await merge(id.dupHere as string, id.keep1 as string);
  id.mergeAway = await merge(id.dupAway as string, id.keep2 as string);
  await merge(id.treatedMerged as string, id.treated as string);
  id.mergeOpen = (
    await run((c) => proposeMerge(c, { loserId: id.open1 as string, survivorId: id.two as string }))
  ).id;
  for (const n of ['held1', 'held2', 'treatedHeld'])
    await run((c) => placeContactHold(c, id[n] as string, { reason: 'dispute', reviewOn: '2027-06-01' }));
  const all = new Grants(
    [...VIEWS, HOLD, 'retention.manage', 'locations.view'].map((permission) => ({
      permission,
      scope: { type: 'tenant' as const },
    })),
  );
  const keys = fingerprintKeys(randomBytes(32));
  for (const n of ['gone1', 'gone2'])
    await run((c) => eraseContact(c, id[n] as string, { keys, grants: all }));

  // B has the same kinds of entry, so an entry of the wrong tenant would show
  id.b = await contact('Person of B', B.locationIds[0] as string, B);
  await number(A);
  await number(B);

  const at = async (locationId: string, perms: string[], wide: string[] = []) => {
    const s = await staff(A, ['changes.view', ...wide]);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: s.membershipId }, perms, locationId);
    return s;
  };
  const treating = async (perms: string[], here: string[] = []) => {
    const s = await staff(A, ['changes.view']);
    const actor = { kind: 'membership' as const, id: s.membershipId };
    await grantTreatingPermissions(t.db, A.tenantId, actor, perms);
    await grantPermissions(t.db, A.tenantId, actor, here, loc1);
    await run(({ tx }) =>
      sql`insert into platform.bookable_resource (name, membership_id) values (${`Dr ${s.membershipId}`}, ${s.membershipId})`.execute(
        tx.db,
      ),
    );
    await run(({ tx }) =>
      sql`insert into iam.service_relationship (resource_id, contact_id, source, valid_from)
          select (select id from platform.bookable_resource where membership_id = ${s.membershipId}), contact_id,
                 'staff_assigned', valid_from
            from iam.service_relationship where resource_id = ${id.doctor}`.execute(tx.db),
    );
    return s;
  };
  callers.tenantWide = await staff(A, ['changes.view', ...VIEWS]);
  callers.tenantHolder = await staff(A, ['changes.view', ...VIEWS, HOLD]);
  callers.location1 = await at(loc1, VIEWS);
  callers.location1Holder = await at(loc1, [...VIEWS, HOLD]);
  callers.location2 = await at(loc2, VIEWS);
  callers.doctor = await treating(VIEWS);
  callers.doctorHolder = await treating([...VIEWS, HOLD]);
  callers.doctorAtLocation1 = await treating(['contacts.view'], VIEWS);
  callers.noContacts = await staff(A, ['changes.view', ...VIEWS.filter((p) => p !== 'contacts.view')]);
  callers.feedOnly = await staff(A, ['changes.view']);
}, 120_000);
afterAll(async () => {
  await server?.shutdown();
  await t?.dispose();
});

const cookieOf = (name: string) => callers[name]?.cookie as string;

/** Does this caller's own read answer the record now? The routes that read one record, or the list where there is no such route. */
async function answered(cookie: string, type: string, recordId: string): Promise<boolean> {
  const one: Record<string, string> = {
    contact: `/v1/contacts/${recordId}`,
    contact_merge: `/v1/contact-merges/${recordId}`,
    company: `/v1/companies/${recordId}`,
    inquiry: `/v1/inquiries/${recordId}`,
    deal: `/v1/deals/${recordId}`,
    task: `/v1/tasks/${recordId}`,
    conversation: `/v1/conversations/${recordId}`,
    booking: `/v1/bookings/${recordId}`,
    booking_service: `/v1/scheduling/services/${recordId}`,
    bookable_resource: `/v1/scheduling/resources/${recordId}`,
    location_schedule: `/v1/scheduling/locations/${recordId}/opening-hours`,
    unite_connection: `/v1/integrations/unite/connections/${recordId}`,
  };
  const list: Record<string, string> = {
    referrer: '/v1/referrers?limit=200',
    resource_type: '/v1/scheduling/resource-types?limit=200',
    sync_attention_item: '/v1/integrations/unite/attention?limit=200',
  };
  if (one[type]) {
    const status = (await get(cookie, one[type])).status;
    expect([200, 301, 403, 404, 410], `${type} answered ${status}`).toContain(status);
    return status === 200 || status === 301;
  }
  if (list[type]) {
    const res = await get(cookie, list[type]);
    if (res.status === 403) return false;
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { id: string }[] }).data.some((r) => r.id === recordId);
  }
  // no route reads these: a consent and a relationship need the Contacts they name; nothing reads an external operation
  if (type === 'external_operation') return false;
  const people = await run(async ({ tx }) =>
    type === 'consent'
      ? (
          await sql<{
            a: string;
          }>`select contact_id as a from contact.consent where id = ${recordId}`.execute(tx.db)
        ).rows
      : (
          await sql<{ a: string }>`
            select unnest(array[from_contact_id, to_contact_id]) as a from contact.relationship where id = ${recordId}`.execute(
            tx.db,
          )
        ).rows,
  );
  for (const p of people) if (!(await answered(cookie, 'contact', p.a))) return false;
  return people.length > 0;
}

describe('the feed shows what the own GET answers', () => {
  it.each([
    'tenantWide',
    'tenantHolder',
    'location1',
    'location1Holder',
    'location2',
    'doctor',
    'doctorHolder',
    'doctorAtLocation1',
    'noContacts',
    'feedOnly',
  ])('%s: the same records, for every record type', async (name) => {
    const cookie = cookieOf(name);
    const written = await run(
      async ({ tx }) =>
        (
          await sql<{ type: string; id: string }>`
          select distinct entity_type as type, entity_id as id from platform.change_entry
           where op not in ('erased', 'merged', 'removed_from_scope')`.execute(tx.db)
        ).rows,
    );
    expect(new Set(written.map((w) => w.type))).toEqual(new Set(Object.keys(feedRules)));
    const key = (type: string, recordId: string) => `${type} ${recordId}`;
    const byGet: string[] = [];
    for (const w of written) if (await answered(cookie, w.type, w.id)) byGet.push(key(w.type, w.id));
    const shown = (await feed(cookie))
      .filter((e) => !GONE.includes(e.change_type))
      .map((e) => key(e.resource_type, e.id));
    // a holder of retention_hold.view reads held records by GET, audited; the feed shows them what it shows without that right
    const withoutHold = { tenantHolder: 'tenantWide', location1Holder: 'location1', doctorHolder: 'doctor' }[
      name
    ];
    if (withoutHold) {
      expect(byGet).toEqual(expect.arrayContaining(shown));
      expect(byGet.length).toBeGreaterThan(new Set(shown).size);
      expect(await feed(cookie)).toEqual(await feed(cookieOf(withoutHold)));
    } else expect([...new Set(shown)].sort()).toEqual(byGet.sort());
  });

  it('a held Contact and its records are hidden from holders too; the release writes an entry and all come back', async () => {
    const holder = cookieOf('tenantHolder');
    const p = await contact('Person released', loc1);
    id.released = p;
    const task = await run((c) => createTask(c as never, { typeCode: 'call_back', contactId: p }));
    const mine = async (cookie: string) =>
      (await feed(cookie)).filter((e) => e.id === p || e.id === task.id).map((e) => e.change_type);
    await run((c) => placeContactHold(c, p, { reason: 'dispute', reviewOn: '2027-06-01' }));
    await number(A);
    for (const cookie of [holder, cookieOf('location1')])
      expect(await mine(cookie)).toEqual(['removed_from_scope']);
    await run((c) => releaseContactHold(c, p, 'resolved'));
    await number(A);
    for (const cookie of [holder, cookieOf('location1')])
      expect(await mine(cookie)).toEqual(['created', 'created', 'removed_from_scope', 'updated']);
  });

  it('the callers really differ: Location, treating scope, hold and permission each change what is seen', async () => {
    const seen = async (name: string) =>
      new Set((await feed(cookieOf(name))).filter((e) => e.change_type === 'created').map((e) => e.id));
    const wide = await seen('tenantWide');
    for (const n of ['one', 'two', 'nowhere', 'treated']) expect(wide).toContain(id[n]);
    for (const n of ['held1', 'gone1']) expect(wide).not.toContain(id[n]);
    expect(await seen('tenantHolder')).not.toContain(id.held1);
    const here = await seen('location1');
    expect(here).toContain(id.one);
    for (const n of ['two', 'nowhere', 'held1', 'treated']) expect(here).not.toContain(id[n]);
    expect(await seen('location1Holder')).not.toContain(id.held1);
    expect(await seen('location1Holder')).not.toContain(id.held2);
    expect(await seen('doctor')).toEqual(
      new Set([id.treated, id.treatedMerged, ...(await consentsOf('treated'))]),
    );
    expect(await seen('doctorHolder')).not.toContain(id.treatedHeld);
    expect(await seen('noContacts')).not.toContain(id.one);
    expect((await seen('noContacts')).size).toBeGreaterThan(0);
    expect(await seen('feedOnly')).toEqual(new Set());
  });

  it("another tenant's entries never appear", async () => {
    const b = await staff(B, ['changes.view', ...VIEWS]);
    expect((await feed(b.cookie)).map((e) => e.id)).toEqual([id.b]);
    expect((await feed(cookieOf('tenantHolder'))).map((e) => e.id)).not.toContain(id.b);
  });
});

const consentsOf = (n: string) =>
  run(async ({ tx }) =>
    (
      await sql<{ id: string }>`select id from contact.consent where contact_id = ${id[n]}`.execute(tx.db)
    ).rows.map((r) => r.id),
  );

describe('records that are gone', () => {
  const gone = async (name: string) =>
    (await feed(cookieOf(name))).filter((e) => GONE.includes(e.change_type));

  it('erased, merged and removed_from_scope reach a tenant-wide and a Location client with the id only', async () => {
    const expected = [
      'dupHere',
      'dupAway',
      'treatedMerged',
      'held1',
      'held2',
      'treatedHeld',
      'gone1',
      'gone2',
      'released',
    ];
    for (const name of ['tenantWide', 'location1', 'location2']) {
      const entries = await gone(name);
      expect(new Set(entries.map((e) => e.id))).toEqual(new Set(expected.map((n) => id[n])));
      for (const e of entries)
        expect(Object.keys(e).sort()).toEqual(
          [
            'change_type',
            'id',
            'occurred_at',
            'origin',
            'resource_type',
            'version',
            ...(e.change_type === 'merged' ? ['merged_into'] : []),
          ].sort(),
        );
    }
  });

  it('a client without the view permission of the type gets none; a treating doctor only for a record they can read', async () => {
    expect(await gone('noContacts')).toEqual([]);
    expect(await gone('feedOnly')).toEqual([]);
    expect((await gone('doctor')).map((e) => e.id)).toEqual([id.treatedMerged]);
  });

  it('merged_into is null when the client may not see the survivor', async () => {
    const into = async (name: string, loser: string) =>
      (await gone(name)).find((e) => e.id === id[loser] && e.change_type === 'merged')?.merged_into;
    expect(await into('tenantWide', 'dupAway')).toBe(id.keep2);
    expect(await into('location2', 'dupAway')).toBe(id.keep2);
    expect(await into('location1', 'dupHere')).toBe(id.keep1);
    expect(await into('location1', 'dupAway')).toBeNull();
    expect(JSON.stringify(await feed(cookieOf('location1')))).not.toContain(id.keep2);
  });
});

describe('paging and roles', () => {
  it('a page where everything is hidden moves the cursor on and says there is more; reading to the end ends', async () => {
    const tenant = await makeTenant(t.db, 'Feed sight pages', 'AE');
    const mine = await contact('First', tenant.locationIds[0] as string, tenant);
    await write(
      'contact',
      Array.from({ length: 7 }, () => uuidv7()),
      tenant,
    );
    const last = await contact('Last', tenant.locationIds[0] as string, tenant);
    await number(tenant);
    const s = await staff(tenant, ['changes.view', 'contacts.view']);
    const pages: Page[] = [];
    let cursor: string | null | undefined;
    do {
      const p = await page(s.cookie, cursor, 2);
      expect(p.resume_cursor).not.toBe(cursor);
      pages.push(p);
      cursor = p.next_cursor;
    } while (cursor !== null && pages.length < 20);
    expect(pages.map((p) => p.data.map((e) => e.id))).toEqual([[mine], [], [], [], [last]]);
    expect(pages.map((p) => p.next_cursor === null)).toEqual([false, false, false, false, true]);

    // everything to the end hidden: still an end, and a position to go on from
    await write('contact', [uuidv7()], tenant);
    await number(tenant);
    const end = await page(s.cookie, pages.at(-1)?.resume_cursor);
    expect(end).toMatchObject({ data: [], next_cursor: null });
    expect(end.resume_cursor).not.toBe(pages.at(-1)?.resume_cursor);
  });

  it('taking the role away applies to the next request', async () => {
    const s = await staff(A, ['changes.view']);
    const actor = { kind: 'membership' as const, id: s.membershipId };
    await grantPermissions(t.db, A.tenantId, actor, ['contacts.view'], loc1);
    expect((await feed(s.cookie)).map((e) => e.id)).toContain(id.one);
    await run(({ tx }) =>
      tx.db
        .deleteFrom('iam.role_assignment')
        .where('membership_id', '=', s.membershipId)
        .where('scope_type', '=', 'location')
        .execute(),
    );
    expect(await feed(s.cookie)).toEqual([]);
  });
});

describe('the check itself', () => {
  const entry = (
    entity_type: string,
    entity_id: string,
    op = 'updated',
    merged_into: string | null = null,
  ) => ({
    entity_type,
    entity_id,
    op,
    merged_into,
  });

  it('answers for one entry of a service client, as a webhook delivery asks', async () => {
    const client = await registerClient(t.db, A);
    const actor = { kind: 'service_client' as const, id: client.id };
    await grantPermissions(t.db, A.tenantId, actor, ['contacts.view'], loc1);
    const ask = (e: ReturnType<typeof entry>) =>
      run(async ({ tx }) => {
        const grants = await loadGrants(tx, permissions, actor, clock.now());
        return (await visibleEntries(feedRules, tx, { clock, grants, principal: actor }, [e])).entries;
      });
    expect(await ask(entry('contact', id.one as string))).toHaveLength(1);
    expect(await ask(entry('contact', id.two as string))).toEqual([]);
    expect(await ask(entry('deal', uuidv7(), 'erased'))).toEqual([]);
    expect(await ask(entry('contact', id.dupAway as string, 'merged', id.keep2 as string))).toEqual([
      entry('contact', id.dupAway as string, 'merged', null),
    ]);
  });

  it('every record type the database allows has a rule; a type without one is hidden and named', async () => {
    const pg = await t.raw('postgres');
    const { rows } = await pg.query(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'change_entry_entity_type_check'`,
    );
    const allowed = [...(rows[0].def as string).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(allowed.length).toBeGreaterThan(10);
    expect(Object.keys(feedRules).sort()).toEqual(allowed.sort());
    const { contact: _left, ...rest } = feedRules;
    const grants = new Grants(
      VIEWS.map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
    );
    const caller = { clock, grants, principal: { kind: 'service_client' as const, id: uuidv7() } };
    const r = await run(({ tx }) =>
      visibleEntries(rest, tx, caller, [
        entry('contact', id.one as string),
        entry('contact', id.one as string, 'erased'),
      ]),
    );
    expect(r).toEqual({ entries: [], withoutRule: ['contact'] });
  });

  it('asks once per record type, however many entries', async () => {
    const asked: string[] = [];
    const counting = Object.fromEntries(
      Object.entries(feedRules).map(([type, rule]) => [
        type,
        {
          ...rule,
          readable: (...a: Parameters<typeof rule.readable>) => {
            asked.push(type);
            return rule.readable(...a);
          },
        },
      ]),
    );
    const grants = new Grants(
      VIEWS.map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
    );
    const caller = { clock, grants, principal: { kind: 'service_client' as const, id: uuidv7() } };
    await run(({ tx }) =>
      visibleEntries(counting, tx, caller, [
        ...Array.from({ length: 50 }, () => entry('contact', uuidv7())),
        ...Array.from({ length: 50 }, () => entry('deal', uuidv7())),
      ]),
    );
    expect(asked.sort()).toEqual(['contact', 'deal']);
  });
});
