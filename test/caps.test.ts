// M11-03 (PADR-022, 097): capacity caps on Locations and staff seats, checked before the work starts. Written from the
// task's criteria (docs/build/TASKS-M11.md, M11-03) and the plan (.orchestration/M11-03/03-plan.md), not from the code.
// Real PostgreSQL 18, HTTP through the real server; synthetic data only. A small per-tenant override (setTenantPlan, M11-02)
// stands in for plan 1's 50 seats, so no test needs 50 members.
//
// Facts these tests rely on (read from src, not assumed):
//   - Problem `plan_limit_reached` already exists and answers 403 with errors[0] = { field: <limit name>, code }.
//     No new Problem code, so the oasdiff gate in GitHub CI has nothing new to flag from this file.
//   - An invite creates (or reactivates) the staff Membership at once (joinTenant), so a seat is an ACTIVE staff
//     Membership; the provisioning admin counts too. Tests therefore size the cap from the live count, not a constant.
//   - "Revoking an open invite" is removing the invited Membership (PATCH /v1/members/{id} status removed), which voids
//     its unused invite (removeMembership).
//   - There is NO route or function that creates a Location after provisioning (provisioning is not capped, per the
//     plan). The "4th Location refused" half of criterion 1 therefore has no test here; see the report.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  type IdentityKeys,
} from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { createLocation } from '../src/platform/tenancy/locations.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const OPS = { operator: 'ops.handle', ticket: 'OPS-5003' };

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
const mail = new OutboxMailer();
const clock = new TestClock('2026-12-22T09:00:00Z');

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  const registry = new WorkRegistry();
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions: platformPermissions(),
    identity: createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys }),
    invites: createInviteService({
      db: t.db,
      clock,
      mailer: mail,
      keys,
      appOrigin: 'https://app.example.invalid',
    }),
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
const nextEmail = (label: string) => `${label}-${++seq}@example.invalid`;

interface Scenario {
  tenant: Tenant;
  boss: string; // session cookie of a members.manage + locations.view caller
  cookieOf: (perms: string[]) => Promise<string>;
}

