// Proof A1, what M17-16/17 adds (PADR-102 point 11, 05f section 49): platform.founder_look, platform.operator_handoff and
// platform.operator_look_read. They are our own records of looking inside a business, not the business's data, so they carry
// no tenant_id (approved platform tables in the catalog). What must hold:
//   - only crm_app has rights on them, and only the listed ones; every other application role is refused (42501);
//   - the read log is add-only: crm_app's UPDATE and DELETE are refused by the grants (42501), and even the owner role is
//     refused by the trigger (23514), TRUNCATE included. One exception, for crm_app's one column grant: when the business is
//     being deleted (offboarding step 5) its rows lose their record ids, and only then;
//   - a read row names its session, operator and business together (foreign key);
//   - an ended look and an ended hand-off stay ended; a hand-off code is spent once, also while its session is live;
//   - nothing in them is a code in plain text: the hand-off stores only hashes.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import {
  admitView,
  exchangeHandoff,
  forgetOperatorViewsOf,
  openLook,
  startLook,
} from '../../src/platform/ops/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';
import { makeOperator } from '../support/ops.ts';

const TABLES = ['platform.founder_look', 'platform.operator_handoff', 'platform.operator_look_read'] as const;
const OTHER_ROLES = [
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
] as const;
const clock = new TestClock('2026-12-26T08:00:00Z');
const keys = testKeys();

let t: TestDb;
let tenantId: string;
let code = '';

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? 'no-code',
  );

beforeAll(async () => {
  t = await createTestDb();
  tenantId = (await makeTenant(t.db, 'A1M1717 Business', 'AE')).tenantId;
  const owner = await makeOperator(t.db, keys, {
    email: 'owner.a1look@ops.example.invalid',
    role: 'owner',
    at: clock.now(),
  });
  const look = await startLook(t.db, clock, {
    businessId: tenantId,
    operatorId: owner.operatorId,
    identityId: owner.identityId,
    minutes: 120,
    reasonCode: 'proof_run',
    ticket: 'OPS-1717',
  });
  code = (
    await openLook(t.db, keys, clock, { businessId: tenantId, lookId: look.id, operatorId: owner.operatorId })
  ).code;
  const view = await exchangeHandoff(t.db, keys, { code, now: clock.now(), correlationId: 'a1' });
  if (!view) throw new Error('hand-off refused');
  const admitted = await admitView(t.db, keys, {
    businessId: tenantId,
    secret: view.secret,
    method: 'GET',
    route: '/v1/locations/:id',
    params: { id: tenantId },
    now: clock.now(),
  });
  if (!admitted) throw new Error('view refused');
}, 180_000);
afterAll(async () => t?.dispose());

