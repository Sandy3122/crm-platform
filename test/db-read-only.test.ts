// M16-08e: `readOnlyFromHere(tx)` (src/platform/db/index.ts), the guard under "Try it". From the call to the end of the
// transaction PostgreSQL refuses every write, so a try that wrote something by mistake fails loudly (SQLSTATE 25006) and rolls
// back, instead of changing a lead. Written from the outline (.local/m16-plans/m16-08e-try-outline.md, section 1), real
// PostgreSQL 18, the application role `crm_app` through `withTenant`. Synthetic data only.
//   refused after the call: insert, update, delete, nextval, select for update (each also proved to WORK without the call, so
//     a refusal is the call's doing); nothing of it is kept; a write BEFORE the call stays with the transaction
//   no way back: `set_config(... 'off')` and `SET TRANSACTION READ WRITE` after a query are refused (25001), and the write after
//     them still fails; inside `withSavepoint` the call throws and leaves the transaction as it was
//   a savepoint opened after the call and rolled back does not lift it
//   it ends with the transaction: the next transaction of the same connection writes again
//   reads work, and row level security still shows one business only
// Not covered: NOTIFY and DDL (crm_app may not create objects, and what PostgreSQL does with NOTIFY in a read-only transaction
// is PostgreSQL's own rule), the route that uses it (test/workflow-try-api.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readOnlyFromHere, sql, type TenantTx, withSavepoint } from '../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;

beforeAll(async () => {
  // ONE connection: the "next transaction writes again" case must run on the very connection that was read-only
  t = await createTestDb({ appPoolSize: 1 });
  root = await t.raw('postgres');
  A = await makeTenant(t.db, 'Read only A', 'AE');
  B = await makeTenant(t.db, 'Read only B', 'IN');
  await root.query('create sequence public.read_only_probe_seq');
  await root.query('grant usage on schema public to crm_app');
  await root.query('grant usage on sequence public.read_only_probe_seq to crm_app');
  // a tag of each business, so a read that saw nothing could not pass
  for (const [tenant, code] of [
    [A.tenantId, 'seen_by_a'],
    [B.tenantId, 'seen_by_b'],
  ] as const)
    await root.query("insert into contact.tag_definition (tenant_id, code, label) values ($1, $2, 'Probe')", [
      tenant,
      code,
    ]);
}, 120_000);
afterAll(async () => {
  await root?.query('drop sequence if exists public.read_only_probe_seq');
  await t?.dispose();
});

const tagsNamed = async (code: string, tenantId = A.tenantId): Promise<number> =>
  (
    await root.query(
      'select count(*)::int as n from contact.tag_definition where tenant_id = $1 and code = $2',
      [tenantId, code],
    )
  ).rows[0].n;

/** what the pg driver says of a refusal: the SQLSTATE; 'accepted' when nothing failed */
async function sqlstate(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'accepted';
  } catch (e) {
    return (e as { code?: string }).code ?? `no-code:${(e as Error).message}`;
  }
}

/** what a write can change, as the owner role sees it: the probe tags (code and label) and the probe sequence */
const snapshot = async (): Promise<string> =>
  JSON.stringify([
    (
      await root.query(
        "select code, label from contact.tag_definition where tenant_id = $1 and code like 'ro\\_%' order by code",
        [A.tenantId],
      )
    ).rows,
    (await root.query('select last_value, is_called from public.read_only_probe_seq')).rows,
  ]);

/**
 * The writes a try must never make, each as one function over the transaction. `code` names a probe tag; the update
 * writes the row the test planted under that code. `changes`: whether the statement changes what `snapshot` sees.
 */
