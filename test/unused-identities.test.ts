// M12-09 (PADR-031, 039, 071): sign-ins nobody uses any more are removed after a clinic is deleted. The wrong removal locks
// a real person out, so most tests here are about who is KEPT. Real PostgreSQL 18, the real roles, synthetic data only.
// The deletion of the clinic itself is proven in test/offboarding.test.ts; here `bury` makes the same tombstone directly.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  ensureIdentity,
  joinTenant,
  removeMembership,
  tenantsForEmail,
} from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { removeUnusedIdentities } from '../src/platform/tenancy/unused-identities.ts';
import { checkCatalog } from '../tools/checks/db-catalog.ts';
import { makeSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD, urlFor } from './support/env.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1209' };
const LOCAL_TABLES = ['identity_email', 'identity_credential', 'webauthn_challenge', 'login_challenge'];
const keys = testKeys();
const clock = new TestClock('2026-12-23T09:00:00Z');
const mail = new OutboxMailer();
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let watch: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  watch = await t.raw('postgres');
});
afterAll(async () => {
  await t?.dispose();
});

const tenant = async () => {
  const m = await makeTenant(t.db, `Unused ${++seq}`, 'AE');
  return { id: m.tenantId, admin: m.adminMembershipId as string };
};
const mailOf = (label: string) => `${label}-${++seq}@example.invalid`;
const run = (tenantId: string, o: { dryRun?: boolean; faultAfter?: number } = {}) =>
  removeUnusedIdentities(t.db, { tenantId, ...OPS, clock, ...o });
const provider = () => createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });

/** What the deletion leaves: no person, session or request of the clinic, and the tombstone. */
async function bury(tenantId: string): Promise<void> {
  await root.query(`set session_replication_role = replica`);
  for (const table of [
    'role_assignment',
    'membership_invite',
    'session',
    'operator_access_request',
    'membership',
  ])
    await root.query(`delete from iam.${table} where tenant_id = $1`, [tenantId]);
  await root.query(`update platform.tenant set state = 'deleted', deleted_at = now() where id = $1`, [
    tenantId,
  ]);
  await root.query(`set session_replication_role = origin`);
}
/** Rows of a person in every sign-in table (as the superuser). */
async function rowsOf(identityId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [table, col] of [
    ['identity', 'id'],
    ['identity_tenant', 'identity_id'],
    ...LOCAL_TABLES.map((x) => [x, 'identity_id']),
  ]) {
    const r = await root.query(`select 1 from iam.${table} where ${col} = $1`, [identityId]);
    if (r.rowCount) out[table as string] = r.rowCount;
  }
  return out;
}
/** A second factor and a passkey challenge, as an enrolled person has. */
async function enrol(identityId: string): Promise<void> {
  await root.query(
    `insert into iam.identity_credential (identity_id, kind, status, secret_ciphertext) values ($1, 'totp', 'active', 'x')`,
    [identityId],
  );
  await root.query(
    `insert into iam.webauthn_challenge (identity_id, session_id, challenge, purpose, created_at, expires_at)
     values ($1, uuidv7(), decode(repeat('00', 16), 'hex'), 'register', now(), now() + interval '1 minute')`,
    [identityId],
  );
}
async function signIn(email: string) {
  await provider().beginSignIn({ email, source: '192.0.2.9' });
  return provider().completeSignIn({ email, code: mail.codeFor(email), source: '192.0.2.9' });
}
const events = async (tenantId: string) =>
  (
    await root.query(
      `select action, data from platform.tenant_offboarding_event where tenant_id = $1 order by at, id`,
      [tenantId],
    )
  ).rows;

