// The break-glass command tools/ops/reset-operator-factor.ts (M17-03, orchestrator decision 2026-12-26): resets ONE
// operator's authenticator from the terminal, even the only owner's. Run as a program, the way an operator does:
//   - a dry run changes nothing; --yes revokes the app, ends every live console session (factor_reset) and logs one row;
//   - an unknown address and a disabled operator are refused with the same output, nothing changed;
//   - the address is read from stdin and never printed.
// Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { newTotpCredential } from '../src/platform/identity/second-factor.ts';
import { createOperatorSession, disableOperator } from '../src/platform/ops/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T18:00:00Z');
const ONLY_OWNER = 'only.owner.glass@ops.example.invalid';
const MAIL_FILE = join(tmpdir(), `ops-glass-mail-${process.pid}-${Date.now()}.txt`);
let t: TestDb;

function run(args: string[], input: string) {
  const r = spawnSync(process.execPath, ['tools/ops/reset-operator-factor.ts', ...args], {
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
      CRM_DEV_MAIL_FILE: MAIL_FILE,
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const ARGS = ['--reason', 'lost_phone', '--ticket', 'OPS-9001'];

/** an operator with one active authenticator and one live console session */
async function operatorWithFactor(email: string) {
  const op = await makeOperator(t.db, keys, { email, role: 'owner', at: clock.now() });
  const sf = { sealKey: randomBytes(32), attemptKey: randomBytes(32) };
  const cred = await t.db.withPlatform(({ db }) => newTotpCredential(db, sf, op.identityId, clock.now()));
  const root = await t.raw('postgres');
  await root.query(
    `update iam.identity_credential set status = 'active', confirmed_at = now() where id = $1`,
    [cred.id],
  );
  await t.db.withPlatform((tx) =>
    createOperatorSession(tx, keys, {
      operatorId: op.operatorId,
      identityId: op.identityId,
      role: 'owner',
      now: clock.now(),
      stepUp: false,
    }),
  );
  return op;
}
async function stateOf(op: { operatorId: string; identityId: string }) {
  const root = await t.raw('postgres');
  const q = async (text: string, id: string) => (await root.query(text, [id])).rows;
  return {
    credentials: (
      await q('select status from iam.identity_credential where identity_id = $1', op.identityId)
    ).map((r) => r.status),
    sessions: (
      await q('select end_reason from platform.operator_session where operator_id = $1', op.operatorId)
    ).map((r) => r.end_reason),
    log: await q(
      `select action, reason_code, ticket, result, result_code from platform.operator_action where operator_id = $1`,
      op.operatorId,
    ),
  };
}

beforeAll(async () => {
  t = await createTestDb();
}, 180_000);
afterAll(async () => {
  await t?.dispose();
});

describe('tools/ops/reset-operator-factor.ts', () => {
  it('the only owner: a dry run changes nothing; --yes revokes the app, ends the sessions and logs one row', async () => {
    const op = await operatorWithFactor(ONLY_OWNER);
    const dry = run(ARGS, `${ONLY_OWNER}\n`);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toMatch(/Dry run: would revoke 1 authenticator\(s\) and end 1 session\(s\)/);
    expect(await stateOf(op)).toEqual({ credentials: ['active'], sessions: [null], log: [] });

    const done = run([...ARGS, '--yes'], `${ONLY_OWNER}\n`);
    expect(done.code, done.out).toBe(0);
    expect(done.out).not.toContain('example.invalid');
    expect(done.out).toContain('Notice e-mailed to the operator.');
    expect(readFileSync(MAIL_FILE, 'utf8')).toContain(`to: ${ONLY_OWNER}\nsecond factor: reset_by_operator`);
    expect(await stateOf(op)).toEqual({
      credentials: ['revoked'],
      sessions: ['factor_reset'],
      log: [
        {
          action: 'operator.factor_reset_break_glass',
          reason_code: 'lost_phone',
          ticket: 'OPS-9001',
          result: 'done',
          result_code: 'break_glass',
        },
      ],
    });
  });

  it('an unknown address and a disabled operator are refused with the same output; nothing changes', async () => {
    const op = await operatorWithFactor('disabled.glass@ops.example.invalid');
    await t.db.withPlatform((tx) => disableOperator(tx, op.operatorId, clock.now()));
    const before = await stateOf(op);
    const unknown = run([...ARGS, '--yes'], 'nobody.glass@ops.example.invalid\n');
    const disabled = run([...ARGS, '--yes'], 'disabled.glass@ops.example.invalid\n');
    expect(unknown.code).toBe(2);
    expect(disabled.code).toBe(2);
    expect(disabled.out).toBe(unknown.out);
    expect(unknown.out).not.toContain('example.invalid');
    expect(await stateOf(op)).toEqual(before);
  });

  it('refuses a missing reason or ticket and an address given as a flag, before touching anything', () => {
    for (const args of [
      ['--ticket', 'OPS-9001', '--yes'],
      ['--reason', 'lost_phone', '--yes'],
      [...ARGS, '--email', ONLY_OWNER],
    ]) {
      const r = run(args, `${ONLY_OWNER}\n`);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.out).not.toContain('example.invalid');
    }
  });
});