const WRITES: Record<string, { changes: boolean; run: (tx: TenantTx, code: string) => Promise<unknown> }> = {
  insert: {
    changes: true,
    run: (tx, code) =>
      sql`insert into contact.tag_definition (code, label) values (${code}, 'Written')`.execute(tx.db),
  },
  update: {
    changes: true,
    run: (tx, code) =>
      sql`update contact.tag_definition set label = 'Changed' where code = ${code}`.execute(tx.db),
  },
  // refused also when no row would match: PostgreSQL judges the statement, not the rows
  delete: { changes: false, run: (tx) => sql`delete from contact.contact_tag where false`.execute(tx.db) },
  nextval: {
    changes: true,
    run: (tx) => sql`select nextval('public.read_only_probe_seq')`.execute(tx.db),
  },
  'select for update': {
    changes: false,
    run: (tx) =>
      sql`select id from contact.tag_definition where code = 'seen_by_a' for update`.execute(tx.db),
  },
};
const insertTag = (tx: TenantTx, code: string) => (WRITES.insert as (typeof WRITES)[string]).run(tx, code);
const plant = (code: string) =>
  root.query("insert into contact.tag_definition (tenant_id, code, label) values ($1, $2, 'Probe')", [
    A.tenantId,
    code,
  ]);

describe('after readOnlyFromHere, every write is refused and nothing is kept', () => {
  for (const [name, write] of Object.entries(WRITES)) {
    it(`${name}: works without the call (control), is refused with 25006 after it and changes nothing`, async () => {
      const code = `ro_${name.replaceAll(' ', '_')}_${++seq}`;
      if (name === 'update') {
        await plant(`${code}_c`);
        await plant(`${code}_x`);
      }
      // control: the same statement works on this connection, so a refusal below is the call's doing
      const start = await snapshot();
      expect(await sqlstate(() => t.db.withTenant(A.tenantId, (tx) => write.run(tx, `${code}_c`)))).toBe(
        'accepted',
      );
      const afterControl = await snapshot();
      expect(afterControl !== start, `${name} changes the probe state when it is allowed`).toBe(
        write.changes,
      );
      const refused = await sqlstate(() =>
        t.db.withTenant(A.tenantId, async (tx) => {
          await readOnlyFromHere(tx);
          await write.run(tx, `${code}_x`);
        }),
      );
      expect(refused, `${name} after readOnlyFromHere`).toBe('25006');
      expect(await snapshot(), 'nothing of the refused write is kept').toBe(afterControl);
    });
  }

  it('a write BEFORE the call stays with the transaction (the sign-in stamp of a request), and a refused write after it undoes the lot', async () => {
    const before = `ro_before_${++seq}`;
    // before the call, then reads only: the transaction commits and the early write is kept
    await t.db.withTenant(A.tenantId, async (tx) => {
      await insertTag(tx, before);
      await readOnlyFromHere(tx);
      const seen = await sql<{
        n: number;
      }>`select count(*)::int as n from contact.tag_definition where code = ${before}`.execute(tx.db);
      expect(seen.rows[0]?.n, 'a read after the call sees the earlier write').toBe(1);
    });
    expect(await tagsNamed(before)).toBe(1);
    // before the call, then a refused write: the request fails and rolls back, the early write too
    const lost = `ro_lost_${++seq}`;
    const state = await sqlstate(() =>
      t.db.withTenant(A.tenantId, async (tx) => {
        await insertTag(tx, lost);
        await readOnlyFromHere(tx);
        await insertTag(tx, `${lost}_after`);
      }),
    );
    expect(state).toBe('25006');
    expect(await tagsNamed(lost), 'the whole transaction rolled back').toBe(0);
    expect(await tagsNamed(`${lost}_after`)).toBe(0);
  });

  it('called twice is harmless; reads work; row level security still shows one business only', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await readOnlyFromHere(tx);
      await readOnlyFromHere(tx);
      const codes = (
        await sql<{ code: string }>`select code from contact.tag_definition`.execute(tx.db)
      ).rows.map((r) => r.code);
      expect(codes, 'A reads its own tag').toContain('seen_by_a');
      expect(codes, "and never B's").not.toContain('seen_by_b');
    });
    await t.db.withTenant(B.tenantId, async (tx) => {
      await readOnlyFromHere(tx);
      const codes = (
        await sql<{ code: string }>`select code from contact.tag_definition`.execute(tx.db)
      ).rows.map((r) => r.code);
      expect(codes, 'B reads its own tag (control: the read is not empty by accident)').toContain(
        'seen_by_b',
      );
      expect(codes).not.toContain('seen_by_a');
    });
  });
});