/** staff seats in use today: ACTIVE staff Memberships (the provisioning admin and the boss included) */
const seatsUsed = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*) as n from iam.membership where kind = 'staff' and status = 'active'`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const memberCount = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    Number((await sql<{ n: string }>`select count(*) as n from iam.membership`.execute(tx.db)).rows[0]?.n),
  );
const setStaffCap = (tenantId: string, cap: number, extra: Record<string, number> = {}) =>
  setTenantPlan(t.db, {
    tenantId,
    plan: 'plan1',
    overrides: { staff: cap, ...extra },
    actor: OPS,
    confirm: true,
    clock,
  });

/** a fresh tenant whose staff cap leaves exactly `room` free seats */
async function scenario(label: string, room: number): Promise<Scenario> {
  const tenant = await makeTenant(t.db, `Caps ${label} ${++seq}`, 'AE');
  const cookieOf = async (perms: string[]) => {
    const { membershipId } = await addStaffMember(t.db, keys, {
      tenantId: tenant.tenantId,
      email: nextEmail(`${label}-caller`),
    });
    return makeSession(t.db, tenant.tenantId, membershipId, clock.now(), perms);
  };
  const boss = await cookieOf(['members.manage', 'locations.view']);
  await setStaffCap(tenant.tenantId, (await seatsUsed(tenant.tenantId)) + room);
  return { tenant, boss, cookieOf };
}

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const invite = (cookie: string, email: string) => send('POST', cookie, '/v1/memberships/invites', { email });

interface Member {
  id: string;
  status: string;
  etag: string;
  email: string;
}
async function members(cookie: string): Promise<Member[]> {
  const res = await fetch(`${api.base}/v1/members?limit=100`, { ...withSession(cookie), redirect: 'manual' });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Member[] }).data;
}
const byEmail = async (cookie: string, email: string) => {
  const m = (await members(cookie)).find((x) => x.email === email);
  if (!m) throw new Error('member not listed');
  return m;
};
const setStatus = async (cookie: string, email: string, status: 'active' | 'removed') => {
  const m = await byEmail(cookie, email);
  return send('PATCH', cookie, `/v1/members/${m.id}`, { status }, { 'if-match': `"${m.etag}"` });
};

/** the refusal every cap gives: 403 plan_limit_reached naming the limit */
async function expectCapRefusal(res: Response, limit: string) {
  const body = (await res.json()) as { code?: string; errors?: { field: string; code: string }[] };
  expect({ status: res.status, code: body.code, field: body.errors?.[0]?.field }).toEqual({
    status: 403,
    code: 'plan_limit_reached',
    field: limit,
  });
}

describe('M11-03 Locations: existing Locations keep working after a downgrade', () => {
  it('with a locations override below the number of Locations the tenant already has, list and read still answer', async () => {
    const s = await scenario('loc', 5);
    // a second and third Location, added directly (no route creates them): the tenant now has 3
    for (const name of ['Second branch', 'Third branch'])
      await t.db.withTenant(s.tenant.tenantId, (tx) =>
        tx.db
          .insertInto('platform.location')
          .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
          .execute(),
      );
    await setStaffCap(s.tenant.tenantId, (await seatsUsed(s.tenant.tenantId)) + 5, { locations: 1 });
    const list = await fetch(`${api.base}/v1/locations?limit=50`, { ...withSession(s.boss) });
    expect(list.status).toBe(200);
    const rows = ((await list.json()) as { data: { id: string }[] }).data;
    expect(rows).toHaveLength(3);
    for (const r of rows)
      expect((await fetch(`${api.base}/v1/locations/${r.id}`, { ...withSession(s.boss) })).status).toBe(200);
  });
});

describe('M11-03 Locations: the cap blocks the addition (createLocation, the one path after provisioning)', () => {
  const add = (tenantId: string, name: string) =>
    t.db.withTenant(tenantId, (tx) => createLocation(tx, { name, countryCode: 'AE' }, clock));
  const count = (tenantId: string) =>
    t.db.withTenant(tenantId, async (tx) =>
      Number(
        (await sql<{ n: string }>`select count(*) as n from platform.location`.execute(tx.db)).rows[0]?.n,
      ),
    );
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => (e instanceof ProblemError ? `${e.code}:${e.extra?.errors?.[0]?.field}` : String(e)),
    );

  it('with a locations cap of 2, the 3rd Location is refused with plan_limit_reached and nothing is inserted; another tenant is not affected', async () => {
    const a = await makeTenant(t.db, `Caps loc A ${++seq}`, 'AE');
    const b = await makeTenant(t.db, `Caps loc B ${++seq}`, 'AE');
    await setStaffCap(a.tenantId, 50, { locations: 2 });
    await setStaffCap(b.tenantId, 50, { locations: 2 });
    expect(await refusal(add(a.tenantId, 'A second'))).toBe('ok'); // 1 -> 2: at the cap
    expect(await refusal(add(a.tenantId, 'A third'))).toBe('plan_limit_reached:locations');
    expect(await count(a.tenantId)).toBe(2);
    // tenant B has its own free Location while A is full, and A's two do not count for it
    expect(await refusal(add(b.tenantId, 'B second'))).toBe('ok');
    expect(await count(b.tenantId)).toBe(2);
  });

  it('two Locations added at the same moment with one place left: exactly one is made (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      const a = await makeTenant(t.db, `Caps loc race ${++seq}`, 'AE');
      await setStaffCap(a.tenantId, 50, { locations: 2 });
      const out = (
        await Promise.all([add(a.tenantId, 'Race one'), add(a.tenantId, 'Race two')].map(refusal))
      ).sort();
      expect(out).toEqual(['ok', 'plan_limit_reached:locations']);
      expect(await count(a.tenantId)).toBe(2);
    }
  });
});

describe('M11-03 staff seats: members plus open invites', () => {
  it('the invite that would take the tenant over its staff cap is refused with plan_limit_reached, and nothing is written or mailed', async () => {
    const s = await scenario('over', 2);
    const first = nextEmail('fits-one');
    const second = nextEmail('fits-two');
    expect((await invite(s.boss, first)).status).toBe(202);
    expect((await invite(s.boss, second)).status).toBe(202);
    const used = await seatsUsed(s.tenant.tenantId);
    const total = await memberCount(s.tenant.tenantId);
    const mailed = mail.invites.length;
    const refused = nextEmail('one-too-many');
    await expectCapRefusal(await invite(s.boss, refused), 'staff');
    // nothing written: no Membership, no seat, no invite mail for the refused address
    expect(await seatsUsed(s.tenant.tenantId)).toBe(used);
    expect(await memberCount(s.tenant.tenantId)).toBe(total);
    await new Promise((r) => setTimeout(r, 150)); // the mail is sent after commit; give a wrong send time to show
    expect(mail.invites.length).toBe(mailed);
    expect(mail.invites.some((m) => m.to === refused)).toBe(false);
  });

  it('a lowered cap blocks only the next addition: existing members keep reading and changing, a revoked invite frees the seat', async () => {
    const s = await scenario('down', 2);
    const a = nextEmail('seat-a');
    const b = nextEmail('seat-b');
    expect((await invite(s.boss, a)).status).toBe(202);
    expect((await invite(s.boss, b)).status).toBe(202);
    // downgrade: the tenant now holds more seats than the cap
    await setStaffCap(s.tenant.tenantId, (await seatsUsed(s.tenant.tenantId)) - 1);
    // existing members still read, and an existing member can be changed (removed) with no refusal
    expect((await members(s.boss)).length).toBeGreaterThanOrEqual(3);
    await expectCapRefusal(await invite(s.boss, nextEmail('blocked')), 'staff');
    // removing ONE member leaves the tenant exactly at its cap: still no room
    expect((await setStatus(s.boss, a, 'removed')).status).toBe(200);
    await expectCapRefusal(await invite(s.boss, nextEmail('still-blocked')), 'staff');
    // removing a second one (the open invite revoked) frees a seat, and the next invite works
    expect((await setStatus(s.boss, b, 'removed')).status).toBe(200);
    expect((await invite(s.boss, nextEmail('now-fits'))).status).toBe(202);
  });

  it('reactivating a removed member, and inviting a removed person again, are additions: refused at the cap, allowed once a seat is free', async () => {
    const s = await scenario('react', 1);
    const x = nextEmail('returning');
    expect((await invite(s.boss, x)).status).toBe(202);
    expect((await setStatus(s.boss, x, 'removed')).status).toBe(200);
    const y = nextEmail('takes-the-seat');
    expect((await invite(s.boss, y)).status).toBe(202); // the freed seat is taken
    await expectCapRefusal(await setStatus(s.boss, x, 'active'), 'staff');
    await expectCapRefusal(await invite(s.boss, x), 'staff'); // the invite path reactivates the same way
    expect((await byEmail(s.boss, x)).status).toBe('removed'); // nothing was changed by either refusal
    expect((await setStatus(s.boss, y, 'removed')).status).toBe(200);
    expect((await setStatus(s.boss, x, 'active')).status).toBe(200);
  });

  it('an invite issued under the cap still redeems when the tenant is full; sending the link again to a current member is not an addition', async () => {
    const s = await scenario('redeem', 1);
    const person = nextEmail('redeemer');
    expect((await invite(s.boss, person)).status).toBe(202); // the tenant is now exactly full
    const full = await seatsUsed(s.tenant.tenantId);
    await expect.poll(() => mail.invites.some((m) => m.to === person), { timeout: 5_000 }).toBe(true);
    const link = mail.invites.filter((m) => m.to === person).at(-1)?.link ?? '';
    const token = link.split('#')[1] ?? '';
    const redeemed = await fetch(`${api.base}/v1/auth/invite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(redeemed.status).toBe(201);
    expect(await seatsUsed(s.tenant.tenantId)).toBe(full); // redeeming added no seat
    // a fresh link to the same, current member: not a new seat, so not refused while the tenant is full
    expect((await invite(s.boss, person)).status).toBe(202);
    // the refusal is still live for a different person: the cap was not switched off by the above
    await expectCapRefusal(await invite(s.boss, nextEmail('stranger')), 'staff');
  });
});

