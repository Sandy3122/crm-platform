// Proof A1, what M17-20/21 add (PADR-102): the platform-scoped tables platform.platform_setting, platform.platform_key and
// platform.mail_delivery. They hold our own platform data, not a business's, so they carry no tenant_id (the catalog lists them
// as approved platform tables). What must hold:
//   - only crm_app has rights on them, and exactly the listed ones: no UPDATE on mail_delivery (never rewritten, deleted at 90
//     days), only the listed UPDATE columns on the other two; every other application role is refused (42501);
//   - no address is kept: mail_delivery has no address column (a 32-byte keyed hash only) and no column of a recorded send holds
//     the address; platform_key keeps the store's reference, never the key's value;
//   - no business can have the nil uuid, the secret store's platform scope, as its id (validated check on platform.tenant).
// Synthetic data only (example.invalid addresses, a made-up key of letters only).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { recordingMailer } from '../../src/platform/mail/index.ts';
import { createFirstOwner } from '../../src/platform/ops/index.ts';
import { InMemorySecretStore } from '../../src/platform/secrets/index.ts';
import { savePlatformKey, setPlatformSetting } from '../../src/platform/settings/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { OutboxMailer, testKeys } from '../support/identity.ts';

const TABLES = ['platform.platform_setting', 'platform.platform_key', 'platform.mail_delivery'] as const;
const OTHER_ROLES = [
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
] as const;
const ADDRESS = 'mail.person.a1@example.invalid';
const KEY_VALUE = 'abcdefghijklmnopqrstuvwxyzABCDEF'; // made up, letters only
const clock = new TestClock('2026-12-26T08:00:00Z');
const keys = testKeys();

let t: TestDb;
let tenantId: string;

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? 'no-code',
  );

beforeAll(async () => {
  t = await createTestDb();
  tenantId = (await makeTenant(t.db, 'A1M17 Platform Business', 'AE')).tenantId;
  const { operatorId } = await createFirstOwner(
    t.db,
    keys,
    { email: 'owner.platform.a1@ops.example.invalid', ticket: 'OPS-1720' },
    clock,
  );
  await t.db.withPlatform((tx) =>
    setPlatformSetting(tx, { name: 'signup_daily_cap', value: 25, operatorId, at: clock.now() }),
  );
  await savePlatformKey(t.db, new InMemorySecretStore(), {
    name: 'meta_app_secret',
    value: KEY_VALUE,
    operatorId,
    at: clock.now(),
  });
  const recorder = recordingMailer(new OutboxMailer(), { db: t.db, clock, hmacKey: keys.hmacKey });
  await recorder.mailer.sendTestMessage({ to: ADDRESS, at: clock.now() });
  recorder.stop();
  await recorder.flush();
}, 180_000);
afterAll(async () => t?.dispose());

describe('A1 coverage: platform.platform_setting, platform.platform_key, platform.mail_delivery (M17-20/21)', () => {
  it('none of the three has a tenant_id column (platform-scoped, approved in the catalog)', async () => {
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

  it('crm_app has exactly the listed rights: no UPDATE on mail_delivery, only the listed UPDATE columns elsewhere', async () => {
    const root = await t.raw('postgres');
    const rights = async (table: string) =>
      (
        await root.query(
          `select has_table_privilege('crm_app', $1::regclass, 'SELECT') as sel,
                  has_table_privilege('crm_app', $1::regclass, 'INSERT') as ins,
                  has_any_column_privilege('crm_app', $1::regclass, 'UPDATE') as upd,
                  has_table_privilege('crm_app', $1::regclass, 'DELETE') as del,
                  has_table_privilege('crm_app', $1::regclass, 'TRUNCATE') as trunc`,
          [table],
        )
      ).rows[0];
    expect(await rights('platform.mail_delivery')).toEqual({
      sel: true,
      ins: true,
      upd: false,
      del: true,
      trunc: false,
    });
    // M15-S2 (owner's OK, 2026-12-30): clearing a console value (the Unite hosts) removes its row, so crm_app may delete here
    expect(await rights('platform.platform_setting')).toEqual({
      sel: true,
      ins: true,
      upd: true,
      del: true,
      trunc: false,
    });
    expect(await rights('platform.platform_key')).toEqual({
      sel: true,
      ins: true,
      upd: true,
      del: true,
      trunc: false,
    });
    const updatable = async (table: string) =>
      (
        await root.query(
          `select array(select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
                   and not a.attisdropped and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                   order by a.attname)::text[] as cols`,
          [table],
        )
      ).rows[0].cols;
    // M15-S2: a setting may hold a text value (an https origin) in value_text
    expect(await updatable('platform.platform_setting')).toEqual([
      'changed_at',
      'changed_by',
      'value_int',
      'value_text',
    ]);
    expect(await updatable('platform.platform_key')).toEqual(['changed_at', 'changed_by']);
    expect(await updatable('platform.mail_delivery')).toEqual([]);
    // the application cannot rewrite a delivery row or move a key to another reference (42501)
    expect(
      await codeOf(
        t.db.withPlatform((tx) => sql`update platform.mail_delivery set result = 'failed'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.platform_key set secret_ref = secret_ref`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
  });

  it('every other application role is refused on all three tables, even under a tenant context', async () => {
    for (const role of OTHER_ROLES) {
      const c = await t.raw(role);
      for (const table of TABLES) {
        await c.query('begin');
        await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
        const read = await codeOf(c.query(`select 1 from ${table} limit 1`));
        await c.query('rollback');
        expect(read, `${role} select ${table}`).toBe('42501');
        await c.query('begin');
        const del = await codeOf(c.query(`delete from ${table}`));
        await c.query('rollback');
        expect(del, `${role} delete ${table}`).toBe('42501');
      }
    }
  });

  it('no address column and no address or key value in any column of a recorded send or a saved key', async () => {
    const root = await t.raw('postgres');
    const cols = (
      await root.query(
        `select column_name, data_type from information_schema.columns
          where table_schema = 'platform' and table_name = any($1)`,
        [TABLES.map((x) => x.split('.')[1])],
      )
    ).rows as { column_name: string; data_type: string }[];
    for (const c of cols.filter((x) => /address|email|mail/.test(x.column_name)))
      expect(`${c.column_name}:${c.data_type}`).toBe('address_hash:bytea');
    const hashes = (await root.query('select octet_length(address_hash) as n from platform.mail_delivery'))
      .rows;
    expect(hashes.length).toBeGreaterThan(0);
    for (const h of hashes) expect(h.n).toBe(32);
    for (const table of TABLES) {
      const rows = (await root.query(`select * from ${table}`)).rows;
      expect(rows.length, table).toBeGreaterThan(0);
      for (const row of rows)
        for (const [col, value] of Object.entries(row)) {
          const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value);
          expect(text.toLowerCase(), `${table}.${col}`).not.toContain('mail.person.a1');
          expect(text, `${table}.${col}`).not.toContain(KEY_VALUE);
        }
    }
  });

  it('no business can have the nil uuid as its id (validated check, 23514)', async () => {
    const root = await t.raw('postgres');
    const c = (
      await root.query(
        `select convalidated from pg_constraint where conrelid = 'platform.tenant'::regclass and conname = 'tenant_id_not_nil'`,
      )
    ).rows;
    expect(c).toEqual([{ convalidated: true }]);
    expect(
      await codeOf(
        root.query(`update platform.tenant set id = '00000000-0000-0000-0000-000000000000' where id = $1`, [
          tenantId,
        ]),
      ),
    ).toBe('23514');
  });
});
