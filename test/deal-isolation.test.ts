// Deal isolation and races (M1-14; PADR-003, 019, 020, 014 amendments A, B, E): tenant B sees none of A's deal,
// deal_party or subject_link rows and sees its own; each table has row-level security forced with the one standard
// policy; a write naming another tenant is refused by the policy; composite foreign keys (the new inquiry_contact_uq
// one included) refuse cross-tenant pointers, each next to the same statement accepted in its own tenant; B's reads
// and commands on A's ids answer like unknown ones; the merge mover and the erasure hook touch only their tenant.
// Races (5 rounds each, each must fail if its lock is removed or taken in the wrong order): a party added while its
// Contact is erased; a party added while its Contact is merged away; a party added to a Deal while the Deal's PRIMARY
// Contact is merged (the cascade must take the Deal row: no deadlock, no party equal to the primary); two closes of
// one Deal (one wins). Synthetic data only.
//
// Written from the spec (scratchpad m1-14-spec.md) before the code; assumptions as in test/deal.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companyErasureHook, createCompany } from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  addDealParty,
  addSubjectLink,
  closeDeal,
  createDeal,
  type DealCtx,
  dealErasureHook,
  dealMergeMover,
  getDeal,
  listDealParties,
  listDeals,
  listSubjectLinks,
  registerSubjectValidator,
  removeDealParty,
  removeSubjectLink,
  reopenDeal,
  StaleDealVersion,
  updateDeal,
} from '../src/modules/deal/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  inquiryErasureHook,
  inquiryMergeMover,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const keys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();
const ALL = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'companies.view',
    'companies.manage',
    'inquiries.view',
    'inquiries.manage',
    'deals.view',
    'deals.manage',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const TABLES = ['deal.deal', 'deal.deal_party', 'deal.subject_link'] as const;
const MOVERS = [inquiryMergeMover, dealMergeMover];
const HOOKS = [companyErasureHook, inquiryErasureHook, dealErasureHook];

const SUBJECT = 'test.deal_iso_subject';
registerSubjectValidator(SUBJECT, async (c: DealCtx, subjectId: string) => {
  const r = await sql<{
    one: number;
  }>`select 1 as one from contact.contact where id = ${subjectId}::uuid`.execute(c.tx.db);
  return r.rows.length > 0;
});

const ctx = (tx: TenantTx): DealCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: DealCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: T) => tenant.locationIds[0] as string;
const person = (tenant: T, name: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));
const company = (tenant: T, name: string) => run(tenant, (c) => createCompany(c as ContactCtx, { name }));
const inquiry = (tenant: T, contactId: string) =>
  run(tenant, (c) => createInquiry(c as InquiryCtx, { contactId, locationId: loc(tenant) }));
const dealOf = async (tenant: T, name: string) => {
  const p = await person(tenant, name);
  const i = await inquiry(tenant, p.id);
  const d = await run(tenant, (c) =>
    createDeal(c, { inquiryId: i.id, amountMinor: 90_000, currency: 'AED' } as never),
  );
  return { p, i, d };
};
const propose = (tenant: T, loserId: string, survivorId: string) =>
  run(tenant, (c) => proposeMerge(c as ContactCtx, { loserId, survivorId }));
const confirm = (tenant: T, proposalId: string) =>
  run(tenant, (c) => confirmMerge(c as ContactCtx, proposalId, { movers: MOVERS }));
const erase = (tenant: T, id: string) =>
  run(tenant, (c) => eraseContact(c as ContactCtx, id, { keys, grants: ALL, hooks: HOOKS }));
const partyContacts = async (tenant: T, dealId: string) =>
  (
    await q<{ contact_id: string | null }>(
      tenant,
      sql`select contact_id from deal.deal_party where deal_id = ${dealId} order by contact_id`,
    )
  ).map((r) => r.contact_id);