describe('who is removed and who is kept', () => {
  it('a person of the deleted clinic only is removed whole; one who also works elsewhere keeps everything and signs in', async () => {
    const A = await tenant();
    const B = await tenant();
    const onlyMail = mailOf('only');
    const bothMail = mailOf('both');
    const only = (await addStaffMember(t.db, keys, { tenantId: A.id, email: onlyMail })).identityId;
    // an identity a refused sandbox run left behind: a link, never a Membership (M12-19)
    const orphan = await ensureIdentity(t.db, keys, { tenantId: A.id, email: mailOf('orphan') });
    const both = (await addStaffMember(t.db, keys, { tenantId: A.id, email: bothMail })).identityId;
    await addStaffMember(t.db, keys, { tenantId: B.id, email: bothMail });
    await enrol(only);
    await enrol(both);
    await provider().beginSignIn({ email: onlyMail, source: '192.0.2.9' });
    clock.advance(11 * 60_000); // the code is past its end, but its row is still there
    await bury(A.id);

    expect(await run(A.id, { dryRun: true })).toMatchObject({ candidates: 3, removed: 2, otherClinic: 1 });
    expect((await rowsOf(only)).identity).toBe(1); // the dry run changed nothing
    expect(await events(A.id)).toEqual([]);

    const counts = { removed: 2, otherClinic: 1, memberElsewhere: 0, busy: 0, notEmail: 0 };
    expect(await run(A.id)).toEqual({ candidates: 3, ...counts });
    expect(await rowsOf(only)).toEqual({});
    expect(await rowsOf(orphan)).toEqual({});
    expect(await rowsOf(both)).toEqual({
      identity: 1,
      identity_tenant: 1,
      identity_email: 1,
      identity_credential: 1,
      webauthn_challenge: 1,
    });
    // no longer asked to choose between the clinic and a deleted one
    expect(await signIn(bothMail)).toMatchObject({ status: 'verified', tenantId: B.id, identityId: both });
    // recorded: counts only
    expect(await events(A.id)).toEqual([
      { action: 'offboarding.identity_removal_started', data: { candidates: 3 } },
      {
        action: 'offboarding.identities_removed',
        data: { removed: 2, other_clinic: 1, member_elsewhere: 0, busy: 0, not_email: 0 },
      },
    ]);
    // the last clinic goes too: now nobody uses the sign-in
    await bury(B.id);
    clock.advance(11 * 60_000);
    expect(await run(B.id)).toMatchObject({ removed: 1, busy: 0 });
    expect(await rowsOf(both)).toEqual({});
  });

  it('kept: a Membership elsewhere without a link, a removed member elsewhere, an open invite, a session, a running code', async () => {
    const A = await tenant();
    const B = await tenant();
    const link = (email: string) => ensureIdentity(t.db, keys, { tenantId: A.id, email });
    const people: Record<string, string> = {};
    people.hidden = await link(mailOf('hidden'));
    await root.query('insert into iam.membership (tenant_id, identity_id) values ($1, $2)', [
      B.id,
      people.hidden,
    ]);
    const removedMail = mailOf('removed');
    people.removed = await link(removedMail);
    const gone = await addStaffMember(t.db, keys, { tenantId: B.id, email: removedMail });
    await t.db.withTenant(B.id, (tx) => removeMembership(tx, gone.membershipId, clock.now()));
    const invitedMail = mailOf('invited');
    people.invited = await link(invitedMail);
    await createInviteService({
      db: t.db,
      clock,
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
    }).invite({ tenantId: B.id, email: invitedMail, invitedBy: B.admin, correlationId: uuidv7() });
    const sessionMail = mailOf('session');
    people.session = await link(sessionMail);
    const s = await addStaffMember(t.db, keys, { tenantId: B.id, email: sessionMail });
    await makeSession(t.db, B.id, s.membershipId, clock.now(), ['locations.view']);
    // the harder half: the same three without their link to B, so only the foreign keys are left to keep them
    await root.query(`set session_replication_role = replica`);
    await root.query('delete from iam.identity_tenant where sign_in_tenant = $1', [B.id]);
    await root.query(`set session_replication_role = origin`);
    const codeMail = mailOf('code');
    people.code = await link(codeMail);
    await bury(A.id);
    await provider().beginSignIn({ email: codeMail, source: '192.0.2.9' });

    const before = Object.fromEntries(
      await Promise.all(Object.entries(people).map(async ([k, id]) => [k, await rowsOf(id)])),
    );
    expect(await run(A.id)).toMatchObject({ candidates: 5, removed: 0, memberElsewhere: 4, busy: 1 });
    for (const [k, id] of Object.entries(people)) expect(await rowsOf(id), k).toEqual(before[k]);
    // once the code is past its end, that one person goes; the four others never do
    clock.advance(11 * 60_000);
    expect(await run(A.id)).toMatchObject({ candidates: 5, removed: 1, memberElsewhere: 4, busy: 0 });
    expect(await rowsOf(people.code)).toEqual({});
  });

  it('an operator is never removed, not even with a link to the deleted clinic or without any Membership or request', async () => {
    const A = await tenant();
    const op = (
      await root.query(
        `insert into iam.identity (issuer, subject) values ('https://ops.example.invalid/realms/support', 'ops-09') returning id`,
      )
    ).rows[0].id;
    await root.query('insert into iam.identity_tenant (identity_id, sign_in_tenant) values ($1, $2)', [
      op,
      A.id,
    ]);
    await bury(A.id);
    expect(await run(A.id)).toMatchObject({ candidates: 1, removed: 0, notEmail: 1 });
    expect(await rowsOf(op)).toEqual({ identity: 1, identity_tenant: 1 });
  });
});

