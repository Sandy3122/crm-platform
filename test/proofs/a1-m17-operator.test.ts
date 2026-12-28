// Proof A1, what M17-02 adds (PADR-102): the platform-scoped tables platform.operator, platform.operator_session and
// platform.operator_action. They hold our own team, not a business's data, so they carry no tenant_id (the catalog lists
// them as approved platform tables). What must hold:
//   - only crm_app has rights on them, and only the listed ones: every other application role is refused (42501);
//   - the activity log is add-only: crm_app's UPDATE and DELETE are refused by the grants (42501), and even the owner role
//     (which has every right) is refused by the trigger (23514), TRUNCATE included;
//   - no address is readable in plain text: no column of the three tables, read as the superuser, contains the address;
//   - an ended session stays ended; an operator's address and identity cannot be changed by the application.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { emailHash } from '../../src/platform/identity/codes.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  createFirstOwner,
  openOperatorEmail,
  operatorByEmail,
  recordOperatorAction,
} from '../../src/platform/ops/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';

const TABLES = ['platform.operator', 'platform.operator_session', 'platform.operator_action'] as const;
const OTHER_ROLES = [
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
] as const;
const ADDRESS = 'first.owner.a1@ops.example.invalid';
const clock = new TestClock('2026-12-26T08:00:00Z');
const keys = testKeys();

let t: TestDb;
let operatorId: string;
let tenantId: string;

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? 'no-code',
  );

beforeAll(async () => {
  t = await createTestDb();
  tenantId = (await makeTenant(t.db, 'A1M17 Business', 'AE')).tenantId;
  operatorId = (await createFirstOwner(t.db, keys, { email: ADDRESS, ticket: 'OPS-1700' }, clock)).operatorId;
  await t.db.withPlatform(async (tx) => {
    await recordOperatorAction(
      tx,
      {
        operatorId,
        operatorRole: 'owner',
        action: 'business.plan_set',
        businessId: tenantId,
        reasonCode: 'upgrade',
        ticket: 'OPS-1701',
        result: 'done',
      },
      clock,
    );
    await tx.db
      .insertInto('platform.operator_session')
      .values({
        token_hash: randomBytes(32),
        operator_id: operatorId,
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 8 * 3600_000),
      })
      .execute();
  });
}, 180_000);
afterAll(async () => t?.dispose());

