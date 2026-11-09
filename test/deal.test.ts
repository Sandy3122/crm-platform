// Deal module (M1-14; PADR-014 amendments A and B, PADR-017 Stage 04, PADR-040): a Deal belongs to one Inquiry and
// has exactly one primary Contact — the Inquiry's Contact — held by a composite foreign key with ON UPDATE CASCADE, so
// a Contact merge re-points it through inquiryMergeMover alone (THE headline test); open/won/lost with a lost-reason
// CODE; Deal Parties (a Contact or a Company, a plain role code, a platform visibility code) that are never the
// primary Contact and are unique per (deal, party, role) through UNIQUE NULLS NOT DISTINCT; generic subject links
// validated only through a vertical-registered validator; a merge moves parties, an erasure deletes an erased
// Contact's party rows and never touches the Deal. Synthetic data only.
//
// Written from the spec (scratchpad m1-14-spec.md) before the code. Assumed beyond the spec: getDeal(tx, id),
// listDealParties(tx, dealId), listSubjectLinks(tx, dealId) (reads take a tx like getInquiry); closeDeal(c, id,
// { outcome, lostReason?, expectedVersion? }); reopenDeal(c, id, { expectedVersion? }); updateDeal(c, id,
// { amountMinor?, currency?, assigneeMembershipId?, expectedVersion? }); removeDealParty / removeSubjectLink return a
// boolean; addSubjectLink(c, dealId, { subjectType, subjectId, role }). State is checked with SQL on the spec's columns.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompany, updateCompany } from '../src/modules/company/index.ts';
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

// a throwaway subject type for this file only: the subject is "a Contact row the caller's tenant can see" (RLS makes
// another tenant's id look unknown, as a real vertical's lookup would)
const SUBJECT = 'test.deal_unit_subject';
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
const deal = (tenant: T, inquiryId: string, extra: Record<string, unknown> = {}) =>
  run(tenant, (c) => createDeal(c, { inquiryId, amountMinor: 450_000, currency: 'AED', ...extra } as never));
/** a Contact, an Inquiry of theirs and a Deal on it */
const dealOf = async (tenant: T, name: string) => {
  const p = await person(tenant, name);
  const i = await inquiry(tenant, p.id);
  const d = await deal(tenant, i.id);
  return { p, i, d };
};
const merge = async (tenant: T, loserId: string, survivorId: string, movers: unknown[]) => {
  const p = await run(tenant, (c) => proposeMerge(c as ContactCtx, { loserId, survivorId }));
  return run(tenant, (c) => confirmMerge(c as ContactCtx, p.id, { movers: movers as never }));
};
const dealRow = async (tenant: T, id: string) =>
  (
    await q<{
      primary_contact_id: string;
      inquiry_id: string;
      location_id: string;
      outcome: string;
      closed_at: Date | null;
      lost_reason: string | null;
      outcome_reason: string | null;
      version: number;
    }>(
      tenant,
      sql`select primary_contact_id, inquiry_id, location_id, outcome, closed_at, lost_reason, outcome_reason, version
            from deal.deal where id = ${id}`,
    )
  )[0];
const parties = (tenant: T, dealId: string) =>
  q<{ contact_id: string | null; company_id: string | null; role: string; visibility: string }>(
    tenant,
    sql`select contact_id, company_id, role, visibility from deal.deal_party where deal_id = ${dealId}
         order by role, contact_id nulls last, company_id nulls last`,
  );
/** Deals whose primary Contact is not their Inquiry's Contact (must always be none) */
const primaryDrift = async (tenant: T) =>
  (
    await q<{ n: number }>(
      tenant,
      sql`select count(*)::int as n from deal.deal d
            join inquiry.inquiry i on i.tenant_id = d.tenant_id and i.id = d.inquiry_id
           where d.primary_contact_id <> i.contact_id`,
    )
  )[0]?.n;
/** party rows that duplicate their Deal's primary Contact (must always be none) */
const partyIsPrimary = async (tenant: T) =>
  (
    await q<{ n: number }>(
      tenant,
      sql`select count(*)::int as n from deal.deal_party p
            join deal.deal d on d.tenant_id = p.tenant_id and d.id = p.deal_id
           where p.contact_id = d.primary_contact_id`,
    )
  )[0]?.n;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof StaleDealVersion) return 'stale';
    if (e instanceof ProblemError) return e.code;
    const pg = (e as { code?: string }).code;
    if (pg === '40P01') return 'deadlock';
    throw e;
  }
};
/** the SQLSTATE of a refused statement */
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'deal', concurrency: 2 });
const drainD = async () => {
  for (let i = 0; i < 50; i++) if ((await pool().runOnce()).length === 0) return;
};
const ROLLBACK = new Error('rollback on purpose');

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Deal A', 'AE');
  B = await makeTenant(t.db, 'Deal B', 'IN');
  await run(A, (c) => ensureInquirySetup(c as InquiryCtx));
  await run(B, (c) => ensureInquirySetup(c as InquiryCtx));
});
afterAll(async () => {
  await t?.dispose();
});

