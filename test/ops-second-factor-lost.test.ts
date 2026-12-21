// M10-14 (review HIGH-3, PADR-023/091): a person who lost their only second factor under the policy ['totp'] gets back in
// through two documented operator commands, with no hand-written SQL. Written from the approved plan
// (.orchestration/M10-14/03-plan.md, "Tests") BEFORE the code exists. The contract the tests assume:
//   node tools/ops/create-operator-identity.ts --issuer <https issuer> --handle <code> --ticket OPS-1234 --reason <code>
//     exit 0 and prints the new id (a uuid), issuer, handle and created_at ("already existed" on a re-run, same id);
//     exit 2 and nothing stored when the issuer is not in CRM_OPERATOR_ISSUERS (so never the e-mail issuer) or a value is bad.
//   createOperatorIdentity(db, { issuer, handle, ticketCode, reasonCode, issuers? }) from src/platform/identity/index.ts:
//     throws, no row: an empty issuer list (message names CRM_OPERATOR_ISSUERS), an unlisted issuer, a bad handle
//     (^[a-z][a-z0-9_-]{1,31}$ or a uuid; never an e-mail address, a name or a space).
//   resetSecondFactor with operatorIssuers: [] is refused first with a message naming CRM_OPERATOR_ISSUERS.
// The tools run as programs with NODE_ENV=test and an EXPLICIT CRM_OPERATOR_ISSUERS, so the configured path is tested and
// not the development fallback. The staff-identity refusal of the reset is covered by test/ops-reset-second-factor.test.ts
// (not repeated). Not covered: the production start-up refusal (src/platform/config/api-production.test.ts), the runbook text.
// Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { DEV_OPERATOR_ISSUER } from '../src/platform/config/index.ts';
import {
  addStaffMember,
  createOperatorIdentity,
  LOCAL_ISSUER,
  removeMembership,
} from '../src/platform/identity/index.ts';
import { resetSecondFactor, SecondFactorResetRefused } from '../src/platform/identity/second-factor.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { credentialsOf, enrol, enrollBegin, freshFactor, sessionStamp } from './support/second-factor.ts';

const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
    'sign_in_policy.manage',
  ]),
];
const OPS_ISSUER = 'https://ops.example.invalid/realms/prod-sim';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const clock = new TestClock('2026-12-21T08:00:00Z');
let t: TestDb;
let api: ApiHarness;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// one set of address keys for the whole file: the tool must read the e-mail addresses this file stored
const KEYS = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
function run(script: string, args: string[], operatorIssuers: string = OPS_ISSUER, input?: string) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 60_000,
    ...(input === undefined ? {} : { input }),
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      CRM_IDENTITY_HMAC_KEY: KEYS.hmacKey.toString('base64'),
      CRM_IDENTITY_ENCRYPTION_KEY: KEYS.encryptionKey.toString('base64'),
      CRM_OPERATOR_ISSUERS: operatorIssuers,
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
// the two commands of the runbook "second factor lost", with their documented flags
const createOperator = (o: { issuer?: string; handle: string; ticket?: string; reason?: string }) =>
  run('tools/ops/create-operator-identity.ts', [
    '--issuer',
    o.issuer ?? OPS_ISSUER,
    '--handle',
    o.handle,
    '--ticket',
    o.ticket ?? 'OPS-5150',
    '--reason',
    o.reason ?? 'second_factor_lost',
  ]);
const resetFactor = (target: string, operator: string) =>
  run('tools/ops/reset-second-factor.ts', [
    '--target',
    target,
    '--operator',
    operator,
    '--ticket',
    'OPS-5150',
    '--reason',
    'lost_device',
  ]);
// the runbook's literal path: the person is named by tenant id + e-mail address on STDIN (never argv), no identity uuid
const resetByEmail = (tenantId: string, operator: string, email: string) =>
  run(
    'tools/ops/reset-second-factor.ts',
    ['--tenant', tenantId, '--operator', operator, '--ticket', 'OPS-5150', '--reason', 'lost_device'],
    OPS_ISSUER,
    `${email}\n`,
  );
