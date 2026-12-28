// M17-23 (PADR-103): the one nested transaction, withProvisionerChecked, waits for its check (an application-pool connection
// included) no longer than the statement timeout. With the application pool full, the bundle write fails cleanly with
// ProvisionerCheckTimeout: nothing written, no unhandled error, no hang, and the provisioning connection is free again for
// the next write. Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisionerCheckTimeout } from '../src/platform/db/index.ts';
import { type BundleWrite, writeBundle } from '../src/platform/tenancy/billing.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let root: pg.Client;
let tenantId = '';
const bundle = (startsOn: string, endsOn: string): BundleWrite => ({
  termMonths: 12,
  startsOn,
  endsOn,
  paid: true,
  amountMinor: 120_000,
  currency: 'AED',
  now: new Date('2026-12-27T10:00:00Z'),
  recordedBy: 'ops_test',
  audit: {
    action: 'billing.bundle_recorded',
    correlationId: '0194a000-0000-7000-8000-00000000b0de',
    data: {},
  },
});
const bundles = async () =>
  Number(
    (
      await root.query(
        `select count(*)::int n from platform.tenant_bundle b join platform.tenant_invoice i on i.bundle_id = b.id
          where b.tenant_id = $1`,
        [tenantId],
      )
    ).rows[0].n,
  );

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 1, statementTimeoutMs: 1500 });
  root = await t.raw('postgres');
  tenantId = (await makeTenant(t.db, 'Boundco Studio', 'AE')).tenantId;
}, 120_000);
afterAll(async () => t?.dispose());

describe('the check of a provisioning write is bounded', () => {
  it('a full application pool: the write fails with ProvisionerCheckTimeout, writes nothing, and the next write works', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // the one application connection is taken and held
    const holder = t.db.withTenant(tenantId, () => gate);
    const started = Date.now();
    const refused = await writeBundle(
      t.db,
      tenantId,
      bundle('2027-01-01', '2028-01-01'),
      async () => ({}),
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ProvisionerCheckTimeout);
    expect(Date.now() - started).toBeLessThan(6000);
    expect(await bundles()).toBe(0);
    // the late check gets its connection, reads nothing and is dropped; no unhandled rejection reaches the test runner
    release();
    await holder;
    await new Promise((r) => setTimeout(r, 200));
    expect(await bundles()).toBe(0);
    // the provisioning connection was given back: the same write now goes through
    const ok = await writeBundle(t.db, tenantId, bundle('2027-01-01', '2028-01-01'), async () => ({}));
    expect(ok.invoiceNumber).toBeGreaterThan(0);
    expect(await bundles()).toBe(1);
  }, 30_000);
});