describe('create, change, close and reopen', () => {
  it('createDeal takes the primary Contact from the Inquiry and its Location by default; feed and audit carry ids only', async () => {
    const { p, i, d } = await dealOf(A, 'Deal Lead Quarvenne');
    expect(d).toMatchObject({
      id: expect.any(String),
      inquiryId: i.id,
      primaryContactId: p.id,
      locationId: loc(A),
      currency: 'AED',
      outcome: 'open',
      closedAt: null,
      version: 1,
    });
    expect(Number(d.amountMinor)).toBe(450_000);
    expect(await dealRow(A, d.id)).toMatchObject({
      primary_contact_id: p.id,
      inquiry_id: i.id,
      location_id: loc(A),
      outcome: 'open',
      closed_at: null,
    });
    expect(await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id))).toMatchObject({ id: d.id });
    const feed = await q<{ entity_type: string; op: string }>(
      A,
      sql`select entity_type, op from platform.change_entry where entity_id = ${d.id}`,
    );
    expect(feed).toEqual([{ entity_type: 'deal', op: 'created' }]);
    const audit = await q<{ action: string; data: unknown }>(
      A,
      sql`select action, data from platform.audit_log where entity_id = ${d.id}`,
    );
    expect(audit.map((a) => a.action)).toEqual(['deal.created']);
    expect(JSON.stringify(audit)).not.toMatch(/Quarvenne/);
    const listed = await t.db.withTenant(A.tenantId, (tx) =>
      listDeals(tx, { limit: 200, locations: 'all' } as never),
    );
    expect(JSON.stringify(listed)).toContain(d.id);
  });

  it('refuses a negative amount, a malformed currency, an unknown Inquiry and an erased Contact’s Inquiry; nothing is written', async () => {
    const p = await person(A, 'Deal Refusals Lead');
    const i = await inquiry(A, p.id);
    await expect(deal(A, i.id, { amountMinor: -1 })).rejects.toThrow();
    await expect(deal(A, i.id, { currency: 'aed' })).rejects.toThrow();
    await expect(deal(A, i.id, { currency: 'DIRHAM' })).rejects.toThrow();
    expect(await code(deal(A, uuidv7()))).toBe('not_found');
    expect(await code(deal(A, 'not-a-uuid'))).toBe('not_found');
    const gone = await person(A, 'Deal Gone Lead');
    const gi = await inquiry(A, gone.id);
    await run(A, (c) => eraseContact(c as ContactCtx, gone.id, { keys, grants: ALL }));
    expect(await code(deal(A, gi.id))).toBe('record_erased');
    const n = await q<{ n: number }>(
      A,
      sql`select count(*)::int as n from deal.deal where inquiry_id in (${i.id}, ${gi.id})`,
    );
    expect(n[0]?.n).toBe(0);
  });

  it('updateDeal changes the amount with an expected version; a stale version is refused; inquiry and primary Contact are never writable', async () => {
    const { d } = await dealOf(A, 'Deal Update Lead');
    const changed = await run(A, (c) =>
      updateDeal(c, d.id, { amountMinor: 520_000, expectedVersion: 1 } as never),
    );
    expect(changed).toMatchObject({ version: 2 });
    expect(Number(changed.amountMinor)).toBe(520_000);
    expect(
      await code(run(A, (c) => updateDeal(c, d.id, { amountMinor: 1, expectedVersion: 1 } as never))),
    ).toBe('stale');
    const other = await person(A, 'Deal Update Other');
    const otherInquiry = await inquiry(A, other.id);
    // mutation cases: the application role has no update grant on either column
    expect(
      await pgCode(q(A, sql`update deal.deal set primary_contact_id = ${other.id} where id = ${d.id}`)),
    ).toBe('42501');
    expect(
      await pgCode(q(A, sql`update deal.deal set inquiry_id = ${otherInquiry.id} where id = ${d.id}`)),
    ).toBe('42501');
    expect((await dealRow(A, d.id))?.version).toBe(2);
  });

  it('close and reopen: won sets closed_at; lost needs a reason CODE; closing twice is deal_closed; reopen clears the outcome', async () => {
    const { d } = await dealOf(A, 'Deal Close Lead');
    const won = await run(A, (c) => closeDeal(c, d.id, { outcome: 'won' } as never));
    expect(won).toMatchObject({ outcome: 'won', version: 2 });
    const wonRow = await dealRow(A, d.id);
    expect(wonRow).toMatchObject({ outcome: 'won', lost_reason: null, outcome_reason: 'explicit' });
    expect(wonRow?.closed_at).not.toBeNull();
    expect(await code(run(A, (c) => closeDeal(c, d.id, { outcome: 'won' } as never)))).toBe('deal_closed');
    expect(
      await code(run(A, (c) => closeDeal(c, d.id, { outcome: 'lost', lostReason: 'price' } as never))),
    ).toBe('deal_closed');
    const reopened = await run(A, (c) => reopenDeal(c, d.id, {} as never));
    expect(reopened).toMatchObject({ outcome: 'open', version: 3 });
    expect(await dealRow(A, d.id)).toMatchObject({ outcome: 'open', closed_at: null, lost_reason: null });
    // lost without a reason, or with a reason that is not a code, is refused and changes nothing
    expect(await code(run(A, (c) => closeDeal(c, d.id, { outcome: 'lost' } as never)))).not.toBe('ok');
    await expect(
      run(A, (c) => closeDeal(c, d.id, { outcome: 'lost', lostReason: 'Went To Another Clinic' } as never)),
    ).rejects.toThrow();
    expect((await dealRow(A, d.id))?.outcome).toBe('open');
    await run(A, (c) => closeDeal(c, d.id, { outcome: 'lost', lostReason: 'price' } as never));
    expect(await dealRow(A, d.id)).toMatchObject({ outcome: 'lost', lost_reason: 'price' });
    const audit = await q<{ action: string }>(
      A,
      sql`select action from platform.audit_log where entity_id = ${d.id} order by at, id`,
    );
    expect(audit.map((a) => a.action).filter((a) => a === 'deal.closed')).toHaveLength(2);
  });

  it('the database keeps the outcome consistent (mutation cases, written directly)', async () => {
    const { d } = await dealOf(A, 'Deal Check Lead');
    const now = clock.now();
    // open with a closed_at, won without one, lost without a reason, an unknown outcome, a non-code reason
    for (const stmt of [
      sql`update deal.deal set closed_at = ${now} where id = ${d.id}`,
      sql`update deal.deal set outcome = 'won' where id = ${d.id}`,
      sql`update deal.deal set outcome = 'lost', closed_at = ${now}, lost_reason = null where id = ${d.id}`,
      sql`update deal.deal set outcome = 'paused', closed_at = ${now} where id = ${d.id}`,
      sql`update deal.deal set outcome = 'lost', closed_at = ${now}, lost_reason = 'Has Spaces' where id = ${d.id}`,
      sql`update deal.deal set outcome_reason = 'inactivity', outcome = 'lost', closed_at = ${now}, lost_reason = 'price' where id = ${d.id}`,
      sql`update deal.deal set amount_minor = -5 where id = ${d.id}`,
      sql`update deal.deal set currency = 'usd' where id = ${d.id}`,
    ])
      expect(await pgCode(q(A, stmt))).toBe('23514');
    expect((await dealRow(A, d.id))?.outcome).toBe('open');
  });

  it('a closed Deal’s parties and subject links are read-only until it is reopened (deal_closed)', async () => {
    const { d } = await dealOf(A, 'Deal Readonly Lead');
    const guardian = await person(A, 'Deal Readonly Guardian');
    const party = await run(A, (c) => addDealParty(c, d.id, { contactId: guardian.id, role: 'guardian' }));
    await run(A, (c) => closeDeal(c, d.id, { outcome: 'won' } as never));
    const payer = await person(A, 'Deal Readonly Payer');
    expect(await code(run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'payer' })))).toBe(
      'deal_closed',
    );
    expect(await code(run(A, (c) => removeDealParty(c, d.id, party.id)))).toBe('deal_closed');
    expect(
      await code(
        run(A, (c) =>
          addSubjectLink(c, d.id, { subjectType: SUBJECT, subjectId: payer.id, role: 'subject' }),
        ),
      ),
    ).toBe('deal_closed');
    expect(await parties(A, d.id)).toEqual([
      { contact_id: guardian.id, company_id: null, role: 'guardian', visibility: 'none' },
    ]);
    await run(A, (c) => reopenDeal(c, d.id, {} as never));
    expect(await code(run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'payer' })))).toBe(
      'ok',
    );
  });
});

