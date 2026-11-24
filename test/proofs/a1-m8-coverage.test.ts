// Proof A1, M8 coverage (M8-02..M8-06; claude/14 section 2a; PADR-003, 019, 053): the new search paths of M8 never cross
// tenants. M8 added no table; it added two columns to platform.search_entry (name_text, index_version), a trigger, two
// pg_trgm wrappers, the work kind contact.search_rebuild, markSearchStale, and the search inputs text, external_ref_scope,
// phone formats and the named-field filter to POST /v1/search. Each is shown here with two tenants whose data is the
// SAME (names, phones, references, field values), so a leak would show as a changed answer, and with a control that the
// test can see the data it claims not to see. Synthetic data only.
//
//  1. POST /v1/search: name, text, phone (full and suffix), external_ref (+ scope), field_id/field_value. Tenant B's
//     identical data never appears in A's results, never changes A's pages or ranks (compared with and without B), and a
//     B id used as a cursor or field id answers like an unknown one.
//  2. platform.search_entry: row level security on name_text and index_version; the name_text trigger works per tenant.
//  3. contact.search_rebuild: running it for A never reads or writes B's rows; the work item carries no personal data.
//  4. markSearchStale in A leaves B's rows untouched.
//  5. platform.word_similarity / word_similar: callable by crm_app, read no table.
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMPANY_SEARCH_REBUILD_KIND,
  companySearchEntity,
  companySearchRebuildKind,
  createCompany,
  ensureCompanySearchCurrent,
  registerCompanyPermissions,
} from '../../src/modules/company/index.ts';
import {
  CONTACT_SEARCH_REBUILD_KIND,
  type ContactCtx,
  contactSearchRebuildKind,
  ensureContactSearchCurrent,
  placeContactHold,
  rebuildContactSearch,
  registerContactHeldSearchRoutes,
  registerContactPermissions,
  registerContactRoutes,
  registerContactSearchRoutes,
  registerContactSuggestRoutes,
} from '../../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySearchCurrent,
  INQUIRY_SEARCH_REBUILD_KIND,
  type InquiryCtx,
  inquirySearchEntity,
  inquirySearchRebuildKind,
  registerInquiryPermissions,
} from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import {
  type Actor,
  catalogueFor,
  catalogueId,
  createFieldDefinition,
} from '../../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../../src/platform/http/idempotency.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { Grants, platformPermissions } from '../../src/platform/policy/index.ts';
import {
  findCandidates,
  INDEX_VERSION,
  markSearchStale,
  type Query,
  viewerFor,
  writeSearchRow,
} from '../../src/platform/search/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { type ApiHarness, capture, makeSession, stable, startApi, withSession } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tenant: Tenant;
  cookie: string;
  fieldId: string;
  /** p1..p5: five Contacts that share the phone suffix 1234567 and the free-text word */
  p: string[];
  /** every Contact id of the tenant, for "only its own" checks */
  all: Set<string>;
}

let t: TestDb;
let api: ApiHarness;
let A: World;
let B: World;
/** B's Contact whose search row is hand-written to match every one of A's predicates (and whose id sorts first) */
const CRAFTED_ID = '01000000-0000-7000-8000-0000000000b1';
const UNKNOWN_LOW_ID = '01000000-0000-7000-8000-0000000000c1';

const clock = new TestClock('2026-11-16T08:00:00Z');
const registry = new WorkRegistry();
registry.register(idempotencyExpireKind(clock, () => registry));
registry.register(feedSequencerKind(clock, () => registry));
registry.register(contactSearchRebuildKind({ batchSize: 3 }));
registry.register(companySearchRebuildKind({ batchSize: 3 }));
registry.register(inquirySearchRebuildKind({ batchSize: 3 }));
const permissions = registerInquiryPermissions(
  registerCompanyPermissions(registerContactPermissions(platformPermissions())),
);
const PERMS = ['locations.view', 'contacts.view', 'contacts.manage'];
const actor: Actor = { actorType: 'system', actorId: null, correlationId: uuidv7() };

// the same synthetic data in both tenants (both 'AE': a phone typed locally is read with the Locations' country)
const PEOPLE = [
  { name: 'Isolwyn Marchetti', phone: '050 123 4567', note: 'quietrooms zephyrine', ref: ['C1', '770041'] },
  { name: 'Isolwyn Marchetta', phone: '052 123 4567', note: 'quietrooms zephyrine', ref: ['C2', '770041'] },
  { name: 'Isolwyn Marcheti', phone: '054 123 4567', note: 'quietrooms harbourlight', ref: null },
  { name: 'Pagewyn Fourth', phone: '055 123 4567', note: 'quietrooms harbourlight', ref: null },
  { name: 'Pagewyn Fifth', phone: '056 123 4567', note: 'quietrooms harbourlight', ref: null },
] as const;
const SYNTHETIC_WORDS = [
  'isolwyn',
  'marchet',
  'pagewyn',
  'quietrooms',
  'zephyrine',
  'harbourlight',
  '770041',
  '1234567',
];

const queries = (fieldId: string): Record<string, Record<string, unknown>> => ({
  name_full: { name: 'isolwyn marchetti' },
  name_prefix: { name: 'isolw' },
  name_typo: { name: 'marchetty' },
  text: { text: 'quietrooms' },
  text_two_words: { text: 'quietrooms zephyrine' },
  phone_full: { phone: '050 123 4567' },
  phone_international: { phone: '+971 50 123 4567' },
  phone_suffix: { phone: '1234567' },
  ref_plain: { external_ref: '770041' },
  ref_clinic_one: { external_ref: '770041', external_ref_scope: 'C1' },
  ref_clinic_two: { external_ref: '770041', external_ref_scope: 'C2' },
  field: { field_id: fieldId, field_value: 'quietrooms zephyrine' },
});

