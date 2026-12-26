// M16-13a part 2, point 1 of the outline: the account of a turn's connection (`adConnectionAccount`), read from the database in the
// turn's own business. Real PostgreSQL 18; rows written as the database owner so each case is exact.
//   * an active Meta row gives its purpose, dataset, WhatsApp account and the secret reference OF THE SAME ROW
//   * a pending, needs_token or removed row, a Google row, a malformed id and an id nobody has give nothing (no request can follow)
//   * another business's connection id, asked in this business, gives nothing (the database hides it), and the other business still
//     reads its own: the test cannot pass by seeing nothing
// Not covered: the sender's use of the answer (ad-meta-send.test.ts) and the adapter's own checks (ad-meta-adapter.test.ts).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adConnectionAccount } from '../src/modules/adresult/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { customerId, datasetId, insertConnection } from './support/ad-connection.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let root: Client;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
}, 120_000);
afterAll(async () => t?.dispose());

type Tn = Awaited<ReturnType<typeof makeTenant>>;
let n = 0;
const tenant = (label: string): Promise<Tn> => makeTenant(t.db, `Meta account ${label} ${++n}`, 'AE');
/** what a turn of this business reads */
const read = (tn: Tn, id: string, platform: 'meta' | 'google' = 'meta') =>
  t.db.withTenant(tn.tenantId, (tx) => adConnectionAccount(tx, platform, id));

describe('the account of a turn comes from the one active row of the asked platform', () => {
  it('an active Meta row: its own purpose, dataset, WhatsApp account and the secret reference of that row', async () => {
    const tn = await tenant('active');
    const results = await insertConnection(root, tn.tenantId, {
      purpose: 'results',
      accountId: '611111111111111',
    });
    const wa = await insertConnection(root, tn.tenantId, {
      purpose: 'whatsapp',
      accountId: '622222222222222',
      waAccountId: '633333333333333',
    });
    const a = await read(tn, results.id);
    expect(a).toMatchObject({
      purpose: 'results',
      accountId: '611111111111111',
      secretRef: results.secretRef,
    });
    expect(a?.waAccountId ?? null).toBeNull();
    const b = await read(tn, wa.id);
    expect(b).toMatchObject({
      purpose: 'whatsapp',
      accountId: '622222222222222',
      waAccountId: '633333333333333',
      secretRef: wa.secretRef,
    });
    // each answer names the reference of ITS row, never the sibling's
    expect(a?.secretRef).not.toBe(b?.secretRef);
  });

  it.each([
    ['pending', { status: 'pending' as const }],
    ['needs_token', { status: 'needs_token' as const }],
    ['removed', { status: 'removed' as const }],
  ])('a %s row gives nothing', async (_name, o) => {
    const tn = await tenant(_name);
    const row = await insertConnection(root, tn.tenantId, { purpose: 'results', ...o });
    expect(await read(tn, row.id)).toBeUndefined();
  });

  it('a pending row, once switched on, is found: the refusal above is about its state and nothing else', async () => {
    const tn = await tenant('pending-on');
    const row = await insertConnection(root, tn.tenantId, { purpose: 'results', status: 'pending' });
    expect(await read(tn, row.id)).toBeUndefined();
    await root.query(`update adresult.connection set status = 'active' where id = $1`, [row.id]);
    expect(await read(tn, row.id)).toMatchObject({ purpose: 'results', secretRef: row.secretRef });
  });

  it('a Google row, asked as Meta, gives nothing; a malformed id and an id nobody has give nothing', async () => {
    const tn = await tenant('other');
    const google = await insertConnection(root, tn.tenantId, {
      platform: 'google',
      accountId: customerId(),
      loginAccountId: customerId(),
    });
    expect(await read(tn, google.id, 'meta')).toBeUndefined();
    expect(await read(tn, google.id, 'google')).toBeDefined();
    for (const id of ['', 'not-a-uuid', "'; drop table adresult.connection; --", uuidv7()])
      expect(await read(tn, id), id).toBeUndefined();
  });
});

describe('isolation: another business never answers', () => {
  it("A's connection id asked in B's business gives nothing; B reads its own; A reads its own", async () => {
    const a = await tenant('A');
    const b = await tenant('B');
    const rowA = await insertConnection(root, a.tenantId, { purpose: 'results', accountId: datasetId() });
    const rowB = await insertConnection(root, b.tenantId, { purpose: 'results', accountId: datasetId() });
    expect(await read(b, rowA.id), "B asking for A's id").toBeUndefined();
    expect(await read(a, rowB.id), "A asking for B's id").toBeUndefined();
    expect(await read(a, rowA.id)).toMatchObject({ secretRef: rowA.secretRef });
    expect(await read(b, rowB.id)).toMatchObject({ secretRef: rowB.secretRef });
  });
});