describe('when it may run', () => {
  it('refused for a clinic that is not deleted, an unknown one and one with an open hold; nothing is removed', async () => {
    const A = await tenant();
    const id = await ensureIdentity(t.db, keys, { tenantId: A.id, email: mailOf('hold') });
    await expect(run(A.id)).rejects.toMatchObject({ code: 'out_of_order' });
    await expect(run(uuidv7())).rejects.toMatchObject({ code: 'unknown_tenant' });
    await bury(A.id);
    await root.query(
      `insert into platform.retention_hold (tenant_id, entity_type, record_id, reason, review_on, placed_by, placed_at)
       values ($1, 'contact', uuidv7(), 'legal_request', '2027-12-01', uuidv7(), now())`,
      [A.id],
    );
    await expect(run(A.id)).rejects.toMatchObject({ code: 'retention_hold' });
    expect((await rowsOf(id)).identity).toBe(1);
  });

  it('a crash half way, a second run finishes, a third changes and records nothing', async () => {
    const A = await tenant();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++)
      ids.push(await ensureIdentity(t.db, keys, { tenantId: A.id, email: mailOf('crash') }));
    await bury(A.id);
    await expect(run(A.id, { faultAfter: 2 })).rejects.toThrow('injected fault');
    const left = (await Promise.all(ids.map(rowsOf))).filter((r) => r.identity);
    expect(left).toEqual([
      { identity: 1, identity_tenant: 1, identity_email: 1 },
      { identity: 1, identity_tenant: 1, identity_email: 1 },
    ]);
    expect(await run(A.id)).toMatchObject({ candidates: 2, removed: 2 });
    const recorded = await events(A.id);
    expect(await run(A.id)).toMatchObject({ candidates: 0, removed: 0 });
    expect(await events(A.id)).toEqual(recorded);
  });
});

