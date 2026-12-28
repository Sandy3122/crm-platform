// The break-glass command tools/ops/reset-operator-factor.ts (M17-03, orchestrator decision 2026-12-26): resets ONE
// operator's authenticator from the terminal, even the only owner's. Run as a program, the way an operator does:
//   - a dry run changes nothing; --yes revokes the app, ends every live console session (factor_reset) and every open
//     read-only window in the CRM (M17-23), and logs one row;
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
import {
  createOperatorSession,
  disableOperator,
  exchangeHandoff,
  openLook,
  startLook,
} from '../src/platform/ops/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T18:00:00Z');
const ONLY_OWNER = 'only.owner.glass@ops.example.invalid';
const MAIL_FILE = join(tmpdir(), `ops-glass-mail-${process.pid}-${Date.now()}.txt`);
let t: TestDb;
let businessId = '';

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
/** a founder look of the business, opened in the CRM (an open read-only window of this operator) */
async function openWindow(op: { operatorId: string; identityId: string }) {
  const look = await startLook(t.db, clock, {
    businessId,
    operatorId: op.operatorId,
    identityId: op.identityId,
    minutes: 60,
    reasonCode: 'audit_check',
    ticket: 'OPS-9002',
  });
  const { code } = await openLook(t.db, keys, clock, {
    businessId,
    lookId: look.id,
    operatorId: op.operatorId,
  });
  const view = await exchangeHandoff(t.db, keys, { code, now: clock.now(), correlationId: 'c-glass' });
  if (!view) throw new Error('the hand-off was refused');
}
async function openWindows(operatorId: string) {
  const root = await t.raw('postgres');
  const r = await root.query(
    'select count(*)::int n from platform.operator_handoff where operator_id = $1 and ended_at is null',
    [operatorId],
  );
  return Number(r.rows[0].n);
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
      // the reset's own rows (the look opened for the window test logs its own codes)
      `select action, reason_code, ticket, result, result_code from platform.operator_action
        where operator_id = $1 and action like 'operator.%'`,
      op.operatorId,
    ),
  };
}

beforeAll(async () => {
  t = await createTestDb();
  businessId = (await makeTenant(t.db, 'Glassco Studio', 'AE')).tenantId;
}, 180_000);
afterAll(async () => {
  await t?.dispose();
});

describe('tools/ops/reset-operator-factor.ts', () => {
  it('the only owner: a dry run changes nothing; --yes revokes the app, ends the sessions and logs one row', async () => {
    const op = await operatorWithFactor(ONLY_OWNER);
    await openWindow(op);
    expect(await openWindows(op.operatorId)).toBe(1);
    const dry = run(ARGS, `${ONLY_OWNER}\n`);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toMatch(/Dry run: would revoke 1 authenticator\(s\) and end 1 session\(s\)/);
    expect(await stateOf(op)).toEqual({ credentials: ['active'], sessions: [null], log: [] });
    expect(await openWindows(op.operatorId)).toBe(1);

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
    // M17-23: the break-glass reset also ends the operator's open read-only windows in the CRM
    expect(await openWindows(op.operatorId)).toBe(0);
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
