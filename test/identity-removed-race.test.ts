// M12-09: an invite or a code request that meets the removal of the same person's unused sign-in. The removal is played by
// the removal role itself, in a transaction held open, so the application really waits on it. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  ensureIdentity,
  tenantsForEmail,
} from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

let t: TestDb;
let remover: Awaited<ReturnType<TestDb['raw']>>;
let watch: Awaited<ReturnType<TestDb['raw']>>;
let gone: string;
let live: string;
const keys = testKeys();
const clock = new TestClock();
const mail = new OutboxMailer();

beforeAll(async () => {
  t = await createTestDb();
  remover = await t.raw('crm_identity_remover');
  watch = await t.raw('postgres');
  gone = (await makeTenant(t.db, 'Race gone', 'AE')).tenantId;
  await watch.query('set session_replication_role = replica'); // the tombstone, without the five steps
  await watch.query(`update platform.tenant set state = 'deleted' where id = $1`, [gone]);
  live = (await makeTenant(t.db, 'Race live', 'AE')).tenantId;
});
afterAll(async () => {
  await t?.dispose();
});

/** Removes the identity in an open transaction, starts `act`, waits until it is blocked on us, then commits. */
async function whileRemoving<T>(identityId: string, act: () => Promise<T>): Promise<T> {
  await remover.query('begin');
  await remover.query(`select set_config('app.tenant_id', $1, true)`, [gone]);
  await remover.query('delete from iam.identity_tenant where identity_id = $1', [identityId]);
  await remover.query('delete from iam.identity where id = $1', [identityId]);
  const pid = (await remover.query('select pg_backend_pid() as pid')).rows[0].pid;
  const running = act();
  running.catch(() => undefined);
  let blocked = false;
  for (let i = 0; i < 200 && !blocked; i++) {
    const r = await watch.query(
      `select 1 from pg_stat_activity where datname = current_database() and $1 = any (pg_blocking_pids(pid))`,
      [pid],
    );
    blocked = r.rowCount !== 0;
    if (!blocked) await new Promise((done) => setTimeout(done, 20));
  }
  await remover.query('commit');
  expect(blocked, 'the application met the removal').toBe(true);
  return running;
}

describe('M12-09: a removal at the same moment', () => {
  it('an invite gives the person a new, working sign-in', async () => {
    const email = 'race.invite@example.invalid';
    const old = await ensureIdentity(t.db, keys, { tenantId: gone, email });
    const made = await whileRemoving(old, () => addStaffMember(t.db, keys, { tenantId: live, email }));
    expect(made.identityId).not.toBe(old);
    expect(await tenantsForEmail(t.db, keys, email)).toEqual([live]);
    const provider = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
    await provider.beginSignIn({ email, source: '192.0.2.1' });
    const signedIn = await provider.completeSignIn({ email, code: mail.codeFor(email), source: '192.0.2.1' });
    expect(signedIn).toMatchObject({ status: 'verified', tenantId: live, identityId: made.identityId });
  });

  it('a code request answers as for an unknown address and sends nothing', async () => {
    const email = 'race.code@example.invalid';
    const old = await ensureIdentity(t.db, keys, { tenantId: gone, email });
    const provider = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
    await whileRemoving(old, () => provider.beginSignIn({ email, source: '192.0.2.2' }));
    expect(mail.sent.filter((m) => m.to === email)).toEqual([]);
  });

  it('an unknown tenant is still refused', async () => {
    await expect(
      ensureIdentity(t.db, keys, { tenantId: uuidv7(), email: 'race.none@example.invalid' }),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
