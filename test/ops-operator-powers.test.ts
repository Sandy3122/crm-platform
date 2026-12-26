// M17-03 review HIGH-1 (PADR-102 point 12, 05f section 50): an ACTIVE console operator (issuer crm-ops, its platform.operator
// row active) is a platform operator for the two operator powers that existed before the console, also when
// CRM_OPERATOR_ISSUERS is not set at all (production may start with only CRM_OPS_HOST):
//   - resetting a staff person's lost second factor (resetSecondFactor and tools/ops/reset-second-factor.ts);
//   - asking a business for operator access (requestOperatorAccess and tools/ops/request-operator-access.ts).
// A crm-ops identity without an operator row, or with an invited or disabled one, is refused, and nothing changes.
// Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { assertApiProductionConfig } from '../src/platform/config/index.ts';
import {
  addStaffMember,
  CONSOLE_OPERATOR_ISSUER,
  OperatorAccessInputError,
  requestOperatorAccess,
} from '../src/platform/identity/index.ts';
import {
  newTotpCredential,
  resetSecondFactor,
  SecondFactorResetRefused,
} from '../src/platform/identity/second-factor.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { disableOperator } from '../src/platform/ops/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

const keys = testKeys();
const sfKeys = { sealKey: randomBytes(32), attemptKey: randomBytes(32) };
const clock = new TestClock('2026-12-26T16:00:00Z');
const NO_LIST: readonly string[] = []; // what production with only CRM_OPS_HOST has
let t: TestDb;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
}, 180_000);
afterAll(async () => {
  await t?.dispose();
});

/** A staff person of a new business with one active authenticator. */
async function staffWithFactor() {
  const tenant = await makeTenant(t.db, `Powers ${++seq}`);
  const person = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `powers.staff.${seq}@example.invalid`,
  });
  const made = await t.db.withPlatform(({ db }) =>
    newTotpCredential(db, sfKeys, person.identityId, clock.now()),
  );
  const root = await t.raw('postgres');
  await root.query(
    `update iam.identity_credential set status = 'active', confirmed_at = now() where id = $1`,
    [made.id],
  );
  return { tenantId: tenant.tenantId, identityId: person.identityId, credentialId: made.id };
}
const statusOf = async (credentialId: string) =>
  (
    await (
      await t.raw('postgres')
    ).query('select status from iam.identity_credential where id = $1', [credentialId])
  ).rows[0].status;
const requestsIn = async (tenantId: string) =>
  Number(
    (
      await (
        await t.raw('postgres')
      ).query('select count(*)::int as n from iam.operator_access_request where tenant_id = $1', [tenantId])
    ).rows[0].n,
  );
const operator = (state: 'active' | 'invited' = 'active') =>
  makeOperator(t.db, keys, {
    email: `powers.op.${++seq}@ops.example.invalid`,
    role: 'support',
    state,
    at: clock.now(),
  });