const idIn = (out: string) => UUID.exec(out)?.[0] as string;

let rootClient: ReturnType<TestDb['raw']> | undefined;
const sql = async (text: string, params: unknown[] = []) => {
  rootClient ??= t.raw('postgres');
  return ((await (await rootClient).query(text, params)).rows ?? []) as Record<string, unknown>[];
};
const identityCount = async (issuer: string, subject?: string) =>
  Number(
    (
      await sql(
        `select count(*)::int as n from iam.identity where issuer = $1 and ($2::text is null or subject = $2)`,
        [issuer, subject ?? null],
      )
    )[0]?.n,
  );
const probe = (cookie: string) =>
  fetch(`${api.base}/v1/locations`, { headers: { cookie: `__Host-crm_session=${cookie}` } });
const handleOf = () => `ops-${++seq}`;

describe('second factor lost: the runbook commands restore access under the policy [totp]', () => {
  it('criterion 3: with policy [totp] and the factor lost, create-operator-identity then reset-second-factor let the person in again, audited, with no hand-written SQL', async () => {
    const A = await makeTenant(t.db, `Lost factor A ${++seq}`);
    const person = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `lost.factor.${seq}@example.com`,
    });
    const old = await makeSession(t.db, A.tenantId, person.membershipId, clock.now(), ADMIN_PERMS);
    const factor = await enrol(api, old);
    expect((await freshFactor(api, old, factor.secret)).ok, 'verify').toBe(true);
    await sql(
      `insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at, updated_by_membership_id)
       values ($1, $2::text[], $3, $4)`,
      [A.tenantId, ['totp'], clock.now(), A.adminMembershipId],
    );
    expect((await probe(old)).status, 'the stamped session works').toBe(200);

    // the phone is lost: a new e-mail sign-in is gated, and enrolling needs the factor that is gone (a true lock-out)
    const lost = await makeSession(t.db, A.tenantId, person.membershipId, clock.now(), ADMIN_PERMS);
    const gated = await probe(lost);
    expect(gated.status).toBe(403);
    expect(((await gated.json()) as { code: string }).code).toBe('second_factor_required');
    expect((await enrollBegin(api, lost)).status, 'cannot enrol a new app without the old factor').toBe(403);

    // command 1: create the operator identity for the configured issuer
    const memberships = async () => (await sql(`select count(*)::int as n from iam.membership`))[0]?.n;
    const audits = async () =>
      (
        await t.db.withTenant(A.tenantId, ({ db }) =>
          db.selectFrom('platform.audit_log').select('id').execute(),
        )
      ).length;
    const before = { memberships: await memberships(), audits: await audits() };
    const handle = handleOf();
    const created = createOperator({ handle });
    expect(created.code, created.out).toBe(0);
    const operatorId = idIn(created.out);
    expect(operatorId, 'the output carries the id for the ticket').toMatch(UUID);
    expect(created.out).toContain(OPS_ISSUER);
    expect(created.out).toContain(handle);
    const rows = await sql(`select issuer, subject from iam.identity where id = $1`, [operatorId]);
    expect(rows).toEqual([{ issuer: OPS_ISSUER, subject: handle }]);
    // creation touches no tenant: no Membership, no audit row in the person's tenant
    expect(await memberships()).toBe(before.memberships);
    expect(await audits()).toBe(before.audits);
    // a re-run is safe: the same id, nothing changed
    const again = createOperator({ handle });
    expect(again.code, again.out).toBe(0);
    expect(idIn(again.out)).toBe(operatorId);
    expect(again.out).toMatch(/already existed/i);
    expect(await identityCount(OPS_ISSUER, handle)).toBe(1);

    // command 2: the reset
    const reset = resetFactor(person.identityId, operatorId);
    expect(reset.code, reset.out).toBe(0);
    for (const c of [old, lost]) expect((await probe(c)).status, 'old sessions end').toBe(401);
    expect((await credentialsOf(t, person.identityId)).every((c) => c.status === 'revoked')).toBe(true);
    expect((await sessionStamp(t, old))?.end_reason).toBe('revoked');

    // the person signs in again, enrols a new app and is let in
    const fresh = await makeSession(t.db, A.tenantId, person.membershipId, clock.now(), ADMIN_PERMS);
    expect((await probe(fresh)).status, 'still gated until the new factor is verified').toBe(403);
    const next = await enrol(api, fresh);
    expect((await freshFactor(api, fresh, next.secret)).ok, 'verify the new app').toBe(true);
    expect((await probe(fresh)).status).toBe(200);

    // the tenant audit shows the reset: operator id, ticket and reason, one row
    const resets = (
      (await t.db.withTenant(A.tenantId, ({ db }) =>
        db.selectFrom('platform.audit_log').selectAll().execute(),
      )) as { action: string; data: unknown }[]
    ).filter((r) => r.action === 'second_factor.reset_by_operator');
    expect(resets).toHaveLength(1);
    const text = JSON.stringify(resets[0]?.data);
    for (const needle of [operatorId, 'OPS-5150', 'lost_device']) expect(text).toContain(needle);
  }, 120_000);

  it('the runbook path: --tenant plus the e-mail on stdin restores access; an e-mail with no Membership in that tenant is refused (exit 2, nothing revoked, the address never printed)', async () => {
    const A = await makeTenant(t.db, `Lost factor D ${++seq}`);
    const B = await makeTenant(t.db, `Lost factor E ${++seq}`);
    const emailA = `lost.runbook.a${seq}@example.com`;
    const emailB = `lost.runbook.b${seq}@example.com`; // a member of tenant B only
    const personA = await addStaffMember(t.db, KEYS, { tenantId: A.tenantId, email: emailA });
    const personB = await addStaffMember(t.db, KEYS, { tenantId: B.tenantId, email: emailB });
    const cookieA = await makeSession(t.db, A.tenantId, personA.membershipId, clock.now(), ADMIN_PERMS);
    const cookieB = await makeSession(t.db, B.tenantId, personB.membershipId, clock.now(), ADMIN_PERMS);
    await enrol(api, cookieA);
    await enrol(api, cookieB);
    await sql(
      `insert into platform.tenant_sign_in_policy (tenant_id, required_methods, updated_at, updated_by_membership_id)
       values ($1, $2::text[], $3, $4)`,
      [A.tenantId, ['totp'], clock.now(), A.adminMembershipId],
    );
    const op = idIn(createOperator({ handle: handleOf() }).out);

    // refused: B's person named under tenant A, and an address nobody has; nothing changes, the address is not echoed
    for (const [label, email] of [
      ['member of another tenant only', emailB],
      ['unknown address', `nobody.${seq}@example.com`],
    ] as const) {
      const r = resetByEmail(A.tenantId, op, email);
      expect(r.code, `${label}: ${r.out}`).toBe(2);
      expect(r.out, label).not.toContain(email);
      expect(r.out, label).not.toContain(email.split('@')[0] as string);
    }
    expect((await credentialsOf(t, personB.identityId)).every((c) => c.status === 'active')).toBe(true);
    expect((await sessionStamp(t, cookieB))?.ended_at).toBeNull();
    expect((await credentialsOf(t, personA.identityId)).every((c) => c.status === 'active')).toBe(true);
    // a person whose Membership in tenant A was removed is refused under --tenant A too (the address is known, the access is not)
    const emailGone = `lost.runbook.gone${seq}@example.com`;
    const gone = await addStaffMember(t.db, KEYS, { tenantId: A.tenantId, email: emailGone });
    await enrol(api, await makeSession(t.db, A.tenantId, gone.membershipId, clock.now(), ADMIN_PERMS));
    await t.db.withTenant(A.tenantId, (tx) => removeMembership(tx, gone.membershipId, clock.now()));
    const removed = resetByEmail(A.tenantId, op, emailGone);
    expect(removed.code, `removed member: ${removed.out}`).toBe(2);
    expect(removed.out).not.toContain(emailGone);
    expect(removed.out).not.toContain(emailGone.split('@')[0] as string);
    expect((await credentialsOf(t, gone.identityId)).every((c) => c.status === 'active')).toBe(true);
    // the address is never an argument: argv would show in the process list and shell history
    const viaArgv = run('tools/ops/reset-second-factor.ts', [
      '--tenant',
      A.tenantId,
      '--operator',
      op,
      '--ticket',
      'OPS-5150',
      '--reason',
      'lost_device',
      '--email',
      emailA,
    ]);
    expect(viaArgv.code, 'no --email flag').toBe(2);
    expect((await credentialsOf(t, personA.identityId)).every((c) => c.status === 'active')).toBe(true);

    // accepted: the right person in the right tenant; the outcome is the same as with --target
    const ok = resetByEmail(A.tenantId, op, emailA);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).not.toContain(emailA);
    expect((await credentialsOf(t, personA.identityId)).every((c) => c.status === 'revoked')).toBe(true);
    expect((await probe(cookieA)).status, 'old session ended').toBe(401);
    expect((await credentialsOf(t, personB.identityId)).every((c) => c.status === 'active')).toBe(true);
    const fresh = await makeSession(t.db, A.tenantId, personA.membershipId, clock.now(), ADMIN_PERMS);
    const next = await enrol(api, fresh);
    expect((await freshFactor(api, fresh, next.secret)).ok).toBe(true);
    expect((await probe(fresh)).status).toBe(200);
  }, 120_000);

  it('mutation: without the create step the reset has no operator to run as, and the person stays locked out', async () => {
    const A = await makeTenant(t.db, `Lost factor B ${++seq}`);
    const person = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `lost.factor.${seq}@example.com`,
    });
    const first = await makeSession(t.db, A.tenantId, person.membershipId, clock.now(), ADMIN_PERMS);
    await enrol(api, first);
    // an identity that exists but is not an operator of the configured issuer (here: the development issuer, which is
    // NOT listed because CRM_OPERATOR_ISSUERS is set explicitly): the reset is refused and nothing changes
    const stray = (
      await sql(`insert into iam.identity (issuer, subject) values ($1, $2) returning id`, [
        DEV_OPERATOR_ISSUER,
        `stray-${seq}`,
      ])
    )[0]?.id as string;
    const refused = resetFactor(person.identityId, stray);
    expect(refused.code, refused.out).toBe(2);
    expect((await credentialsOf(t, person.identityId)).every((c) => c.status === 'active')).toBe(true);
    // control: the documented create step makes the same reset work
    const op = idIn(createOperator({ handle: handleOf() }).out);
    expect(resetFactor(person.identityId, op).code).toBe(0);
    expect((await credentialsOf(t, person.identityId)).every((c) => c.status === 'revoked')).toBe(true);
  }, 120_000);
});