describe('A1 coverage: platform.founder_look, platform.operator_handoff, platform.operator_look_read (M17-16/17)', () => {
  it('none of the three has a tenant_id column; each holds a row', async () => {
    const root = await t.raw('postgres');
    for (const table of TABLES) {
      const [schema, name] = table.split('.');
      const cols = await root.query(
        'select column_name from information_schema.columns where table_schema = $1 and table_name = $2',
        [schema, name],
      );
      expect(
        cols.rows.map((c) => c.column_name),
        table,
      ).not.toContain('tenant_id');
      expect((await root.query(`select count(*)::int n from ${table}`)).rows[0].n, table).toBe(1);
    }
  });

  it('crm_app: the read log is select and insert only; looks and hand-offs update only their end columns; nothing is deleted', async () => {
    const root = await t.raw('postgres');
    const rights = async (table: string) =>
      (
        await root.query(
          `select has_table_privilege('crm_app', $1::regclass, 'SELECT') as sel,
                  has_table_privilege('crm_app', $1::regclass, 'INSERT') as ins,
                  has_table_privilege('crm_app', $1::regclass, 'DELETE') as del,
                  has_table_privilege('crm_app', $1::regclass, 'TRUNCATE') as trunc,
                  array(select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
                   and not a.attisdropped and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                   order by a.attname)::text[] as upd`,
          [table],
        )
      ).rows[0];
    expect(await rights('platform.operator_look_read')).toEqual({
      sel: true,
      ins: true,
      del: false,
      trunc: false,
      upd: ['path_ids'],
    });
    expect(await rights('platform.founder_look')).toEqual({
      sel: true,
      ins: true,
      del: false,
      trunc: false,
      upd: ['end_reason', 'ended_at'],
    });
    expect(await rights('platform.operator_handoff')).toEqual({
      sel: true,
      ins: true,
      del: false,
      trunc: false,
      upd: ['end_reason', 'ended_at', 'last_seen_at', 'session_token_hash', 'used_at'],
    });
  });

  it('the read log cannot be rewritten: 42501 for the application, 23514 even for the owner role', async () => {
    expect(
      await codeOf(
        t.db.withPlatform((tx) => sql`update platform.operator_look_read set method = 'HEAD'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await codeOf(t.db.withPlatform((tx) => sql`delete from platform.operator_look_read`.execute(tx.db))),
    ).toBe('42501');
    const owner = await t.raw('crm_owner');
    expect(await codeOf(owner.query(`update platform.operator_look_read set method = 'HEAD'`))).toBe('23514');
    expect(await codeOf(owner.query('delete from platform.operator_look_read'))).toBe('23514');
    expect(await codeOf(owner.query('truncate platform.operator_look_read'))).toBe('23514');
    const root = await t.raw('postgres');
    const row = (await root.query('select method, route, path_ids from platform.operator_look_read')).rows[0];
    expect(row).toEqual({ method: 'GET', route: '/v1/locations/:id', path_ids: [tenantId] });
    // owner role: even the one allowed change is refused while the business is active
    expect(await codeOf(owner.query(`update platform.operator_look_read set path_ids = '{}'`))).toBe('23514');
  });

  it('a read row names a real session of that operator and business (foreign key, 23503)', async () => {
    const root = await t.raw('postgres');
    const row = (await root.query('select * from platform.operator_look_read limit 1')).rows[0];
    expect(
      await codeOf(
        root.query(
          `insert into platform.operator_look_read (at, handoff_id, look_id, operator_id, business_id, method, route)
           values ($1, $2, $3, $4, $5, 'GET', '/v1/locations')`,
          [clock.now(), row.handoff_id, row.look_id, row.operator_id, '01900000-0000-7000-8000-0000000000ff'],
        ),
      ),
    ).toBe('23503');
  });

  it('a used code is not used again while its session is live (23514)', async () => {
    const root = await t.raw('postgres');
    const live = (
      await root.query('select id, used_at from platform.operator_handoff where ended_at is null')
    ).rows;
    expect(live).toHaveLength(1);
    expect(live[0].used_at).not.toBeNull();
    expect(
      await codeOf(
        root.query('update platform.operator_handoff set used_at = $1 where id = $2', [
          new Date(clock.now().getTime() + 1000),
          live[0].id,
        ]),
      ),
    ).toBe('23514');
  });

  it('the read rows lose their record ids only when the business is being deleted (offboarding step 5)', async () => {
    const root = await t.raw('postgres');
    // the business is active: the application role may not empty them
    expect(
      await codeOf(
        t.db.withTenant(tenantId, (tx) =>
          sql`update platform.operator_look_read set path_ids = '{}' where business_id = ${tenantId}`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('23514');
    await root.query(`update platform.tenant set state = 'offboarding', offboarding_step = 5 where id = $1`, [
      tenantId,
    ]);
    try {
      expect(await forgetOperatorViewsOf(t.db, tenantId, clock.now())).toBe(1);
      const rows = (await root.query('select path_ids, route from platform.operator_look_read')).rows;
      expect(rows).toEqual([{ path_ids: [], route: '/v1/locations/:id' }]);
      const live = await root.query(
        'select count(*)::int n from platform.operator_handoff where ended_at is null',
      );
      expect(live.rows[0].n).toBe(0);
      // nothing else of a row may change, even then
      expect(
        await codeOf(
          t.db.withTenant(tenantId, (tx) =>
            sql`update platform.operator_look_read set method = 'HEAD'`.execute(tx.db),
          ),
        ),
      ).toBe('42501');
    } finally {
      await root.query(`update platform.tenant set state = 'active', offboarding_step = null where id = $1`, [
        tenantId,
      ]);
    }
  });
  it('an ended look and an ended hand-off stay ended; a spent code is not spent again (23514)', async () => {
    const root = await t.raw('postgres');
    const at = clock.now();
    await root.query(`update platform.founder_look set ended_at = $1, end_reason = 'ended'`, [at]);
    // (offboarding above ended it already)
    await root.query(
      `update platform.operator_handoff set ended_at = $1, end_reason = 'logout' where ended_at is null`,
      [at],
    );
    expect(
      await codeOf(root.query('update platform.founder_look set ended_at = null, end_reason = null')),
    ).toBe('23514');
    expect(
      await codeOf(root.query('update platform.operator_handoff set ended_at = null, end_reason = null')),
    ).toBe('23514');
    expect(
      await codeOf(
        root.query('update platform.operator_handoff set used_at = $1', [new Date(at.getTime() + 1)]),
      ),
    ).toBe('23514');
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
      }
    }
  });

  it('the hand-off keeps hashes only: the code is in no column', async () => {
    const root = await t.raw('postgres');
    for (const table of TABLES)
      for (const row of (await root.query(`select * from ${table}`)).rows)
        for (const [col, value] of Object.entries(row)) {
          const text = Buffer.isBuffer(value) ? value.toString('base64url') : String(value);
          expect(text, `${table}.${col}`).not.toContain(code);
        }
  });
});
