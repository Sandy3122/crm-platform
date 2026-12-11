// Operator recovery of a tenant that locked itself out with its IP allow-list (owner decision 2026-12-11).
// Criteria, each with its test below:
//   1. clearing removes every entry of the named tenant and writes one audit row (operator, ticket, count), and a dry
//      run changes nothing
//   2. clearing one tenant leaves another tenant's entries untouched; an unknown tenant changes nothing
// Synthetic data only: documentation address ranges (RFC 5737, RFC 3849) and invented handles.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from '../../../test/support/db.ts';
import { TestClock } from '../clock/index.ts';
import { uuidv7 } from '../ids.ts';
import { addIpAllowlistEntry, clearIpAllowlistAsOperator, listIpAllowlist } from './index.ts';

describe('clearIpAllowlistAsOperator on a real PostgreSQL 18', () => {
  const clock = new TestClock('2026-12-11T09:00:00Z');
  let t: TestDb;
  let a: string;
  let b: string;

  beforeAll(async () => {
    t = await createTestDb();
    a = (await makeTenant(t.db, 'Recovery Tenant A')).tenantId;
    b = (await makeTenant(t.db, 'Recovery Tenant B', 'IN')).tenantId;
    await t.db.withTenant(a, async (tx) => {
      await addIpAllowlistEntry(tx.db, { cidr: '192.0.2.0/24' }, clock);
      await addIpAllowlistEntry(tx.db, { cidr: '2001:db8::/32' }, clock);
    });
    await t.db.withTenant(b, (tx) => addIpAllowlistEntry(tx.db, { cidr: '198.51.100.0/24' }, clock));
  });
  afterAll(async () => t?.dispose());

  const input = (tenantId: string, dryRun = false) => ({
    tenantId,
    operator: 'ops-01',
    ticket: 'SUP-1234',
    correlationId: uuidv7(),
    dryRun,
  });

  it("1. clears the named tenant's list and audits it; a dry run changes nothing", async () => {
    // the name and state are returned so the operator can see which clinic the id is (never audited, below)
    expect(await clearIpAllowlistAsOperator(t.db, input(a, true))).toEqual({
      tenantFound: true,
      name: 'Recovery Tenant A',
      state: 'active',
      entries: 2,
      removed: 0,
    });
    expect(await t.db.withTenant(a, (tx) => listIpAllowlist(tx.db))).toHaveLength(2);

    const run = input(a);
    expect(await clearIpAllowlistAsOperator(t.db, run)).toEqual({
      tenantFound: true,
      name: 'Recovery Tenant A',
      state: 'active',
      entries: 2,
      removed: 2,
    });
    expect(await t.db.withTenant(a, (tx) => listIpAllowlist(tx.db))).toEqual([]);

    const rows = await t.db.withTenant(a, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['actor_type', 'actor_id', 'entity_type', 'entity_id', 'correlation_id', 'data'])
        .where('action', '=', 'security.ip_allowlist.cleared_by_operator')
        .execute(),
    );
    expect(rows).toEqual([
      {
        actor_type: 'operator',
        actor_id: null,
        entity_type: 'tenant',
        entity_id: a,
        correlation_id: run.correlationId,
        data: { entries_removed: 2, operator: 'ops-01', ticket: 'SUP-1234' },
      },
    ]);
  });

  it("2. leaves every other tenant's entries alone; an unknown tenant changes nothing", async () => {
    expect(await t.db.withTenant(b, (tx) => listIpAllowlist(tx.db))).toEqual([
      { cidr: '198.51.100.0/24', label: null },
    ]);
    expect(await clearIpAllowlistAsOperator(t.db, input(uuidv7()))).toEqual({ tenantFound: false });
    expect(await t.db.withTenant(b, (tx) => listIpAllowlist(tx.db))).toHaveLength(1);
    // a handle that could be a name or an e-mail address is refused before any SQL runs
    await expect(
      clearIpAllowlistAsOperator(t.db, { ...input(b), operator: 'a person@example.com' }),
    ).rejects.toThrow('operator must be a short code');
    expect(await t.db.withTenant(b, (tx) => listIpAllowlist(tx.db))).toHaveLength(1);
  });
});
