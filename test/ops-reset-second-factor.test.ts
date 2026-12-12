// M10-04 (PADR-091 point 6): the operator recovery tool tools/ops/reset-second-factor.ts, written from the approved plan
// (.orchestration/M10-04/03-plan.md, step 11 and "Tests") BEFORE it exists. The tests run the tool as a program, the way an
// operator does, against the test database, so they do not depend on the name of any function behind it. The contract
// (flags are the plan's; the rest is the smallest reading of it):
//   node tools/ops/reset-second-factor.ts --target <identity uuid> --operator <operator identity uuid> --ticket OPS-1234 --reason <code>
//   exit 0 on success, non-zero (and nothing changed) on any refusal or bad argument; `--identity` is NOT a flag any more
//   (it would invite resetting the wrong person), so it is refused like any unknown flag.
// It refuses: target equal to operator; an operator that is not on the operator-issuer allow-list (CRM_OPERATOR_ISSUERS,
// the synthetic development issuer when NODE_ENV=test). It revokes every credential of the target (never deletes), ends
// the target's live sessions (end_reason 'revoked') in EVERY tenant the target belongs to, including a tenant whose first
// admin was created by createTenant (that path writes no iam.identity_tenant row), and writes one audit row per affected
// tenant holding the operator id, ticket and reason. Not covered here: the e-mail notice to the target (no injection point
// is named in the plan). Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb, UAE_LOCATION } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import {
  credentialsOf,
  enrol,
  enrollBegin,
  freshFactor,
  identityOfMembership,
  sessionStamp,
} from './support/second-factor.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const ADMIN_PERMS = [
  ...new Set([
    ...platformPermissions()
      .list()
      .map((d) => d.key),
    'operator_access.manage',
  ]),
];
// only what the reset tool itself writes: the person's own enrol/verify rows share the tenant and must not count
const MFA_ACTION = /^second_factor\.reset_by_operator$/;

const clock = new TestClock('2026-12-14T08:00:00Z');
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