/** Waits until some connection is blocked by `pid`; false after 5 seconds. */
async function blockedBy(pid: number): Promise<boolean> {
  for (let i = 0; i < 250; i++) {
    const r = await watch.query(
      `select 1 from pg_stat_activity where datname = current_database() and $1 = any (pg_blocking_pids(pid))`,
      [pid],
    );
    if (r.rowCount) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return false;
}

describe('invited at the same moment', () => {
  it('the invite has saved its link but not finished: the removal waits, then keeps the person', async () => {
    const A = await tenant();
    const B = await tenant();
    const email = mailOf('race-first');
    const id = await ensureIdentity(t.db, keys, { tenantId: A.id, email });
    await bury(A.id);
    const invite = await t.raw('crm_app');
    await invite.query('begin');
    await invite.query('insert into iam.identity_tenant (identity_id, sign_in_tenant) values ($1, $2)', [
      id,
      B.id,
    ]);
    const removal = run(A.id);
    const pid = (await invite.query('select pg_backend_pid() as pid')).rows[0].pid;
    expect(await blockedBy(pid)).toBe(true);
    await invite.query('commit');
    expect(await removal).toMatchObject({ removed: 0, busy: 1 });
    // between the invite's two transactions there is no Membership yet: the link alone keeps the person
    expect(await run(A.id)).toMatchObject({ removed: 0, otherClinic: 1 });
    await t.db.withTenant(B.id, (tx) => joinTenant(tx, id));
    expect(await signIn(email)).toMatchObject({ status: 'verified', tenantId: B.id, identityId: id });
  });

  it('many invites and removals at once: every invited person ends with a sign-in that works', async () => {
    const B = await tenant();
    const rounds = 12;
    const outcomes = { removed: 0, kept: 0 };
    for (let i = 0; i < rounds; i++) {
      const A = await tenant();
      const email = mailOf('race-many');
      const old = await ensureIdentity(t.db, keys, { tenantId: A.id, email });
      await bury(A.id);
      const [made] = await Promise.all([
        new Promise((done) => setTimeout(done, i * 2)).then(() =>
          addStaffMember(t.db, keys, { tenantId: B.id, email }),
        ),
        run(A.id),
      ]);
      outcomes[made.identityId === old ? 'kept' : 'removed']++;
      expect(await tenantsForEmail(t.db, keys, email)).toContain(B.id);
      const row = await root.query(
        `select e.identity_id from iam.identity_email e join iam.membership m on m.identity_id = e.identity_id
          where m.tenant_id = $1 and m.id = $2`,
        [B.id, made.membershipId],
      );
      expect(row.rows).toEqual([{ identity_id: made.identityId }]);
    }
    expect(outcomes.kept + outcomes.removed).toBe(rounds);
  });
});

describe('the role crm_identity_remover, by direct SQL', () => {
  it('deletes nothing else: not another table, a live or another clinic link, an operator, or a person in use', async () => {
    const A = await tenant();
    const B = await tenant();
    const dead = await ensureIdentity(t.db, keys, { tenantId: A.id, email: mailOf('role') });
    const alive = (await addStaffMember(t.db, keys, { tenantId: B.id, email: mailOf('role') })).identityId;
    const op = (
      await root.query(
        `insert into iam.identity (issuer, subject) values ('https://ops.example.invalid/realms/support', 'ops-10') returning id`,
      )
    ).rows[0].id;
    await bury(A.id);
    const role = await t.raw('crm_identity_remover');
    const as = async (ctx: string, text: string, params: unknown[] = []) => {
      await role.query('begin');
      try {
        await role.query(`select set_config('app.tenant_id', $1, true)`, [ctx]);
        return (await role.query(text, params)).rowCount;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await role.query('rollback');
      }
    };
    const tables = (
      await root.query<{ name: string }>(
        `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate')
            and n.nspname || '.' || c.relname not in ('iam.identity', 'iam.identity_tenant')`,
      )
    ).rows;
    expect(tables.length).toBeGreaterThan(100);
    for (const { name } of tables) expect(await as(A.id, `delete from ${name}`), name).toBe('42501');
    const link = 'delete from iam.identity_tenant where identity_id = $1';
    expect(await as(A.id, link, [dead])).toBe(1); // control
    expect(await as(B.id, link, [dead])).toBe('23514'); // the same link, in another clinic's context
    expect(await as(B.id, link, [alive])).toBe('23514');
    expect(await as(A.id, 'delete from iam.identity_tenant')).toBe('23514');
    expect(await as(A.id, 'delete from iam.identity where id = $1', [op])).toBe('23514');
    expect(await as(A.id, 'delete from iam.identity where id = $1', [alive])).toBe('23503');
    expect(await as(A.id, 'select email_hash from iam.identity_email')).toBe('42501');
    expect(await as(A.id, `update iam.identity set issuer = 'crm-local' where id = $1`, [op])).toBe('42501');
    expect(await as(A.id, 'select id from platform.tenant')).toBe(1); // only the clinic in its context
  });

  it('only the address, second factors and passkey challenges go with the identity; the other foreign keys stop the delete', async () => {
    const r = await root.query(
      `select conrelid::regclass::text as t, confdeltype as on_delete from pg_constraint
        where contype = 'f' and confrelid = 'iam.identity'::regclass order by 1`,
    );
    // c = cascade, a = no action. A new table that names an identity must be put on one side here
    expect(Object.fromEntries(r.rows.map((x) => [x.t, x.on_delete]))).toEqual({
      'iam.identity_credential': 'c',
      'iam.identity_email': 'c',
      'iam.webauthn_challenge': 'c',
      'iam.identity_tenant': 'a',
      'iam.login_challenge': 'a',
      'iam.membership': 'a',
      'iam.operator_access_request': 'a',
      // M17-02: an operator's identity (issuer crm-ops) is never removed; the issuer guard refuses it before this key does
      'platform.operator': 'a',
    });
  });

  it('the release gate passes, and reports every right more and every right less', async () => {
    const check = () => checkCatalog(urlFor(t.name, 'postgres'));
    expect(await check()).toEqual([]);
    await root.query(`grant select (email_hash) on iam.identity_email to crm_identity_remover;
      grant delete on iam.identity_credential to crm_identity_remover;
      grant update (issuer) on iam.identity to crm_identity_remover;
      revoke delete on iam.identity from crm_identity_remover`);
    const problems = await check();
    await root.query(`revoke select (email_hash) on iam.identity_email from crm_identity_remover;
      revoke delete on iam.identity_credential from crm_identity_remover;
      revoke update (issuer) on iam.identity from crm_identity_remover;
      grant delete on iam.identity to crm_identity_remover`);
    expect(problems.sort()).toEqual([
      'iam.identity: crm_identity_remover DELETE=false',
      'iam.identity: crm_identity_remover has INSERT or UPDATE',
      'iam.identity_credential: crm_identity_remover DELETE=true',
      'iam.identity_email: crm_identity_remover SELECT=email_hash',
    ]);
  }, 120_000);
});

describe('ops:offboard-tenant identities', () => {
  it('a dry run, then the run: counts only, never an address; refused for a live clinic', async () => {
    const A = await tenant();
    const live = await tenant();
    const email = mailOf('command');
    const id = await ensureIdentity(t.db, keys, { tenantId: A.id, email });
    await bury(A.id);
    const command = (name: string, env: Record<string, string>, tenantId: string, ...more: string[]) => {
      const args = [name, '--tenant', tenantId, '--operator', OPS.operator, '--ticket', OPS.ticket, ...more];
      const r = spawnSync(process.execPath, ['tools/ops/offboard-tenant.ts', ...args], {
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
          ...env,
        },
      });
      return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
    };
    const tool = (tenantId: string, ...more: string[]) => command('identities', {}, tenantId, ...more);
    const dry = tool(A.id);
    expect(dry).toMatchObject({ code: 0, out: expect.stringContaining('to remove, at most, 1') });
    expect((await rowsOf(id)).identity).toBe(1);
    const real = tool(A.id, '--confirm');
    expect(real).toMatchObject({ code: 0, out: expect.stringContaining('removed 1') });
    expect(await rowsOf(id)).toEqual({});
    expect(dry.out + real.out).not.toContain('@');
    expect(JSON.stringify(await events(A.id))).not.toContain('@');
    expect(tool(live.id, '--confirm')).toMatchObject({
      code: 2,
      out: expect.stringContaining('out_of_order'),
    });
    // M12-06c: `delete` again on this deleted clinic while the secret store cannot be read says that the clinic is gone
    const dir = mkdtempSync(join(tmpdir(), 'crm-unused-identities-'));
    try {
      writeFileSync(join(dir, 'secrets.local.json'), 'not json');
      const again = command('delete', { CRM_DEV_SECRETS_DIR: dir }, A.id, '--confirm');
      expect(again).toMatchObject({ code: 2, out: expect.stringContaining('Refused (late_secrets_left)') });
      expect(again.out).toContain(
        'The clinic is deleted already, but the secret store could not be cleared.',
      );
      expect(again.out).not.toContain('not finished');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