describe('tools/ops/create-operator-identity.ts refuses the wrong issuer', () => {
  it('an issuer that is not in CRM_OPERATOR_ISSUERS (the development one when a list is set, an unlisted one) and the e-mail sign-in issuer are refused with exit 2 and no row; a listed issuer is accepted', async () => {
    const handle = handleOf();
    for (const [label, issuer] of [
      ['development issuer, not listed', DEV_OPERATOR_ISSUER],
      ['unlisted issuer', 'https://idp.example.invalid/realms/other'],
      ['e-mail sign-in issuer', LOCAL_ISSUER],
    ] as const) {
      const r = createOperator({ issuer, handle });
      expect(r.code, `${label}: ${r.out}`).toBe(2);
      expect(await identityCount(issuer, handle), label).toBe(0);
    }
    // control: the same handle under the listed issuer works, so the refusals were about the issuer
    const ok = createOperator({ handle });
    expect(ok.code, ok.out).toBe(0);
    expect(await identityCount(OPS_ISSUER, handle)).toBe(1);
  }, 120_000);
});

describe('createOperatorIdentity and resetSecondFactor with an empty issuer list (fail closed)', () => {
  it('createOperatorIdentity with issuers: [] refuses, names CRM_OPERATOR_ISSUERS and writes no row', async () => {
    const handle = handleOf();
    await expect(
      createOperatorIdentity(t.db, {
        issuer: OPS_ISSUER,
        handle,
        ticketCode: 'OPS-5150',
        reasonCode: 'second_factor_lost',
        issuers: [],
      }),
    ).rejects.toThrow(/CRM_OPERATOR_ISSUERS/);
    expect(await identityCount(OPS_ISSUER, handle)).toBe(0);
    // control: the same call with the issuer listed creates it
    const made = await createOperatorIdentity(t.db, {
      issuer: OPS_ISSUER,
      handle,
      ticketCode: 'OPS-5150',
      reasonCode: 'second_factor_lost',
      issuers: [OPS_ISSUER],
    });
    expect(made.created).toBe(true);
    expect(await identityCount(OPS_ISSUER, handle)).toBe(1);
  });

  it('resetSecondFactor with operatorIssuers: [] is refused first with "CRM_OPERATOR_ISSUERS is not set" and revokes nothing', async () => {
    const A = await makeTenant(t.db, `Lost factor C ${++seq}`);
    const person = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `lost.factor.${seq}@example.com`,
    });
    const cookie = await makeSession(t.db, A.tenantId, person.membershipId, clock.now(), ADMIN_PERMS);
    await enrol(api, cookie);
    const op = (
      await sql(`insert into iam.identity (issuer, subject) values ($1, $2) returning id`, [
        OPS_ISSUER,
        `empty-list-${seq}`,
      ])
    )[0]?.id as string;
    const input = {
      targetIdentityId: person.identityId,
      operatorIdentityId: op,
      ticketCode: 'OPS-5150',
      reasonCode: 'lost_device',
      now: clock.now(),
    };
    const refused = resetSecondFactor(t.db, { ...input, operatorIssuers: [] });
    await expect(refused).rejects.toBeInstanceOf(SecondFactorResetRefused);
    await expect(refused).rejects.toThrow(/CRM_OPERATOR_ISSUERS is not set/);
    expect((await credentialsOf(t, person.identityId)).every((c) => c.status === 'active')).toBe(true);
    expect((await sessionStamp(t, cookie))?.ended_at).toBeNull();
    // control: with the issuer listed the same call works
    await resetSecondFactor(t.db, { ...input, correlationId: uuidv7(), operatorIssuers: [OPS_ISSUER] });
    expect((await credentialsOf(t, person.identityId)).every((c) => c.status === 'revoked')).toBe(true);
  });
});