const primaryOf = async (tenant: T, dealId: string) =>
  (await q<{ p: string }>(tenant, sql`select primary_contact_id as p from deal.deal where id = ${dealId}`))[0]
    ?.p;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof StaleDealVersion) return 'stale';
    if (e instanceof ProblemError) return e.code;
    // a deadlock is a wrong lock order, never an accepted outcome: name it so the expectation below shows it
    if ((e as { code?: string }).code === '40P01') return 'deadlock';
    if ((e as { code?: string }).code === '55P03') return 'lock_timeout';
    throw e;
  }
};
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const drainD = async () => {
  const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'deal-iso', concurrency: 2 });
  for (let i = 0; i < 50; i++) if ((await pool.runOnce()).length === 0) return;
};
const snapshot = (tenant: T) =>
  Promise.all(
    TABLES.map((table) =>
      q(tenant, sql`select row_to_json(x)::text as j from ${sql.table(table)} x order by 1`),
    ),
  );

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Deal Iso A', 'AE');
  B = await makeTenant(t.db, 'Deal Iso B', 'IN');
  await run(A, (c) => ensureInquirySetup(c as InquiryCtx));
  await run(B, (c) => ensureInquirySetup(c as InquiryCtx));
});
afterAll(async () => {
  await t?.dispose();
});

