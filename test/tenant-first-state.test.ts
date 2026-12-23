// M12-08 (PADR-019, 021): a tenant row is always inserted in state 'provisioning'. Two things hold it, and both are needed:
//  * the policy provisioner_create: a row for a tenant other than the one in the context must be in the first state;
//  * the trigger tenant_insert_guard: permissive policies are OR-ed and tenant_self (its USING is also its insert check)
//    accepts any row whose id is the context's tenant, which is how Database.withProvisioner inserts.
// Signup, ops:create-tenant and the seed go through provisionTenant; their own tests cover them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const OTHER_STATES = ['active', 'suspended', 'offboarding', 'deleted'] as const;
const INSERT =
  "insert into platform.tenant (id, name, country_code, state) values ($1, 'Synthetic', 'AE', $2)";

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let provisioner: Awaited<ReturnType<TestDb['raw']>>;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  provisioner = await t.raw('crm_provisioner');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

type Context = 'own' | 'other' | 'none';
/** One insert in a transaction that is always rolled back: 'ok', or the SQLSTATE and the constraint it names. */
async function insert(
  state: string,
  context: Context,
  o: { client?: typeof root; before?: string[] } = {},
): Promise<string> {
  const client = o.client ?? provisioner;
  const id = uuidv7();
  await client.query('begin');
  try {
    for (const statement of o.before ?? []) await client.query(statement);
    if (context !== 'none')
      await client.query("select set_config('app.tenant_id', $1, true)", [context === 'own' ? id : uuidv7()]);
    await client.query(INSERT, [id, state]);
    return 'ok';
  } catch (e) {
    const { code, constraint } = e as { code?: string; constraint?: string };
    return constraint ? `${code} ${constraint}` : String(code);
  } finally {
    await client.query('rollback');
  }
}

describe('a tenant is only ever inserted in the first state', () => {
  it('crm_provisioner: every other state is refused in every context, the first state is accepted', async () => {
    for (const context of ['own', 'other', 'none'] as const) {
      expect(await insert('provisioning', context), context).toBe('ok'); // control
      for (const state of OTHER_STATES)
        expect(await insert(state, context), `${state}, ${context}`).toBe('23514 tenant_first_state');
    }
  });

  it('the same through Database.withProvisioner, the path the application uses; no row is left', async () => {
    for (const state of OTHER_STATES) {
      const id = uuidv7();
      await expect(
        t.db.withProvisioner(id, (tx) =>
          tx.db
            .insertInto('platform.tenant')
            .values({ id, name: 'Synthetic', country_code: 'AE', state })
            .execute(),
        ),
        state,
      ).rejects.toMatchObject({ code: '23514', constraint: 'tenant_first_state' });
      expect((await root.query('select 1 from platform.tenant where id = $1', [id])).rowCount).toBe(0);
    }
  });

  it('the policy holds without the trigger, except for the context’s own tenant: that is why the trigger is there', async () => {
    const policyOnly = {
      client: root,
      before: [
        'alter table platform.tenant disable trigger tenant_insert_guard',
        'set local role crm_provisioner',
      ],
    };
    for (const context of ['other', 'none'] as const) {
      expect(await insert('provisioning', context, policyOnly), context).toBe('ok'); // control
      for (const state of OTHER_STATES)
        expect(await insert(state, context, policyOnly), `${state}, ${context}`).toBe('42501');
    }
    expect(await insert('active', 'own', policyOnly)).toBe('ok'); // tenant_self accepts it
  });

  it('crm_provisioner: a new row carries no lifecycle record; every column of the table is on one of the lists', async () => {
    const uuid = `'${uuidv7()}'`;
    const refused: Record<string, string> = {
      mode: "'maintenance'",
      maintenance_since: 'now()',
      suspended_at: 'now()',
      decision_due_on: 'current_date',
      offboarding_step: '1',
      offboarding_ticket: "'OPS-1'",
      offboarding_requested_at: 'now()',
      offboarding_export_id: uuid,
      offboarding_receipt_sha256: `'${'a'.repeat(64)}'`,
      offboarding_wait_until: 'now()',
      deleted_at: 'now()',
      last_restore_at: 'now()',
      last_restore_export: uuid,
    };
    const insertWith = async (columns: string, values: string): Promise<string> => {
      const id = uuidv7();
      await provisioner.query('begin');
      try {
        await provisioner.query("select set_config('app.tenant_id', $1, true)", [id]);
        await provisioner.query(
          `insert into platform.tenant (id, name, country_code${columns}) values ('${id}', 'Synthetic', 'AE'${values})`,
        );
        return 'ok';
      } catch (e) {
        return (e as { constraint?: string }).constraint ?? (e as Error).message;
      } finally {
        await provisioner.query('rollback');
      }
    };
    expect(await insertWith('', '')).toBe('ok'); // control: the insert of provisionTenant
    expect(await insertWith(', clinic_phone', ", '+97145550142'")).toBe('ok');
    for (const [column, value] of Object.entries(refused))
      expect(await insertWith(`, ${column}`, `, ${value}`), column).toBe('tenant_new_lifecycle');

    // state: the tests above. The marks of a move: test/moved-out.test.ts (tenant_moved_out).
    const elsewhere = ['state', 'moved_out_at', 'moved_to', 'moved_target_changes', 'move_source'];
    elsewhere.push('move_loaded_at', 'mode_changes');
    // kind (M12-19): chosen by the insert and never changed after it (test/sandbox-outside.test.ts)
    const free = ['id', 'name', 'country_code', 'clinic_phone', 'created_at', 'state_changed_at', 'kind'];
    const columns = await root.query(
      "select attname from pg_attribute where attrelid = 'platform.tenant'::regclass and attnum > 0 and not attisdropped",
    );
    expect(columns.rows.map((r) => r.attname as string).sort()).toEqual(
      [...Object.keys(refused), ...elsewhere, ...free].sort(),
    );
  });
});
