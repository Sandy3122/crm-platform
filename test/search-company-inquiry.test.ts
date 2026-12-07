// Companies and Leads in the one search layer (M8-09; PADR-053, 05d:285): POST /v1/search with `entity_type: company`
// and `entity_type: inquiry`. Each is found by name (a Lead by its Contact's name); the search row is written in the
// same transaction as every change (rename, archive, Location change, merge, erasure); archived, erased and merged
// records are absent; another tenant's records never appear; a Lead outside the caller's Locations, or whose Contact
// the caller may not see, is absent; no view permission is 403; the rebuild rewrites stale rows and then finds nothing.
// The Contact search is unchanged. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companySearchEntity,
  createCompany,
  ensureCompanySearchCurrent,
  rebuildCompanySearchBatch,
  registerCompanyKinds,
  registerCompanyPermissions,
  updateCompany,
} from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  placeContactHold,
  proposeMerge,
  registerContactPermissions,
  registerContactSearchRoutes,
  updateContact,
} from '../src/modules/contact/index.ts';
import { pageOfShown } from '../src/modules/contact/search-routes.ts';
import {
  createInquiry,
  ensureInquirySearchCurrent,
  type InquiryCtx,
  inquiryContactChangeHook,
  inquiryErasureHook,
  inquiryMergeMover,
  inquirySearchEntity,
  inquirySearchRebuildKind,
  moveStage,
  rebuildInquirySearchBatch,
  registerInquiryPermissions,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import { staleInquiryIds } from '../src/modules/inquiry/search-rebuild.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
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
const clock = new TestClock('2026-11-16T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
registry.register(idempotencyExpireKind(clock, () => registry));
registerCompanyKinds(registry);
registry.register(inquirySearchRebuildKind());
const permissions = registerInquiryPermissions(
  registerCompanyPermissions(registerContactPermissions(platformPermissions())),
);
const keys = fingerprintKeys(randomBytes(32));
const ALL_PERMS = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'companies.view',
  'companies.manage',
  'inquiries.view',
  'inquiries.manage',
  'retention.manage',
  'retention_hold.view',
];
const ALL = new Grants(ALL_PERMS.map((permission) => ({ permission, scope: { type: 'tenant' as const } })));

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) =>
  ajv.compile({ ...spec.components.schemas[name], components: spec.components })(value);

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
const company = (tenant: T, name: string) => run(tenant, (c) => createCompany(c, { name }));
const lead = (tenant: T, contactId: string, locationId: string) =>
  run(tenant, (c) => createInquiry(c, { contactId, locationId }));

const search = (cookie: string, body: unknown) =>
  fetch(`${api.base}/v1/search`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const found = async (cookie: string, body: Record<string, unknown>): Promise<string[]> => {
  const res = await search(cookie, body);
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(validate('SearchResultPage', json)).toBe(true);
  return json.data.map((r: { id: string }) => r.id).sort();
};
const rowsOf = (tenant: T, entityType: string, recordId: string) =>
  t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await sql<{ n: number }>`select count(*)::int as n from platform.search_entry
        where entity_type = ${entityType} and record_id = ${recordId}`.execute(tx.db)
      ).rows[0]?.n,
  );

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

beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactSearchRoutes(server.app, server.pipeline, {
        clock,
        permissions,
        entities: [companySearchEntity, inquirySearchEntity],
      });
    },
  });
  A = await makeTenant(t.db, 'Search CI A', 'AE');
  B = await makeTenant(t.db, 'Search CI B', 'IN');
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