describe('M11-03 isolation: another tenant never counts toward the cap', () => {
  it("tenant B over its own staff cap does not block tenant A, and A's seats do not fill B's", async () => {
    const a = await scenario('iso-a', 2);
    const b = await scenario('iso-b', 1);
    // B fills its only free seat, and is then refused: B really is at its cap
    expect((await invite(b.boss, nextEmail('b-fills'))).status).toBe(202);
    await expectCapRefusal(await invite(b.boss, nextEmail('b-over')), 'staff');
    // A, with the same number of members as B plus one free seat, still invites twice (B's seats do not count)
    expect((await invite(a.boss, nextEmail('a-one'))).status).toBe(202);
    expect((await invite(a.boss, nextEmail('a-two'))).status).toBe(202);
    await expectCapRefusal(await invite(a.boss, nextEmail('a-over')), 'staff');
    // and B, refused above, is still refused after A grew: nothing leaked the other way either
    await expectCapRefusal(await invite(b.boss, nextEmail('b-over-again')), 'staff');
    // each tenant counts only its own Memberships
    expect(await seatsUsed(a.tenant.tenantId)).not.toBe(await seatsUsed(b.tenant.tenantId));
  });
});

describe('M11-03 concurrency: the last free seat goes to one request', () => {
  it.each([1, 2, 3])(
    'round %i: two invites at the same moment with one seat left, exactly one succeeds',
    async (round) => {
      const s = await scenario(`race${round}`, 1);
      const before = await seatsUsed(s.tenant.tenantId);
      const results = await Promise.all([
        invite(s.boss, nextEmail('racer-one')),
        invite(s.boss, nextEmail('racer-two')),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([202, 403]);
      const refused = results.find((r) => r.status === 403);
      if (refused) await expectCapRefusal(refused, 'staff');
      expect(await seatsUsed(s.tenant.tenantId)).toBe(before + 1); // never two, never none
    },
  );
});
