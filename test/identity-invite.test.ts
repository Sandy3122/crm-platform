// Staff invite e-mail (M1-16; PADR-039, 071). Closes A2 C3 with a real e-mailed link: single use, expires, a new
// invite voids the old one, a link used after the Membership is removed is refused, and one tenant's admin
// cannot make a Membership in another tenant. The address never appears in the link, logs or audit rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  createEmailCodeProvider,
  ensureIdentity,
  type IdentityKeys,
  removeMembership,
} from '../src/platform/identity/index.ts';
import { createInviteService, INVITE_TTL_MS } from '../src/platform/identity/invite.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';

let t: TestDb;
let api: ApiHarness;
let clock: TestClock;
let mail: OutboxMailer;
let keys: IdentityKeys;
const logs: string[] = [];
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let plainMembership: string; // a tenant A member without members.manage
// fresh sessions each time: the expiry test moves the clock past the 24 h session limit
const adminA = () =>
  makeSession(t.db, A.tenantId, A.adminMembershipId as string, clock.now(), [
    'members.manage',
    'locations.view',
  ]);
const plainA = () => makeSession(t.db, A.tenantId, plainMembership, clock.now(), ['locations.view']);

beforeAll(async () => {
  t = await createTestDb();
  clock = new TestClock();
  mail = new OutboxMailer();
  keys = testKeys();
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
  const invites = createInviteService({
    db: t.db,
    clock,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
  });
  api = await startApi(t.db, clock, { identity, invites, logSink: (l) => logs.push(l) });
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  const other = await invites.invite({
    tenantId: A.tenantId,
    email: 'plain.member@example.invalid',
    invitedBy: A.adminMembershipId as string,
    correlationId: uuidv7(),
  });
  plainMembership = other.membershipId;
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
const nextEmail = () => `invitee-${++seq}@example.invalid`;

async function invite(session: string | Promise<string>, email: string) {
  const cookie = await session;
  return fetch(`${api.base}/v1/memberships/invites`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ email }),
  });
}
const linkFor = (to: string): string => {
  const m = [...mail.invites].reverse().find((x) => x.to === to);
  if (!m) throw new Error('no invite was sent to that address');
  return m.link;
};
const tokenOf = (link: string) => new URL(link).hash.slice(1);
const accept = (token: string) => post(api.base, '/v1/auth/invite', { token });
const locations = async (setCookie: Response) =>
  (await fetch(`${api.base}/v1/locations`, { headers: { cookie: cookieFrom(setCookie) } })).status;