describe('the operator handle holds no personal data', () => {
  it.each([
    ['an e-mail address', 'jane.doe@example.com'],
    ['a name with a space', 'jane doe'],
    ['a space inside a code', 'ops 01'],
    ['capitals', 'Ops-01'],
    ['starts with a digit', '1ops'],
    ['one character', 'a'],
    ['33 characters', `a${'b'.repeat(32)}`],
    ['empty', ''],
  ])('refuses %s as a handle and stores nothing', async (_label, handle) => {
    const before = Number((await sql(`select count(*)::int as n from iam.identity`))[0]?.n);
    await expect(
      createOperatorIdentity(t.db, {
        issuer: OPS_ISSUER,
        handle,
        ticketCode: 'OPS-5150',
        reasonCode: 'second_factor_lost',
        issuers: [OPS_ISSUER],
      }),
    ).rejects.toThrow();
    expect(Number((await sql(`select count(*)::int as n from iam.identity`))[0]?.n)).toBe(before);
  });

  it('accepts a lower-case code of 2 to 32 characters and a uuid (an identity-provider subject)', async () => {
    const idpSubject = uuidv7();
    for (const handle of ['ab', `ops-${++seq}_x`, `a${'b'.repeat(31)}`, idpSubject]) {
      const made = await createOperatorIdentity(t.db, {
        issuer: OPS_ISSUER,
        handle,
        ticketCode: 'OPS-5150',
        reasonCode: 'second_factor_lost',
        issuers: [OPS_ISSUER],
      });
      expect(made.handle, handle).toBe(handle);
      expect(await identityCount(OPS_ISSUER, handle), handle).toBe(1);
    }
  });
});
