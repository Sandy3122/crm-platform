// M17-02 (PADR-102): the bootstrap command tools/ops/create-first-owner.ts makes the first owner of the operator console
// once, and refuses once an owner exists (active or disabled). It runs here as an operator runs it: a program with this
// test's database and identity keys, the address on stdin (or in CRM_FIRST_OWNER_EMAIL), never in its output.
// Synthetic data only.
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFirstOwner, FirstOwnerRefused, operatorByEmail } from '../src/platform/ops/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const FIRST = 'founder.bootstrap@ops.example.invalid';
const SECOND = 'second.bootstrap@ops.example.invalid';

let t: TestDb; // the program's database
let u: TestDb; // a second database for the function-level cases

function run(args: string[], input: string, extraEnv: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['tools/ops/create-first-owner.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 60_000,
    input,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
      CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
      ...extraEnv,
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const counts = async (db: TestDb) => {
  const root = await db.raw('postgres');
  return (
    await root.query(
      `select (select count(*)::int from platform.operator) as operators,
              (select count(*)::int from platform.operator_action) as actions,
              (select count(*)::int from iam.identity where issuer = 'crm-ops') as identities`,
    )
  ).rows[0];
};

beforeAll(async () => {
  t = await createTestDb();
  u = await createTestDb();
}, 180_000);
afterAll(async () => {
  await t?.dispose();
  await u?.dispose();
});

describe('ops:create-first-owner (the program)', () => {
  it('a dry run changes nothing; --yes makes one owner (crm-ops identity, sealed address, one log entry) and never prints the address', async () => {
    const dry = run([], `${FIRST}\n`);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain('Dry run');
    expect(await counts(t)).toEqual({ operators: 0, actions: 0, identities: 0 });

    const made = run(['--ticket', 'OPS-1702', '--yes'], `${FIRST}\n`);
    expect(made.code, made.out).toBe(0);
    expect(made.out).toMatch(/operator: [0-9a-f-]{36}/);
    expect(made.out.toLowerCase()).not.toContain('founder.bootstrap');
    expect(await counts(t)).toEqual({ operators: 1, actions: 1, identities: 1 });

    const op = await operatorByEmail(t.db, keys, FIRST);
    expect(op).toMatchObject({ role: 'owner', state: 'active' });
    expect(made.out).toContain(op?.id);
    const root = await t.raw('postgres');
    const entry = (
      await root.query(
        'select operator_id, operator_role, action, reason_code, ticket, result, business_id from platform.operator_action',
      )
    ).rows[0];
    expect(entry).toEqual({
      operator_id: op?.id,
      operator_role: 'owner',
      action: 'operator.first_owner_created',
      reason_code: 'bootstrap',
      ticket: 'OPS-1702',
      result: 'done',
      business_id: null,
    });
    const identity = (
      await root.query('select issuer, subject from iam.identity where id = $1', [op?.identityId])
    ).rows[0];
    expect(identity).toEqual({ issuer: 'crm-ops', subject: op?.id });
  });

  it('refuses once an owner exists (exit 2, nothing stored), with another address, in the dry run and from the environment', async () => {
    for (const attempt of [
      run(['--yes'], `${SECOND}\n`),
      run([], `${SECOND}\n`),
      run(['--yes'], '', { CRM_FIRST_OWNER_EMAIL: SECOND }),
      run(['--yes'], `${FIRST}\n`),
    ]) {
      expect(attempt.code, attempt.out).toBe(2);
      expect(attempt.out).toContain('owner_exists');
      expect(attempt.out.toLowerCase()).not.toContain('bootstrap@ops.example.invalid');
    }
    expect(await counts(t)).toEqual({ operators: 1, actions: 1, identities: 1 });
  });

  it('refuses bad input before touching the database: an address as a flag, no address, a bad ticket (never echoed)', async () => {
    const flag = run(['--email', SECOND, '--yes'], '');
    expect(flag.code).toBe(2);
    expect(flag.out.toLowerCase()).not.toContain('second.bootstrap');
    expect(run(['--yes'], 'not an address\n').code).toBe(2);
    expect(run(['--ticket', 'ticket one', '--yes'], `${SECOND}\n`).code).toBe(2);
    expect(await counts(t)).toEqual({ operators: 1, actions: 1, identities: 1 });
  });
});

describe('createFirstOwner (the function)', () => {
  it('two at once make exactly one owner; the other is refused with owner_exists', async () => {
    const results = await Promise.allSettled([
      createFirstOwner(u.db, keys, { email: FIRST }, clock),
      createFirstOwner(u.db, keys, { email: SECOND }, clock),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(FirstOwnerRefused);
    expect((refused.reason as FirstOwnerRefused).code).toBe('owner_exists');
    expect(await counts(u)).toEqual({ operators: 1, actions: 1, identities: 1 });
  });

  it('a disabled owner still counts: the bootstrap is not a way back in', async () => {
    const root = await u.raw('postgres');
    // M17-18: a trigger refuses to disable the last active owner, so the state is made by hand with triggers off (a
    // superuser's session setting): the bootstrap must still refuse if such a state ever exists
    await root.query('begin');
    await root.query('set local session_replication_role = replica');
    await root.query(`update platform.operator set state = 'disabled', disabled_at = now()`);
    await root.query('commit');
    await expect(createFirstOwner(u.db, keys, { email: 'third@ops.example.invalid' }, clock)).rejects.toThrow(
      FirstOwnerRefused,
    );
    expect(await counts(u)).toEqual({ operators: 1, actions: 1, identities: 1 });
    // the app role may disable and re-enable (the grants M17-18 uses), and nothing else changed
    await u.db.withPlatform((tx) =>
      sql`update platform.operator set state = 'active', disabled_at = null`.execute(tx.db),
    );
  });
});