describe('exactly one primary Contact', () => {
  it('HEADLINE: merging two Contacts whose Inquiries each have a Deal re-points BOTH Deals’ primary Contact through the ON UPDATE CASCADE key alone — only inquiryMergeMover runs (5 rounds)', async () => {
    // Mutation argument: with the key's default NO ACTION instead of ON UPDATE CASCADE, inquiryMergeMover's update of
    // inquiry.contact_id would fail with 23503 (the loser's Deal still points at the old (inquiry, contact) pair), so
    // this merge would not succeed. A green merge with no Deal mover is the cascade at work.
    for (let round = 0; round < 5; round++) {
      const dup = await dealOf(A, `Cascade Dup ${round}`);
      const keep = await dealOf(A, `Cascade Keep ${round}`);
      // a second Inquiry and Deal on the loser, so "every Deal of the loser" is more than one row
      const dupI2 = await inquiry(A, dup.p.id);
      const dupD2 = await deal(A, dupI2.id);
      const done = await merge(A, dup.p.id, keep.p.id, [inquiryMergeMover]);
      expect(done.moved).toMatchObject({ inquiries: 2 });
      expect(Object.keys(done.moved ?? {}).filter((k) => /deal|primary/i.test(k))).toEqual([]);
      for (const id of [dup.d.id, dupD2.id, keep.d.id])
        expect((await dealRow(A, id))?.primary_contact_id, `round ${round} deal ${id}`).toBe(keep.p.id);
      expect((await dealRow(A, dup.d.id))?.inquiry_id).toBe(dup.i.id); // inquiry_id itself never changes
      expect(await primaryDrift(A)).toBe(0);
      expect(
        (await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, dup.d.id)))?.primaryContactId,
        `round ${round}`,
      ).toBe(keep.p.id);
    }
  });

  it('the same cascade holds whichever order the movers run in (both movers, both orders)', async () => {
    for (const movers of [
      [inquiryMergeMover, dealMergeMover],
      [dealMergeMover, inquiryMergeMover],
    ]) {
      const dup = await dealOf(A, 'Order Dup');
      const keep = await dealOf(A, 'Order Keep');
      await merge(A, dup.p.id, keep.p.id, movers);
      expect((await dealRow(A, dup.d.id))?.primary_contact_id).toBe(keep.p.id);
      expect((await dealRow(A, keep.d.id))?.primary_contact_id).toBe(keep.p.id);
      expect(await primaryDrift(A)).toBe(0);
    }
  });

  it('mutation: with the same key as NO ACTION instead of ON UPDATE CASCADE, the merge’s Inquiry update is refused (rolled back)', async () => {
    const dup = await dealOf(A, 'Mutation Cascade Dup');
    const keep = await person(A, 'Mutation Cascade Keep');
    const c = await t.raw('postgres');
    const fk = (
      await c.query<{ name: string }>(
        `select conname::text as name from pg_constraint
          where contype = 'f' and conrelid = 'deal.deal'::regclass and confrelid = 'inquiry.inquiry'::regclass`,
      )
    ).rows[0]?.name as string;
    expect(fk).toBeTruthy();
    // the statement inquiryMergeMover runs, with the key broken on purpose inside a transaction that is rolled back
    const attempt = async (mutate: boolean) => {
      await c.query('begin');
      try {
        if (mutate) {
          await c.query(`alter table deal.deal drop constraint ${fk}`);
          await c.query(
            `alter table deal.deal add constraint ${fk} foreign key (tenant_id, inquiry_id, primary_contact_id)
               references inquiry.inquiry (tenant_id, id, contact_id)`,
          );
        }
        await c.query('update inquiry.inquiry set contact_id = $1 where id = $2', [keep.id, dup.i.id]);
        const r = await c.query<{ p: string }>(
          'select primary_contact_id as p from deal.deal where id = $1',
          [dup.d.id],
        );
        return r.rows[0]?.p;
      } catch (e) {
        return (e as { code?: string }).code ?? String(e);
      } finally {
        await c.query('rollback');
      }
    };
    expect(await attempt(true)).toBe('23503');
    expect(await attempt(false)).toBe(keep.id); // the real key: the same update cascades
    expect((await dealRow(A, dup.d.id))?.primary_contact_id).toBe(dup.p.id); // both rolled back
  });

  it('the key is the database’s: one composite key onto inquiry_contact_uq with ON UPDATE CASCADE; a mismatched primary is refused', async () => {
    const c = await t.raw('postgres');
    const fks = (
      await c.query<{ confupdtype: string; pairs: string[] }>(
        `select c.confupdtype::text as confupdtype,
                array(select a.attname::text || '->' || b.attname::text
                        from unnest(c.conkey, c.confkey) as k(src, dst)
                        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.src
                        join pg_attribute b on b.attrelid = c.confrelid and b.attnum = k.dst
                       order by 1) as pairs
           from pg_constraint c
          where c.contype = 'f' and c.conrelid = 'deal.deal'::regclass and c.confrelid = 'inquiry.inquiry'::regclass`,
      )
    ).rows;
    // exactly one key to the Inquiry, never a plain (tenant_id, id) one beside it
    expect(fks).toEqual([
      {
        confupdtype: 'c',
        pairs: ['inquiry_id->id', 'primary_contact_id->contact_id', 'tenant_id->tenant_id'],
      },
    ]);
    const uq = (
      await c.query<{ cols: string[]; contype: string }>(
        `select c.contype::text as contype,
                array(select a.attname::text from unnest(c.conkey) with ordinality k(n, o)
                        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.o) as cols
           from pg_constraint c where c.conrelid = 'inquiry.inquiry'::regclass and c.conname = 'inquiry_contact_uq'`,
      )
    ).rows;
    expect(uq).toEqual([{ contype: 'u', cols: ['tenant_id', 'id', 'contact_id'] }]);

    // a Deal whose primary differs from its Inquiry's Contact cannot exist, even written directly
    const p = await person(A, 'Key Mismatch Lead');
    const other = await person(A, 'Key Mismatch Other');
    const i = await inquiry(A, p.id);
    const now = clock.now();
    const insert = (primary: string) =>
      q(
        A,
        sql`insert into deal.deal (inquiry_id, primary_contact_id, location_id, amount_minor, currency, created_at, updated_at)
            values (${i.id}, ${primary}, ${loc(A)}, 100, 'AED', ${now}, ${now})`,
      );
    expect(await pgCode(insert(other.id))).toBe('23503');
    expect(await pgCode(insert(p.id))).toBe('ok'); // the same statement with the right primary is accepted
    expect(await primaryDrift(A)).toBe(0);
  });

  it('a party never duplicates the primary after a merge: the survivor was a party of the loser’s Deal, or the loser a party of the survivor’s Deal', async () => {
    for (const movers of [
      [inquiryMergeMover, dealMergeMover],
      [dealMergeMover, inquiryMergeMover],
    ]) {
      // case 1: the loser's Deal lists the survivor as guardian; the cascade makes the survivor its primary
      const dup = await dealOf(A, 'Party Primary Dup');
      const keep = await person(A, 'Party Primary Keep');
      await run(A, (c) => addDealParty(c, dup.d.id, { contactId: keep.id, role: 'guardian' }));
      await merge(A, dup.p.id, keep.id, movers);
      expect((await dealRow(A, dup.d.id))?.primary_contact_id).toBe(keep.id);
      expect((await parties(A, dup.d.id)).filter((x) => x.contact_id === keep.id)).toEqual([]);
      // case 2: the survivor's Deal lists the loser as payer; the mover would land the row on the primary
      const keep2 = await dealOf(A, 'Party Primary Keep Two');
      const dup2 = await person(A, 'Party Primary Dup Two');
      await run(A, (c) => addDealParty(c, keep2.d.id, { contactId: dup2.id, role: 'payer' }));
      await merge(A, dup2.id, keep2.p.id, movers);
      expect(await parties(A, keep2.d.id)).toEqual([]);
      expect(await partyIsPrimary(A)).toBe(0);
    }
  });
});

