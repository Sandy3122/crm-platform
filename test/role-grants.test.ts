// Follow-ups the reviewers asked for on migration 000031 (done in 000032): the application role may only rename a role
// (never set or clear `is_system`), and a tenant has at most one system role. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Role grants A', 'AE');
  B = await makeTenant(t.db, 'Role grants B', 'IN');
});
afterAll(async () => t?.dispose());

const mk = (tenantId: string, name: string, isSystem = false) =>
  t.db.withTenant(
    tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('iam.role')
          .values({ name, is_system: isSystem })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );

describe('iam.role column grants', () => {
  it('the application may rename a role', async () => {
    const id = await mk(A.tenantId, 'Renamable');
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.updateTable('iam.role').set({ name: 'Renamed' }).where('id', '=', id).execute();
    });
    const row = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('iam.role').select('name').where('id', '=', id).executeTakeFirstOrThrow(),
    );
    expect(row.name).toBe('Renamed');
  });

  it('but never set or clear is_system, or move a role to another tenant', async () => {
    const id = await mk(A.tenantId, 'Plain');
    const sys = await mk(A.tenantId, 'System one', true);
    for (const set of [{ is_system: true }, { is_system: false }])
      await expect(
        t.db.withTenant(A.tenantId, async ({ db }) => {
          await db
            .updateTable('iam.role')
            .set(set)
            .where('id', '=', set.is_system ? id : sys)
            .execute();
        }),
      ).rejects.toMatchObject({ code: '42501' });
    await expect(
      t.db.withTenant(A.tenantId, async ({ db }) => {
        await db.updateTable('iam.role').set({ tenant_id: B.tenantId }).where('id', '=', id).execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('one system role per tenant', () => {
  it('a second system role in the same tenant is refused; another tenant has its own', async () => {
    await mk(B.tenantId, 'B system', true);
    await expect(mk(B.tenantId, 'B second system', true)).rejects.toMatchObject({ code: '23505' });
    // ordinary roles are not limited, and tenant A's system role is unaffected by B's
    await mk(B.tenantId, 'B ordinary 1');
    await mk(B.tenantId, 'B ordinary 2');
  });
});
