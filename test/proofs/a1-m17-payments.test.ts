// Proof A1, what M17-12/13 add (PADR-097 amendment 1): the platform-scoped payment tables. They hold our own billing of
// businesses (a platform concern, like platform.tenant_bundle's writes), so they carry no tenant_id; the business on a
// row is a foreign key to platform.tenant, and a provider callback finds it from OUR row only (tested end to end in
// test/payments-online.test.ts). What must hold here:
//   - none has a tenant_id column (approved platform tables in tools/checks/db-catalog.ts);
//   - only crm_app has rights, and only the listed ones: no DELETE or TRUNCATE on any, UPDATE on the listed columns only;
//     every other application role is refused (42501), even under a tenant context;
//   - the callback log (platform.payment_provider_event) is add-only: a processed entry cannot change and no entry can be
//     deleted, not even by the owner role (trigger, 23514); one provider event id is stored once (23505);
//   - no key is stored: the settings row carries references only.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = [
  'platform.payment_provider_setting',
  'platform.business_payment_provider',
  'platform.payment_link',
  'platform.payment_subscription',
  'platform.payment_provider_event',
  'platform.payment_attention',
] as const;
const UPDATABLE: Record<(typeof TABLES)[number], string[]> = {
  'platform.payment_provider_setting': [
    'api_key_ref',
    'changed_at',
    'changed_by',
    'enabled',
    'hook_key_ref',
    'mode',
  ],
  'platform.business_payment_provider': ['changed_at', 'changed_by', 'provider'],
  'platform.payment_link': [
    'failure_code',
    'paid_at',
    'payment_id',
    'provider_link_id',
    'state',
    'updated_at',
    'url',
  ],
  'platform.payment_subscription': [
    'cancelled_at',
    'failure_code',
    'last_charged_at',
    'provider_link_id',
    'provider_subscription_id',
    'state',
    'updated_at',
    'url',
  ],
  'platform.payment_provider_event': ['outcome', 'processed_at'],
  'platform.payment_attention': ['clear_code', 'cleared_at', 'cleared_by'],
};
const OTHER_ROLES = [
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
] as const;

let t: TestDb;
let tenantId: string;

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};

beforeAll(async () => {
  t = await createTestDb();
  tenantId = (await makeTenant(t.db, 'A1M17 Payments Business', 'IN')).tenantId;
  const app = await t.raw('crm_app');
  await app.query(
    `insert into platform.payment_provider_event (provider, event_id, event_type, kind, received_at, business_id, outcome, processed_at)
     values ('razorpay', 'evtAoneProcessed', 'payment_link.paid', 'link_paid', now(), $1, 'recorded', now()),
            ('stripe', 'evt_aone_open', 'invoice.paid', 'charge_paid', now(), $1, null, null)`,
    [tenantId],
  );
}, 180_000);

afterAll(async () => t?.dispose());