describe('Deal Parties', () => {
  it('a Contact or a Company is a party with a role code and visibility none by default; the primary Contact is refused (deal_party_is_primary)', async () => {
    const { p, d } = await dealOf(A, 'Party Lead Ostravel');
    const guardian = await person(A, 'Party Guardian Ostravel');
    const insurer = await company(A, 'Party Insurer Co');
    await run(A, (c) => addDealParty(c, d.id, { contactId: guardian.id, role: 'guardian' }));
    await run(A, (c) =>
      addDealParty(c, d.id, { companyId: insurer.id, role: 'insurer', visibility: 'own_data_only' }),
    );
    expect(await parties(A, d.id)).toEqual([
      { contact_id: guardian.id, company_id: null, role: 'guardian', visibility: 'none' },
      { contact_id: null, company_id: insurer.id, role: 'insurer', visibility: 'own_data_only' },
    ]);
    const listed = await t.db.withTenant(A.tenantId, (tx) => listDealParties(tx, d.id));
    expect(listed).toHaveLength(2);
    expect(await code(run(A, (c) => addDealParty(c, d.id, { contactId: p.id, role: 'payer' })))).toBe(
      'deal_party_is_primary',
    );
    expect(await parties(A, d.id)).toHaveLength(2);
    // the accepted application-only gap: a CHECK cannot read another row, so a direct insert is not refused by the
    // database (the command is the guard). Rolled back so the invariant counts stay clean.
    const direct = await pgCode(
      t.db.withTenant(A.tenantId, async (tx) => {
        await sql`insert into deal.deal_party (deal_id, contact_id, role, created_at)
                  values (${d.id}, ${p.id}, 'payer', ${clock.now()})`.execute(tx.db);
        throw ROLLBACK;
      }),
    );
    expect(direct).toBe(String(ROLLBACK));
    expect(await partyIsPrimary(A)).toBe(0);
  });

  it('refuses an archived Company (company_archived), an unknown party, both or neither party, a free-text role and an unbuilt visibility', async () => {
    const { d } = await dealOf(A, 'Party Refusal Lead');
    const co = await company(A, 'Party Archived Co');
    await run(A, (c) => updateCompany(c as ContactCtx, co.id, { archived: true }));
    expect(await code(run(A, (c) => addDealParty(c, d.id, { companyId: co.id, role: 'insurer' })))).toBe(
      'company_archived',
    );
    expect(await code(run(A, (c) => addDealParty(c, d.id, { contactId: uuidv7(), role: 'payer' })))).toBe(
      'not_found',
    );
    expect(await code(run(A, (c) => addDealParty(c, d.id, { companyId: uuidv7(), role: 'payer' })))).toBe(
      'not_found',
    );
    const x = await person(A, 'Party Refusal Contact');
    const live = await company(A, 'Party Refusal Live Co');
    for (const bad of [
      { contactId: x.id, companyId: live.id, role: 'payer' },
      { role: 'payer' },
      { contactId: x.id, role: 'Free Text Role' },
      { contactId: x.id, role: 'payer', visibility: 'financial_summary' },
    ])
      await expect(
        run(A, (c) => addDealParty(c, d.id, bad as never)),
        JSON.stringify(bad),
      ).rejects.toThrow();
    expect(await parties(A, d.id)).toEqual([]);
  });

  it('adding the same (deal, party, role) again changes the visibility, not a second row; another role is a second row', async () => {
    const { d } = await dealOf(A, 'Party Repeat Lead');
    const payer = await person(A, 'Party Repeat Payer');
    await run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'payer' }));
    await run(A, (c) =>
      addDealParty(c, d.id, { contactId: payer.id, role: 'payer', visibility: 'own_data_only' }),
    );
    expect(await parties(A, d.id)).toEqual([
      { contact_id: payer.id, company_id: null, role: 'payer', visibility: 'own_data_only' },
    ]);
    await run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'guardian' }));
    expect((await parties(A, d.id)).map((r) => r.role)).toEqual(['guardian', 'payer']);
  });

  it('a real party or subject change bumps the Deal’s version and feed; a true no-op bumps neither', async () => {
    const { d } = await dealOf(A, 'Party Version Lead');
    const payer = await person(A, 'Party Version Payer');
    const current = async () =>
      (await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id)))?.version as number;
    const before1 = await current();
    const added = await run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'payer' }));
    const afterAdd = await current();
    expect(afterAdd).toBe(before1 + 1); // a real add bumps the version
    const sameAgain = await run(A, (c) => addDealParty(c, d.id, { contactId: payer.id, role: 'payer' }));
    expect(await current()).toBe(afterAdd); // re-adding the SAME party, role and visibility bumps nothing
    expect(sameAgain.id).toBe(added.id);
    await run(A, (c) =>
      addDealParty(c, d.id, { contactId: payer.id, role: 'payer', visibility: 'own_data_only' }),
    );
    const afterVisibility = await current();
    expect(afterVisibility).toBe(afterAdd + 1); // a real visibility change bumps the version
    await run(A, (c) => removeDealParty(c, d.id, added.id));
    expect(await current()).toBe(afterVisibility + 1); // a real removal bumps the version
    const removedAgain = await run(A, (c) => removeDealParty(c, d.id, added.id));
    expect(removedAgain).toBe(false);
    expect(await current()).toBe(afterVisibility + 1); // removing an already-gone party bumps nothing
    // every version actually reached a distinct feed entry (PADR-043: ordered-by-version receivers never drop one)
    const feedVersions = (
      await q<{ entity_version: string }>(
        A,
        sql`select entity_version from platform.change_entry where entity_id = ${d.id} order by entity_version`,
      )
    ).map((r) => Number(r.entity_version));
    expect(new Set(feedVersions).size).toBe(feedVersions.length);
  });

  it('the database refuses a duplicate party row directly (UNIQUE NULLS NOT DISTINCT) and a row with both or neither party', async () => {
    const { d } = await dealOf(A, 'Party Unique Lead');
    const x = await person(A, 'Party Unique Contact');
    const co = await company(A, 'Party Unique Co');
    const now = clock.now();
    const ins = (contactId: string | null, companyId: string | null, role = 'payer') =>
      q(
        A,
        sql`insert into deal.deal_party (deal_id, contact_id, company_id, role, created_at)
            values (${d.id}, ${contactId}, ${companyId}, ${role}, ${now})`,
      );
    expect(await pgCode(ins(x.id, null))).toBe('ok');
    // a plain UNIQUE would accept this second row because company_id is null in both
    expect(await pgCode(ins(x.id, null))).toBe('23505');
    expect(await pgCode(ins(null, co.id))).toBe('ok');
    expect(await pgCode(ins(null, co.id))).toBe('23505');
    expect(await pgCode(ins(x.id, co.id, 'other'))).toBe('23514');
    expect(await pgCode(ins(null, null, 'other'))).toBe('23514');
    expect(await pgCode(ins(x.id, null, 'Bad Role'))).toBe('23514');
    expect(await parties(A, d.id)).toHaveLength(2);
    const c = await t.raw('postgres');
    const idx = await c.query<{ n: number }>(
      `select count(*)::int as n from pg_index i
        where i.indrelid = 'deal.deal_party'::regclass and i.indisunique and i.indnullsnotdistinct`,
    );
    expect(idx.rows[0]?.n).toBe(1);
  });

  it('removeDealParty deletes the row once; audit rows carry ids and role codes, never names', async () => {
    const { d } = await dealOf(A, 'Party Remove Lead');
    const g = await person(A, 'Party Remove Wexhollow');
    const party = await run(A, (c) => addDealParty(c, d.id, { contactId: g.id, role: 'guardian' }));
    expect(await run(A, (c) => removeDealParty(c, d.id, party.id))).toBe(true);
    expect(await run(A, (c) => removeDealParty(c, d.id, party.id))).toBe(false);
    expect(await parties(A, d.id)).toEqual([]);
    const audit = await q<{ action: string; data: unknown }>(
      A,
      sql`select action, data from platform.audit_log where entity_id = ${d.id} order by at, id`,
    );
    expect(audit.map((a) => a.action)).toEqual(['deal.created', 'deal.party_added', 'deal.party_removed']);
    expect(JSON.stringify(audit)).toContain('guardian');
    expect(JSON.stringify(audit)).not.toMatch(/Wexhollow/);
    const feed = await q<{ entity_type: string; op: string }>(
      A,
      sql`select entity_type, op from platform.change_entry where entity_id = ${d.id} order by 1, 2`,
    );
    expect(feed.every((f) => f.entity_type === 'deal')).toBe(true);
    expect(feed.filter((f) => f.op === 'updated').length).toBeGreaterThanOrEqual(2);
  });
});