const url = (path: string) => `${api.base}${path}`;
const search = (cookie: string, body: unknown) =>
  fetch(url('/v1/search'), {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
const idsOf = (page: { data: { id: string }[] }) => page.data.map((r) => r.id);

/** Every page of a query at 2 per page: the bodies as sent (data and cursor), so page size and order are compared. */
async function walk(cookie: string, body: Record<string, unknown>) {
  const pages: unknown[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 12; i++) {
    const res = await search(cookie, {
      entity_type: 'contact',
      ...body,
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    pages.push(json);
    cursor = json.next_cursor;
    if (!cursor) return pages as { data: { id: string }[]; next_cursor: string | null }[];
  }
  throw new Error('a query did not end');
}
const walkAll = async (w: World) => {
  const out: Record<string, Awaited<ReturnType<typeof walk>>> = {};
  for (const [label, body] of Object.entries(queries(w.fieldId))) out[label] = await walk(w.cookie, body);
  return out;
};
const flat = (pages: { data: { id: string }[] }[]) => pages.flatMap((p) => idsOf(p));

/** The candidates (ids and ranks) the search layer returns for the tenant's own admin, per query. */
async function candidateRanks(w: World) {
  const grants = new Grants([{ permission: 'contacts.view', scope: { type: 'tenant' as const } }]);
  const out: Record<string, { recordId: string; score: number }[]> = {};
  await t.db.withTenant(w.tenant.tenantId, async (tx) => {
    const viewer = viewerFor(grants, 'contacts.view', await catalogueFor(tx, permissions, 'contact'));
    for (const [label, b] of Object.entries(queries(w.fieldId))) {
      const q: Query = { entityType: 'contact', limit: 50 };
      if (typeof b.name === 'string') q.name = b.name;
      if (typeof b.text === 'string') q.text = b.text;
      if (typeof b.phone === 'string') {
        q.phoneSuffix = b.phone.replace(/\D/g, '');
        q.rawPhone = b.phone;
        q.phoneCountries = ['AE'];
      }
      if (typeof b.external_ref === 'string')
        q.externalRef = b.external_ref_scope ? `${b.external_ref_scope}:${b.external_ref}` : b.external_ref;
      if (typeof b.field_id === 'string')
        q.namedFieldFilter = {
          fieldId: catalogueId({ entityType: 'contact', id: b.field_id }),
          value: b.field_value as string,
        };
      out[label] = (await findCandidates(tx, viewer, q)).map((c) => ({
        recordId: c.recordId,
        score: c.score,
      }));
    }
  });
  return out;
}

async function seedWorld(name: string, key: string): Promise<World> {
  const tenant = await makeTenant(t.db, name, 'AE');
  const locationId = tenant.locationIds[0] as string;
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    clock.now(),
    PERMS,
  );
  const fieldId = await t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await createFieldDefinition(tx, clock, permissions, actor, {
          entityType: 'contact',
          key,
          label: 'Front desk note',
          type: 'text',
          permission: null,
        })
      ).id,
  );
  const p: string[] = [];
  for (const person of PEOPLE) {
    const res = await fetch(url('/v1/contacts'), {
      method: 'POST',
      ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({
        name: person.name,
        location_id: locationId,
        contact_points: [{ kind: 'phone', value: person.phone, primary: true }],
        custom_fields: { [key]: person.note },
      }),
    });
    expect(res.status).toBe(201);
    p.push((await res.json()).id as string);
  }
  // External References through the real table (a Unite connection and the PIN with its clinic), then the index
  await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const one = async <T>(q: ReturnType<typeof sql<T>>) => (await q.execute(db)).rows[0] as T;
    const service = (
      await one<{ id: string }>(
        sql`insert into platform.booking_service (name, duration_minutes) values ('Unmapped visit type', 30) returning id`,
      )
    ).id;
    const connection = (
      await one<{ id: string }>(
        sql`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
            values (${`${name} Unite`}, 'sec_unite_connection_00000000000000000000000000000000', ${service}) returning id`,
      )
    ).id;
    for (const [i, person] of PEOPLE.entries()) {
      if (!person.ref) continue;
      await sql`insert into contact.external_ref (contact_id, connection_id, kind, scope, value)
                values (${p[i]}, ${connection}, 'unite_pin', ${person.ref[0]}, ${person.ref[1]})`.execute(db);
    }
  });
  await t.db.withTenant(tenant.tenantId, (tx) => rebuildContactSearch(tx, clock));
  const all = new Set(p);
  return { tenant, cookie, fieldId, p, all };
}

type Snapshot = Awaited<ReturnType<typeof walkAll>>;
let baselineHttp: Snapshot;
let baselineRanks: Awaited<ReturnType<typeof candidateRanks>>;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerContactSearchRoutes(server.app, server.pipeline, {
        clock,
        permissions,
        entities: [companySearchEntity, inquirySearchEntity],
      });
      registerContactHeldSearchRoutes(server.app, server.pipeline, { clock });
      registerContactSuggestRoutes(server.app, server.pipeline, { clock });
    },
  });
  A = await seedWorld('M8 Coverage A', 'front_note');
  // the "without B" answers: taken before any tenant B record exists
  baselineHttp = await walkAll(A);
  baselineRanks = await candidateRanks(A);

  B = await seedWorld('M8 Coverage B', 'front_note');
  // B's Contact with a low id, whose search row is written by hand to match EVERY predicate of tenant A's queries:
  // A's name, A's phone, A's references (plain and with each clinic), A's free text and A's own field id with A's value.
  await t.db.withTenant(B.tenant.tenantId, async ({ db }) => {
    await sql`insert into contact.contact (id, name, location_id, custom_values, created_at, updated_at)
              values (${CRAFTED_ID}, 'Isolwyn Marchetti', ${B.tenant.locationIds[0]}, '{}', now(), now())`.execute(
      db,
    );
  });
  await t.db.withTenant(B.tenant.tenantId, async (tx) => {
    await writeSearchRow(tx, clock, {
      entityType: 'contact',
      recordId: CRAFTED_ID,
      tier: 'normal',
      nameKeys: ['Isolwyn Marchetti'],
      text: 'quietrooms zephyrine',
      phone: '+971501234567',
      externalRefs: ['770041', 'C1:770041', 'C2:770041'],
      fieldValues: { [catalogueId({ entityType: 'contact', id: A.fieldId })]: 'quietrooms zephyrine' },
      locationIds: [B.tenant.locationIds[0] as string],
    });
  });
  B.all.add(CRAFTED_ID);
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const ranksOf = async (w: World) => candidateRanks(w);
const rootRows = async (tenantId: string) =>
  (
    await (
      await t.raw('postgres')
    ).query(
      `select * from platform.search_entry where tenant_id = $1 order by entity_type, record_id, tier`,
      [tenantId],
    )
  ).rows;