const key = () => randomBytes(32).toString('base64');
function runTool(args: string[]) {
  const r = spawnSync(process.execPath, ['tools/ops/reset-second-factor.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      // valid keys, so a tool that goes on to look up the person's address (for the notice) can start
      CRM_IDENTITY_HMAC_KEY: key(),
      CRM_IDENTITY_ENCRYPTION_KEY: key(),
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const argv = (o: { target: string; operator: string; ticket?: string; reason?: string }) => [
  '--target',
  o.target,
  '--operator',
  o.operator,
  '--ticket',
  o.ticket ?? 'OPS-4242',
  '--reason',
  o.reason ?? 'lost_device',
];

async function newIdentity(issuer: string): Promise<string> {
  return t.db.withPlatform(async ({ db }) => {
    const row = await db
      .insertInto('iam.identity')
      .values({ issuer, subject: `reset-${crypto.randomUUID()}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
}
const newOperator = () => newIdentity('https://ops.example.invalid/realms/support');
const membershipOf = (tenantId: string, identityId: string) =>
  t.db
    .withTenant(tenantId, ({ db }) =>
      db
        .selectFrom('iam.membership')
        .select('id')
        .where('identity_id', '=', identityId)
        .executeTakeFirstOrThrow(),
    )
    .then((r) => r.id);
const auditMfa = async (tenantId: string) =>
  (
    (await t.db.withTenant(tenantId, ({ db }) =>
      db.selectFrom('platform.audit_log').selectAll().orderBy('at').execute(),
    )) as { action: string; data: unknown }[]
  ).filter((r) => MFA_ACTION.test(r.action));
const liveCall = (cookie: string) =>
  fetch(`${api.base}/v1/operator-access-requests`, { headers: { cookie: `__Host-crm_session=${cookie}` } });

/** a person with an active credential and a session in each given tenant */
async function personWithFactor(email: string, tenants: Tenant[]) {
  const keys = testKeys();
  let identityId = '';
  const sessions: { tenantId: string; cookie: string }[] = [];
  for (const tn of tenants) {
    const m = await addStaffMember(t.db, keys, { tenantId: tn.tenantId, email });
    identityId = m.identityId;
    sessions.push({
      tenantId: tn.tenantId,
      cookie: await makeSession(t.db, tn.tenantId, m.membershipId, clock.now(), ADMIN_PERMS),
    });
  }
  const first = sessions[0]?.cookie as string;
  const a = await enrol(api, first);
  expect((await freshFactor(api, first, a.secret)).ok).toBe(true);
  await enrol(api, first); // a second credential: the tool must revoke every one
  return { identityId, sessions, first };
}

describe('tools/ops/reset-second-factor.ts', () => {
  it('revokes every credential of the target, ends its live sessions in EVERY tenant (including a createTenant-only first-admin tenant) with reason revoked, audits each tenant, and touches nobody else', async () => {
    const A = await makeTenant(t.db, `Reset A ${++seq}`);
    const B = await makeTenant(t.db, `Reset B ${++seq}`, 'IN');
    const D = await makeTenant(t.db, `Reset D ${++seq}`); // a tenant the target does not belong to
    const target = await personWithFactor(`reset.target.${seq}@example.com`, [A, B]);

    // tenant C: the target becomes its first admin the way createTenant does it (no iam.identity_tenant row is written)
    const row = await t.db.withPlatform(({ db }) =>
      db
        .selectFrom('iam.identity')
        .select(['issuer', 'subject'])
        .where('id', '=', target.identityId)
        .executeTakeFirstOrThrow(),
    );
    const C = await provisionTenant(t.db, {
      name: `Reset C ${++seq}`,
      countryCode: 'AE',
      locations: [{ name: 'Reset C main', ...UAE_LOCATION }],
      firstAdmin: { issuer: row.issuer, subject: row.subject },
    });
    expect(await identityOfMembership(t, C.tenantId, C.adminMembershipId as string)).toBe(target.identityId);
    const links = await t.db.withPlatform(({ db }) =>
      db
        .selectFrom('iam.identity_tenant')
        .select('sign_in_tenant')
        .where('identity_id', '=', target.identityId)
        .execute(),
    );
    expect(links.map((l) => l.sign_in_tenant).sort()).toEqual([A.tenantId, B.tenantId].sort()); // precondition: C is NOT listed
    const cookieC = await makeSession(
      t.db,
      C.tenantId,
      C.adminMembershipId as string,
      clock.now(),
      ADMIN_PERMS,
    );

    // a bystander with a factor and a live session in tenant D
    const other = await personWithFactor(`reset.other.${seq}@example.com`, [D]);

    const everyCookie = [...target.sessions.map((s) => s.cookie), cookieC];
    for (const c of everyCookie) expect((await liveCall(c)).status, 'before').toBe(200);
    const before = await credentialsOf(t, target.identityId);
    expect(before.filter((c) => c.status === 'active')).toHaveLength(2);

    const op = await newOperator();
    const run = runTool(argv({ target: target.identityId, operator: op }));
    expect(run.code, run.out).toBe(0);

    const after = await credentialsOf(t, target.identityId);
    expect(after).toHaveLength(before.length); // revoked, never deleted
    for (const c of after) {
      expect(c.status).toBe('revoked');
      expect(c.revoked_at).not.toBeNull();
      expect(c.revoked_reason).toMatch(/\S/);
    }
    for (const c of everyCookie) {
      const s = await sessionStamp(t, c);
      expect(s?.ended_at, 'session ended').not.toBeNull();
      expect(s?.end_reason).toBe('revoked');
      expect((await liveCall(c)).status, 'the old cookie stops working').toBe(401);
    }
    for (const tn of [A, B, C]) {
      const rows = await auditMfa(tn.tenantId);
      expect(rows, `tenant ${tn.tenantId}`).toHaveLength(1);
      const text = JSON.stringify(rows[0]?.data);
      for (const needle of [op, 'OPS-4242', 'lost_device']) expect(text).toContain(needle);
    }
    expect(await auditMfa(D.tenantId)).toHaveLength(0);
    // the bystander is untouched, and can still use her factor
    expect((await credentialsOf(t, other.identityId)).every((c) => c.status === 'active')).toBe(true);
    expect((await sessionStamp(t, other.first))?.ended_at).toBeNull();
    expect((await liveCall(other.first)).status).toBe(200);
    // the reset person can enrol again from a new sign-in, and the first enrolment needs no earlier factor
    const again = await makeSession(
      t.db,
      A.tenantId,
      await membershipOf(A.tenantId, target.identityId),
      clock.now(),
      ADMIN_PERMS,
    );
    expect((await enrollBegin(api, again)).status).toBeLessThan(300);
  });

  it('reaches a createTenant-only first-admin tenant that is in state offboarding (not active or suspended): its session is revoked and one audit row is written there', async () => {
    const A = await makeTenant(t.db, `Reset off A ${++seq}`);
    const target = await personWithFactor(`reset.offboarding.${seq}@example.com`, [A]);
    const row = await t.db.withPlatform(({ db }) =>
      db
        .selectFrom('iam.identity')
        .select(['issuer', 'subject'])
        .where('id', '=', target.identityId)
        .executeTakeFirstOrThrow(),
    );
    const C2 = await provisionTenant(t.db, {
      name: `Reset off C ${++seq}`,
      countryCode: 'AE',
      locations: [{ name: 'Reset off C main', ...UAE_LOCATION }],
      firstAdmin: { issuer: row.issuer, subject: row.subject },
    });
    expect(await identityOfMembership(t, C2.tenantId, C2.adminMembershipId as string)).toBe(
      target.identityId,
    );
    const links = await t.db.withPlatform(({ db }) =>
      db
        .selectFrom('iam.identity_tenant')
        .select('sign_in_tenant')
        .where('identity_id', '=', target.identityId)
        .execute(),
    );
    expect(links.map((l) => l.sign_in_tenant)).toEqual([A.tenantId]); // precondition: C2 is NOT listed
    const cookieC2 = await makeSession(
      t.db,
      C2.tenantId,
      C2.adminMembershipId as string,
      clock.now(),
      ADMIN_PERMS,
    );
    expect((await liveCall(cookieC2)).status, 'before').toBe(200);

    // the tenant leaves the runnable states (active, suspended): the tool must still reach it
    const root = await t.raw('postgres');
    await root.query(`update platform.tenant set state = 'offboarding' where id = $1`, [C2.tenantId]);
    const state = await root.query(`select state from platform.tenant where id = $1`, [C2.tenantId]);
    expect(state.rows[0]?.state).toBe('offboarding');
    expect(await auditMfa(C2.tenantId)).toHaveLength(0);

    const run = runTool(argv({ target: target.identityId, operator: await newOperator() }));
    expect(run.code, run.out).toBe(0);

    const s = await sessionStamp(t, cookieC2);
    expect(s?.ended_at, 'session in the offboarding tenant ended').not.toBeNull();
    expect(s?.end_reason).toBe('revoked');
    const rows = await auditMfa(C2.tenantId);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.data)).toContain('OPS-4242');
    expect((await credentialsOf(t, target.identityId)).every((c) => c.status === 'revoked')).toBe(true);
  });

  it('refuses a self-reset: operator equal to target changes nothing and exits non-zero', async () => {
    const A = await makeTenant(t.db, `Reset self ${++seq}`);
    const op = await newOperator();
    const root = await t.raw('postgres');
    const id = uuidv7();
    await root.query(
      `insert into iam.identity_credential (id, identity_id, kind, status, secret_ciphertext, algorithm, digits, period_seconds, created_at, confirmed_at)
       values ($1, $2, 'totp', 'active', $3, 'sha1', 6, 30, now(), now())`,
      [id, op, Buffer.from('placeholder')],
    );
    const run = runTool(argv({ target: op, operator: op }));
    expect(run.code).not.toBe(0);
    expect((await credentialsOf(t, op))[0]?.status).toBe('active');
    expect(await auditMfa(A.tenantId)).toHaveLength(0);
  });

  it('refuses a caller that is not on the operator-issuer allow-list (a staff identity, an identity of an unlisted issuer): nothing changes', async () => {
    const A = await makeTenant(t.db, `Reset refuse ${++seq}`);
    const target = await personWithFactor(`reset.refuse.${seq}@example.com`, [A]);
    const staff = await addStaffMember(t.db, testKeys(), {
      tenantId: A.tenantId,
      email: `reset.staff.${seq}@example.com`,
    });
    const outsider = await newIdentity('https://idp.example.invalid/realms/other');
    for (const [who, operator] of [
      ['staff identity', staff.identityId],
      ['unlisted issuer', outsider],
    ] as const) {
      const run = runTool(argv({ target: target.identityId, operator }));
      expect(run.code, who).not.toBe(0);
      expect(
        (await credentialsOf(t, target.identityId)).every((c) => c.status === 'active'),
        who,
      ).toBe(true);
      expect((await sessionStamp(t, target.first))?.ended_at, who).toBeNull();
    }
    expect(await auditMfa(A.tenantId)).toHaveLength(0);
    // control: a listed operator is accepted for the same target, so the refusals above were about the caller
    const ok = runTool(argv({ target: target.identityId, operator: await newOperator() }));
    expect(ok.code, ok.out).toBe(0);
    expect((await credentialsOf(t, target.identityId)).every((c) => c.status === 'revoked')).toBe(true);
  });

  it('refuses bad arguments with a non-zero exit and changes nothing: the old --identity flag, a missing ticket, free text as a ticket, a target that is not a uuid', async () => {
    const A = await makeTenant(t.db, `Reset args ${++seq}`);
    const target = await personWithFactor(`reset.args.${seq}@example.com`, [A]);
    const op = await newOperator();
    const base = argv({ target: target.identityId, operator: op });
    const cases: [string, string[]][] = [
      [
        '--identity flag',
        ['--identity', target.identityId, '--operator', op, '--ticket', 'OPS-1', '--reason', 'lost_device'],
      ],
      ['no ticket', ['--target', target.identityId, '--operator', op, '--reason', 'lost_device']],
      ['no reason', ['--target', target.identityId, '--operator', op, '--ticket', 'OPS-1']],
      [
        'free-text ticket',
        argv({ target: target.identityId, operator: op, ticket: 'please reset Jane Doe' }),
      ],
      [
        'free-text reason',
        argv({ target: target.identityId, operator: op, reason: 'Phone fell in the sea' }),
      ],
      ['target not a uuid', argv({ target: 'jane@example.com', operator: op })],
      ['no arguments', []],
    ];
    for (const [label, args] of cases) {
      const run = runTool(args);
      expect(run.code, label).not.toBe(0);
    }
    expect((await credentialsOf(t, target.identityId)).every((c) => c.status === 'active')).toBe(true);
    expect((await sessionStamp(t, target.first))?.ended_at).toBeNull();
    expect(await auditMfa(A.tenantId)).toHaveLength(0);
    // control: the well-formed command works
    expect(runTool(base).code).toBe(0);
  });
});