describe('subject links (the vertical seam)', () => {
  it('an unregistered subject type is refused like an unknown record (subject_type_unknown) and nothing is written', async () => {
    const { d, p } = await dealOf(A, 'Subject Unknown Lead');
    expect(
      await code(
        run(A, (c) =>
          addSubjectLink(c, d.id, { subjectType: 'test.never_registered', subjectId: p.id, role: 'subject' }),
        ),
      ),
    ).toBe('subject_type_unknown');
    const n = await q<{ n: number }>(
      A,
      sql`select count(*)::int as n from deal.subject_link where deal_id = ${d.id}`,
    );
    expect(n[0]?.n).toBe(0);
  });

  it('a registered validator accepts its tenant’s subject and refuses another tenant’s exactly like an unknown one; unlink once', async () => {
    const { d } = await dealOf(A, 'Subject Lead Mirevast');
    const mine = await person(A, 'Subject Own A');
    const theirs = await person(B, 'Subject Foreign B');
    const currentVersion = async () =>
      (await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id)))?.version as number;
    const beforeLink = await currentVersion();
    const link = await run(A, (c) =>
      addSubjectLink(c, d.id, { subjectType: SUBJECT, subjectId: mine.id, role: 'subject' }),
    );
    expect(link).toMatchObject({ id: expect.any(String) });
    expect(await currentVersion()).toBe(beforeLink + 1); // a real link bumps the Deal's version
    const rows = await q(
      A,
      sql`select subject_type, subject_id, role from deal.subject_link where deal_id = ${d.id}`,
    );
    expect(rows).toEqual([{ subject_type: SUBJECT, subject_id: mine.id, role: 'subject' }]);
    expect(await t.db.withTenant(A.tenantId, (tx) => listSubjectLinks(tx, d.id))).toHaveLength(1);
    const errOf = async (subjectId: string) => {
      try {
        await run(A, (c) => addSubjectLink(c, d.id, { subjectType: SUBJECT, subjectId, role: 'subject' }));
        return 'ok';
      } catch (e) {
        if (!(e instanceof ProblemError)) throw e;
        return JSON.stringify({ code: e.code, extra: e.extra ?? null, message: e.message });
      }
    };
    const foreign = await errOf(theirs.id);
    const unknown = await errOf(uuidv7());
    expect(JSON.parse(foreign).code).toBe('subject_not_found');
    expect(foreign).toBe(unknown);
    await expect(
      run(A, (c) =>
        addSubjectLink(c, d.id, { subjectType: 'Bad Type', subjectId: mine.id, role: 'subject' }),
      ),
    ).rejects.toThrow();
    const beforeUnlink = await currentVersion();
    expect(await run(A, (c) => removeSubjectLink(c, d.id, link.id))).toBe(true);
    expect(await currentVersion()).toBe(beforeUnlink + 1); // a real unlink bumps the Deal's version
    expect(await run(A, (c) => removeSubjectLink(c, d.id, link.id))).toBe(false);
    expect(await currentVersion()).toBe(beforeUnlink + 1); // unlinking an already-gone link bumps nothing
    const audit = await q<{ action: string; data: unknown }>(
      A,
      sql`select action, data from platform.audit_log where entity_id = ${d.id} order by at, id`,
    );
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['deal.subject_linked', 'deal.subject_unlinked']),
    );
    expect(JSON.stringify(audit)).not.toMatch(/Mirevast|Subject Own/);
  });
});

