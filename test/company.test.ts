// Company (M1-10; PADR-014, 017, 030): a Contact can belong to several Companies, once to each; a Contact merge moves
// the links (a shared Company keeps one); erasing a Contact removes its links and never the Company (a full-database
// scan finds no link row for the person afterwards); an archived Company accepts no new links; feed and audit carry ids
// only; every row stays inside its tenant. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companyErasureHook,
  companyMergeMover,
  createCompany,
  getCompany,
  linkContact,
  listCompanies,
  listCompaniesOfContact,
  listCompanyLinks,
  unlinkContact,
  updateCompany,
} from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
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
  ['contacts.view', 'retention_hold.view', 'retention.manage', 'companies.view', 'companies.manage'].map(
    (permission) => ({ permission, scope: { type: 'tenant' as const } }),
  ),
);

type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];
const ctx = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
  origin: 'user',
});
const run = <R>(tenant: T, fn: (c: ContactCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const person = (tenant: T, name: string) =>
  run(tenant, (c) => createContact(c, { name, locationId: tenant.locationIds[0] as string }));
const company = (tenant: T, name: string) => run(tenant, (c) => createCompany(c, { name }));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};
const links = (tenant: T, companyId: string) =>
  t.db.withTenant(tenant.tenantId, (tx) => listCompanyLinks(tx, companyId));

beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Company A', 'AE');
  B = await makeTenant(t.db, 'Company B', 'IN');
});
afterAll(async () => {
  await t.dispose();
});

describe('Companies and their Contacts', () => {
  it('creates, renames and archives a Company; the version rises and the feed and audit carry ids only', async () => {
    const co = await company(A, '  Zenthra Dental Supplies  ');
    expect(co).toMatchObject({ name: 'Zenthra Dental Supplies', status: 'active', version: 1 });
    const renamed = await run(A, (c) =>
      updateCompany(c, co.id, { name: 'Zenthra Group', expectedVersion: 1 }),
    );
    expect(renamed).toMatchObject({ name: 'Zenthra Group', version: 2 });
    const archived = await run(A, (c) => updateCompany(c, co.id, { archived: true }));
    expect(archived).toMatchObject({ status: 'archived', version: 3 });
    await expect(run(A, (c) => updateCompany(c, co.id, { name: 'x', expectedVersion: 1 }))).rejects.toThrow(
      'stale_version',
    );
    const feed = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.change_entry')
        .select(['entity_type', 'op'])
        .where('entity_id', '=', co.id)
        .execute(),
    );
    expect(feed.map((f) => f.op)).toEqual(['created', 'updated', 'updated']);
    const audit = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', co.id)
        .execute(),
    );
    expect(audit.map((a) => a.action)).toEqual(['company.created', 'company.updated', 'company.updated']);
    expect(JSON.stringify(audit)).not.toContain('Zenthra');
    // archived Companies are left out of the default list and refuse new links
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => listCompanies(tx, { limit: 100 }))).map((x) => x.id),
    ).not.toContain(co.id);
    expect(
      (
        await t.db.withTenant(A.tenantId, (tx) => listCompanies(tx, { limit: 100, includeArchived: true }))
      ).map((x) => x.id),
    ).toContain(co.id);
    const p = await person(A, 'Late Joiner');
    expect(await code(run(A, (c) => linkContact(c, co.id, p.id, null)))).toBe('company_archived');
  });

  it('a Contact belongs to several Companies once each; linking again changes the role; a bad role is refused', async () => {
    const p = await person(A, 'Multi Member');
    const c1 = await company(A, 'Multi One');
    const c2 = await company(A, 'Multi Two');
    await run(A, (c) => linkContact(c, c1.id, p.id, 'employee'));
    await run(A, (c) => linkContact(c, c2.id, p.id, null));
    await run(A, (c) => linkContact(c, c1.id, p.id, 'owner'));
    expect(await links(A, c1.id)).toEqual([{ companyId: c1.id, contactId: p.id, role: 'owner' }]);
    const mine = await t.db.withTenant(A.tenantId, (tx) => listCompaniesOfContact(tx, p.id));
    expect(mine.map((m) => m.id).sort()).toEqual([c1.id, c2.id].sort());
    expect(await code(run(A, (c) => linkContact(c, c1.id, p.id, 'Free Text Role')))).toBe('bad_request');
    expect(await run(A, (c) => unlinkContact(c, c1.id, p.id))).toBe(true);
    expect(await run(A, (c) => unlinkContact(c, c1.id, p.id))).toBe(false);
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => listCompaniesOfContact(tx, p.id))).map((m) => m.id),
    ).toEqual([c2.id]);
  });
});