describe('with only CRM_OPS_HOST set (no CRM_OPERATOR_ISSUERS)', () => {
  it('production starts (every other production setting present, CRM_OPERATOR_ISSUERS absent)', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      CRM_HTTP_TRUST_PROXY_HOPS: '1',
      CRM_OPS_HOST: 'ops.crm.example.invalid',
      CRM_SERVICE_TOKEN_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
      CRM_SERVICE_TOKEN_SIGNING_KEY_KID: 'platform-key-1',
      CRM_SERVICE_TOKEN_ISSUER: 'https://id.example.com/',
      CRM_SERVICE_TOKEN_ENDPOINT_URL: 'https://api.example.com/v1/oauth/token',
      CRM_SMTP_HOST: 'smtp.example.invalid',
      CRM_SMTP_USER: 'smtp-user-synthetic',
      CRM_SMTP_PASSWORD: randomBytes(12).toString('base64'),
      CRM_SMTP_FROM: 'no-reply@mail.example.invalid',
      CRM_IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
      CRM_IDENTITY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
      CRM_DB_HOST: 'db.example.invalid',
      CRM_DB_NAME: 'crm',
      CRM_DB_PASSWORD: randomBytes(12).toString('base64'),
    };
    expect(() => assertApiProductionConfig(env)).not.toThrow();
    // M17-23: with the console, the hand-off is the only way an operator reaches /v1: an older issuer as well is refused
    expect(() =>
      assertApiProductionConfig({ ...env, CRM_OPERATOR_ISSUERS: 'https://id.example.com/realms/ops' }),
    ).toThrow(/CRM_OPERATOR_ISSUERS and CRM_OPS_HOST cannot both be set in production/);
  });

  it('an active console operator resets a staff second factor and asks a business for access', async () => {
    const staff = await staffWithFactor();
    const op = await operator();
    const result = await resetSecondFactor(t.db, {
      targetIdentityId: staff.identityId,
      operatorIdentityId: op.identityId,
      ticketCode: 'OPS-7001',
      reasonCode: 'lost_device',
      now: clock.now(),
      operatorIssuers: NO_LIST,
    });
    expect(result.credentialsRevoked).toBe(1);
    expect(await statusOf(staff.credentialId)).toBe('revoked');
    const asked = await requestOperatorAccess(t.db, {
      tenantId: staff.tenantId,
      identityId: op.identityId,
      reasonCode: 'support_ticket',
      ticketCode: 'OPS-7001',
      operatorIssuers: NO_LIST,
    });
    expect(asked.id).toEqual(expect.any(String));
    expect(await requestsIn(staff.tenantId)).toBe(1);
  });

  it('a crm-ops identity without an operator row, an invited and a disabled operator are refused; nothing changes', async () => {
    const staff = await staffWithFactor();
    const bare = await t.db.withPlatform(async ({ db }) => {
      const id = uuidv7();
      await db
        .insertInto('iam.identity')
        .values({ id, issuer: CONSOLE_OPERATOR_ISSUER, subject: id })
        .execute();
      return id;
    });
    const invited = await operator('invited');
    const disabled = await operator();
    await t.db.withPlatform((tx) => disableOperator(tx, disabled.operatorId, clock.now()));
    for (const who of [bare, invited.identityId, disabled.identityId]) {
      await expect(
        resetSecondFactor(t.db, {
          targetIdentityId: staff.identityId,
          operatorIdentityId: who,
          ticketCode: 'OPS-7002',
          reasonCode: 'lost_device',
          now: clock.now(),
          operatorIssuers: NO_LIST,
        }),
      ).rejects.toBeInstanceOf(SecondFactorResetRefused);
      await expect(
        requestOperatorAccess(t.db, {
          tenantId: staff.tenantId,
          identityId: who,
          reasonCode: 'support_ticket',
          ticketCode: 'OPS-7002',
          operatorIssuers: NO_LIST,
        }),
      ).rejects.toBeInstanceOf(OperatorAccessInputError);
    }
    expect(await statusOf(staff.credentialId)).toBe('active');
    expect(await requestsIn(staff.tenantId)).toBe(0);
  });
});

describe('the terminal commands accept an active console operator', () => {
  const run = (tool: string, args: string[]) => {
    const r = spawnSync(process.execPath, [`tools/ops/${tool}`, ...args], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        // test mode: CRM_OPERATOR_ISSUERS is unset, so only the synthetic https issuer is listed, never crm-ops
        NODE_ENV: 'test',
        CRM_DB_HOST: t.config.host,
        CRM_DB_PORT: String(t.config.port),
        CRM_DB_NAME: t.name,
        CRM_DB_PASSWORD: DB_PASSWORD,
        CRM_IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
        CRM_IDENTITY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      },
    });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };

  it('reset-second-factor and request-operator-access run for it, and refuse a disabled one', async () => {
    const staff = await staffWithFactor();
    const op = await operator();
    const reset = run('reset-second-factor.ts', [
      '--target',
      staff.identityId,
      '--operator',
      op.identityId,
      '--ticket',
      'OPS-7003',
      '--reason',
      'lost_device',
    ]);
    expect(reset.code, reset.out).toBe(0);
    expect(await statusOf(staff.credentialId)).toBe('revoked');
    const ask = run('request-operator-access.ts', [
      '--tenant',
      staff.tenantId,
      '--identity',
      op.identityId,
      '--reason',
      'support_ticket',
      '--ticket',
      'OPS-7003',
    ]);
    expect(ask.code, ask.out).toBe(0);
    expect(await requestsIn(staff.tenantId)).toBe(1);

    await t.db.withPlatform((tx) => disableOperator(tx, op.operatorId, clock.now()));
    const refused = run('request-operator-access.ts', [
      '--tenant',
      staff.tenantId,
      '--identity',
      op.identityId,
      '--reason',
      'support_ticket',
      '--ticket',
      'OPS-7004',
    ]);
    expect(refused.code).not.toBe(0);
    expect(await requestsIn(staff.tenantId)).toBe(1);
  });
});