describe('M1-16 staff invite', () => {
  it('an admin invites, the mailed link signs the new member in once', async () => {
    const email = nextEmail();
    const res = await invite(adminA(), email);
    expect(res.status).toBe(202);
    const { membership_id } = (await res.json()) as { membership_id: string };
    const link = linkFor(email);
    expect(link).toMatch(/^https:\/\/app\.example\.invalid\/invite#i1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(link).not.toContain(email.split('@')[0]);
    expect(new URL(link).pathname + new URL(link).search).toBe('/invite'); // the token is only in the fragment

    const first = await accept(tokenOf(link));
    expect(first.status).toBe(201);
    expect(first.headers.get('set-cookie')).toMatch(/^__Host-crm_session=s1\./);
    expect(((await first.json()) as { tenant_id: string }).tenant_id).toBe(A.tenantId);
    // a used link is refused, with the same answer as a made-up one
    const again = await accept(tokenOf(link));
    const madeUp = await accept(`i1.${A.tenantId}.${'x'.repeat(43)}`);
    expect([again.status, madeUp.status]).toEqual([401, 401]);
    expect(await again.text()).toBe(await madeUp.text());

    const audit = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', membership_id)
        .execute(),
    );
    expect(audit.map((a) => a.action).sort()).toEqual(['membership.invite_accepted', 'membership.invited']);
    expect(JSON.stringify(audit)).not.toContain(email);
  });

  it('A2 C3: a real link used after the Membership is removed is refused', async () => {
    const email = nextEmail();
    const { membership_id } = (await (await invite(adminA(), email)).json()) as { membership_id: string };
    const token = tokenOf(linkFor(email));
    await t.db.withTenant(A.tenantId, (tx) => removeMembership(tx, membership_id, clock.now()));
    expect((await accept(token)).status).toBe(401);
  });

  it('an expired link is refused; a new invite voids the earlier link', async () => {
    const late = nextEmail();
    await invite(adminA(), late);
    const lateToken = tokenOf(linkFor(late));
    clock.advance(INVITE_TTL_MS + 1000);
    expect((await accept(lateToken)).status).toBe(401);

    const twice = nextEmail();
    await invite(adminA(), twice);
    const old = tokenOf(linkFor(twice));
    await invite(adminA(), twice);
    const fresh = tokenOf(linkFor(twice));
    expect(fresh).not.toBe(old);
    expect((await accept(old)).status).toBe(401);
    const ok = await accept(fresh);
    expect(ok.status).toBe(201);
    expect(await locations(ok)).toBe(403); // signed in, but an invite grants no role
  });

  it('needs members.manage and a staff session', async () => {
    expect((await invite(plainA(), nextEmail())).status).toBe(403);
    const anonymous = await post(api.base, '/v1/memberships/invites', { email: nextEmail() });
    expect(anonymous.status).toBe(401);
  });

  it('answers the same whether or not the address already has an identity elsewhere', async () => {
    const shared = nextEmail();
    const adminB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, clock.now(), [
      'members.manage',
    ]);
    const inB = await invite(adminB, shared);
    const inA = await invite(adminA(), shared);
    const fresh = await invite(adminA(), nextEmail());
    expect([inB.status, inA.status, fresh.status]).toEqual([202, 202, 202]);
    const keysOf = async (r: Response) => Object.keys((await r.json()) as object).sort();
    expect(await keysOf(inA)).toEqual(await keysOf(fresh));
  });

  it("isolation: one tenant's link, Membership and invite rows stay in that tenant", async () => {
    const email = nextEmail();
    const res = await invite(adminA(), email);
    const { membership_id } = (await res.json()) as { membership_id: string };
    const token = tokenOf(linkFor(email));
    // the same secret under tenant B's selector finds nothing
    const swapped = token.replace(A.tenantId, B.tenantId);
    expect((await accept(swapped)).status).toBe(401);
    const ofA = (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db']) =>
      db
        .selectFrom('iam.membership_invite')
        .select('id')
        .where('membership_id', '=', membership_id)
        .execute();
    expect((await t.db.withTenant(A.tenantId, ({ db }) => ofA(db))).length).toBeGreaterThan(0);
    const seenFromB = await t.db.withTenant(B.tenantId, async ({ db }) => ({
      invites: await ofA(db),
      member: await db.selectFrom('iam.membership').selectAll().where('id', '=', membership_id).execute(),
    }));
    expect(seenFromB).toEqual({ invites: [], member: [] });
    // the A link still works for A
    expect((await accept(token)).status).toBe(201);
  });

  it('a removed member who is invited again comes back with no roles', async () => {
    const email = nextEmail();
    const { membership_id } = (await (await invite(adminA(), email)).json()) as { membership_id: string };
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: membership_id }, [
      'locations.view',
      'roles.manage',
    ]);
    await t.db.withTenant(A.tenantId, (tx) => removeMembership(tx, membership_id, clock.now()));
    const again = (await (await invite(adminA(), email)).json()) as { membership_id: string };
    expect(again.membership_id).toBe(membership_id);
    const ok = await accept(tokenOf(linkFor(email)));
    expect(ok.status).toBe(201);
    expect(await locations(ok)).toBe(403);
    const roles = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('iam.role_assignment').select('id').where('membership_id', '=', membership_id).execute(),
    );
    expect(roles).toEqual([]);
    const outcomes = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select('data')
        .where('entity_id', '=', membership_id)
        .where('action', '=', 'membership.invited')
        .execute(),
    );
    expect(outcomes.map((o) => (o.data as { outcome: string }).outcome).sort()).toEqual([
      'created',
      'reactivated',
    ]);
  });

  it('a platform support Membership is never changed or signed in through an invite', async () => {
    const email = nextEmail();
    const identityId = await ensureIdentity(t.db, keys, { tenantId: A.tenantId, email });
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('iam.membership')
        .values({
          identity_id: identityId,
          kind: 'operator',
          status: 'removed',
          expires_at: new Date('2099-01-01T00:00:00Z'), // M10-02: an operator Membership always has an end date
        })
        .execute(),
    );
    expect((await invite(adminA(), email)).status).toBe(403);
    expect(mail.invites.some((m) => m.to === email)).toBe(false);
  });

  it('the app can only mark a link used or voided, never rewrite its hash, expiry or Membership', async () => {
    const email = nextEmail();
    const { membership_id } = (await (await invite(adminA(), email)).json()) as { membership_id: string };
    const rewrite = (set: Record<string, unknown>) =>
      t.db.withTenant(A.tenantId, ({ db }) =>
        db.updateTable('iam.membership_invite').set(set).where('membership_id', '=', membership_id).execute(),
      );
    await expect(rewrite({ expires_at: new Date(clock.now().getTime() + 1e9) })).rejects.toThrow(
      /permission denied/,
    );
    await expect(rewrite({ token_hash: Buffer.alloc(32) })).rejects.toThrow(/permission denied/);
    await expect(rewrite({ membership_id: A.adminMembershipId })).rejects.toThrow(/permission denied/);
    await rewrite({ voided_at: clock.now() }); // allowed
  });

  it('a malformed token is refused before any query, the same as an unknown one', async () => {
    for (const bad of ['', 'nope', `i1.not-a-uuid.${'a'.repeat(43)}`, `s1.${A.tenantId}.${'a'.repeat(43)}`]) {
      const r = await accept(bad);
      expect([400, 401]).toContain(r.status);
    }
    expect((await accept(`i1.${A.tenantId}.${'a'.repeat(42)}`)).status).toBe(401);
  });

  it('no invite address or token appears in any log line', () => {
    const text = logs.join('\n');
    expect(text).not.toMatch(/invitee-\d+@example\.invalid/);
    expect(text).not.toMatch(/i1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}/);
  });

  // last: stopping a second server closes the shared database connection
  it('link sign-in is rate limited per source address before the database', async () => {
    const tight = await startApi(t.db, clock, {
      invites: createInviteService({
        db: t.db,
        clock,
        mailer: mail,
        keys,
        appOrigin: 'https://app.example.invalid',
      }),
      rateLimit: { preAuthPerMinute: 2 },
    });
    try {
      const token = `i1.${A.tenantId}.${'z'.repeat(43)}`;
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await post(tight.base, '/v1/auth/invite', { token })).status);
      expect(codes).toEqual([401, 401, 429]);
      const limited = await post(tight.base, '/v1/auth/invite', { token });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await tight.stop();
    }
  });
});