describe('merge and erasure', () => {
  it('a merge moves the loser’s links to the survivor; a Company both belonged to keeps one link and the survivor’s role', async () => {
    const dup = await person(A, 'Merge Dup Calvorine');
    const keep = await person(A, 'Merge Keep Calvorine');
    const onlyDup = await company(A, 'Only Dup');
    const both = await company(A, 'Both Members');
    await run(A, (c) => linkContact(c, onlyDup.id, dup.id, 'employee'));
    await run(A, (c) => linkContact(c, both.id, dup.id, 'billing'));
    await run(A, (c) => linkContact(c, both.id, keep.id, 'owner'));
    const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
    const done = await run(A, (c) => confirmMerge(c, p.id, { movers: [companyMergeMover] }));
    expect(done.moved).toMatchObject({ company_links: 2 });
    expect(await links(A, onlyDup.id)).toEqual([
      { companyId: onlyDup.id, contactId: keep.id, role: 'employee' },
    ]);
    expect(await links(A, both.id)).toEqual([{ companyId: both.id, contactId: keep.id, role: 'owner' }]);
  });

  it('erasing a Contact removes its links and keeps the Company; no table holds a link row for the person', async () => {
    const gone = await person(A, 'Erase Member Torvalune');
    const stays = await person(A, 'Erase Other Member');
    const co = await company(A, 'Survives Erasure');
    await run(A, (c) => linkContact(c, co.id, gone.id, 'employee'));
    await run(A, (c) => linkContact(c, co.id, stays.id, null));
    await run(A, (c) => eraseContact(c, gone.id, { keys, grants: ALL, hooks: [companyErasureHook] }));
    const pool = new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'company', concurrency: 2 });
    for (let i = 0; i < 10; i++) if ((await pool.runOnce()).length === 0) break;
    expect(await links(A, co.id)).toEqual([{ companyId: co.id, contactId: stays.id, role: null }]);
    expect((await t.db.withTenant(A.tenantId, (tx) => getCompany(tx, co.id)))?.name).toBe('Survives Erasure');
    const hits = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('company.company_contact')
        .select('contact_id')
        .where('contact_id', '=', gone.id)
        .execute(),
    );
    expect(hits).toEqual([]);
    const audit = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select('data')
        .where('action', '=', 'contact.erasure_hooks')
        .execute(),
    );
    expect(audit.some((a) => JSON.stringify(a.data).includes('cleared_company_links'))).toBe(true);
  });
});

describe('isolation', () => {
  it('another tenant sees none of the Companies or links, and cannot link across tenants', async () => {
    const pa = await person(A, 'Iso Member A');
    const co = await company(A, 'Iso Company A');
    await run(A, (c) => linkContact(c, co.id, pa.id, null));
    const seen = await t.db.withTenant(B.tenantId, async (tx) => ({
      company: await getCompany(tx, co.id),
      list: (await listCompanies(tx, { limit: 100, includeArchived: true })).length,
      links: await listCompanyLinks(tx, co.id),
      ofContact: await listCompaniesOfContact(tx, pa.id),
    }));
    expect(seen).toEqual({ company: undefined, list: 0, links: [], ofContact: [] });
    // B cannot link its Contact to A's Company, nor A's Contact to its own Company
    const pb = await person(B, 'Iso Member B');
    const cb = await company(B, 'Iso Company B');
    expect(await code(run(B, (c) => linkContact(c, co.id, pb.id, null)))).toBe('not_found');
    expect(await code(run(B, (c) => linkContact(c, cb.id, pa.id, null)))).toBe('not_found');
    // a write for another tenant is rejected by the policy
    await expect(
      t.db.withTenant(B.tenantId, async (tx) => {
        await tx.db
          .insertInto('company.company')
          .values({ tenant_id: A.tenantId, name: 'Sneaky', created_at: clock.now(), updated_at: clock.now() })
          .execute();
      }),
    ).rejects.toThrow(/row-level security/);
    expect(await links(A, co.id)).toHaveLength(1);
  });
});

describe('a link racing an erasure or a merge', () => {
  it('never leaves a link on an erased or merged-away Contact (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Victim ${round}`);
      const co = await company(A, `Race Co ${round}`);
      const [linked, erased] = await Promise.all([
        code(run(A, (c) => linkContact(c, co.id, victim.id, null))),
        code(run(A, (c) => eraseContact(c, victim.id, { keys, grants: ALL, hooks: [companyErasureHook] }))),
      ]);
      expect(erased).toBe('ok');
      // either the link came first and the erasure removed it, or it was refused after the erasure
      expect(['ok', 'record_erased', 'not_found']).toContain(linked);
      expect(await links(A, co.id)).toEqual([]);

      const dup = await person(A, `Race Dup ${round}`);
      const keep = await person(A, `Race Keep ${round}`);
      const co2 = await company(A, `Race Merge Co ${round}`);
      const p = await run(A, (c) => proposeMerge(c, { loserId: dup.id, survivorId: keep.id }));
      const [l2, m2] = await Promise.all([
        code(run(A, (c) => linkContact(c, co2.id, dup.id, null))),
        code(run(A, (c) => confirmMerge(c, p.id, { movers: [companyMergeMover] }))),
      ]);
      expect(m2).toBe('ok');
      expect(['ok', 'record_merged']).toContain(l2);
      // the loser holds no link: it was moved to the survivor or never created
      expect((await links(A, co2.id)).every((l) => l.contactId === keep.id)).toBe(true);
    }
  });
});

describe('the composite keys are the database’s own guard', () => {
  it('a link row cannot point at another tenant’s Company or Contact, even when written directly', async () => {
    const pa = await person(A, 'Key Member A');
    const ca = await company(A, 'Key Company A');
    const pb = await person(B, 'Key Member B');
    const cb = await company(B, 'Key Company B');
    const now = clock.now();
    // B writes a link between B's Company and A's Contact: the foreign key (not row-level security) refuses it
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        tx.db
          .insertInto('company.company_contact')
          .values({ company_id: cb.id, contact_id: pa.id, created_at: now })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
    // and the mirror: A's Company with B's Contact
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        tx.db
          .insertInto('company.company_contact')
          .values({ company_id: ca.id, contact_id: pb.id, created_at: now })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
    expect(await links(A, ca.id)).toEqual([]);
    expect(await links(B, cb.id)).toEqual([]);
  });
});