describe('Companies', () => {
  it('a Company is found by name; the result is contract-shaped with the Contact fields null', async () => {
    const co = await company(A, 'Quillmarsh Dental Supplies');
    const res = await search(admin, { entity_type: 'company', name: 'quillmarsh' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(validate('SearchResultPage', json)).toBe(true);
    expect(json).toEqual({
      data: [
        {
          id: co.id,
          name: 'Quillmarsh Dental Supplies',
          location_id: null,
          date_of_birth: null,
          phone_last4: null,
          entity_type: 'company',
        },
      ],
      next_cursor: null,
    });
    // only Companies come back: a Contact of the same name is not a Company result
    await person(A, 'Quillmarsh Person', loc1);
    expect(await found(admin, { entity_type: 'company', name: 'quillmarsh' })).toEqual([co.id]);
  });

  it('companies.view in one Location finds every Company (a Company is tenant-wide, as in the list)', async () => {
    const co = await company(A, 'Vantorel Labs');
    const scoped = await member(['companies.view'], loc2);
    expect(await found(scoped, { entity_type: 'company', name: 'vantorel' })).toEqual([co.id]);
  });

  it('a rename, an archive and a restore change the row in the same transaction', async () => {
    const co = await company(A, 'Brindlecove Imaging');
    await run(A, (c) => updateCompany(c, co.id, { name: 'Saffrequin Imaging' }));
    expect(await found(admin, { entity_type: 'company', name: 'brindlecove' })).toEqual([]);
    expect(await found(admin, { entity_type: 'company', name: 'saffrequin' })).toEqual([co.id]);
    await run(A, (c) => updateCompany(c, co.id, { archived: true }));
    expect(await found(admin, { entity_type: 'company', name: 'saffrequin' })).toEqual([]);
    expect(await rowsOf(A, 'company', co.id)).toBe(0);
    await run(A, (c) => updateCompany(c, co.id, { archived: false }));
    expect(await found(admin, { entity_type: 'company', name: 'saffrequin' })).toEqual([co.id]);
  });

  it("another tenant's Company never appears; each tenant finds its own", async () => {
    const a = await company(A, 'Ostrevane Partners');
    const b = await company(B, 'Ostrevane Partners');
    expect(await found(admin, { entity_type: 'company', name: 'ostrevane' })).toEqual([a.id]);
    expect(await found(adminB, { entity_type: 'company', name: 'ostrevane' })).toEqual([b.id]);
  });

  it('without companies.view the answer is 403', async () => {
    const cookie = await member(['contacts.view', 'inquiries.view']);
    const res = await search(cookie, { entity_type: 'company', name: 'ostrevane' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
  });
});

describe('Leads', () => {
  it('a Lead is found by its Contact name, with its Location, Contact, stage and outcome', async () => {
    const p = await person(A, 'Thessaly Urquhart', loc1);
    const i = await lead(A, p.id, loc1);
    const res = await search(admin, { entity_type: 'inquiry', name: 'thessaly' });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(validate('SearchResultPage', json)).toBe(true);
    expect(json.data).toEqual([
      {
        id: i.id,
        name: 'Thessaly Urquhart',
        location_id: loc1,
        date_of_birth: null,
        phone_last4: null,
        entity_type: 'inquiry',
        contact_id: p.id,
        stage_id: i.stageId,
        outcome: 'open',
      },
    ]);
  });

  it('a closed Lead is still found and shows its outcome', async () => {
    const p = await person(A, 'Corvinna Wadsley', loc1);
    const i = await lead(A, p.id, loc1);
    const won = await t.db.withTenant(A.tenantId, async (tx) =>
      tx.db.selectFrom('inquiry.stage').select('id').where('key', '=', 'won').executeTakeFirstOrThrow(),
    );
    await run(A, (c) => moveStage(c, i.id, { stageId: won.id }));
    const json = await (await search(admin, { entity_type: 'inquiry', name: 'corvinna' })).json();
    expect(json.data.map((r: { id: string; outcome: string }) => [r.id, r.outcome])).toEqual([[i.id, 'won']]);
  });

  it('a Lead outside the caller’s inquiries.view Locations is absent; a Location change moves it', async () => {
    const p = await person(A, 'Ellorin Paxwell', loc1);
    const i = await lead(A, p.id, loc2);
    const atLoc1 = await member(['inquiries.view', 'contacts.view'], loc1);
    expect(await found(atLoc1, { entity_type: 'inquiry', name: 'ellorin' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'ellorin' })).toEqual([i.id]);
    await run(A, (c) => updateInquiry(c, i.id, { locationId: loc1 }));
    expect(await found(atLoc1, { entity_type: 'inquiry', name: 'ellorin' })).toEqual([i.id]);
  });

  it('a caller who may not see the Lead’s Contact gets no result (the name match would tell them)', async () => {
    const p = await person(A, 'Marrowind Fesk', loc1);
    const i = await lead(A, p.id, loc2);
    const noContact = await member(['inquiries.view']);
    expect(await found(noContact, { entity_type: 'inquiry', name: 'marrowind' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'marrowind' })).toEqual([i.id]);
  });

  it('a merge moves the Lead to the survivor’s name in the same transaction', async () => {
    const loser = await person(A, 'Pellatrix Gorm', loc1);
    const survivor = await person(A, 'Quorabel Gorm', loc1);
    const i = await lead(A, loser.id, loc1);
    const p = await run(A, (c) =>
      proposeMerge(c as ContactCtx, { loserId: loser.id, survivorId: survivor.id }),
    );
    await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    expect(await found(admin, { entity_type: 'inquiry', name: 'pellatrix' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'quorabel' })).toEqual([i.id]);
  });

  it('an erasure removes the Lead’s row in the same transaction (it held the erased name)', async () => {
    const p = await person(A, 'Zennomar Liddick', loc1);
    const i = await lead(A, p.id, loc1);
    expect(await rowsOf(A, 'inquiry', i.id)).toBe(1);
    await run(A, (c) =>
      eraseContact(c as ContactCtx, p.id, { keys, grants: ALL, hooks: [inquiryErasureHook] }),
    );
    expect(await rowsOf(A, 'inquiry', i.id)).toBe(0);
    expect(await found(admin, { entity_type: 'inquiry', name: 'zennomar' })).toEqual([]);
  });

  it('a Contact rename and move reach its Lead rows in the same transaction, no rebuild (M8 gap 2)', async () => {
    const p = await person(A, 'Ravenmoor Ilsk', loc1);
    const i = await lead(A, p.id, loc2);
    // the other tenant has a Lead of a Contact with the same name: the rename must not touch it
    const pB = await person(B, 'Ravenmoor Ilsk', B.locationIds[0] as string);
    const iB = await lead(B, pB.id, B.locationIds[0] as string);
    const atLoc2 = await member(['inquiries.view', 'contacts.view'], loc2);
    clock.advance(60_000);
    await run(A, (c) =>
      updateContact(
        c as ContactCtx,
        p.id,
        { name: 'Sunmoor Ilsk', locationId: loc2 },
        { changeHooks: [inquiryContactChangeHook] },
      ),
    );
    // at once: no hourly check, no rebuild
    expect(await t.db.withTenant(A.tenantId, (tx) => staleInquiryIds(tx, 500))).not.toContain(i.id);
    expect(await found(admin, { entity_type: 'inquiry', name: 'ravenmoor' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'sunmoor' })).toEqual([i.id]);
    // the row carries the Contact's new Location, so the Location-scoped caller there finds it now
    expect(await found(atLoc2, { entity_type: 'inquiry', name: 'sunmoor' })).toEqual([i.id]);
    expect(await found(adminB, { entity_type: 'inquiry', name: 'ravenmoor' })).toEqual([iB.id]);
    expect(await found(adminB, { entity_type: 'inquiry', name: 'sunmoor' })).toEqual([]);
  });

  it('a Contact move alone (same name) puts its new Location on the Lead row at once (M8 gap 2)', async () => {
    const p = await person(A, 'Stayname Orrick', loc1);
    const i = await lead(A, p.id, loc1);
    const atLoc2 = await member(['inquiries.view', 'contacts.view'], loc2);
    clock.advance(60_000);
    await run(A, (c) =>
      updateContact(c as ContactCtx, p.id, { locationId: loc2 }, { changeHooks: [inquiryContactChangeHook] }),
    );
    const marker = await t.db.withTenant(A.tenantId, async (tx) =>
      (
        await sql<{ field_values: string[] }>`select field_values from platform.search_entry
          where entity_type = 'inquiry' and record_id = ${i.id}`.execute(tx.db)
      ).rows.flatMap((r) => r.field_values.filter((v) => v.startsWith('contact_location='))),
    );
    expect(marker).toEqual([`contact_location=${loc2}`]);
    expect(await t.db.withTenant(A.tenantId, (tx) => staleInquiryIds(tx, 500))).not.toContain(i.id);
    // the Lead stays at loc1, so the loc2 caller still lacks inquiries.view there; the admin finds it by the same name
    expect(await found(atLoc2, { entity_type: 'inquiry', name: 'stayname' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'stayname' })).toEqual([i.id]);
  });

  it('a Lead of a held Contact is absent from the ordinary search', async () => {
    const p = await person(A, 'Heldrin Oskarby', loc1);
    const i = await lead(A, p.id, loc1);
    expect(await found(admin, { entity_type: 'inquiry', name: 'heldrin' })).toEqual([i.id]);
    await run(A, (c) =>
      placeContactHold(c as ContactCtx, p.id, { reason: 'dispute', reviewOn: '2027-01-01' }),
    );
    expect(await found(admin, { entity_type: 'inquiry', name: 'heldrin' })).toEqual([]);
  });

  it('the cursor never carries a hidden Lead: a Contact the caller may not see (isolation H1)', async () => {
    const p = await person(A, 'Marrowind Fesk', loc1);
    const i = await lead(A, p.id, loc2);
    // inquiries.view and contacts.view at loc2 only: the Lead is in reach, its Contact (at loc1) is not
    const caller = await member(['inquiries.view', 'contacts.view'], loc2);
    const json = await (await search(caller, { entity_type: 'inquiry', name: 'marrowind', limit: 1 })).json();
    expect(json.data).toEqual([]);
    expect(json.next_cursor).toBeNull();
    expect(JSON.stringify(json)).not.toContain(i.id);
    expect(Buffer.from(json.next_cursor ?? '', 'base64url').toString()).not.toContain(i.id);
  });

  it('the cursor never carries a hidden Lead: a held Contact (isolation H1)', async () => {
    const p = await person(A, 'Heldrin Oskarby', loc2);
    const i = await lead(A, p.id, loc2);
    await run(A, (c) =>
      placeContactHold(c as ContactCtx, p.id, { reason: 'dispute', reviewOn: '2027-01-01' }),
    );
    const caller = await member(['inquiries.view', 'contacts.view'], loc2);
    const json = await (await search(caller, { entity_type: 'inquiry', name: 'heldrin', limit: 1 })).json();
    expect(json.data).toEqual([]);
    expect(json.next_cursor).toBeNull();
    expect(JSON.stringify(json)).not.toContain(i.id);
  });

  it('paging with hidden Leads in between: every visible Lead once, cursors only from shown results (H1)', async () => {
    const pa = await person(A, 'Kestrelvane Aldous', loc2);
    const ph = await person(A, 'Kestrelvane Bexley', loc1); // hidden from the caller (contacts.view at loc2 only)
    const pc = await person(A, 'Kestrelvane Corwin', loc2);
    const la = await lead(A, pa.id, loc2);
    const lh = await lead(A, ph.id, loc2);
    const lc = await lead(A, pc.id, loc2);
    const caller = await member(['inquiries.view', 'contacts.view'], loc2);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 6; n++) {
      const json: { data: { id: string }[]; next_cursor: string | null } = await (
        await search(caller, {
          entity_type: 'inquiry',
          name: 'kestrelvane',
          limit: 1,
          ...(cursor ? { cursor } : {}),
        })
      ).json();
      seen.push(...json.data.map((r) => r.id));
      if (json.next_cursor) {
        expect(Buffer.from(json.next_cursor, 'base64url').toString()).not.toContain(lh.id);
        // a cursor means a visible result really follows it
        expect(json.data.length).toBe(1);
      }
      cursor = json.next_cursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect([...seen].sort()).toEqual([la.id, lc.id].sort());
  });

  it('the query itself drops a Lead whose Contact is outside the caller’s contacts.view reach (H1a)', async () => {
    const p = await person(A, 'Quillfern Daxon', loc1);
    const i = await lead(A, p.id, loc2);
    const { findCandidates } = await import('../src/platform/search/index.ts');
    const grants = new Grants([
      { permission: 'inquiries.view', scope: { type: 'location' as const, locationId: loc2 } },
      { permission: 'contacts.view', scope: { type: 'location' as const, locationId: loc2 } },
    ]);
    const ids = (entity: typeof inquirySearchEntity) =>
      t.db.withTenant(A.tenantId, async (tx) =>
        (
          await findCandidates(tx, entity.viewer(grants), {
            entityType: 'inquiry',
            name: 'quillfern',
            alsoContactIn: entity.alsoContactIn?.(grants) as never,
          })
        ).map((c) => c.recordId),
      );
    expect(await ids(inquirySearchEntity)).toEqual([]);
    // without the Contact's reach in the query the row is a candidate (the Lead's own Location is in reach)
    expect(
      await t.db.withTenant(A.tenantId, async (tx) =>
        (
          await findCandidates(tx, inquirySearchEntity.viewer(grants), {
            entityType: 'inquiry',
            name: 'quillfern',
          })
        ).map((c) => c.recordId),
      ),
    ).toEqual([i.id]);
  });

  it("another tenant's Lead never appears; each tenant finds its own", async () => {
    const pa = await person(A, 'Yarrowell Brisk', loc1);
    const pb = await person(B, 'Yarrowell Brisk', B.locationIds[0] as string);
    const ia = await lead(A, pa.id, loc1);
    const ib = await lead(B, pb.id, B.locationIds[0] as string);
    expect(await found(admin, { entity_type: 'inquiry', name: 'yarrowell' })).toEqual([ia.id]);
    expect(await found(adminB, { entity_type: 'inquiry', name: 'yarrowell' })).toEqual([ib.id]);
  });

  it('without inquiries.view the answer is 403', async () => {
    const cookie = await member(['contacts.view', 'companies.view']);
    const res = await search(cookie, { entity_type: 'inquiry', name: 'yarrowell' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
  });
});

describe('the request', () => {
  it('a Contact-only term with another entity type is 400 unsupported on that field; other types stay 400', async () => {
    for (const [field, value] of [
      ['phone', '501234567'],
      ['external_ref', 'PIN-1'],
      ['text', 'word'],
    ] as const) {
      const res = await search(admin, { entity_type: 'company', name: 'ostrevane', [field]: value });
      expect(res.status).toBe(400);
      expect((await res.json()).errors).toEqual([{ field, code: 'unsupported' }]);
    }
    const deal = await search(admin, { entity_type: 'deal', name: 'ostrevane' });
    expect(deal.status).toBe(400);
    expect((await deal.json()).errors).toEqual([{ field: 'entity_type', code: 'unsupported' }]);
  });

  it('a name is still required (2+ characters), as for Contacts', async () => {
    const none = await search(admin, { entity_type: 'inquiry' });
    expect(none.status).toBe(400);
    expect((await none.json()).errors).toEqual([{ field: 'request', code: 'no_term' }]);
    const short = await search(admin, { entity_type: 'company', name: 'o' });
    expect((await short.json()).errors).toEqual([{ field: 'name', code: 'too_short' }]);
  });

  it('Company pages continue with the cursor, without duplicates', async () => {
    const made: string[] = [];
    for (const n of ['One', 'Two', 'Three']) made.push((await company(A, `Pagelorn ${n}`)).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const json: { data: { id: string }[]; next_cursor: string | null } = await (
        await search(admin, {
          entity_type: 'company',
          name: 'pagelorn',
          limit: 2,
          ...(cursor ? { cursor } : {}),
        })
      ).json();
      seen.push(...json.data.map((r: { id: string }) => r.id));
      cursor = json.next_cursor;
      pages++;
    } while (cursor && pages < 5);
    expect(seen.sort()).toEqual(made.sort());
  });

  it('the Contact search is unchanged: the same five fields, no entity_type', async () => {
    const p = await person(A, 'Unchangia Drevitt', loc1);
    const json = await (await search(admin, { entity_type: 'contact', name: 'unchangia' })).json();
    expect(json.data).toEqual([
      { id: p.id, name: 'Unchangia Drevitt', location_id: loc1, date_of_birth: null, phone_last4: null },
    ]);
  });
});

describe('pageOfShown: the batch cap and the telemetry (isolation audit follow-up)', () => {
  const cand = (n: number) =>
    Array.from({ length: 50 }, () => ({ recordId: uuidv7(), entityType: 'inquiry', score: n }));
  const fakeTelemetry = () => {
    const calls: string[] = [];
    return {
      calls,
      clock,
      done: (kind: string, _ms: number, count: number) => calls.push(`done:${kind}:${count}`),
      failed: (kind: string) => calls.push(`failed:${kind}`),
      capped: (kind: string) => calls.push(`capped:${kind}`),
    };
  };

  it('at the cap: a null cursor, no hidden id anywhere in the answer, and the cap is counted', async () => {
    const hidden = new Set<string>();
    let batches = 0;
    const tel = fakeTelemetry();
    const out = await pageOfShown({
      limit: 1,
      after: undefined,
      maxBatches: 3,
      observe: { telemetry: tel as never, kind: 'name' },
      fetch: async () => {
        batches++;
        const c = cand(batches);
        for (const x of c) hidden.add(x.recordId);
        return c; // always a full batch: the candidates never run out
      },
      show: async () => [], // every candidate is hidden from this caller
    });
    expect(batches).toBe(3);
    expect(out).toEqual({ shown: [], next: null, capped: true });
    expect(JSON.stringify(out)).not.toMatch(new RegExp([...hidden].join('|')));
    expect(tel.calls).toEqual(['done:name:0', 'capped:name']);
  });

  it('at the cap with one result shown: that result, still a null cursor', async () => {
    let batches = 0;
    const out = await pageOfShown({
      limit: 2,
      after: undefined,
      maxBatches: 2,
      fetch: async () => cand(++batches),
      show: async (c) => (batches === 1 && c[0] ? [{ id: c[0].recordId }] : []),
    });
    expect(out.shown).toHaveLength(1);
    expect(out.next).toBeNull();
    expect(out.capped).toBe(true);
  });

  it('stops when the time budget is spent: a null cursor, counted as capped (milestone review M1)', async () => {
    let now = 0;
    const tel = { ...fakeTelemetry(), clock: { now: () => new Date(now) } };
    let batches = 0;
    const out = await pageOfShown({
      limit: 1,
      after: undefined,
      budgetMs: 1000,
      observe: { telemetry: tel as never, kind: 'name' },
      fetch: async () => {
        now += 600; // every batch takes 600 ms
        return cand(++batches);
      },
      show: async () => [],
    });
    expect(batches).toBe(2); // the second batch ends past 1000 ms, so no third is started
    expect(out).toEqual({ shown: [], next: null, capped: true });
    expect(tel.calls).toEqual(['done:name:0', 'capped:name']);
  });

  it('records the telemetry once for the whole page, with the number shown (not per batch)', async () => {
    const tel = fakeTelemetry();
    let batches = 0;
    const out = await pageOfShown({
      limit: 2,
      after: undefined,
      observe: { telemetry: tel as never, kind: 'name' },
      fetch: async () => (++batches < 3 ? cand(batches) : cand(batches).slice(0, 5)),
      show: async (c) => c.slice(0, 1).map((x) => ({ id: x.recordId })),
    });
    expect(batches).toBe(3);
    expect(out.shown).toHaveLength(2);
    expect(out.capped).toBe(false);
    expect(tel.calls).toEqual(['done:name:2']);
  });
});

describe('rebuild', () => {
  it('stale Company and Lead rows are rewritten; a second run finds nothing to do', async () => {
    const co = await company(A, 'Rebuildor Works');
    const p = await person(A, 'Rebuildia Stone', loc1);
    const i = await lead(A, p.id, loc1);
    const archived = await company(A, 'Rebuildor Archived');
    await run(A, (c) => updateCompany(c, archived.id, { archived: true }));
    // an older index version on both rows, and a row an archived Company should not have
    await t.db.withTenant(A.tenantId, async (tx) => {
      await sql`update platform.search_entry set index_version = '' where record_id in (${co.id}, ${i.id})`.execute(
        tx.db,
      );
      await sql`insert into platform.search_entry (entity_type, record_id, tier, name_keys, name_text, index_version,
          trigram_text, tsv, external_refs, field_values, location_ids, updated_at)
        values ('company', ${archived.id}, 'normal', array['rebuildor'], 'rebuildor', '', '', to_tsvector('simple', ''),
          '{}', '{}', '{}', ${clock.now()})`.execute(tx.db);
    });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureCompanySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(true);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(true);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => rebuildCompanySearchBatch(tx, clock, 500)),
    ).toBeGreaterThanOrEqual(2);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500)),
    ).toBeGreaterThanOrEqual(1);
    expect(await rowsOf(A, 'company', archived.id)).toBe(0);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildCompanySearchBatch(tx, clock, 500))).toBe(0);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500))).toBe(0);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureCompanySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(false);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(false);
    expect(await found(admin, { entity_type: 'company', name: 'rebuildor' })).toEqual([co.id]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'rebuildia' })).toEqual([i.id]);
  });

  it('restore + rebuild: every Company and Lead row deleted comes back the same, with no event (M8-12 low)', async () => {
    const co = await company(A, 'Restoria Holdings');
    const p = await person(A, 'Restoria Pemberly', loc1);
    const i = await lead(A, p.id, loc1);
    const snapshot = () =>
      t.db.withTenant(
        A.tenantId,
        async (tx) =>
          (
            await sql<{
              entity_type: string;
              record_id: string;
              tier: string;
              name_keys: string[];
              name_text: string;
              trigram_text: string;
              field_values: string[];
              location_ids: string[];
              index_version: string;
            }>`select entity_type, record_id, tier, name_keys, name_text, trigram_text, field_values,
                    location_ids, index_version
               from platform.search_entry where entity_type in ('company', 'inquiry')
              order by entity_type, record_id, tier`.execute(tx.db)
          ).rows,
      );
    const before = await snapshot();
    expect(before.length).toBeGreaterThanOrEqual(2);

    // A restore from backup brings the owning tables back and leaves the derived search rows missing: the rows are
    // DELETED here, not made stale, which is the case the earlier tests never covered.
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`delete from platform.search_entry where entity_type in ('company', 'inquiry')`.execute(tx.db),
    );
    expect(await found(admin, { entity_type: 'company', name: 'restoria' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'restoria' })).toEqual([]);

    // the hourly check notices on its own, and the rebuild writes the rows again from the records themselves
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureCompanySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(true);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(true);
    await t.db.withTenant(A.tenantId, (tx) => rebuildCompanySearchBatch(tx, clock, 500));
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500));

    // byte for byte what the live indexer had written, and both records findable again
    expect(await snapshot()).toEqual(before);
    expect(await found(admin, { entity_type: 'company', name: 'restoria' })).toEqual([co.id]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'restoria' })).toEqual([i.id]);
    // a rebuild reads state and emits nothing (PADR-052): no business event came out of it
    const events = await t.db.withTenant(A.tenantId, async (tx) =>
      Number(
        (
          await sql<{ n: string }>`select count(*)::text as n from platform.business_event
            where type like 'search%' or type like '%rebuild%'`.execute(tx.db)
        ).rows[0]?.n ?? '0',
      ),
    );
    expect(events).toBe(0);
    // and nothing is left to do
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildCompanySearchBatch(tx, clock, 500))).toBe(0);
    expect(await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500))).toBe(0);
  });

  it('a Contact rename makes its Lead rows stale; the rebuild finds the Lead by the new name', async () => {
    const p = await person(A, 'Oldenmere Vasq', loc1);
    const i = await lead(A, p.id, loc1);
    clock.advance(60_000);
    await run(A, (c) => updateContact(c as ContactCtx, p.id, { name: 'Newenmere Vasq' }));
    // the Contact module cannot reach the Lead's row in its transaction: the hourly check sees it as stale
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(true);
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500));
    expect(await found(admin, { entity_type: 'inquiry', name: 'oldenmere' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'newenmere' })).toEqual([i.id]);
    expect(
      await t.db.withTenant(A.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7())),
    ).toBe(false);
  });
  const markerOf = async (leadId: string) =>
    t.db.withTenant(A.tenantId, async (tx) =>
      (
        await sql<{ field_values: string[] }>`select field_values from platform.search_entry
          where entity_type = 'inquiry' and record_id = ${leadId}`.execute(tx.db)
      ).rows
        // the Contact Location marker only (the row also carries `held_by`, M8 gap 3)
        .flatMap((r) => r.field_values.filter((v) => v.startsWith('contact_location='))),
    );
  const staleNow = () => t.db.withTenant(A.tenantId, (tx) => staleInquiryIds(tx, 500));

  it('a Lead row written before the Contact Location was stored (no marker) is stale and is rewritten (N1)', async () => {
    const p = await person(A, 'Markerless Quenby', loc1);
    const i = await lead(A, p.id, loc1);
    expect(await markerOf(i.id)).toEqual([`contact_location=${loc1}`]);
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.search_entry set field_values = '{}' where record_id = ${i.id}`.execute(tx.db),
    );
    expect(await staleNow()).toContain(i.id);
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500));
    expect(await markerOf(i.id)).toEqual([`contact_location=${loc1}`]);
    expect(await staleNow()).not.toContain(i.id);
  });

  it('a Contact that moves Location: after the rebuild the Lead follows the Contact’s new reach (N1)', async () => {
    const p = await person(A, 'Relocata Thorne', loc1);
    const i = await lead(A, p.id, loc2);
    const atLoc1 = await member(['inquiries.view', 'contacts.view'], loc1);
    const atLoc2 = await member(['inquiries.view', 'contacts.view'], loc2);
    expect(await found(atLoc2, { entity_type: 'inquiry', name: 'relocata' })).toEqual([]); // Contact is at loc1
    clock.advance(60_000);
    await run(A, (c) => updateContact(c as ContactCtx, p.id, { locationId: loc2 }));
    await t.db.withTenant(A.tenantId, (tx) => rebuildInquirySearchBatch(tx, clock, 500));
    expect(await markerOf(i.id)).toEqual([`contact_location=${loc2}`]);
    expect(await found(atLoc2, { entity_type: 'inquiry', name: 'relocata' })).toEqual([i.id]);
    expect(await found(atLoc1, { entity_type: 'inquiry', name: 'relocata' })).toEqual([]);
  });

  it('a Contact with no Location: the Lead is found by a tenant-wide caller, not by a Location-scoped one (N1)', async () => {
    const p = await run(A, (c) => createContact(c as ContactCtx, { name: 'Nowhere Quillon' }));
    const i = await lead(A, p.id, loc1);
    expect(await markerOf(i.id)).toEqual(['contact_location=none']);
    const scoped = await member(['inquiries.view', 'contacts.view'], loc1);
    expect(await found(scoped, { entity_type: 'inquiry', name: 'nowhere' })).toEqual([]);
    expect(await found(admin, { entity_type: 'inquiry', name: 'nowhere' })).toEqual([i.id]);
    // and a row that lost its marker is stale for this Contact too
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.search_entry set field_values = '{}' where record_id = ${i.id}`.execute(tx.db),
    );
    expect(await staleNow()).toContain(i.id);
  });
});
