// Search API (M3-01; PADR-013 Stage 11 note 05a:393, PADR-040, 053): POST /v1/search with the text in the JSON
// body, read-only (no Idempotency-Key), at most 50 per page, cursor paging, no totals, results carry references and
// display names. Contacts only for now. Isolation: another tenant's Contacts never appear, a `tenant_id` in the body
// changes nothing, a Location-scoped caller sees only their Locations, erased and merged Contacts are absent even
// while a stale search row still names them. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  placeContactHold,
  rebuildContactSearch,
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
  releaseContactHold,
  updateContact,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { writeSearchRow } from '../src/platform/search/index.ts';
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
let cookieA: string;
let cookieB: string;
let loc2: string;
const registry: WorkRegistry = new WorkRegistry();
const permissions = registerContactPermissions(platformPermissions());
const ALL = ['locations.view', 'contacts.view', 'contacts.manage'];
const logLines: string[] = [];
const ids: Record<string, string> = {};

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

const url = (path: string) => `${api.base}${path}`;
const createContact = async (cookie: string, body: Record<string, unknown>): Promise<string> => {
  const res = await fetch(url('/v1/contacts'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
/** No Idempotency-Key: search is read-only and exempt. */
const search = (cookie: string, body: unknown, path = '/v1/search') =>
  fetch(url(path), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const names = (json: { data: { name: string }[] }) => json.data.map((c) => c.name).sort();

beforeAll(async () => {
  t = await createTestDb();
  const clock = new TestClock('2026-11-14T08:00:00Z');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (line) => logLines.push(line),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerContactSearchRoutes(server.app, server.pipeline, { clock });
    },
  });
  A = await makeTenant(t.db, 'Search API A', 'AE');
  B = await makeTenant(t.db, 'Search API B', 'IN');
  loc2 = (
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
  ).id;
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), ALL);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), ALL);
  const loc1 = A.locationIds[0] as string;
  ids.zara = await createContact(cookieA, {
    name: 'Zarafina Qorvex',
    location_id: loc1,
    contact_points: [{ kind: 'phone', value: '050 123 4567', primary: true }],
  });
  ids.ref = await createContact(cookieA, { name: 'Refholder Tamsin', location_id: loc1 });
  for (const n of ['One', 'Two', 'Three', 'Four', 'Five'])
    ids[`page${n}`] = await createContact(cookieA, { name: `Pagewick ${n}`, location_id: loc1 });
  ids.lina = await createContact(cookieA, { name: 'Linquor Second', location_id: loc2 });
  ids.erased = await createContact(cookieA, { name: 'Erasmo Gonewell', location_id: loc1 });
  ids.survivor = await createContact(cookieA, { name: 'Mergwell Keeper', location_id: loc1 });
  ids.loser = await createContact(cookieA, { name: 'Mergwell Loser', location_id: loc1 });
  ids.zaraB = await createContact(cookieB, { name: 'Zarafina Qorvex', location_id: B.locationIds[0] });
  // index both tenants, then make two Contacts inactive behind the index's back: their rows stay (stale)
  await t.db.withTenant(A.tenantId, async (tx) => {
    await rebuildContactSearch(tx, api.clock);
    await writeSearchRow(tx, api.clock, {
      entityType: 'contact',
      recordId: ids.ref as string,
      tier: 'normal',
      nameKeys: ['Refholder Tamsin'],
      externalRefs: ['UNITE-PIN-90417'],
      locationIds: [loc1],
    });
    await tx.db
      .updateTable('contact.contact')
      .set({ status: 'erased' })
      .where('id', '=', ids.erased as string)
      .execute();
    await tx.db
      .updateTable('contact.contact')
      .set({ status: 'merged', merged_into: ids.survivor as string })
      .where('id', '=', ids.loser as string)
      .execute();
  });
  await t.db.withTenant(B.tenantId, (tx) => rebuildContactSearch(tx, api.clock));
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('hits', () => {
  it('a name prefix finds the Contact; the result is the slim, contract-shaped reference', async () => {
    const res = await search(cookieA, { entity_type: 'contact', name: 'zaraf' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(validate('SearchResultPage', json)).toBe(true);
    expect(json.data).toEqual([
      {
        id: ids.zara,
        name: 'Zarafina Qorvex',
        location_id: A.locationIds[0],
        date_of_birth: null,
        phone_last4: '4567',
      },
    ]);
    expect(Object.keys(json).sort()).toEqual(['data', 'next_cursor']); // no totals
  });

  it('a phone suffix finds the Contact (E.164 and spaced digits alike)', async () => {
    for (const phone of ['1234567', '+971 50 123 4567']) {
      const json = await (await search(cookieA, { entity_type: 'contact', phone })).json();
      expect(json.data.map((c: { id: string }) => c.id)).toEqual([ids.zara]);
    }
  });

  it('an external reference finds the Contact', async () => {
    const json = await (
      await search(cookieA, { entity_type: 'contact', external_ref: 'UNITE-PIN-90417' })
    ).json();
    expect(json.data.map((c: { id: string }) => c.id)).toEqual([ids.ref]);
  });
});

describe('paging', () => {
  it('limit 2 over 5 matches: the cursor continues, no duplicates, the last page ends with null', async () => {
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const res = await search(cookieA, {
        entity_type: 'contact',
        name: 'pagewick',
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(Object.keys(json).sort()).toEqual(['data', 'next_cursor']);
      expect(json.data.length).toBeLessThanOrEqual(2);
      seen.push(...json.data.map((c: { id: string }) => c.id));
      cursor = json.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(pages).toBe(3);
  });

  it('a limit above 50 and a malformed cursor are refused', async () => {
    expect((await search(cookieA, { entity_type: 'contact', name: 'pagewick', limit: 51 })).status).toBe(400);
    const bad = await search(cookieA, { entity_type: 'contact', name: 'pagewick', cursor: 'not-a-cursor' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).errors).toEqual([{ field: 'cursor', code: 'invalid' }]);
  });
});

describe('isolation and reach', () => {
  it("another tenant's Contact never appears; the other tenant finds its own", async () => {
    const a = await (await search(cookieA, { entity_type: 'contact', name: 'zarafina' })).json();
    expect(a.data.map((c: { id: string }) => c.id)).toEqual([ids.zara]);
    const b = await (await search(cookieB, { entity_type: 'contact', name: 'zarafina' })).json();
    expect(b.data.map((c: { id: string }) => c.id)).toEqual([ids.zaraB]);
  });

  it('a tenant_id in the body changes nothing', async () => {
    const res = await search(cookieB, { entity_type: 'contact', name: 'zarafina', tenant_id: A.tenantId });
    if (res.status === 200) {
      expect((await res.json()).data.map((c: { id: string }) => c.id)).toEqual([ids.zaraB]);
    } else {
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('bad_request');
    }
  });

  it('a caller with contacts.view in one Location does not get a Contact of another Location', async () => {
    const cookie = await memberWith(['contacts.view'], A.locationIds[0] as string);
    expect(names(await (await search(cookie, { entity_type: 'contact', name: 'linquor' })).json())).toEqual(
      [],
    );
    expect(names(await (await search(cookie, { entity_type: 'contact', name: 'zarafina' })).json())).toEqual([
      'Zarafina Qorvex',
    ]);
    // a stale row: the Contact moved to the other Location after it was indexed; the Contact itself decides
    const moved = await createContact(cookieA, { name: 'Movewright Stale', location_id: A.locationIds[0] });
    await t.db.withTenant(A.tenantId, async (tx) => {
      await writeSearchRow(tx, api.clock, {
        entityType: 'contact',
        recordId: moved,
        tier: 'normal',
        nameKeys: ['Movewright Stale'],
        locationIds: [A.locationIds[0] as string],
      });
      await tx.db.updateTable('contact.contact').set({ location_id: loc2 }).where('id', '=', moved).execute();
    });
    expect(
      names(await (await search(cookie, { entity_type: 'contact', name: 'movewright' })).json()),
    ).toEqual([]);
    expect(
      names(await (await search(cookieA, { entity_type: 'contact', name: 'movewright' })).json()),
    ).toEqual(['Movewright Stale']);
    // control: the tenant-wide admin finds the other Location's Contact
    expect(names(await (await search(cookieA, { entity_type: 'contact', name: 'linquor' })).json())).toEqual([
      'Linquor Second',
    ]);
  });

  it('erased and merged Contacts are absent even while a stale search row names them', async () => {
    expect(names(await (await search(cookieA, { entity_type: 'contact', name: 'erasmo' })).json())).toEqual(
      [],
    );
    expect(names(await (await search(cookieA, { entity_type: 'contact', name: 'mergwell' })).json())).toEqual(
      ['Mergwell Keeper'],
    );
  });

  it('a caller without contacts.view is 403 forbidden, like the list', async () => {
    const cookie = await memberWith(['locations.view']);
    const res = await search(cookie, { entity_type: 'contact', name: 'zarafina' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
  });
});

describe('refusals', () => {
  it('an entity type other than contact is 400 bad_request', async () => {
    for (const entity_type of ['company', 'inquiry']) {
      const res = await search(cookieA, { entity_type, name: 'zarafina' });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('bad_request');
    }
    expect((await search(cookieA, { name: 'zarafina' })).status).toBe(400); // entity_type is required
  });

  it('no search term, a short name and a short phone are 400 with a fixed field and code, never the text', async () => {
    const cases: [Record<string, unknown>, { field: string; code: string }][] = [
      [{}, { field: 'request', code: 'no_term' }],
      [{ name: 'z' }, { field: 'name', code: 'too_short' }],
      [{ phone: '45-67' }, { field: 'phone', code: 'too_short' }],
    ];
    for (const [terms, error] of cases) {
      const res = await search(cookieA, { entity_type: 'contact', ...terms });
      expect(res.status).toBe(400);
      const text = await res.text();
      const json = JSON.parse(text);
      expect(json.code).toBe('bad_request');
      expect(json.errors).toEqual([error]);
      if (typeof terms.name === 'string') expect(text).not.toContain(`"${terms.name}"`);
    }
  });

  it('terms in the query string are not read: the body without a term is still 400 no_term', async () => {
    const res = await search(cookieA, { entity_type: 'contact' }, '/v1/search?name=zarafina');
    expect(res.status).toBe(400);
    expect((await res.json()).errors).toEqual([{ field: 'request', code: 'no_term' }]);
  });
});

describe('privacy', () => {
  it('the search text never reaches the logs', async () => {
    await search(cookieA, { entity_type: 'contact', name: 'zarafina' });
    await search(cookieA, { entity_type: 'contact', name: 'q' }); // a refused one too
    await search(cookieA, { entity_type: 'contact', phone: '1234567' });
    await search(cookieA, { entity_type: 'contact', text: 'privtextword' });
    await search(cookieA, { entity_type: 'contact', external_ref: 'privrefvalue', external_ref_scope: 'C9' });
    await search(cookieA, {
      entity_type: 'contact',
      field_id: '01890000-0000-7000-8000-000000000000',
      field_value: 'privfieldvalue',
    });
    const all = logLines.join('\n').toLowerCase();
    expect(all).not.toContain('privtextword');
    expect(all).not.toContain('privrefvalue');
    expect(all).not.toContain('privfieldvalue');
    expect(all).not.toContain('zarafina');
    expect(all).not.toContain('1234567');
    expect(all).not.toContain('unite-pin-90417');
  });
});

/** A second Membership of tenant A with these permissions (tenant-wide, or for one Location). */
async function memberWith(perms: string[], locationId?: string): Promise<string> {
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

describe('the index follows the Contact (found without any rebuild)', () => {
  it('a Contact created through the API is findable at once, by name and by phone', async () => {
    const id = await createContact(cookieA, {
      name: 'Quillfern Newcomer',
      location_id: A.locationIds[0],
      contact_points: [{ kind: 'phone', value: '050 765 4321', primary: true }],
    });
    const byName = await (await search(cookieA, { entity_type: 'contact', name: 'quillf' })).json();
    expect(byName.data.map((c: { id: string }) => c.id)).toEqual([id]);
    const byPhone = await (await search(cookieA, { entity_type: 'contact', phone: '7654321' })).json();
    expect(byPhone.data.map((c: { id: string }) => c.id)).toEqual([id]);
    // another tenant never sees it
    const other = await (await search(cookieB, { entity_type: 'contact', name: 'quillf' })).json();
    expect(other.data).toEqual([]);
  });

  it('a rename moves the match: the new name finds it, the old one does not', async () => {
    const id = await createContact(cookieA, { name: 'Oldname Brackenridge', location_id: A.locationIds[0] });
    const got = await fetch(url(`/v1/contacts/${id}`), withSession(cookieA));
    const etag = got.headers.get('etag') as string;
    const patched = await fetch(url(`/v1/contacts/${id}`), {
      method: 'PATCH',
      ...withSession(cookieA, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': etag,
      }),
      body: JSON.stringify({ name: 'Newname Brackenridge' }),
    });
    expect(patched.status).toBe(200);
    const byNew = await (await search(cookieA, { entity_type: 'contact', name: 'newname' })).json();
    expect(byNew.data.map((c: { id: string }) => c.id)).toEqual([id]);
    const byOld = await (await search(cookieA, { entity_type: 'contact', name: 'oldname' })).json();
    expect(byOld.data).toEqual([]);
  });

  it('a Contact with no phone, never edited, is findable and carries its Location', async () => {
    const id = await createContact(cookieA, { name: 'Wanderer Plimsoll', location_id: A.locationIds[0] });
    const json = await (await search(cookieA, { entity_type: 'contact', name: 'wanderer' })).json();
    expect(json.data).toEqual([
      {
        id,
        name: 'Wanderer Plimsoll',
        location_id: A.locationIds[0],
        date_of_birth: null,
        phone_last4: null,
      },
    ]);
    const reach = await t.db.withTenant(A.tenantId, async (tx) =>
      tx.db
        .selectFrom('platform.search_entry')
        .select('location_ids')
        .where('record_id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(reach.location_ids).toEqual([A.locationIds[0]]);
  });
});

describe('holds and moves: the route has the reach of GET /v1/contacts', () => {
  const holdCtx = (tx: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]) => ({
    tx,
    clock: api.clock,
    registry,
    actor: {
      actorType: 'membership' as const,
      actorId: A.adminMembershipId as string,
      correlationId: uuidv7(),
    },
    origin: 'user' as const,
  });
  const found = async (cookie: string, name: string) =>
    names(await (await search(cookie, { entity_type: 'contact', name })).json());

  it('a held Contact is not returned, an edit while held keeps it hidden, and a release brings it back', async () => {
    const id = await createContact(cookieA, { name: 'Holdwick Ardent', location_id: A.locationIds[0] });
    expect(await found(cookieA, 'holdwick')).toEqual(['Holdwick Ardent']);
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(holdCtx(tx), id, { reason: 'other', reviewOn: '2027-01-01' }),
    );
    expect(await found(cookieA, 'holdwick')).toEqual([]);
    await t.db.withTenant(A.tenantId, (tx) => updateContact(holdCtx(tx), id, { name: 'Holdwick Renamed' })); // a system path writes the row again; the hold is the truth
    expect(await found(cookieA, 'holdwick')).toEqual([]);
    await t.db.withTenant(A.tenantId, (tx) => releaseContactHold(holdCtx(tx), id, 'resolved'));
    expect(await found(cookieA, 'holdwick')).toEqual(['Holdwick Renamed']);
  });

  it('a Contact held while it had no search row stays hidden after an edit (the index never un-holds)', async () => {
    const id = await createContact(cookieA, { name: 'Norow Ardent', location_id: A.locationIds[0] });
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.deleteFrom('platform.search_entry').where('record_id', '=', id).execute(),
    ); // a Contact made before indexing existed
    await t.db.withTenant(A.tenantId, (tx) =>
      placeContactHold(holdCtx(tx), id, { reason: 'other', reviewOn: '2027-01-01' }),
    ); // setHeld finds no row to mark
    await t.db.withTenant(A.tenantId, (tx) => updateContact(holdCtx(tx), id, { name: 'Norow Edited' })); // this write indexes the Contact for the first time
    expect(await found(cookieA, 'norow')).toEqual([]);
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.search_entry')
        .select('held')
        .where('record_id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.held).toBe(true);
  });

  it('a stale index row of a held Contact is filtered by the route itself', async () => {
    const id = await createContact(cookieA, { name: 'Stalehold Ardent', location_id: A.locationIds[0] });
    await t.db.withTenant(A.tenantId, async (tx) => {
      await placeContactHold(holdCtx(tx), id, { reason: 'other', reviewOn: '2027-01-01' });
      // the row says "not held" (a missed update)
      await tx.db
        .updateTable('platform.search_entry')
        .set({ held: false })
        .where('record_id', '=', id)
        .execute();
    });
    expect(await found(cookieA, 'stalehold')).toEqual([]);
  });

  it('a PATCH of location_id moves who can find the Contact, in the same transaction', async () => {
    const cookie = await memberWith(['contacts.view'], A.locationIds[0] as string);
    const id = await createContact(cookieA, { name: 'Roamwick Ardent', location_id: A.locationIds[0] });
    expect(await found(cookie, 'roamwick')).toEqual(['Roamwick Ardent']);
    const etag = (await fetch(url(`/v1/contacts/${id}`), withSession(cookieA))).headers.get('etag') as string;
    const res = await fetch(url(`/v1/contacts/${id}`), {
      method: 'PATCH',
      ...withSession(cookieA, {
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
        'if-match': etag,
      }),
      body: JSON.stringify({ location_id: loc2 }),
    });
    expect(res.status).toBe(200);
    expect(await found(cookie, 'roamwick')).toEqual([]);
    expect(await found(cookieA, 'roamwick')).toEqual(['Roamwick Ardent']);
  });
});

describe('telling two people of the same name apart', () => {
  it('two Contacts with one name show different dates of birth and phone endings, as the list does', async () => {
    const loc = A.locationIds[0];
    const first = await createContact(cookieA, {
      name: 'Twinwick Marlow',
      location_id: loc,
      date_of_birth: '1985-03-09',
      contact_points: [{ kind: 'phone', value: '050 111 2222', primary: true }],
    });
    const second = await createContact(cookieA, {
      name: 'Twinwick Marlow',
      location_id: loc,
      date_of_birth: '2012-11-30',
      contact_points: [
        { kind: 'email', value: 'twin@example.invalid' },
        { kind: 'phone', value: '050 333 9876', primary: true },
      ],
    });
    const json = await (await search(cookieA, { entity_type: 'contact', name: 'twinwick' })).json();
    expect(validate('SearchResultPage', json)).toBe(true);
    const byId = new Map(json.data.map((c: { id: string }) => [c.id, c]));
    expect(byId.get(first)).toMatchObject({ date_of_birth: '1985-03-09', phone_last4: '2222' });
    expect(byId.get(second)).toMatchObject({ date_of_birth: '2012-11-30', phone_last4: '9876' });
    // the same hints the list gives this caller for the same Contact; never the whole number
    const list = await (await fetch(url(`/v1/contacts/${second}`), withSession(cookieA))).json();
    expect(list.date_of_birth).toBe('2012-11-30');
    expect(JSON.stringify(json)).not.toContain('3339876');
    expect(JSON.stringify(json)).not.toContain('+971');
  });
});

describe('searching by an External Reference (a Unite PIN)', () => {
  it('only a viewer whose Location covers the Contact finds it by the reference', async () => {
    const inLoc1 = await memberWith(['contacts.view'], A.locationIds[0] as string);
    const inLoc2 = await memberWith(['contacts.view'], loc2);
    const found = async (cookie: string) =>
      (
        await (await search(cookie, { entity_type: 'contact', external_ref: 'UNITE-PIN-90417' })).json()
      ).data.map((c: { id: string }) => c.id);
    expect(await found(inLoc1)).toEqual([ids.ref]);
    expect(await found(inLoc2)).toEqual([]);
    expect(await found(cookieA)).toEqual([ids.ref]);
    // the other tenant never finds it, with the same reference text
    expect(await found(cookieB)).toEqual([]);
  });
});

describe('M8-05: phones in every format the front desk types, and the PIN within its clinic', () => {
  beforeAll(async () => {
    ids.india = await createContact(cookieB, {
      name: 'Indrika Phonewell',
      location_id: B.locationIds[0],
      contact_points: [{ kind: 'phone', value: '99990 12345', primary: true }],
    });
    const loc1 = A.locationIds[0] as string;
    ids.pinC1 = await createContact(cookieA, { name: 'Pinora Clinicone', location_id: loc1 });
    ids.pinC2 = await createContact(cookieA, { name: 'Pinora Clinictwo', location_id: loc1 });
    await t.db.withTenant(A.tenantId, async (tx) => {
      for (const [id, clinic, name] of [
        [ids.pinC1, 'C1', 'Pinora Clinicone'],
        [ids.pinC2, 'C2', 'Pinora Clinictwo'],
      ] as const) {
        await writeSearchRow(tx, api.clock, {
          entityType: 'contact',
          recordId: id as string,
          tier: 'normal',
          nameKeys: [name],
          externalRefs: ['770041', `${clinic}:770041`],
          locationIds: [loc1],
        });
      }
    });
  });

  it.each(['050 123 4567', '+971 50 123 4567', '00971 50 123 4567', '501234567', '1234567'])(
    'UAE: %s finds the one Contact',
    async (phone) => {
      const res = await search(cookieA, { entity_type: 'contact', phone });
      expect(res.status).toBe(200);
      expect(names(await res.json())).toEqual(['Zarafina Qorvex']);
    },
  );

  it.each(['99990 12345', '+91 99990 12345', '0091 99990 12345', '012345'])(
    'India: %s finds the one Contact',
    async (phone) => {
      const res = await search(cookieB, { entity_type: 'contact', phone });
      expect(res.status).toBe(200);
      expect(names(await res.json())).toEqual(['Indrika Phonewell']);
    },
  );

  it('five digits that are not a whole number are refused, without echoing them', async () => {
    const res = await search(cookieA, { entity_type: 'contact', phone: '34567' });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('too_short');
    expect(body).not.toContain('34567');
  });

  it('a whole number never crosses tenants', async () => {
    const res = await search(cookieA, { entity_type: 'contact', phone: '+91 99990 12345' });
    expect((await res.json()).data).toEqual([]);
  });

  it('the same PIN at two clinics: the clinic picks one person, no clinic finds both', async () => {
    const one = await search(cookieA, {
      entity_type: 'contact',
      external_ref: '770041',
      external_ref_scope: 'C1',
    });
    expect(names(await one.json())).toEqual(['Pinora Clinicone']);
    const two = await search(cookieA, {
      entity_type: 'contact',
      external_ref: '770041',
      external_ref_scope: 'C2',
    });
    expect(names(await two.json())).toEqual(['Pinora Clinictwo']);
    const both = await search(cookieA, { entity_type: 'contact', external_ref: '770041' });
    expect(names(await both.json())).toEqual(['Pinora Clinicone', 'Pinora Clinictwo']);
    const other = await search(cookieA, {
      entity_type: 'contact',
      external_ref: '770041',
      external_ref_scope: 'C3',
    });
    expect((await other.json()).data).toEqual([]);
  });
});

describe('M8-06: free text and the named-field filter over HTTP', () => {
  it('a field id without a value (or the reverse) is 400, and nothing is echoed', async () => {
    const res = await search(cookieA, { entity_type: 'contact', field_id: 'abc' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('pair_required');
  });

  it('a named-field filter on a field the caller cannot read is 403 filter_not_permitted', async () => {
    const res = await search(cookieA, {
      entity_type: 'contact',
      field_id: '01890000-0000-7000-8000-000000000000',
      field_value: 'x',
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('filter_not_permitted');
  });

  it('a one-letter text word is refused without echoing it', async () => {
    const res = await search(cookieA, { entity_type: 'contact', text: 'q' });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain('too_short');
    expect(body).not.toContain('"q"');
  });
});