describe('isolation', () => {
  it('every new table forces row-level security with exactly the standard tenant policy', async () => {
    const c = await t.raw('postgres');
    for (const table of TABLES) {
      const rel = await c.query<{ rls: boolean; force: boolean }>(
        `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = $1::regclass`,
        [table],
      );
      expect(rel.rows, table).toEqual([{ rls: true, force: true }]);
      const pol = await c.query<{ qual: string }>(
        `select pg_get_expr(p.polqual, p.polrelid) as qual from pg_policy p where p.polrelid = $1::regclass`,
        [table],
      );
      expect(pol.rows, table).toHaveLength(1);
      expect(pol.rows[0]?.qual, table).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
      const col = await c.query<{ nullable: string }>(
        `select is_nullable as nullable from information_schema.columns
          where table_schema || '.' || table_name = $1 and column_name = 'tenant_id'`,
        [table],
      );
      expect(col.rows, table).toEqual([{ nullable: 'NO' }]);
    }
  });

  it('tenant B sees none of A’s deal rows in any table and sees its own', async () => {
    for (const tenant of [A, B]) {
      const tag = tenant === A ? 'A' : 'B';
      const { d } = await dealOf(tenant, `Iso Deal Lead ${tag}`);
      const g = await person(tenant, `Iso Deal Guardian ${tag}`);
      await run(tenant, (c) => addDealParty(c, d.id, { contactId: g.id, role: 'guardian' }));
      await run(tenant, (c) =>
        addSubjectLink(c, d.id, { subjectType: SUBJECT, subjectId: g.id, role: 'subject' }),
      );
    }
    for (const table of TABLES) {
      const own = await q<{ n: number }>(B, sql`select count(*)::int as n from ${sql.table(table)}`);
      const foreign = await q<{ n: number }>(
        B,
        sql`select count(*)::int as n from ${sql.table(table)} where tenant_id <> ${B.tenantId}`,
      );
      expect(own[0]?.n, table).toBeGreaterThan(0);
      expect(foreign[0]?.n, table).toBe(0);
    }
  });

  it('B’s reads and commands on A’s ids answer like unknown ones; B’s own records answer', async () => {
    const a = await dealOf(A, 'Iso Cmd Lead A');
    const aGuard = await person(A, 'Iso Cmd Guardian A');
    const aCo = await company(A, 'Iso Cmd Co A');
    const aParty = await run(A, (c) => addDealParty(c, a.d.id, { contactId: aGuard.id, role: 'guardian' }));
    const aLink = await run(A, (c) =>
      addSubjectLink(c, a.d.id, { subjectType: SUBJECT, subjectId: aGuard.id, role: 'subject' }),
    );
    const b = await dealOf(B, 'Iso Cmd Lead B');
    const bGuard = await person(B, 'Iso Cmd Guardian B');

    const readB = <R>(fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(B.tenantId, fn);
    expect(await readB((tx) => getDeal(tx, a.d.id))).toBeUndefined();
    expect(await readB((tx) => getDeal(tx, b.d.id))).toMatchObject({ id: b.d.id });
    expect(await readB((tx) => listDealParties(tx, a.d.id))).toEqual([]);
    expect(await readB((tx) => listSubjectLinks(tx, a.d.id))).toEqual([]);
    const listB = JSON.stringify(
      await readB((tx) => listDeals(tx, { limit: 500, locations: 'all' } as never)),
    );
    expect(listB).toContain(b.d.id);
    expect(listB).not.toContain(a.d.id);

    const attempts: [string, (id: string) => Promise<unknown>][] = [
      ['update', (id) => run(B, (c) => updateDeal(c, id, { amountMinor: 1 } as never))],
      ['close', (id) => run(B, (c) => closeDeal(c, id, { outcome: 'won' } as never))],
      ['reopen', (id) => run(B, (c) => reopenDeal(c, id, {} as never))],
      ['addParty', (id) => run(B, (c) => addDealParty(c, id, { contactId: bGuard.id, role: 'payer' }))],
      ['removeParty', (id) => run(B, (c) => removeDealParty(c, id, aParty.id))],
      [
        'addSubject',
        (id) =>
          run(B, (c) => addSubjectLink(c, id, { subjectType: SUBJECT, subjectId: bGuard.id, role: 'x' })),
      ],
      ['removeSubject', (id) => run(B, (c) => removeSubjectLink(c, id, aLink.id))],
    ];
    for (const [name, attempt] of attempts) {
      const foreign = await code(attempt(a.d.id));
      expect(foreign, name).toBe('not_found');
      expect(await code(attempt(uuidv7())), name).toBe(foreign);
    }
    // A's Inquiry, A's Contact and A's Company named from B's own Deal answer like unknown ones
    const create = (inquiryId: string) =>
      code(run(B, (c) => createDeal(c, { inquiryId, amountMinor: 1, currency: 'INR' } as never)));
    expect(await create(a.i.id)).toBe('not_found');
    expect(await create(uuidv7())).toBe('not_found');
    expect(await code(run(B, (c) => addDealParty(c, b.d.id, { contactId: aGuard.id, role: 'payer' })))).toBe(
      'not_found',
    );
    expect(await code(run(B, (c) => addDealParty(c, b.d.id, { companyId: aCo.id, role: 'insurer' })))).toBe(
      'not_found',
    );
    // B's own Deal accepts the same commands (the refusals above cannot come from a broken command)
    expect(await code(run(B, (c) => addDealParty(c, b.d.id, { contactId: bGuard.id, role: 'payer' })))).toBe(
      'ok',
    );
    // A is unchanged
    expect(await partyContacts(A, a.d.id)).toEqual([aGuard.id]);
    expect(
      (
        await q<{ version: number; outcome: string }>(
          A,
          sql`select version, outcome from deal.deal where id = ${a.d.id}`,
        )
      )[0],
    ).toMatchObject({ outcome: 'open' });
    expect(await q(A, sql`select subject_id from deal.subject_link where deal_id = ${a.d.id}`)).toEqual([
      { subject_id: aGuard.id },
    ]);
  });

  it('a write for another tenant is refused by the policy in every table', async () => {
    const a = await dealOf(A, 'Iso Policy Lead A');
    const g = await person(A, 'Iso Policy Guardian A');
    const now = clock.now();
    const stmts: [string, ReturnType<typeof sql>][] = [
      [
        'deal',
        sql`insert into deal.deal (tenant_id, inquiry_id, primary_contact_id, location_id, amount_minor, currency, created_at, updated_at)
            values (${A.tenantId}, ${a.i.id}, ${a.p.id}, ${loc(A)}, 1, 'AED', ${now}, ${now})`,
      ],
      [
        'deal_party',
        sql`insert into deal.deal_party (tenant_id, deal_id, contact_id, role, created_at)
            values (${A.tenantId}, ${a.d.id}, ${g.id}, 'payer', ${now})`,
      ],
      [
        'subject_link',
        sql`insert into deal.subject_link (tenant_id, deal_id, subject_type, subject_id, role, created_at)
            values (${A.tenantId}, ${a.d.id}, ${SUBJECT}, ${g.id}, 'subject', ${now})`,
      ],
    ];
    for (const [name, stmt] of stmts) await expect(q(B, stmt), name).rejects.toThrow(/row-level security/);
  });

  it('composite keys (inquiry_contact_uq included) refuse cross-tenant pointers, even written directly; each is accepted in its own tenant', async () => {
    const a = await dealOf(A, 'Key Deal Lead A');
    const aGuard = await person(A, 'Key Deal Guardian A');
    const aCo = await company(A, 'Key Deal Co A');
    const now = clock.now();
    // statements written by `writer`, pointing at the records of tenant A
    const pointers = (): [string, ReturnType<typeof sql>][] => [
      [
        'deal -> (inquiry, contact) pair',
        sql`insert into deal.deal (inquiry_id, primary_contact_id, location_id, amount_minor, currency, created_at, updated_at)
            values (${a.i.id}, ${a.p.id}, ${loc(A)}, 1, 'AED', ${now}, ${now})`,
      ],
      [
        'deal_party -> deal',
        sql`insert into deal.deal_party (deal_id, contact_id, role, created_at) values (${a.d.id}, ${aGuard.id}, 'iso_a', ${now})`,
      ],
      [
        'deal_party -> company',
        sql`insert into deal.deal_party (deal_id, company_id, role, created_at) values (${a.d.id}, ${aCo.id}, 'iso_a', ${now})`,
      ],
      [
        'subject_link -> deal',
        sql`insert into deal.subject_link (deal_id, subject_type, subject_id, role, created_at)
            values (${a.d.id}, ${SUBJECT}, ${aGuard.id}, 'iso_a', ${now})`,
      ],
    ];
    for (const [name, stmt] of pointers()) expect(await pgCode(q(B, stmt)), name).toBe('23503');
    // the same statements are accepted in A (so the refusals are the keys, not a broken statement)
    for (const [name, stmt] of pointers()) expect(await pgCode(q(A, stmt)), name).toBe('ok');
    // B's own Deal pointing at A's Contact or A's Company
    const b = await dealOf(B, 'Key Deal Lead B');
    expect(
      await pgCode(
        q(
          B,
          sql`insert into deal.deal_party (deal_id, contact_id, role, created_at) values (${b.d.id}, ${aGuard.id}, 'iso_b', ${now})`,
        ),
      ),
    ).toBe('23503');
    expect(
      await pgCode(
        q(
          B,
          sql`insert into deal.deal_party (deal_id, company_id, role, created_at) values (${b.d.id}, ${aCo.id}, 'iso_b', ${now})`,
        ),
      ),
    ).toBe('23503');
    // a Deal of B on B's Inquiry with A's Contact as primary, or A's Location
    expect(
      await pgCode(
        q(
          B,
          sql`insert into deal.deal (inquiry_id, primary_contact_id, location_id, amount_minor, currency, created_at, updated_at)
              values (${b.i.id}, ${a.p.id}, ${loc(B)}, 1, 'INR', ${now}, ${now})`,
        ),
      ),
    ).toBe('23503');
    expect(
      await pgCode(
        q(
          B,
          sql`insert into deal.deal (inquiry_id, primary_contact_id, location_id, amount_minor, currency, created_at, updated_at)
              values (${b.i.id}, ${b.p.id}, ${loc(A)}, 1, 'INR', ${now}, ${now})`,
        ),
      ),
    ).toBe('23503');
    // the new unique key on inquiry.inquiry leads with tenant_id, so it is per tenant
    const c = await t.raw('postgres');
    const uq = await c.query<{ first: string }>(
      `select a.attname::text as first from pg_constraint k
         join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
        where k.conrelid = 'inquiry.inquiry'::regclass and k.conname = 'inquiry_contact_uq'`,
    );
    expect(uq.rows).toEqual([{ first: 'tenant_id' }]);
  });

  it('M9-11: deal.deal.product_id is a composite key to deal.product: another tenant’s product is refused even written directly; the same statement is accepted in its own tenant', async () => {
    const newProduct = (tenant: T, sku: string) =>
      q<{ id: string }>(
        tenant,
        sql`insert into deal.product (name, sku, price_minor, currency) values ('Key probe', ${sku}, 100, 'AED') returning id`,
      ).then((r) => r[0]?.id as string);
    const aProduct = await newProduct(A, 'KEY-A');
    const bProduct = await newProduct(B, 'KEY-B');
    const a = await dealOf(A, 'Product Key Lead A');
    const b = await dealOf(B, 'Product Key Lead B');
    const now = clock.now();
    // an update of B's own Deal to A's product, and a new Deal of B naming it
    expect(
      await pgCode(q(B, sql`update deal.deal set product_id = ${aProduct} where id = ${b.d.id}`)),
      'update',
    ).toBe('23503');
    expect(
      await pgCode(
        q(
          B,
          sql`insert into deal.deal (inquiry_id, primary_contact_id, location_id, amount_minor, currency, product_id, created_at, updated_at)
              values (${b.i.id}, ${b.p.id}, ${loc(B)}, 1, 'INR', ${aProduct}, ${now}, ${now})`,
        ),
      ),
      'insert',
    ).toBe('23503');
    // the same two statements with the tenant's own product are accepted (so the refusals are the key, not a broken statement)
    expect(await pgCode(q(B, sql`update deal.deal set product_id = ${bProduct} where id = ${b.d.id}`))).toBe(
      'ok',
    );
    expect(await pgCode(q(A, sql`update deal.deal set product_id = ${aProduct} where id = ${a.d.id}`))).toBe(
      'ok',
    );
    expect(
      (await q<{ p: string }>(B, sql`select product_id as p from deal.deal where id = ${b.d.id}`))[0]?.p,
    ).toBe(bProduct);
    // no product at all stays valid (the column is optional)
    expect(await pgCode(q(A, sql`update deal.deal set product_id = null where id = ${a.d.id}`))).toBe('ok');
  });

  it('a merge and an erasure in tenant A touch nothing in tenant B (B holds parties and links of its own)', async () => {
    const b = await dealOf(B, 'Untouched Deal Lead B');
    const bGuard = await person(B, 'Untouched Guardian B');
    await run(B, (c) => addDealParty(c, b.d.id, { contactId: bGuard.id, role: 'guardian' }));
    await run(B, (c) =>
      addSubjectLink(c, b.d.id, { subjectType: SUBJECT, subjectId: bGuard.id, role: 'subject' }),
    );
    const before = await snapshot(B);
    expect(before.every((rows) => rows.length > 0)).toBe(true);

    const dup = await dealOf(A, 'Cross Deal Dup');
    const keep = await person(A, 'Cross Deal Keep');
    const g = await person(A, 'Cross Deal Guardian');
    await run(A, (c) => addDealParty(c, dup.d.id, { contactId: g.id, role: 'guardian' }));
    const p = await propose(A, dup.p.id, keep.id);
    await confirm(A, p.id);
    expect(await primaryOf(A, dup.d.id)).toBe(keep.id);
    await erase(A, g.id);
    await drainD();
    expect(await partyContacts(A, dup.d.id)).toEqual([]);
    expect(await snapshot(B)).toEqual(before);
  });

  it('merge-order: dealMergeMover must run before the Inquiry mover for the primary-contact version/feed bump (src/app/main.ts order); the reverse order misses it, even though the cascade still re-points primary_contact_id', async () => {
    const versionAndFeed = async (dealId: string) => {
      const row = (
        await q<{ version: number }>(A, sql`select version from deal.deal where id = ${dealId}`)
      )[0];
      const feed = await q<{ entity_version: string }>(
        A,
        sql`select entity_version from platform.change_entry where entity_id = ${dealId} order by entity_version`,
      );
      return { version: row?.version, feedVersions: feed.map((f) => Number(f.entity_version)) };
    };

    // production order (src/app/main.ts: dealMergeMover, then makeInquiryMergeMover): the primary-contact match
    // finds the loser BEFORE the cascade moves it, so the mover bumps the Deal's version and writes a feed entry.
    const prod = await dealOf(A, 'Merge Order Prod Lead');
    const prodKeep = await person(A, 'Merge Order Prod Keep');
    const prodProposal = await propose(A, prod.p.id, prodKeep.id);
    await run(A, (c) =>
      confirmMerge(c as ContactCtx, prodProposal.id, { movers: [dealMergeMover, inquiryMergeMover] }),
    );
    expect(await primaryOf(A, prod.d.id)).toBe(prodKeep.id);
    const prodResult = await versionAndFeed(prod.d.id);
    expect(prodResult.version).toBe(2);
    expect(prodResult.feedVersions).toEqual([1, 2]);

    // reversed order: the Inquiry mover already moved inquiry.contact_id by the time dealMergeMover looks for a
    // primary-contact match, so nothing matches there; the ON UPDATE CASCADE still re-points primary_contact_id
    // correctly (it fired earlier, inside the Inquiry mover's own statement), but the version and feed are NOT
    // bumped for that. This is the regression a misordering at the composition root would cause.
    const rev = await dealOf(A, 'Merge Order Reversed Lead');
    const revKeep = await person(A, 'Merge Order Reversed Keep');
    const revProposal = await propose(A, rev.p.id, revKeep.id);
    await run(A, (c) =>
      confirmMerge(c as ContactCtx, revProposal.id, { movers: [inquiryMergeMover, dealMergeMover] }),
    );
    expect(await primaryOf(A, rev.d.id)).toBe(revKeep.id); // the cascade alone still gets this right
    const revResult = await versionAndFeed(rev.d.id);
    expect(revResult.version).toBe(1); // but the version was never bumped
    expect(revResult.feedVersions).toEqual([1]); // and no second feed entry was written
  });
});

describe('races (5 rounds each; each fails if its lock is removed or taken in the wrong order)', () => {
  it('a party added while its Contact is erased never leaves a party row on the erased Contact', async () => {
    for (let round = 0; round < 5; round++) {
      const { d } = await dealOf(A, `Race Erase Lead ${round}`);
      const victim = await person(A, `Race Erase Victim ${round}`);
      const [added, erased] = await Promise.all([
        code(run(A, (c) => addDealParty(c, d.id, { contactId: victim.id, role: 'guardian' }))),
        code(erase(A, victim.id)),
      ]);
      expect(erased, `round ${round}`).toBe('ok');
      expect(['ok', 'record_erased', 'not_found'], `round ${round}: ${added}`).toContain(added);
      await drainD();
      expect(await partyContacts(A, d.id), `round ${round}`).toEqual([]);
    }
  });

  it('a party added while its Contact is merged away never leaves a party row on the loser', async () => {
    for (let round = 0; round < 5; round++) {
      const { d } = await dealOf(A, `Race Merge Lead ${round}`);
      const dup = await person(A, `Race Merge Dup ${round}`);
      const keep = await person(A, `Race Merge Keep ${round}`);
      const p = await propose(A, dup.id, keep.id);
      const [added, merged] = await Promise.all([
        code(run(A, (c) => addDealParty(c, d.id, { contactId: dup.id, role: 'payer' }))),
        code(confirm(A, p.id)),
      ]);
      expect(merged, `round ${round}`).toBe('ok');
      expect(['ok', 'record_merged'], `round ${round}: ${added}`).toContain(added);
      const left = await partyContacts(A, d.id);
      expect(left, `round ${round}`).not.toContain(dup.id);
      expect(left, `round ${round}`).toEqual(added === 'ok' ? [keep.id] : []);
    }
  });

  it('HEADLINE RACE: a party added to a Deal while the Deal’s primary Contact is merged into that same party — never a deadlock, never a party equal to the primary', async () => {
    // The merge locks both Contacts FOR UPDATE, then the ON UPDATE CASCADE needs the Deal row. addDealParty takes the
    // Deal row and share-locks the named Contact: if it takes the Deal first, the two wait on each other (40P01).
    for (let round = 0; round < 5; round++) {
      const dup = await dealOf(A, `Race Primary Dup ${round}`);
      const keep = await person(A, `Race Primary Keep ${round}`);
      const third = await person(A, `Race Primary Third ${round}`);
      const p = await propose(A, dup.p.id, keep.id);
      const [addKeep, addThird, merged] = await Promise.all([
        code(run(A, (c) => addDealParty(c, dup.d.id, { contactId: keep.id, role: 'guardian' }))),
        code(run(A, (c) => addDealParty(c, dup.d.id, { contactId: third.id, role: 'payer' }))),
        code(confirm(A, p.id)),
      ]);
      expect(merged, `round ${round}`).toBe('ok');
      expect(['ok', 'deal_party_is_primary', 'record_merged'], `round ${round}: ${addKeep}`).toContain(
        addKeep,
      );
      expect(addThird, `round ${round}`).toBe('ok');
      expect(await primaryOf(A, dup.d.id), `round ${round}`).toBe(keep.id);
      const left = await partyContacts(A, dup.d.id);
      expect(left, `round ${round}`).toEqual([third.id]); // the survivor is the primary, never also a party
      const drift = await q<{ n: number }>(
        A,
        sql`select count(*)::int as n from deal.deal d
              join inquiry.inquiry i on i.tenant_id = d.tenant_id and i.id = d.inquiry_id
             where d.primary_contact_id <> i.contact_id
                or exists (select 1 from deal.deal_party x where x.deal_id = d.id and x.contact_id = d.primary_contact_id)`,
      );
      expect(drift[0]?.n, `round ${round}`).toBe(0);
    }
  });

  it('the merge cascade runs alongside concurrent Deal reads and creates without corrupting the primary', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await dealOf(A, `Race Create Dup ${round}`);
      const keep = await person(A, `Race Create Keep ${round}`);
      const dupI2 = await inquiry(A, dup.p.id);
      const p = await propose(A, dup.p.id, keep.id);
      const [created, merged] = await Promise.all([
        code(run(A, (c) => createDeal(c, { inquiryId: dupI2.id, amountMinor: 5, currency: 'AED' } as never))),
        code(confirm(A, p.id)),
      ]);
      expect(merged, `round ${round}`).toBe('ok');
      // either the Deal came first and the cascade moved it, or it was refused (or made) after the merge
      expect(['ok', 'record_merged'], `round ${round}: ${created}`).toContain(created);
      const primaries = await q<{ p: string }>(
        A,
        sql`select primary_contact_id as p from deal.deal where inquiry_id in (${dup.i.id}, ${dupI2.id})`,
      );
      expect(new Set(primaries.map((r) => r.p)), `round ${round}`).toEqual(new Set([keep.id]));
    }
  });

  it('two closes of one Deal at once: exactly one wins', async () => {
    for (let round = 0; round < 5; round++) {
      const { d } = await dealOf(A, `Race Close Lead ${round}`);
      const results = await Promise.all([
        code(run(A, (c) => closeDeal(c, d.id, { outcome: 'won' } as never))),
        code(run(A, (c) => closeDeal(c, d.id, { outcome: 'lost', lostReason: 'price' } as never))),
      ]);
      expect(
        results.filter((r) => r === 'ok'),
        `round ${round}: ${results}`,
      ).toHaveLength(1);
      expect(
        results.filter((r) => r !== 'ok'),
        `round ${round}`,
      ).toEqual(['deal_closed']);
      const row = await q<{ version: number; n: number }>(
        A,
        sql`select version, (select count(*)::int from platform.audit_log a
                              where a.entity_id = d.id and a.action = 'deal.closed') as n
              from deal.deal d where d.id = ${d.id}`,
      );
      expect(row, `round ${round}`).toEqual([{ version: 2, n: 1 }]);
      // the same with one expected version: one wins, the other is stale (or sees it closed)
      const { d: d2 } = await dealOf(A, `Race Close Versioned ${round}`);
      const versioned = await Promise.all([
        code(run(A, (c) => closeDeal(c, d2.id, { outcome: 'won', expectedVersion: 1 } as never))),
        code(run(A, (c) => closeDeal(c, d2.id, { outcome: 'won', expectedVersion: 1 } as never))),
      ]);
      expect(
        versioned.filter((r) => r === 'ok'),
        `round ${round}: ${versioned}`,
      ).toHaveLength(1);
      expect(['stale', 'deal_closed']).toContain(versioned.find((r) => r !== 'ok'));
    }
  });

  // M1-21: updateDeal, closeDeal, reopenDeal and the subject-link changes lock the primary Contact FOR SHARE and then
  // the Deal (the order of the Deal Party code), so they cannot deadlock with a merge (Contact FOR UPDATE, then the
  // ON UPDATE CASCADE onto the Deal) or an erasure (Contact FOR UPDATE).
  it('updateDeal racing a confirmed merge of the Deal’s primary Contact: no deadlock, no 5xx; the Deal ends on the survivor', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await dealOf(A, `Race Update Dup ${round}`);
      const keep = await person(A, `Race Update Keep ${round}`);
      const p = await propose(A, dup.p.id, keep.id);
      const [one, two, merged] = await Promise.all([
        code(run(A, (c) => updateDeal(c, dup.d.id, { amountMinor: 111_000 } as never))),
        code(run(A, (c) => updateDeal(c, dup.d.id, { amountMinor: 222_000 } as never))),
        code(confirm(A, p.id)),
      ]);
      expect(merged, `round ${round}`).toBe('ok');
      for (const r of [one, two])
        expect(['ok', 'record_merged'], `round ${round}: ${[one, two]}`).toContain(r);
      expect(await primaryOf(A, dup.d.id), `round ${round}`).toBe(keep.id);
      const row = await q<{ amount_minor: number; version: number }>(
        A,
        sql`select amount_minor, version from deal.deal where id = ${dup.d.id}`,
      );
      const wrote = [one === 'ok' ? 111_000 : null, two === 'ok' ? 222_000 : null].filter((x) => x !== null);
      // an update that answered ok is in the row (the last one to commit wins); none ok leaves the original amount
      expect(wrote.length === 0 ? [90_000] : wrote, `round ${round}: ${[one, two]}`).toContain(
        Number(row[0]?.amount_minor),
      );
      // after the merge the Deal is reachable only through the survivor: the loser's Deal list is empty
      const own = await q<{ n: number }>(
        A,
        sql`select count(*)::int as n from deal.deal where primary_contact_id = ${dup.p.id}`,
      );
      expect(own[0]?.n, `round ${round}`).toBe(0);
    }
  });

  it('closeDeal racing an erasure of the Deal’s primary Contact: no deadlock, no 5xx; a lost race leaves the Deal exactly as it was', async () => {
    for (let round = 0; round < 5; round++) {
      const { p, d } = await dealOf(A, `Race Erase Close Lead ${round}`);
      const [closed, erased] = await Promise.all([
        code(run(A, (c) => closeDeal(c, d.id, { outcome: 'won' } as never))),
        code(erase(A, p.id)),
      ]);
      expect(erased, `round ${round}`).toBe('ok');
      expect(['ok', 'record_erased', 'not_found'], `round ${round}: ${closed}`).toContain(closed);
      await drainD();
      const row = await q<{ outcome: string; version: number; primary_contact_id: string }>(
        A,
        sql`select outcome, version, primary_contact_id from deal.deal where id = ${d.id}`,
      );
      // the Deal is never deleted or re-pointed by an erasure (amendment E)
      expect(row[0]?.primary_contact_id, `round ${round}`).toBe(p.id);
      if (closed === 'ok') expect(row[0], `round ${round}`).toMatchObject({ outcome: 'won', version: 2 });
      else expect(row[0], `round ${round}: ${closed}`).toMatchObject({ outcome: 'open', version: 1 });
      // a close after the erasure has committed is refused (410 during the lag, then 404): an erased Contact's Deal
      // is not changed. This is what fails when the Contact lock is missing, because then the close always wins.
      const settled = await dealOf(A, `Race Erase Settled Lead ${round}`);
      expect(await code(erase(A, settled.p.id)), `round ${round}`).toBe('ok');
      const after = await code(run(A, (c) => closeDeal(c, settled.d.id, { outcome: 'won' } as never)));
      expect(['record_erased', 'not_found'], `round ${round}: ${after}`).toContain(after);
      const kept = await q(A, sql`select outcome, version from deal.deal where id = ${settled.d.id}`);
      expect(kept, `round ${round}`).toEqual([{ outcome: 'open', version: 1 }]);
    }
  });
});