describe('A1 coverage: the M17-12/13 payment tables', () => {
  it('none has a tenant_id column (platform-scoped, approved in the catalog)', async () => {
    const root = await t.raw('postgres');
    for (const table of TABLES) {
      const [schema, name] = table.split('.');
      const r = await root.query(
        `select column_name from information_schema.columns where table_schema = $1 and table_name = $2`,
        [schema, name],
      );
      expect(r.rows.length, table).toBeGreaterThan(0);
      expect(
        r.rows.map((c) => c.column_name),
        table,
      ).not.toContain('tenant_id');
    }
  });

  it('crm_app holds select and insert, UPDATE on the listed columns only, never DELETE or TRUNCATE', async () => {
    const root = await t.raw('postgres');
    for (const table of TABLES) {
      const r = await root.query(
        `select has_table_privilege('crm_app', $1::regclass, 'SELECT') as sel,
                has_table_privilege('crm_app', $1::regclass, 'INSERT') as ins,
                has_table_privilege('crm_app', $1::regclass, 'DELETE') as del,
                has_table_privilege('crm_app', $1::regclass, 'TRUNCATE') as trunc,
                array(select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
                       and not a.attisdropped and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                       order by a.attname)::text[] as cols`,
        [table],
      );
      expect(r.rows[0], table).toEqual({
        sel: true,
        ins: true,
        del: false,
        trunc: false,
        cols: UPDATABLE[table],
      });
    }
  });

  it('every other application role is refused on all six, even under a tenant context', async () => {
    for (const role of OTHER_ROLES) {
      const c = await t.raw(role);
      for (const table of TABLES) {
        await c.query('begin');
        await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
        const read = await codeOf(c.query(`select 1 from ${table} limit 1`));
        await c.query('rollback');
        expect(read, `${role} select ${table}`).toBe('42501');
      }
    }
  });

  it('the callback log: one row per provider event id; a processed entry never changes; nothing is deleted, even by the owner', async () => {
    const app = await t.raw('crm_app');
    expect(
      await codeOf(
        app.query(
          `insert into platform.payment_provider_event (provider, event_id, event_type, kind, received_at)
           values ('razorpay', 'evtAoneProcessed', 'payment_link.paid', 'link_paid', now())`,
        ),
      ),
    ).toBe('23505');
    expect(
      await codeOf(
        app.query(
          `update platform.payment_provider_event set outcome = 'changed' where event_id = 'evtAoneProcessed'`,
        ),
      ),
    ).toBe('23514');
    expect(await codeOf(app.query('delete from platform.payment_provider_event'))).toBe('42501');
    // an open entry is finished once
    expect(
      await codeOf(
        app.query(
          `update platform.payment_provider_event set outcome = 'recorded', processed_at = now() where event_id = 'evt_aone_open'`,
        ),
      ),
    ).toBe('ok');
    const owner = await t.raw('crm_owner');
    expect(await codeOf(owner.query('delete from platform.payment_provider_event'))).toBe('23514');
    // TRUNCATE: refused by the foreign key from payment_attention (0A000) before the trigger (23514) is reached
    expect(await codeOf(owner.query('truncate platform.payment_provider_event'))).toMatch(/^(0A000|23514)$/);
    const root = await t.raw('postgres');
    const r = await root.query(
      `select event_id, outcome from platform.payment_provider_event where event_id like 'evt%one%' order by event_id collate "C"`,
    );
    expect(r.rows).toEqual([
      { event_id: 'evtAoneProcessed', outcome: 'recorded' },
      { event_id: 'evt_aone_open', outcome: 'recorded' },
    ]);
  });

  it('only the outcome and its time ever change: any other column is refused, even for the owner on an open entry', async () => {
    const app = await t.raw('crm_app');
    const root = await t.raw('postgres');
    await root.query(
      `insert into platform.payment_provider_event (provider, event_id, event_type, kind, received_at)
       values ('stripe', 'evt_aone_columns', 'invoice.paid', 'charge_paid', now())`,
    );
    expect(
      await codeOf(
        app.query(
          `update platform.payment_provider_event set event_id = 'evt_other' where event_id = 'evt_aone_columns'`,
        ),
      ),
    ).toBe('42501');
    const owner = await t.raw('crm_owner');
    expect(
      await codeOf(
        owner.query(
          `update platform.payment_provider_event set business_id = $1 where event_id = 'evt_aone_columns'`,
          [tenantId],
        ),
      ),
    ).toBe('23514');
    // one payment is one row, whatever event id it arrives under
    await root.query(
      `insert into platform.payment_provider_event (provider, event_id, event_type, kind, received_at, payment_id)
       values ('razorpay', 'evtAonePayOne', 'payment_link.paid', 'link_paid', now(), 'payAoneSame')`,
    );
    expect(
      await codeOf(
        app.query(
          `insert into platform.payment_provider_event (provider, event_id, event_type, kind, received_at, payment_id)
           values ('razorpay', 'evtAonePayTwo', 'payment_link.paid', 'link_paid', now(), 'payAoneSame')`,
        ),
      ),
    ).toBe('23505');
  });

  it('the settings row holds key references, never a key: a raw key value is refused (23514)', async () => {
    const app = await t.raw('crm_app');
    expect(
      await codeOf(
        app.query(
          `insert into platform.payment_provider_setting (provider, enabled, mode, api_key_ref, hook_key_ref, changed_at)
           values ('stripe', false, 'test', 'sk_test_Abc', 'whsec_Abc', now())`,
        ),
      ),
    ).toBe('23514');
  });
});