describe('there is no way back to read-write', () => {
  const lift: Record<string, (tx: TenantTx) => Promise<unknown>> = {
    'set_config off': (tx) =>
      sql`select pg_catalog.set_config('transaction_read_only', 'off', true)`.execute(tx.db),
    'SET TRANSACTION READ WRITE': (tx) => sql`set transaction read write`.execute(tx.db),
    'SET LOCAL transaction_read_only': (tx) => sql`set local transaction_read_only = off`.execute(tx.db),
  };
  for (const [name, doIt] of Object.entries(lift)) {
    it(`${name} after a query is refused (25001), and a write after the attempt still fails (25006)`, async () => {
      const code = `ro_lift_${++seq}`;
      let attempt = 'not tried';
      const written = await sqlstate(() =>
        t.db.withTenant(A.tenantId, async (tx) => {
          await readOnlyFromHere(tx);
          // in a savepoint, so the refusal does not abort the transaction and the write below really runs
          attempt = await sqlstate(() => withSavepoint(tx, () => doIt(tx)));
          await insertTag(tx, code);
        }),
      );
      expect(attempt, `${name} is refused`).toBe('25001');
      expect(written, 'the write after the attempt').toBe('25006');
      expect(await tagsNamed(code)).toBe(0);
    });
  }
});

describe('savepoints', () => {
  it('called inside withSavepoint it throws, and the transaction is left as it was (still read-write)', async () => {
    const code = `ro_sp_${++seq}`;
    await t.db.withTenant(A.tenantId, async (tx) => {
      const refused = await withSavepoint(tx, () => readOnlyFromHere(tx)).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(refused, 'it is refused').toBeInstanceOf(Error);
      expect(refused, 'by the helper, not by a missing helper').not.toBeInstanceOf(TypeError);
      // not turned on: a rollback of the savepoint could have lifted it, so it was never started there
      await insertTag(tx, code);
    });
    expect(await tagsNamed(code), 'the transaction was not made read-only').toBe(1);
  });

  it('a savepoint opened AFTER the call, failing and rolled back, does not lift it', async () => {
    const code = `ro_sp_after_${++seq}`;
    const state = await sqlstate(() =>
      t.db.withTenant(A.tenantId, async (tx) => {
        await readOnlyFromHere(tx);
        // the write inside the savepoint is refused; the savepoint is rolled back and the error caught
        await withSavepoint(tx, () => insertTag(tx, code)).catch((e) => {
          expect((e as { code?: string }).code).toBe('25006');
        });
        // a savepoint that ends well, and a rollback to a savepoint made before: still read-only
        await withSavepoint(tx, async () => undefined);
        await insertTag(tx, `${code}_again`);
      }),
    );
    expect(state, 'still refused after the savepoints').toBe('25006');
    expect(await tagsNamed(code)).toBe(0);
    expect(await tagsNamed(`${code}_again`)).toBe(0);
  });
});

describe('it ends with the transaction', () => {
  it('the next transaction on the same connection writes again, and one that was never read-only is not affected by an earlier one', async () => {
    const code = `ro_next_${++seq}`;
    // the pool has ONE connection: this transaction and the next use the same session
    await t.db.withTenant(A.tenantId, async (tx) => {
      await readOnlyFromHere(tx);
      await sql`select 1`.execute(tx.db);
    });
    await t.db.withTenant(A.tenantId, (tx) => insertTag(tx, code));
    expect(await tagsNamed(code), 'a later transaction is read-write').toBe(1);
    // and one that ends in an error does not leave the connection read-only either
    expect(
      await sqlstate(() =>
        t.db.withTenant(A.tenantId, async (tx) => {
          await readOnlyFromHere(tx);
          await insertTag(tx, `${code}_refused`);
        }),
      ),
    ).toBe('25006');
    await t.db.withTenant(A.tenantId, (tx) => insertTag(tx, `${code}_two`));
    expect(await tagsNamed(`${code}_two`)).toBe(1);
  });
});