describe('A1 coverage: platform.operator, platform.operator_session, platform.operator_action (M17-02)', () => {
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

  it('crm_app has exactly the listed rights: the log is select and insert only; operator and session are never deleted', async () => {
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
    expect(await rights('platform.operator_action')).toEqual({
      sel: true,
      ins: true,
      upd: false,
      del: false,
      trunc: false,
    });
    for (const table of ['platform.operator', 'platform.operator_session'])
      expect(await rights(table), table).toEqual({
        sel: true,
        ins: true,
        upd: true,
        del: false,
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
    // M17-18: invited_at (an invite sent again) joins the three
    expect(await updatable('platform.operator')).toEqual(['disabled_at', 'invited_at', 'role', 'state']);
    // M17-15: of the global identity, the application may change the sign-in block only (never the issuer or subject)
    expect(await updatable('iam.identity')).toEqual(['sign_in_blocked_at']);
    expect(await updatable('platform.operator_session')).toEqual([
      'end_reason',
      'ended_at',
      'last_seen_at',
      'step_up_at',
    ]);
  });

  it('the application role cannot UPDATE or DELETE an activity-log entry (42501), and the entry is unchanged', async () => {
    expect(
      await codeOf(
        t.db.withPlatform((tx) => sql`update platform.operator_action set result = 'failed'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await codeOf(t.db.withPlatform((tx) => sql`delete from platform.operator_action`.execute(tx.db))),
    ).toBe('42501');
    const app = await t.raw('crm_app');
    expect(await codeOf(app.query('truncate platform.operator_action'))).toBe('42501');
    const root = await t.raw('postgres');
    const r = await root.query('select action, result from platform.operator_action order by at, id');
    expect(r.rows).toEqual([
      { action: 'operator.first_owner_created', result: 'done' },
      { action: 'business.plan_set', result: 'done' },
    ]);
  });

  it('even the owner role, which has every right, cannot rewrite, delete or truncate the log (trigger, 23514)', async () => {
    const owner = await t.raw('crm_owner');
    expect(await codeOf(owner.query(`update platform.operator_action set result = 'failed'`))).toBe('23514');
    expect(await codeOf(owner.query('delete from platform.operator_action'))).toBe('23514');
    expect(await codeOf(owner.query('truncate platform.operator_action'))).toBe('23514');
    const root = await t.raw('postgres');
    expect((await root.query('select count(*)::int as n from platform.operator_action')).rows[0].n).toBe(2);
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

  it('no column of the three tables holds the address in plain text; the sealed value opens only with its own operator id', async () => {
    const root = await t.raw('postgres');
    for (const table of TABLES) {
      const rows = (await root.query(`select * from ${table}`)).rows;
      expect(rows.length, table).toBeGreaterThan(0);
      for (const row of rows)
        for (const [col, value] of Object.entries(row)) {
          const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value);
          expect(text.toLowerCase(), `${table}.${col}`).not.toContain(ADDRESS);
          expect(text.toLowerCase(), `${table}.${col}`).not.toContain('first.owner.a1');
        }
    }
    const row = (await root.query('select id, email_ciphertext from platform.operator')).rows[0];
    expect(openOperatorEmail(keys, row.id, row.email_ciphertext)).toBe(ADDRESS);
    expect(() => openOperatorEmail(keys, uuidv7(), row.email_ciphertext)).toThrow();
    // found by its lookup value, whatever the case and spaces it is typed with
    expect((await operatorByEmail(t.db, keys, `  ${ADDRESS.toUpperCase()} `))?.id).toBe(operatorId);
    expect(await operatorByEmail(t.db, keys, 'someone.else@ops.example.invalid')).toBeUndefined();
  });

  it('the application cannot change an operator address or identity (42501); an ended session stays ended (23514)', async () => {
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.operator set email_hash = ${randomBytes(32)} where id = ${operatorId}::uuid`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('42501');
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.operator set identity_id = ${uuidv7()}::uuid where id = ${operatorId}::uuid`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('42501');
    // control: the allowed columns change
    await t.db.withPlatform((tx) =>
      sql`update platform.operator_session set step_up_at = ${clock.now()}, last_seen_at = ${clock.now()}`.execute(
        tx.db,
      ),
    );
    await t.db.withPlatform((tx) =>
      sql`update platform.operator_session set ended_at = ${clock.now()}, end_reason = 'logout'`.execute(
        tx.db,
      ),
    );
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.operator_session set ended_at = null, end_reason = null`.execute(tx.db),
        ),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.operator_session set end_reason = 'idle'`.execute(tx.db),
        ),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        t.db.withPlatform((tx) =>
          sql`update platform.operator_session set last_seen_at = ${clock.now()}`.execute(tx.db),
        ),
      ),
    ).toBe('23514');
  });

  it('the log refuses values that are not codes (a sentence, an address) at the database too (23514)', async () => {
    const insert = (over: Record<string, string>) =>
      codeOf(
        t.db.withPlatform((tx) =>
          sql`insert into platform.operator_action (at, operator_id, operator_role, action, reason_code, ticket, result)
              values (${clock.now()}, ${operatorId}::uuid, 'owner', ${over.action ?? 'business.viewed'},
                      ${over.reason ?? null}, ${over.ticket ?? null}, 'done')`.execute(tx.db),
        ),
      );
    expect(await insert({})).toBe('ok'); // control
    expect(await insert({ action: 'Called the owner about it' })).toBe('23514');
    expect(await insert({ reason: 'someone@example.invalid' })).toBe('23514');
    expect(await insert({ ticket: 'ticket for someone' })).toBe('23514');
    // PADR-102: 'attempted' is a result (the row before the result row); the founder look's length is 60 to 480 minutes
    const withResult = (result: string, minutes: number | null, correlation: string | null = uuidv7()) =>
      codeOf(
        t.db.withPlatform((tx) =>
          sql`insert into platform.operator_action
                (at, operator_id, operator_role, action, result, duration_minutes, correlation_id)
              values (${clock.now()}, ${operatorId}::uuid, 'owner', 'business.looked', ${result}, ${minutes},
                      ${correlation}::uuid)`.execute(tx.db),
        ),
      );
    expect(await withResult('attempted', 60)).toBe('ok');
    expect(await withResult('attempted', 60, null)).toBe('23514'); // an attempt is joined to its result by the id
    expect(await withResult('done', 480)).toBe('ok');
    expect(await withResult('done', 59)).toBe('23514');
    expect(await withResult('done', 481)).toBe('23514');
    expect(await withResult('maybe', null)).toBe('23514');
  });

  it('M17-15: the sign-in block of an identity cannot be changed under a tenant context (42501), even by crm_app', async () => {
    const staff = uuidv7();
    const root = await t.raw('postgres');
    await root.query(`insert into iam.identity (id, issuer, subject) values ($1, 'crm-local', $2)`, [
      staff,
      `a1blk-${staff}`,
    ]);
    const app = await t.raw('crm_app');
    await app.query('begin');
    await app.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const err = await codeOf(
      app.query('update iam.identity set sign_in_blocked_at = now() where id = $1', [staff]),
    );
    await app.query('rollback');
    expect(err).toBe('42501');
    const r = await root.query('select sign_in_blocked_at from iam.identity where id = $1', [staff]);
    expect(r.rows[0].sign_in_blocked_at).toBeNull();
  });

  it("an operator's identity must be its own crm-ops identity: a staff identity is refused (23514); a staff address hashes differently", async () => {
    // the same address as a staff sign-in gets a different lookup value, so the two never collide or match
    const root = await t.raw('postgres');
    const stored = (await root.query('select email_hash from platform.operator where id = $1', [operatorId]))
      .rows[0];
    expect(Buffer.compare(stored.email_hash, emailHash(keys, ADDRESS))).not.toBe(0);
    const staffIdentity = uuidv7();
    await t.db.withPlatform((tx) =>
      sql`insert into iam.identity (id, issuer, subject) values (${staffIdentity}::uuid, 'crm-local', ${`a1m17-${staffIdentity}`})`.execute(
        tx.db,
      ),
    );
    const insertOperator = (id: string, identityId: string) =>
      codeOf(
        t.db.withPlatform((tx) =>
          sql`insert into platform.operator (id, identity_id, email_hash, email_ciphertext, role, created_at)
              values (${id}::uuid, ${identityId}::uuid, ${randomBytes(32)}, ${randomBytes(60)}, 'support', ${clock.now()})`.execute(
            tx.db,
          ),
        ),
      );
    expect(await insertOperator(uuidv7(), staffIdentity)).toBe('23514');
    // a crm-ops identity whose subject is another operator id is refused too
    const other = uuidv7();
    const opsIdentity = uuidv7();
    await t.db.withPlatform((tx) =>
      sql`insert into iam.identity (id, issuer, subject) values (${opsIdentity}::uuid, 'crm-ops', ${other})`.execute(
        tx.db,
      ),
    );
    expect(await insertOperator(uuidv7(), opsIdentity)).toBe('23514');
    // control: the matching operator id is accepted, and may be 'invited'
    expect(await insertOperator(other, opsIdentity)).toBe('ok');
    await t.db.withPlatform((tx) =>
      sql`update platform.operator set state = 'invited' where id = ${other}::uuid`.execute(tx.db),
    );
    // even the owner role cannot point an operator at the staff identity
    const owner = await t.raw('crm_owner');
    expect(
      await codeOf(
        owner.query('update platform.operator set identity_id = $1 where id = $2', [staffIdentity, other]),
      ),
    ).toBe('23514');
  });
});

describe('A1 coverage: platform.ops_daily_mail (M17-09, the daily owner mail claim)', () => {
  const TABLE = 'platform.ops_daily_mail';

  it('has no tenant_id column and holds only a code, a day, counts and times', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select column_name from information_schema.columns where table_schema = 'platform' and table_name = 'ops_daily_mail'
        order by column_name`,
    );
    expect(r.rows.map((c) => c.column_name)).toEqual([
      'day',
      'kind',
      'recipients',
      'sent_at',
      'tried_at',
      'tries',
    ]);
  });

  it('crm_app selects and inserts, updates only tries, tried_at, sent_at and recipients, and never deletes', async () => {
    const root = await t.raw('postgres');
    const r = (
      await root.query(
        `select has_table_privilege('crm_app', $1::regclass, 'SELECT') as sel,
                has_table_privilege('crm_app', $1::regclass, 'INSERT') as ins,
                has_table_privilege('crm_app', $1::regclass, 'DELETE') as del,
                has_table_privilege('crm_app', $1::regclass, 'TRUNCATE') as trunc,
                array(select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
                       and not a.attisdropped and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                       order by a.attname)::text[] as upd`,
        [TABLE],
      )
    ).rows[0];
    expect(r).toEqual({
      sel: true,
      ins: true,
      del: false,
      trunc: false,
      upd: ['recipients', 'sent_at', 'tried_at', 'tries'],
    });
    await t.db.withPlatform((tx) =>
      sql`insert into platform.ops_daily_mail (kind, day) values ('decision_due', '2026-12-26')`.execute(
        tx.db,
      ),
    );
    expect(
      await codeOf(
        t.db.withPlatform((tx) => sql`update platform.ops_daily_mail set day = '2026-12-27'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await codeOf(t.db.withPlatform((tx) => sql`delete from platform.ops_daily_mail`.execute(tx.db))),
    ).toBe('42501');
    expect((await root.query(`select count(*)::int as n from ${TABLE}`)).rows[0].n).toBe(1);
  });

  it('every other application role is refused, even under a tenant context', async () => {
    for (const role of OTHER_ROLES) {
      const c = await t.raw(role);
      await c.query('begin');
      await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      const read = await codeOf(c.query(`select 1 from ${TABLE} limit 1`));
      await c.query('rollback');
      expect(read, `${role} select`).toBe('42501');
      await c.query('begin');
      const write = await codeOf(
        c.query(`insert into ${TABLE} (kind, day) values ('decision_due', '2026-12-28')`),
      );
      await c.query('rollback');
      expect(write, `${role} insert`).toBe('42501');
    }
  });
});