describe('A1 M8: POST /v1/search never crosses tenants', () => {
  it('control: tenant A finds exactly its own data with each input (so "sees nothing" cannot pass)', () => {
    const [p1, p2, p3, p4, p5] = A.p as [string, string, string, string, string];
    const sorted = (ids: string[]) => [...ids].sort();
    const found = (label: string) => sorted(flat(baselineHttp[label] ?? []));
    expect(flat(baselineHttp.name_full ?? [])[0]).toBe(p1); // the full name ranks the exact person first
    expect(found('name_prefix')).toEqual(sorted([p1, p2, p3]));
    expect(found('text')).toEqual(sorted([p1, p2, p3, p4, p5]));
    expect(found('text_two_words')).toEqual(sorted([p1, p2]));
    expect(found('phone_full')).toEqual([p1]);
    expect(found('phone_international')).toEqual([p1]);
    expect(found('phone_suffix')).toEqual(sorted([p1, p2, p3, p4, p5]));
    expect(found('ref_plain')).toEqual(sorted([p1, p2]));
    expect(found('ref_clinic_one')).toEqual([p1]);
    expect(found('ref_clinic_two')).toEqual([p2]);
    expect(found('field')).toEqual(sorted([p1, p2]));
    // paging: 5 hits at 2 per page are pages of 2, 2 and 1, the last without a cursor
    expect((baselineHttp.phone_suffix ?? []).map((pg) => pg.data.length)).toEqual([2, 2, 1]);
    expect((baselineHttp.phone_suffix ?? []).map((pg) => pg.next_cursor === null)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('control: tenant B, whose data is identical, finds its own records with every input and none of A', async () => {
    const b = await walkAll(B);
    for (const [label, pages] of Object.entries(b)) {
      const ids = flat(pages);
      expect(ids.length, `${label}: B finds its own records`).toBeGreaterThan(0);
      for (const id of ids) {
        expect(B.all.has(id), `${label}: ${id} is B's`).toBe(true);
        expect(A.all.has(id), `${label}: ${id} is not A's`).toBe(false);
      }
    }
    // B's own copies of the same people, by the same inputs
    expect(flat(b.ref_clinic_one ?? [])).toContain(B.p[0]);
    expect(flat(b.ref_clinic_two ?? [])).toContain(B.p[1]);
    expect(flat(b.phone_suffix ?? [])).toEqual(expect.arrayContaining(B.p));
    expect(flat(b.field ?? []).sort()).toEqual([B.p[0], B.p[1]].sort()); // B's own field id and value
  });

  it("the test can fail: without row level security B's rows match every predicate of A's queries", async () => {
    const root = await t.raw('postgres');
    const aKey = catalogueId({ entityType: 'contact', id: A.fieldId });
    const probes: [string, string, unknown[]][] = [
      ['name', `name_text like '%marchetti%'`, []],
      ['text', `(' ' || trigram_text) like '% quietrooms%'`, []],
      ['phone suffix', `phone_reversed like '7654321%'`, []],
      ['phone full', `phone_digits = '971501234567'`, []],
      ['reference, plain', `external_refs @> array['770041']::text[]`, []],
      ['reference, clinic C1', `external_refs @> array['C1:770041']::text[]`, []],
      ['reference, clinic C2', `external_refs @> array['C2:770041']::text[]`, []],
      ['A field id and value', `field_values @> array[$2]::text[]`, [`${aKey}=quietrooms zephyrine`]],
    ];
    for (const [label, predicate, extra] of probes) {
      const r = await root.query(
        `select count(*)::int as n from platform.search_entry where tenant_id = $1 and (${predicate})`,
        [B.tenant.tenantId, ...extra],
      );
      expect(r.rows[0].n, `${label}: B holds a matching row`).toBeGreaterThan(0);
    }
    // ... and through the application, tenant A is shown none of it: the hand-written row is not in A's answers
    for (const pages of Object.values(await walkAll(A))) expect(flat(pages)).not.toContain(CRAFTED_ID);
  });

  it("A's pages (data, order, page size, cursors) are the same with B's identical data present as without it", async () => {
    const after = await walkAll(A);
    expect(after).toEqual(baselineHttp);
    for (const [label, pages] of Object.entries(after))
      for (const id of flat(pages)) expect(A.all.has(id), `${label}: ${id}`).toBe(true);
  });

  it("A's ranks are the same with B's identical data present as without it, and are real (not all equal)", async () => {
    const after = await ranksOf(A);
    expect(after).toEqual(baselineRanks);
    // the typo and the full-name queries produce different ranks inside A, so the equality above compares something
    for (const label of ['name_full', 'name_typo']) {
      const scores = new Set((after[label] ?? []).map((c) => c.score));
      expect(after[label]?.length, label).toBeGreaterThan(1);
      expect(scores.size, `${label}: ranks differ`).toBeGreaterThan(1);
    }
    // B's own ranks, for the control: the exact-name top rank is the same number in both tenants
    const b = await ranksOf(B);
    expect(b.name_full?.[0]?.score).toBe(after.name_full?.[0]?.score);
  });

  it("a B Contact id as the cursor answers like an unknown id, byte for byte, and brings none of B's rows", async () => {
    const cursorOf = (rank: number, id: string) => Buffer.from(`${rank}:${id}`).toString('base64url');
    const ask = (cookie: string, body: Record<string, unknown>, rank: number, id: string) =>
      capture(url('/v1/search'), {
        method: 'POST',
        ...withSession(cookie, { 'content-type': 'application/json' }),
        body: JSON.stringify({ entity_type: 'contact', ...body, cursor: cursorOf(rank, id) }),
      }).then(stable);
    const aIds = [...A.all].sort();
    // keyset paging is positional: the expected answer is A's own full list after that position
    for (const [label, body] of [
      ['phone_suffix', { phone: '1234567' }],
      ['text', { text: 'quietrooms' }],
      ['ref_plain', { external_ref: '770041' }],
      ['field', { field_id: A.fieldId, field_value: 'quietrooms zephyrine' }],
    ] as const) {
      const full = flat(baselineHttp[label] ?? []).sort();
      // the crafted B Contact (a B id that sorts before all of A's) and the first of B's own Contacts (sorts after)
      for (const bId of [CRAFTED_ID, B.p[0] as string]) {
        const unknownId = bId === CRAFTED_ID ? UNKNOWN_LOW_ID : uuidv7();
        const withB = await ask(A.cookie, body, 0, bId);
        const withUnknown = await ask(A.cookie, body, 0, unknownId);
        expect(withB.status, label).toBe(200);
        expect(withB, `${label}: B id and unknown id answer alike`).toEqual(withUnknown);
        const got = idsOf(JSON.parse(withB.body)).sort();
        expect(got, `${label}: only A's own rows, after the cursor position`).toEqual(
          full.filter((id) => id > bId),
        );
        for (const id of got) expect(aIds).toContain(id);
      }
    }
    // the low cursor is not trivial: it returns A's whole list, none of it B's
    const low = await ask(A.cookie, { phone: '1234567' }, 0, CRAFTED_ID);
    expect(idsOf(JSON.parse(low.body)).sort()).toEqual(aIds);
    // a ranked (name) query: the cursor carries a rank and an id, and a B id is still no different from an unknown one
    const named = { name: 'isolwyn marchetti' };
    expect(await ask(A.cookie, named, 6, CRAFTED_ID)).toEqual(await ask(A.cookie, named, 6, UNKNOWN_LOW_ID));
    // control: tenant B pages with its own ids and finds its own rows
    const own = JSON.parse((await ask(B.cookie, { phone: '1234567' }, 0, CRAFTED_ID)).body);
    expect(idsOf(own).length).toBeGreaterThan(0);
    for (const id of idsOf(own)) expect(B.all.has(id)).toBe(true);
  });

  it("another tenant's field id (and a field id of nobody) answer 403 filter_not_permitted, alike; the own field answers", async () => {
    const ask = (cookie: string, fieldId: string) =>
      capture(url('/v1/search'), {
        method: 'POST',
        ...withSession(cookie, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          entity_type: 'contact',
          field_id: fieldId,
          field_value: 'quietrooms zephyrine',
        }),
      }).then((c) => {
        const s = stable(c);
        // the error names the field id the caller sent; the answer is otherwise the same
        return {
          ...s,
          body: s.body.replace(/cf_[0-9a-f]{32}/g, 'cf_X'),
          headers: s.headers.filter(([k]) => k !== 'content-length'),
        };
      });
    const ofB = await ask(A.cookie, B.fieldId);
    const unknown = await ask(A.cookie, uuidv7());
    expect(ofB.status).toBe(403);
    expect(ofB.body).toContain('filter_not_permitted');
    expect(ofB).toEqual(unknown);
    // not a uuid at all: the same refusal
    expect((await ask(A.cookie, 'not-a-field')).status).toBe(403);
    // the reverse, tenant B asking with A's id
    const bAskingA = await ask(B.cookie, A.fieldId);
    expect(bAskingA.status).toBe(403);
    expect(bAskingA).toEqual(await ask(B.cookie, uuidv7()));
    // controls: each tenant filters by its own field and finds its own two Contacts
    const own = await (
      await search(A.cookie, {
        entity_type: 'contact',
        field_id: A.fieldId,
        field_value: 'quietrooms zephyrine',
      })
    ).json();
    expect(idsOf(own).sort()).toEqual([A.p[0], A.p[1]].sort());
    const ownB = await (
      await search(B.cookie, {
        entity_type: 'contact',
        field_id: B.fieldId,
        field_value: 'quietrooms zephyrine',
      })
    ).json();
    expect(idsOf(ownB).sort()).toEqual([B.p[0], B.p[1]].sort());
  });

  it("A's own field id, in B's request body, finds none of B's hand-written rows that carry that key", async () => {
    // B's crafted row holds A's field key; B cannot filter on it (403), A's filter does not reach it
    const res = await search(B.cookie, {
      entity_type: 'contact',
      field_id: A.fieldId,
      field_value: 'quietrooms zephyrine',
    });
    expect(res.status).toBe(403);
    const mine = await (
      await search(A.cookie, {
        entity_type: 'contact',
        field_id: A.fieldId,
        field_value: 'quietrooms zephyrine',
      })
    ).json();
    expect(idsOf(mine)).not.toContain(CRAFTED_ID);
  });
});

describe('A1 M8: platform.search_entry, name_text and index_version', () => {
  const Rollback = class extends Error {};
  /** Runs the work in tenant `tenantId`, then rolls everything back. */
  async function rolledBack<T>(
    tenantId: string,
    work: (db: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]['db']) => Promise<T>,
  ): Promise<T> {
    let out: T | undefined;
    await t.db
      .withTenant(tenantId, async ({ db }) => {
        out = await work(db);
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
    return out as T;
  }

  it('the table keeps exactly the standard policy, and the two M8 columns are there; M8 created no table', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select pg_get_expr(p.polwithcheck, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as check_expr
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'platform' and c.relname = 'search_entry'`,
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
    });
    const cols = await root.query(
      `select column_name, is_nullable, column_default from information_schema.columns
        where table_schema = 'platform' and table_name = 'search_entry' and column_name in ('name_text', 'index_version')
        order by column_name`,
    );
    expect(cols.rows.map((c) => [c.column_name, c.is_nullable])).toEqual([
      ['index_version', 'NO'],
      ['name_text', 'NO'],
    ]);
    // a table added by M8 (still pending in current.sql) needs its own isolation tests: this guard fails until they exist
    // only while M8's own migration (000037) is uncommitted: a later milestone's pending table is pinned by its proof
    const m8Committed = readdirSync('migrations/committed').some((f) => /^000037[-.]/.test(f));
    const pending = m8Committed
      ? []
      : [
          ...readFileSync('migrations/current.sql', 'utf8').matchAll(
            /create table (?:if not exists )?(\w+\.\w+)/gi,
          ),
        ];
    expect(pending.map((m) => m[1])).toEqual([]);
  });

  it("A's session reads only A's name_text and index_version; B's session reads B's; B's values are not in A's", async () => {
    const read = (w: World) =>
      t.db.withTenant(
        w.tenant.tenantId,
        async ({ db }) =>
          (
            await sql<{
              tenant_id: string;
              name_text: string;
              index_version: string;
            }>`select tenant_id, name_text, index_version from platform.search_entry`.execute(db)
          ).rows,
      );
    const a = await read(A);
    const b = await read(B);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenant.tenantId]));
    expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenant.tenantId]));
    expect(a.length).toBe((await rootRows(A.tenant.tenantId)).length);
    for (const r of a) expect(r.index_version).toBe(INDEX_VERSION);
    expect(a.some((r) => r.name_text.includes('isolwyn'))).toBe(true);
    expect(b.some((r) => r.name_text.includes('isolwyn'))).toBe(true);
    // a name word only B holds is invisible to A
    await t.db.withTenant(B.tenant.tenantId, (tx) =>
      writeSearchRow(tx, clock, {
        entityType: 'contact',
        recordId: uuidv7(),
        tier: 'normal',
        nameKeys: ['Bonlybeeword Zwiller'],
        locationIds: [B.tenant.locationIds[0] as string],
      }),
    );
    expect((await read(B)).some((r) => r.name_text.includes('bonlybeeword'))).toBe(true);
    expect((await read(A)).some((r) => r.name_text.includes('bonlybeeword'))).toBe(false);
    await (await t.raw('postgres')).query(
      `delete from platform.search_entry where tenant_id = $1 and name_text like '%bonlybeeword%'`,
      [B.tenant.tenantId],
    );
  });

  it("A's session cannot update or delete B's rows (0 rows), and B's rows are unchanged afterwards", async () => {
    const before = JSON.stringify(await rootRows(B.tenant.tenantId));
    const touched = async (stmt: ReturnType<typeof sql>) =>
      Number(
        (await t.db.withTenant(A.tenant.tenantId, async ({ db }) => stmt.execute(db))).numAffectedRows ?? 0,
      );
    expect(
      await touched(
        sql`update platform.search_entry set name_text = 'leak', index_version = 'leak' where tenant_id = ${B.tenant.tenantId}`,
      ),
    ).toBe(0);
    expect(
      await touched(sql`update platform.search_entry set index_version = 'leak' where record_id = ${B.p[0]}`),
    ).toBe(0);
    expect(
      await touched(
        sql`update platform.search_entry set name_keys = array['leak'] where record_id = ${CRAFTED_ID}`,
      ),
    ).toBe(0);
    expect(await touched(sql`delete from platform.search_entry where tenant_id = ${B.tenant.tenantId}`)).toBe(
      0,
    );
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(before);
    // an unfiltered update by A reaches A's rows only (rolled back afterwards)
    const hit = await rolledBack(A.tenant.tenantId, async (db) =>
      Number(
        (await sql`update platform.search_entry set index_version = 'x'`.execute(db)).numAffectedRows ?? 0,
      ),
    );
    expect(hit).toBe((await rootRows(A.tenant.tenantId)).length);
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(before);
  });

  it("A's session cannot write a row for B (the standard policy checks the new row too)", async () => {
    const err = await t.db
      .withTenant(A.tenant.tenantId, async ({ db }) => {
        await sql`insert into platform.search_entry (tenant_id, entity_type, record_id, tier, name_text, index_version, updated_at)
                  values (${B.tenant.tenantId}, 'contact', ${uuidv7()}, 'normal', 'planted', 'x', now())`.execute(
          db,
        );
        return null;
      })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/row-level security|violates/);
    expect((await rootRows(B.tenant.tenantId)).some((r) => r.name_text === 'planted')).toBe(false);
  });

  it('the name_text trigger rebuilds name_text from name_keys per tenant, ignores a value written by hand, and touches only that row', async () => {
    const a1 = A.p[0] as string;
    const b1 = B.p[0] as string;
    const beforeA = JSON.stringify(await rootRows(A.tenant.tenantId));
    const beforeB = JSON.stringify(await rootRows(B.tenant.tenantId));
    // A: change name_keys and try to set name_text by hand; the trigger decides
    const inA = await rolledBack(A.tenant.tenantId, async (db) => {
      await sql`update platform.search_entry set name_keys = array['zorkel', 'quuxel'], name_text = 'bogus' where record_id = ${a1}`.execute(
        db,
      );
      return (
        await sql<{
          record_id: string;
          name_text: string;
        }>`select record_id, name_text from platform.search_entry`.execute(db)
      ).rows;
    });
    expect(inA.find((r) => r.record_id === a1)?.name_text).toBe('zorkel quuxel');
    // every other row of A keeps its own name_text
    const rootA = await rootRows(A.tenant.tenantId);
    for (const r of inA.filter((x) => x.record_id !== a1))
      expect(rootA.find((x) => x.record_id === r.record_id)?.name_text).toBe(r.name_text);
    // the same in B, with its own row
    const inB = await rolledBack(B.tenant.tenantId, async (db) => {
      await sql`update platform.search_entry set name_keys = array['yorvik'] where record_id = ${b1}`.execute(
        db,
      );
      return (
        await sql<{
          record_id: string;
          name_text: string;
        }>`select record_id, name_text from platform.search_entry`.execute(db)
      ).rows;
    });
    expect(inB.find((r) => r.record_id === b1)?.name_text).toBe('yorvik');
    // the other tenant's rows never changed, in either run
    expect(JSON.stringify(await rootRows(A.tenant.tenantId))).toBe(beforeA);
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(beforeB);
    // A cannot reach B's row with a name_keys update: no row, so no trigger and no new name_text
    const none = await rolledBack(A.tenant.tenantId, async (db) =>
      Number(
        (
          await sql`update platform.search_entry set name_keys = array['leakword'] where record_id = ${b1}`.execute(
            db,
          )
        ).numAffectedRows ?? 0,
      ),
    );
    expect(none).toBe(0);
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(beforeB);
  });

  it('the test can fail: with the trigger disabled the hand-written name_text stays (so the trigger is what the test above proves)', async () => {
    const root = await t.raw('postgres');
    const a1 = A.p[0] as string;
    const run = async (disable: boolean) => {
      await root.query('begin');
      try {
        if (disable)
          await root.query('alter table platform.search_entry disable trigger search_entry_name_text');
        const r = await root.query(
          `update platform.search_entry set name_keys = array['zorkel'], name_text = 'bogus' where tenant_id = $1 and record_id = $2 returning name_text`,
          [A.tenant.tenantId, a1],
        );
        return r.rows[0].name_text as string;
      } finally {
        await root.query('rollback');
      }
    };
    expect(await run(true)).toBe('bogus');
    expect(await run(false)).toBe('zorkel');
  });

  it('the trigger function runs as the caller (not SECURITY DEFINER), so it cannot reach past row level security', async () => {
    const r = await (await t.raw('postgres')).query(
      `select prosecdef from pg_proc where oid = 'platform.search_entry_name_text'::regproc`,
    );
    expect(r.rows[0].prosecdef).toBe(false);
  });
});

describe('A1 M8: the pg_trgm wrappers platform.word_similarity and platform.word_similar', () => {
  const WRAPPERS = ['platform.word_similarity(text, text)', 'platform.word_similar(text, text)'];

  it('crm_app may execute both; nobody else may (no PUBLIC grant, no other application role); neither is SECURITY DEFINER', async () => {
    const root = await t.raw('postgres');
    for (const fn of WRAPPERS) {
      const r = await root.query(
        `select has_function_privilege('crm_app', $1, 'EXECUTE') as app,
                has_function_privilege('crm_router', $1, 'EXECUTE') as router,
                has_function_privilege('crm_dispatcher', $1, 'EXECUTE') as dispatcher,
                (select p.prosecdef from pg_proc p where p.oid = $1::regprocedure) as definer,
                (select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = $1::regprocedure and a.grantee = 0) as public_grants`,
        [fn],
      );
      expect(r.rows[0], fn).toEqual({
        app: true,
        router: false,
        dispatcher: false,
        definer: false,
        public_grants: 0,
      });
    }
  });

  it('they read no table: the function records no dependency on any relation (and the check can fail on one that does)', async () => {
    const root = await t.raw('postgres');
    const deps = (fn: string) =>
      root.query(
        `select count(*)::int as n from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = $1::regprocedure and d.refclassid = 'pg_class'::regclass`,
        [fn],
      );
    for (const fn of WRAPPERS) expect((await deps(fn)).rows[0].n, fn).toBe(0);
    // mutation: a wrapper of the same kind that does read a table shows up
    await root.query('begin');
    try {
      await root.query(
        `create function platform.zz_probe_reads_table() returns bigint language sql stable begin atomic select count(*) from platform.search_entry; end`,
      );
      expect((await deps('platform.zz_probe_reads_table()')).rows[0].n).toBeGreaterThan(0);
    } finally {
      await root.query('rollback');
    }
  });

  it("crm_app calls them in either tenant's session and with no tenant, with the same answer (a function of its arguments only)", async () => {
    const call = (tenantId: string | null) => {
      const q = async ({ db }: { db: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]['db'] }) =>
        (
          await sql<{ sim: number; yes: boolean; no: boolean }>`
            select platform.word_similarity('marchetti', 'isolwyn marchetta') as sim,
                   platform.word_similar('marchetti', 'isolwyn marchetta') as yes,
                   platform.word_similar('zzzzzz', 'isolwyn marchetta') as no`.execute(db)
        ).rows[0];
      return tenantId === null ? t.db.withPlatform(q) : t.db.withTenant(tenantId, q);
    };
    const inA = await call(A.tenant.tenantId);
    const inB = await call(B.tenant.tenantId);
    const none = await call(null);
    expect(inA?.yes).toBe(true);
    expect(inA?.no).toBe(false);
    expect(inA?.sim).toBeGreaterThan(0.6);
    expect(inB).toEqual(inA);
    expect(none).toEqual(inA);
    // the same value as the extension's own function called by the owner
    const root = await t.raw('postgres');
    const direct = await root.query(`select public.word_similarity('marchetti', 'isolwyn marchetta') as sim`);
    expect(inA?.sim).toBeCloseTo(direct.rows[0].sim, 5);
  });
});

describe('A1 M8: markSearchStale and contact.search_rebuild stay inside the tenant', () => {
  const items = async (tenantId: string) =>
    (
      await (
        await t.raw('postgres')
      ).query(`select * from platform.work_item where tenant_id = $1 and kind = $2 order by created_at`, [
        tenantId,
        CONTACT_SEARCH_REBUILD_KIND,
      ])
    ).rows;
  const ensure = (w: World) =>
    t.db.withTenant(w.tenant.tenantId, (tx) => ensureContactSearchCurrent(tx, registry, clock, uuidv7()));
  const versions = async (w: World) =>
    (await rootRows(w.tenant.tenantId)).map((r) => r.index_version as string);
  const drain = async () => {
    for (let i = 0; i < 30; i++) {
      const pool = () =>
        new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'a1-m8', concurrency: 1 });
      const ran = await pool().runOnce();
      if (ran.length === 0) {
        clock.advance(2_000); // the next batch is due one second later
        if ((await pool().runOnce()).length === 0) return;
      }
    }
  };
  let bRowsBefore = '';
  let aRowsAfterRebuild = '';

  it("markSearchStale in A marks A's rows and leaves every column of every row of B untouched", async () => {
    expect(await versions(A)).toEqual(Array(A.all.size).fill(INDEX_VERSION)); // control: all current
    bRowsBefore = JSON.stringify(await rootRows(B.tenant.tenantId));
    expect((await versions(B)).every((v) => v === INDEX_VERSION)).toBe(true);
    await t.db.withTenant(A.tenant.tenantId, (tx) => markSearchStale(tx, 'contact'));
    expect((await versions(A)).every((v) => v === '')).toBe(true); // the call does work in A
    expect((await versions(A)).length).toBe(A.all.size);
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(bRowsBefore);
  });

  it('with A stale and B fresh: the check enqueues for A only; B has no work item and its rows are not read as stale', async () => {
    expect(await ensure(B)).toBe(false);
    expect(await items(B.tenant.tenantId)).toEqual([]);
    expect(await ensure(A)).toBe(true);
    expect((await items(A.tenant.tenantId)).length).toBe(1);
    expect(await items(B.tenant.tenantId)).toEqual([]);
  });

  it("running the rebuild for A rewrites A's rows and writes nothing of B's (every column, including updated_at)", async () => {
    await drain();
    expect((await versions(A)).every((v) => v === INDEX_VERSION)).toBe(true);
    expect(JSON.stringify(await rootRows(B.tenant.tenantId))).toBe(bRowsBefore);
    expect((await items(A.tenant.tenantId)).map((i) => i.state)).toEqual(['done']);
    expect(await items(B.tenant.tenantId)).toEqual([]);
    // the rebuilt rows still find A's people, and only A's
    const found = await (await search(A.cookie, { entity_type: 'contact', phone: '1234567' })).json();
    expect(idsOf(found).sort()).toEqual([...A.p].sort());
    aRowsAfterRebuild = JSON.stringify(await rootRows(A.tenant.tenantId));
  });

  it('the work item holds no personal data: no payload column is set and no synthetic name, phone, reference or word is in it', async () => {
    const [item] = await items(A.tenant.tenantId);
    expect(item).toBeDefined();
    expect(item.kind).toBe(CONTACT_SEARCH_REBUILD_KIND);
    expect(item.ref_type).toBeNull();
    expect(item.ref_id).toBeNull();
    expect(item.membership_id).toBeNull();
    const text = JSON.stringify(item).toLowerCase();
    for (const word of SYNTHETIC_WORDS) expect(text, word).not.toContain(word);
    for (const person of PEOPLE) {
      expect(text).not.toContain(person.name.toLowerCase());
      expect(text).not.toContain(person.phone.replace(/\D/g, ''));
    }
    // every text column is a technical value (kind, pool, keys, state, worker id, error code)
    for (const [column, value] of Object.entries(item)) {
      if (typeof value !== 'string') continue;
      expect(value, column).toMatch(/^[a-z0-9_.:\- TZ+]+$/i);
    }
  });

  it("with B stale and A fresh the check enqueues nothing for A (A's work item count stays one), and B is the one rebuilt", async () => {
    await t.db.withTenant(B.tenant.tenantId, (tx) => markSearchStale(tx, 'contact'));
    expect((await versions(B)).every((v) => v === '')).toBe(true);
    expect(await ensure(A)).toBe(false);
    expect((await items(A.tenant.tenantId)).length).toBe(1);
    // control: B is the one that needs it
    expect(await ensure(B)).toBe(true);
    expect((await items(B.tenant.tenantId)).length).toBe(1);
    await drain();
    expect((await versions(B)).every((v) => v === INDEX_VERSION)).toBe(true);
    expect(JSON.stringify(await rootRows(A.tenant.tenantId))).toBe(aRowsAfterRebuild);
    expect((await items(A.tenant.tenantId)).length).toBe(1);
    // B's rebuild rewrote B's rows from B's Contacts: the hand-written row that mimicked A's data is gone
    const found = await (await search(B.cookie, { entity_type: 'contact', external_ref: '770041' })).json();
    expect(idsOf(found)).not.toContain(CRAFTED_ID);
    expect(idsOf(found).sort()).toEqual([B.p[0], B.p[1]].sort());
  });
});

describe('A1 M8: Company and Lead search, held search and suggest never cross tenants (isolation audit M2)', () => {
  const WIDE = [...PERMS, 'companies.view', 'inquiries.view', 'retention_hold.view', 'retention.manage'];
  const ctxIn = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) =>
    ({
      tx,
      clock,
      registry,
      actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
      origin: 'user',
    }) as unknown as InquiryCtx;
  interface Extra {
    cookie: string;
    companies: string[];
    leads: string[];
    held: string;
  }
  let XA: Extra;
  let XB: Extra;
  const COMPANY_NAMES = ['Quillmere Holdings', 'Quillmere Dental', 'Quillmere Labs'];
  const post = (cookie: string, path: string, body: unknown) =>
    fetch(url(path), {
      method: 'POST',
      ...withSession(cookie, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
  const pagesOf = async (cookie: string, path: string, body: Record<string, unknown>) => {
    const out: { data: { id: string }[]; next_cursor: string | null }[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 12; i++) {
      const res = await post(cookie, path, { ...body, limit: 2, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      const json = await res.json();
      out.push(json);
      cursor = json.next_cursor;
      if (!cursor) return out;
    }
    throw new Error('a query did not end');
  };
  const queriesOf = (x: Extra) => ({
    company: () => pagesOf(x.cookie, '/v1/search', { entity_type: 'company', name: 'quillmere' }),
    inquiry: () => pagesOf(x.cookie, '/v1/search', { entity_type: 'inquiry', name: 'isolwyn' }),
    held: () => pagesOf(x.cookie, '/v1/search/held', { entity_type: 'contact', name: 'pagewyn' }),
    suggest: async () =>
      (await (
        await post(x.cookie, '/v1/search/suggest', { entity_type: 'contact', prefix: 'isolw' })
      ).json()) as {
        data: { id: string; name: string }[];
      },
  });
  async function seedExtra(w: World): Promise<Extra> {
    const cookie = await makeSession(
      t.db,
      w.tenant.tenantId,
      w.tenant.adminMembershipId as string,
      clock.now(),
      WIDE,
    );
    const companies: string[] = [];
    const leads: string[] = [];
    await t.db.withTenant(w.tenant.tenantId, async (tx) => {
      for (const name of COMPANY_NAMES) companies.push((await createCompany(ctxIn(tx), { name })).id);
      for (const contactId of w.p.slice(0, 3))
        leads.push(
          (await createInquiry(ctxIn(tx), { contactId, locationId: w.tenant.locationIds[0] as string })).id,
        );
      await placeContactHold(ctxIn(tx) as unknown as ContactCtx, w.p[3] as string, {
        reason: 'dispute',
        reviewOn: '2027-01-01',
      });
    });
    return { cookie, companies, leads, held: w.p[3] as string };
  }
  const rowsOf = async (tenantId: string, types: string[]) =>
    JSON.stringify((await rootRows(tenantId)).filter((r) => types.includes(r.entity_type as string)));
  const items = async (tenantId: string, kind: string) =>
    (
      await (
        await t.raw('postgres')
      ).query(`select * from platform.work_item where tenant_id = $1 and kind = $2 order by created_at`, [
        tenantId,
        kind,
      ])
    ).rows;
  const drain = async () => {
    for (let i = 0; i < 30; i++) {
      const pool = () =>
        new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'a1-m8-x', concurrency: 1 });
      if ((await pool().runOnce()).length === 0) {
        clock.advance(2_000);
        if ((await pool().runOnce()).length === 0) return;
      }
    }
  };
  let baseline: Record<string, unknown>;

  it('control, then identical data in B changes nothing in A (company, lead, held and suggest search)', async () => {
    XA = await seedExtra(A);
    const qa = queriesOf(XA);
    baseline = {
      company: await qa.company(),
      inquiry: await qa.inquiry(),
      held: await qa.held(),
      suggest: await qa.suggest(),
    };
    // control: A sees its own data in each, so "nothing of B" cannot pass by an empty answer
    const ids = (pages: unknown) =>
      (pages as { data: { id: string }[] }[]).flatMap((p) => p.data.map((r) => r.id));
    expect(ids(baseline.company).sort()).toEqual([...XA.companies].sort());
    expect(ids(baseline.inquiry).sort()).toEqual([...XA.leads].sort());
    expect(ids(baseline.held)).toEqual([XA.held]);
    expect((baseline.suggest as { data: { id: string }[] }).data.length).toBeGreaterThan(0);

    XB = await seedExtra(B);
    const after = {
      company: await qa.company(),
      inquiry: await qa.inquiry(),
      held: await qa.held(),
      suggest: await qa.suggest(),
    };
    expect(after).toEqual(baseline);
    const bAll = new Set([...XB.companies, ...XB.leads, XB.held, ...B.all]);
    expect(JSON.stringify(after)).not.toMatch(new RegExp([...bAll].join('|')));
    // and B's own answers are B's, never A's
    const qb = queriesOf(XB);
    const bIds = [
      ...ids(await qb.company()),
      ...ids(await qb.inquiry()),
      ...ids(await qb.held()),
      ...(await qb.suggest()).data.map((r) => r.id),
    ];
    expect(bIds.length).toBeGreaterThan(0);
    for (const id of bIds) expect(JSON.stringify(baseline)).not.toContain(id);
  });

  const ensureCompany = (w: World) =>
    t.db.withTenant(w.tenant.tenantId, (tx) => ensureCompanySearchCurrent(tx, registry, clock, uuidv7()));
  const ensureInquiry = (w: World) =>
    t.db.withTenant(w.tenant.tenantId, (tx) => ensureInquirySearchCurrent(tx, registry, clock, uuidv7()));
  const TYPES = ['company', 'inquiry'];
  let bBefore = '';

  it('company.search_rebuild and inquiry.search_rebuild: run for A, B rows are unchanged and nothing is enqueued for B', async () => {
    bBefore = await rowsOf(B.tenant.tenantId, TYPES);
    await t.db.withTenant(A.tenant.tenantId, async (tx) => {
      await markSearchStale(tx, 'company');
      await markSearchStale(tx, 'inquiry');
    });
    expect(await rowsOf(B.tenant.tenantId, TYPES)).toBe(bBefore); // marking in A touched nothing of B
    expect(await ensureCompany(B)).toBe(false);
    expect(await ensureInquiry(B)).toBe(false);
    expect(await ensureCompany(A)).toBe(true);
    expect(await ensureInquiry(A)).toBe(true);
    for (const kind of [COMPANY_SEARCH_REBUILD_KIND, INQUIRY_SEARCH_REBUILD_KIND]) {
      expect((await items(A.tenant.tenantId, kind)).length).toBe(1);
      expect(await items(B.tenant.tenantId, kind)).toEqual([]);
    }
    await drain();
    for (const kind of [COMPANY_SEARCH_REBUILD_KIND, INQUIRY_SEARCH_REBUILD_KIND]) {
      expect((await items(A.tenant.tenantId, kind)).map((i) => i.state)).toEqual(['done']);
      expect(await items(B.tenant.tenantId, kind)).toEqual([]);
    }
    const aRows = (await rootRows(A.tenant.tenantId)).filter((r) => TYPES.includes(r.entity_type as string));
    expect(aRows.length).toBeGreaterThan(0);
    expect(aRows.every((r) => r.index_version === INDEX_VERSION)).toBe(true);
    expect(await rowsOf(B.tenant.tenantId, TYPES)).toBe(bBefore);
    // A's answers after the rebuild are still exactly A's
    const qa = queriesOf(XA);
    expect({ company: await qa.company(), inquiry: await qa.inquiry() }).toEqual({
      company: baseline.company,
      inquiry: baseline.inquiry,
    });
  });

  it('the work items carry no payload and no personal data', async () => {
    for (const kind of [COMPANY_SEARCH_REBUILD_KIND, INQUIRY_SEARCH_REBUILD_KIND]) {
      const [item] = await items(A.tenant.tenantId, kind);
      expect(item).toBeDefined();
      expect(item.ref_type).toBeNull();
      expect(item.ref_id).toBeNull();
      expect(item.membership_id).toBeNull();
      const text = JSON.stringify(item).toLowerCase();
      for (const word of ['quillmere', 'isolwyn', 'pagewyn']) expect(text).not.toContain(word);
    }
  });

  it("with B stale and A fresh the checks enqueue nothing for A, and B's rebuild leaves A's rows alone", async () => {
    const aBefore = await rowsOf(A.tenant.tenantId, TYPES);
    await t.db.withTenant(B.tenant.tenantId, async (tx) => {
      await markSearchStale(tx, 'company');
      await markSearchStale(tx, 'inquiry');
    });
    expect(await ensureCompany(A)).toBe(false);
    expect(await ensureInquiry(A)).toBe(false);
    expect(await ensureCompany(B)).toBe(true);
    expect(await ensureInquiry(B)).toBe(true);
    await drain();
    expect(await rowsOf(A.tenant.tenantId, TYPES)).toBe(aBefore);
    for (const kind of [COMPANY_SEARCH_REBUILD_KIND, INQUIRY_SEARCH_REBUILD_KIND]) {
      expect((await items(A.tenant.tenantId, kind)).length).toBe(1);
    }
    const bRows = (await rootRows(B.tenant.tenantId)).filter((r) => TYPES.includes(r.entity_type as string));
    expect(bRows.every((r) => r.index_version === INDEX_VERSION)).toBe(true);
  });
});
