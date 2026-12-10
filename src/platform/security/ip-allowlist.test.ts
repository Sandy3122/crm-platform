// M9-07: the tenant's IP allow-list (PADR-017, owner decision 5). Kept next to the code it tests.
// Criteria, each with its tests below:
//   1. an invalid CIDR is refused by the validator before it reaches the table (nothing is written)
//   2. the new tenant table is isolated: tenant A's entries are invisible to tenant B, which still sees its own
// Synthetic data only: documentation address ranges (RFC 5737, RFC 3849) and invented labels.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from '../../../test/support/db.ts';
import { TestClock } from '../clock/index.ts';
import {
  addIpAllowlistEntry,
  canonicalCidr,
  IpAllowlistValidationError,
  listIpAllowlist,
  validateEntry,
  validateSettings,
} from './index.ts';

describe('1. the validator refuses malformed CIDR blocks and accepts valid ones', () => {
  it.each([
    'not-a-cidr',
    '999.999.999.999/33',
    '',
    '192.0.2.0',
    '192.0.2.0/33',
    '192.0.2.0/',
    '192.0.02.0/24',
    '192.0.2/24',
    '2001:db8::/129',
    '2001:db8:::/32',
    '1::2::3/64',
    '2001:db8:0:0:0:0:0:0:1/128',
    '192.0.2.1::/128',
    'example.com/24',
  ])('refuses %j', (cidr) => {
    expect(() => validateEntry({ cidr })).toThrow(IpAllowlistValidationError);
  });

  it('refuses a block with host bits beyond the prefix', () => {
    expect(canonicalCidr('192.0.2.5/24')).toEqual({ error: 'host_bits_set' });
    expect(canonicalCidr('2001:db8::1/32')).toEqual({ error: 'host_bits_set' });
  });

  it.each([
    ['192.168.1.0/24', '192.168.1.0/24'],
    ['2001:db8::/32', '2001:db8::/32'],
    ['198.51.100.7/32', '198.51.100.7/32'],
    ['0.0.0.0/0', '0.0.0.0/0'],
    ['2001:DB8:0:0:0:0:0:0/32', '2001:db8::/32'],
    [' 203.0.113.0/24 ', '203.0.113.0/24'],
    ['::ffff:192.0.2.1/128', '::ffff:c000:201/128'],
    ['::/0', '::/0'],
  ])('accepts %j as %j', (input, canonical) => {
    expect(validateEntry({ cidr: input, label: 'Head office' })).toEqual({
      cidr: canonical,
      label: 'Head office',
    });
  });

  it('a whole list: every problem listed, and the same block written two ways is a duplicate', () => {
    expect(validateSettings({ entries: [] })).toEqual({ entries: [] });
    try {
      validateSettings({
        entries: [
          { cidr: '2001:db8::/32' },
          { cidr: '2001:0db8:0::/32' },
          { cidr: 'nope' },
          { cidr: '10.0.0.0/8', label: '' },
        ],
      });
      expect.unreachable();
    } catch (e) {
      expect((e as IpAllowlistValidationError).errors).toEqual([
        { field: 'entries[1].cidr', code: 'duplicate' },
        { field: 'entries[2].cidr', code: 'invalid' },
        { field: 'entries[3].label', code: 'invalid' },
      ]);
    }
  });
});

describe('on a real PostgreSQL 18', () => {
  const clock = new TestClock('2026-12-11T09:00:00Z');
  let t: TestDb;
  let a: string;
  let b: string;

  beforeAll(async () => {
    t = await createTestDb();
    a = (await makeTenant(t.db, 'Allowlist Tenant A')).tenantId;
    b = (await makeTenant(t.db, 'Allowlist Tenant B', 'IN')).tenantId;
  });
  afterAll(async () => t?.dispose());

  it('1. an invalid block throws before any row is written', async () => {
    await expect(
      t.db.withTenant(a, (tx) => addIpAllowlistEntry(tx.db, { cidr: '999.999.999.999/33' }, clock)),
    ).rejects.toThrow(IpAllowlistValidationError);
    expect(await t.db.withTenant(a, (tx) => listIpAllowlist(tx.db))).toEqual([]);
  });

  it('2. tenant A entries are invisible to tenant B, which still sees its own', async () => {
    await t.db.withTenant(a, async (tx) => {
      expect(await addIpAllowlistEntry(tx.db, { cidr: '192.0.2.0/24', label: 'A office' }, clock)).toBe(true);
      // the same block written another way is the same entry
      expect(await addIpAllowlistEntry(tx.db, { cidr: ' 192.0.2.0/24' }, clock)).toBe(false);
    });
    await t.db.withTenant(b, (tx) => addIpAllowlistEntry(tx.db, { cidr: '2001:db8::/32' }, clock));

    expect(await t.db.withTenant(a, (tx) => listIpAllowlist(tx.db))).toEqual([
      { cidr: '192.0.2.0/24', label: 'A office' },
    ]);
    expect(await t.db.withTenant(b, (tx) => listIpAllowlist(tx.db))).toEqual([
      { cidr: '2001:db8::/32', label: null },
    ]);
    // B may add the block A already has: the unique key is per tenant
    expect(
      await t.db.withTenant(b, (tx) => addIpAllowlistEntry(tx.db, { cidr: '192.0.2.0/24' }, clock)),
    ).toBe(true);
  });
});