describe('merge and erasure', () => {
  it('a merge moves the loser’s party rows to the survivor; a duplicate (same deal and role) collapses into one', async () => {
    const { d } = await dealOf(A, 'Move Parties Lead');
    const dup = await person(A, 'Move Parties Dup');
    const keep = await person(A, 'Move Parties Keep');
    await run(A, (c) => addDealParty(c, d.id, { contactId: dup.id, role: 'guardian' }));
    await run(A, (c) =>
      addDealParty(c, d.id, { contactId: keep.id, role: 'guardian', visibility: 'own_data_only' }),
    );
    await run(A, (c) => addDealParty(c, d.id, { contactId: dup.id, role: 'payer' }));
    const beforeMerge = await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id));
    const done = await merge(A, dup.id, keep.id, [inquiryMergeMover, dealMergeMover]);
    expect(done.moved).toMatchObject({ deal_parties: expect.any(Number) });
    expect(done.moved?.deal_parties).toBeGreaterThanOrEqual(1);
    expect(await parties(A, d.id)).toEqual([
      { contact_id: keep.id, company_id: null, role: 'guardian', visibility: 'own_data_only' },
      { contact_id: keep.id, company_id: null, role: 'payer', visibility: 'none' },
    ]);
    // the Deal's primary Contact is neither dup nor keep: the version/feed bump here can only come from the
    // mover tracking every touched Deal by its party rows, not from the primary-contact cascade path.
    const afterMerge = await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id));
    expect(afterMerge?.version).toBeGreaterThan(beforeMerge?.version as number);
    const feed = await q<{ entity_version: string }>(
      A,
      sql`select entity_version from platform.change_entry where entity_id = ${d.id} order by entity_version`,
    );
    const feedVersions = feed.map((f) => Number(f.entity_version));
    expect(feedVersions).toContain(afterMerge?.version);
    expect(new Set(feedVersions).size).toBe(feedVersions.length); // every version reached exactly one feed entry
  });

  it('erasing a party Contact deletes its party rows (a scan of the deal tables finds its id before, not after); the Deal and its Company party stay; an erased primary stays referenced as the tombstone', async () => {
    const { p, d } = await dealOf(A, 'Erase Deal Lead');
    const gone = await person(A, 'Erase Party Velloran');
    const co = await company(A, 'Erase Party Insurer');
    await run(A, (c) => addDealParty(c, d.id, { contactId: gone.id, role: 'guardian' }));
    await run(A, (c) => addDealParty(c, d.id, { companyId: co.id, role: 'insurer' }));
    const scanDeal = async (needle: string) => {
      const c = await t.raw('postgres');
      const tables = (
        await c.query<{ name: string }>(
          `select format('%I.%I', n.nspname, c.relname) as name from pg_class c
             join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname = 'deal'`,
        )
      ).rows;
      const hits: Record<string, number> = {};
      for (const { name } of tables) {
        const r = await c.query<{ n: string }>(
          `select count(*)::text as n from ${name} x where strpos(x::text, $1) > 0`,
          [needle],
        );
        if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
      }
      return hits;
    };
    // the scan is trusted because it finds the id first
    expect(Object.keys(await scanDeal(gone.id))).toContain('deal.deal_party');
    const beforeErasure = await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id));
    await run(A, (c) =>
      eraseContact(c as ContactCtx, gone.id, {
        keys,
        grants: ALL,
        hooks: [inquiryErasureHook, dealErasureHook],
      }),
    );
    await drainD();
    expect(await scanDeal(gone.id)).toEqual({});
    expect(await parties(A, d.id)).toEqual([
      { contact_id: null, company_id: co.id, role: 'insurer', visibility: 'none' },
    ]);
    const before = await dealRow(A, d.id);
    expect(before).toMatchObject({ primary_contact_id: p.id, outcome: 'open' });
    // "gone" was only a party, never the Deal's primary: this bump can only come from the erasure hook
    // tracking every Deal touched by a deleted party row, not from the primary-contact tombstone path.
    const afterErasure = await t.db.withTenant(A.tenantId, (tx) => getDeal(tx, d.id));
    expect(afterErasure?.version).toBeGreaterThan(beforeErasure?.version as number);
    const feedAfterPartyErasure = await q<{ entity_version: string }>(
      A,
      sql`select entity_version from platform.change_entry where entity_id = ${d.id} order by entity_version`,
    );
    expect(feedAfterPartyErasure.map((f) => Number(f.entity_version))).toContain(afterErasure?.version);
    const audit = await q<{ data: unknown }>(
      A,
      sql`select data from platform.audit_log where action = 'contact.erasure_hooks'`,
    );
    expect(JSON.stringify(audit)).toMatch(/deal/);
    expect(JSON.stringify(audit)).not.toMatch(/Velloran/);

    // the primary Contact erased: the Deal keeps pointing at the anonymised tombstone (as Inquiry does)
    await run(A, (c) =>
      eraseContact(c as ContactCtx, p.id, {
        keys,
        grants: ALL,
        hooks: [inquiryErasureHook, dealErasureHook],
      }),
    );
    await drainD();
    expect(await dealRow(A, d.id)).toMatchObject({ primary_contact_id: p.id, outcome: 'open' });
    const tomb = await q<{ status: string }>(A, sql`select status from contact.contact where id = ${p.id}`);
    expect(tomb).toEqual([{ status: 'erased' }]);
    expect((await parties(A, d.id)).map((r) => r.company_id)).toEqual([co.id]);
  });
});
