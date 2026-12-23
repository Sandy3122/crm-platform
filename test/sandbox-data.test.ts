// M12-19: the made-up records of a sandbox, and the id that makes its command repeatable. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSandboxData, SandboxDataRefused } from '../src/app/sandbox-data.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { isUuid } from '../src/platform/ids.ts';
import { isPartnerCode, sandboxTenantId } from '../src/platform/tenancy/sandbox-id.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

const COUNTS = sql<Record<string, number>>`
  select (select count(*)::int from contact.contact) as contacts,
         (select count(*)::int from company.company) as companies,
         (select count(*)::int from inquiry.inquiry) as leads,
         (select count(*)::int from deal.deal) as deals,
         (select count(*)::int from task.task) as tasks,
         (select count(*)::int from platform.booking) as bookings`;
const LOADED = { contacts: 6, companies: 2, leads: 3, deals: 2, tasks: 2, bookings: 3 };

async function tenant(name: string, country: 'AE' | 'IN') {
  const made = await makeSandbox(t.db, name);
  const input = {
    tenantId: made.tenantId,
    membershipId: made.adminMembershipId as string,
    currency: country === 'AE' ? ('AED' as const) : ('INR' as const),
  };
  const counts = async () =>
    t.db.withTenant(made.tenantId, async (tx) => (await COUNTS.execute(tx.db)).rows[0]);
  return { input, counts };
}

describe('the made-up records', () => {
  it('two runs at once and a later one load them once, in each country, and in no other tenant', async () => {
    const other = await tenant('Sandbox data other', 'AE');
    for (const country of ['AE', 'IN'] as const) {
      const { input, counts } = await tenant(`Sandbox data ${country}`, country);
      const both = await Promise.all([
        loadSandboxData({ db: t.db, clock }, input),
        loadSandboxData({ db: t.db, clock }, input),
      ]);
      expect(both.sort()).toEqual([false, true]);
      expect(await loadSandboxData({ db: t.db, clock }, input)).toBe(false);
      expect(await counts()).toEqual(LOADED);
    }
    expect(await other.counts()).toEqual({
      contacts: 0,
      companies: 0,
      leads: 0,
      deals: 0,
      tasks: 0,
      bookings: 0,
    });
  });

  it('every stored phone and address is from the range kept for made-up use', async () => {
    const { input } = await tenant('Sandbox data ranges', 'AE');
    await loadSandboxData({ db: t.db, clock }, input);
    const points = await t.db.withTenant(input.tenantId, ({ db }) =>
      db.selectFrom('contact.contact_point').select(['kind', 'value']).execute(),
    );
    expect(points.length).toBeGreaterThan(5);
    for (const p of points)
      expect(p.value).toMatch(p.kind === 'phone' ? /^\+120255501\d\d$/ : /@example\.invalid$/);
  });

  it('refuses a clinic, even an empty one', async () => {
    const made = await makeTenant(t.db, 'Sandbox data clinic');
    const input = {
      tenantId: made.tenantId,
      membershipId: made.adminMembershipId as string,
      currency: 'AED' as const,
    };
    await expect(loadSandboxData({ db: t.db, clock }, input)).rejects.toMatchObject({
      code: 'not_a_sandbox',
    });
    const n = await t.db.withTenant(made.tenantId, async (tx) => (await COUNTS.execute(tx.db)).rows[0]);
    expect(n).toMatchObject({ contacts: 0, bookings: 0 });
  });

  it('refuses a tenant that already has a Contact, and changes nothing in it', async () => {
    const { input, counts } = await tenant('Sandbox data in use', 'AE');
    await t.db.withTenant(input.tenantId, ({ db }) =>
      sql`insert into contact.contact (name, created_at, updated_at) values ('Synthetic', ${clock.now()}, ${clock.now()})`.execute(
        db,
      ),
    );
    await expect(loadSandboxData({ db: t.db, clock }, input)).rejects.toThrow(SandboxDataRefused);
    expect(await counts()).toMatchObject({ contacts: 1, companies: 0, bookings: 0 });
  });
});

it('the sandbox id: the same for the same partner and number, another for any other; only short codes', () => {
  const id = sandboxTenantId('partner-a', 1);
  expect(isUuid(id)).toBe(true);
  expect(sandboxTenantId('partner-a', 1)).toBe(id);
  expect(new Set([id, sandboxTenantId('partner-a', 2), sandboxTenantId('partner-b', 1)]).size).toBe(3);
  for (const bad of ['', 'A Person', 'a@example.invalid', '-a-', 'x'.repeat(40)])
    expect(isPartnerCode(bad), bad).toBe(false);
  expect(() => sandboxTenantId('a@example.invalid', 1)).toThrow();
  for (const n of [0, 1.5, 1000]) expect(() => sandboxTenantId('partner-a', n)).toThrow();
});
