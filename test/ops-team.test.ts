// M17-18 (PADR-102 points 3, 5, 6, 7): Our team and the activity log. What must hold:
//   - owners invite an operator (state invited, address sealed, an invite e-mail; they become active at their first sign-in),
//     change a role, disable, reset another operator's authenticator; support and billing are refused (403, logged); no
//     session and a CRM session are 401; each action is in the activity log, never with an address;
//   - the last active owner cannot be disabled or demoted: the route (409 last_owner, logged), the one helper, and the
//     database trigger for every role (23514);
//   - the activity log is read with filters and pages, and downloaded as CSV by owners only: codes, ids and times, no
//     address, nothing a spreadsheet would run; no route can change or remove an entry, and the database refuses it.
// Synthetic data only.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  ACTIVITY_CSV_COLUMNS,
  csvField,
  disableOperator,
  isLastOwnerTrigger,
  LastOwnerRefused,
} from '../src/platform/ops/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T12:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);

let t: TestDb;
let api: ApiHarness;
let ip = 0;
const browser = () => new OpsBrowser(api.server.app, { ip: `10.42.0.${++ip}` });
const ids: Record<string, string> = {};
const people: Record<string, OpsBrowser> = {};
const NEW = 'new.person@team.example.invalid';

const codeOfError = (p: Promise<unknown>) =>
  p.then(
    () => 'none',
    (e: { code?: string }) => e.code ?? 'unknown',
  );

async function logRows(operatorId: string, action: string) {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select result, result_code, reason_code from platform.operator_action
        where operator_id = $1 and action = $2 order by at, id`,
      [operatorId, action],
    )
  ).rows;
}

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, { ops: { host: OPS_HOST, identityKeys: keys, mailer } });
  for (const [name, role] of [
    ['ownerA', 'owner'],
    ['ownerB', 'owner'],
    ['support', 'support'],
    ['billing', 'billing'],
  ] as const) {
    const email = `${name.toLowerCase()}.team@ops.example.invalid`;
    ids[name] = (await makeOperator(t.db, keys, { email, role, at: now() })).operatorId;
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    people[name] = b;
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const owner = () => people.ownerA as OpsBrowser;

describe('our team', () => {
  it('owners see the team with addresses; support, billing, no session and a CRM session are refused', async () => {
    const r = await owner().call('GET', '/operators');
    expect(r.status).toBe(200);
    expect(r.body.items.map((o: { role: string }) => o.role).sort()).toEqual([
      'billing',
      'owner',
      'owner',
      'support',
    ]);
    expect(r.body.items[0]).toMatchObject({
      state: 'active',
      authenticatorSet: true,
      email: 'ownera.team@ops.example.invalid',
    });
    for (const who of ['support', 'billing'])
      expect((await (people[who] as OpsBrowser).call('GET', '/operators')).status, who).toBe(403);
    expect((await browser().call('GET', '/operators')).status).toBe(401);
    const tenant = await makeTenant(t.db, 'Team CRM');
    const crm = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, now());
    const res = await api.server.app.inject({
      method: 'GET',
      url: '/ops/v1/operators',
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crm}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('an owner invites: state invited, the invite e-mail, the person signs in and is active; a second invite is 409', async () => {
    const r = await owner().call('POST', '/operators', { email: NEW, role: 'support', reason: 'new_hire' });
    expect(r).toMatchObject({
      status: 201,
      body: { state: 'invited', role: 'support', authenticatorSet: false },
    });
    ids.invited = r.body.operatorId;
    expect(mailer.operatorInvites.at(-1)).toEqual({ to: NEW, consoleUrl: `https://${OPS_HOST}` });
    const b = browser();
    await firstSignIn(b, NEW, codeOf, now);
    expect((await b.me()).body).toMatchObject({ operatorId: ids.invited, role: 'support' });
    people.invited = b;
    expect(
      (
        await owner().call('POST', '/operators', {
          email: NEW.toUpperCase(),
          role: 'owner',
          reason: 'new_hire',
        })
      ).body.code,
    ).toBe('conflict');
    expect(
      (await owner().call('POST', '/operators', { email: 'not an address', role: 'owner', reason: 'x' }))
        .status,
    ).toBe(422);
    expect((await logRows(ids.ownerA as string, 'operator.invite')).map((x) => x.result)).toEqual([
      'done',
      'refused',
      'refused',
    ]);
    expect(
      (
        await (people.support as OpsBrowser).call('POST', '/operators', {
          email: 'x@team.example.invalid',
          role: 'owner',
          reason: 'x',
        })
      ).status,
    ).toBe(403);
    expect((await logRows(ids.support as string, 'operator.invite')).map((x) => x.result_code)).toEqual([
      'role_forbidden',
    ]);
    const root = await t.raw('postgres');
    const log = (await root.query('select * from platform.operator_action')).rows;
    expect(JSON.stringify(log)).not.toMatch(/@|new\.person/);
  });

  it('role change ends the sessions; disable ends them; disabling twice is 409; the authenticator reset is for others only', async () => {
    const id = ids.invited as string;
    const role = await owner().call('POST', `/operators/${id}/role`, {
      role: 'billing',
      reason: 'moved_team',
    });
    expect(role).toMatchObject({ status: 200, body: { role: 'billing' } });
    expect((await (people.invited as OpsBrowser).me()).status).toBe(401);

    const reset = await owner().call('POST', `/operators/${id}/second-factor-reset`, {
      reason: 'lost_device',
      ticket: 'OPS-77',
    });
    expect(reset).toMatchObject({ status: 200, body: { authenticatorSet: false } });
    const self = await owner().call('POST', `/operators/${ids.ownerA}/second-factor-reset`, {
      reason: 'lost_device',
      ticket: 'OPS-78',
    });
    expect(self).toMatchObject({ status: 409, body: { code: 'conflict' } });

    const off = await owner().call('POST', `/operators/${id}/disable`, { reason: 'left_team' });
    expect(off).toMatchObject({ status: 200, body: { state: 'disabled' } });
    expect((await owner().call('POST', `/operators/${id}/disable`, { reason: 'left_team' })).status).toBe(
      409,
    );
    expect(
      (await owner().call('POST', '/operators/0193f1a0-0000-7000-8000-00000000abcd/disable', { reason: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (
        await (people.billing as OpsBrowser).call('POST', `/operators/${ids.support}/disable`, {
          reason: 'x',
        })
      ).status,
    ).toBe(403);
  });

  it('the last active owner cannot be disabled or demoted: route 409 last_owner (logged), helper and database trigger', async () => {
    expect(
      (await owner().call('POST', `/operators/${ids.ownerB}/disable`, { reason: 'left_team' })).status,
    ).toBe(200);
    const demote = await owner().call('POST', `/operators/${ids.ownerA}/role`, {
      role: 'support',
      reason: 'x',
    });
    expect(demote).toMatchObject({ status: 409, body: { code: 'last_owner' } });
    const disable = await owner().call('POST', `/operators/${ids.ownerA}/disable`, { reason: 'x' });
    expect(disable).toMatchObject({ status: 409, body: { code: 'last_owner' } });
    expect((await logRows(ids.ownerA as string, 'operator.disable')).at(-1)).toMatchObject({
      result: 'refused',
      result_code: 'last_owner',
    });
    expect((await owner().me()).body.role).toBe('owner');

    await expect(
      t.db.withPlatform((tx) => disableOperator(tx, ids.ownerA as string, now())),
    ).rejects.toBeInstanceOf(LastOwnerRefused);
    // the database holds it for every role, the owner role included, even with the code's check skipped
    for (const role of ['crm_app', 'crm_owner'] as const) {
      const c = await t.raw(role);
      expect(
        await codeOfError(
          c.query(`update platform.operator set state = 'disabled', disabled_at = now() where id = $1`, [
            ids.ownerA,
          ]),
        ),
        role,
      ).toBe('23514');
      expect(
        await codeOfError(
          c.query(`update platform.operator set role = 'billing' where id = $1`, [ids.ownerA]),
        ),
        role,
      ).toBe('23514');
    }
    // the trigger's refusal is recognised as the same rule (a race the code's check missed answers 409 last_owner too)
    const app = await t.raw('crm_app');
    const raw = await app
      .query(`update platform.operator set role = 'support' where id = $1`, [ids.ownerA])
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(isLastOwnerTrigger(raw)).toBe(true);
  });

  it('the database guard with a single owner: no other owner row at all; an invited owner does not block other changes', async () => {
    const u = await createTestDb();
    try {
      const invitedOwner = await makeOperator(u.db, keys, {
        email: 'only.owner@solo.example.invalid',
        role: 'owner',
        state: 'invited',
        at: now(),
      });
      const helper = await makeOperator(u.db, keys, {
        email: 'helper@solo.example.invalid',
        role: 'support',
        at: now(),
      });
      const app = await u.raw('crm_app');
      // the only owner is still invited: a support operator can be disabled, the invited owner's role changed back
      await app.query(`update platform.operator set state = 'disabled', disabled_at = now() where id = $1`, [
        helper.operatorId,
      ]);
      await app.query(`update platform.operator set role = 'billing' where id = $1`, [
        invitedOwner.operatorId,
      ]);
      await app.query(`update platform.operator set role = 'owner' where id = $1`, [invitedOwner.operatorId]);
      // the invited owner becomes the one active owner (no other owner row exists): they cannot be demoted or disabled
      await app.query(`update platform.operator set state = 'active' where id = $1`, [
        invitedOwner.operatorId,
      ]);
      for (const sqlText of [
        `update platform.operator set role = 'support' where id = $1`,
        `update platform.operator set state = 'disabled', disabled_at = now() where id = $1`,
      ])
        expect(await codeOfError(app.query(sqlText, [invitedOwner.operatorId])), sqlText).toBe('23514');
      await expect(
        u.db.withPlatform((tx) => disableOperator(tx, invitedOwner.operatorId, now())),
      ).rejects.toBeInstanceOf(LastOwnerRefused);
    } finally {
      await u.dispose();
    }
  });
});

describe('the activity log', () => {
  it('owners read it newest first with filters and pages; a bad filter is 422; support and billing are refused', async () => {
    const all = await owner().call('GET', `/activity?operatorId=${ids.ownerA}&action=operator.invite`);
    expect(all.status).toBe(200);
    expect(all.body.items.length).toBe(3);
    expect(all.body.items.every((e: { action: string }) => e.action === 'operator.invite')).toBe(true);
    const first = await owner().call('GET', `/activity?operatorId=${ids.ownerA}&limit=2`);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await owner().call(
      'GET',
      `/activity?operatorId=${ids.ownerA}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(second.body.items[0].id).not.toBe(first.body.items[1].id);
    expect(Date.parse(second.body.items[0].at)).toBeLessThanOrEqual(Date.parse(first.body.items[1].at));
    expect((await owner().call('GET', '/activity?from=2026-12-27')).body.items).toEqual([]);
    expect(
      (await owner().call('GET', '/activity?from=2026-12-26&to=2026-12-26')).body.items.length,
    ).toBeGreaterThan(0);
    expect(await owner().call('GET', '/activity?businessId=not-a-uuid')).toMatchObject({
      status: 422,
      body: { errors: [{ field: 'businessId', code: 'format' }] },
    });
    for (const who of ['support', 'billing'])
      expect((await (people[who] as OpsBrowser).call('GET', '/activity')).status, who).toBe(403);
  });

  it('the CSV download is for owners, holds codes and ids only, is safe in a spreadsheet, and is itself logged', async () => {
    const r = await owner().call('GET', '/activity/export?action=operator.invite');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv/);
    expect(r.headers['content-disposition']).toBe('attachment; filename="activity-log.csv"');
    const lines = String(r.body).trim().split('\r\n');
    expect(lines[0]).toBe(ACTIVITY_CSV_COLUMNS.join(','));
    expect(lines.length).toBeGreaterThan(1);
    expect(String(r.body)).not.toMatch(/@|new\.person|team\.example/);
    expect(lines.slice(1).every((l) => !/^[=+\-@]/.test(l) && !/,[=+\-@]/.test(l))).toBe(true);
    expect((await logRows(ids.ownerA as string, 'activity.export')).map((x) => x.result)).toEqual(['done']);
    expect((await (people.billing as OpsBrowser).call('GET', '/activity/export')).status).toBe(403);
    expect((await (people.support as OpsBrowser).call('GET', '/activity/export')).status).toBe(403);
    // a value a spreadsheet would run is made text; commas and quotes are quoted
    expect(csvField('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvField('+1')).toBe("'+1");
    expect(csvField('-x,y')).toBe(`"'-x,y"`);
    expect(csvField('a"b')).toBe('"a""b"');
    expect(csvField(null)).toBe('');
  });

  it('no route can change or remove an entry, and the database refuses the application role', async () => {
    await api.server.app.ready();
    const routes = api.server.opsRoutes;
    // no route of the console deletes or patches anything; the PUT routes edit settings, keys and plans (M17-08, M17-20),
    // never the log
    expect(routes.filter((r) => ['PATCH', 'DELETE'].includes(r.method))).toEqual([]);
    expect(
      routes.filter(
        (r) => r.method === 'PUT' && (r.url.includes('activity') || r.action?.startsWith('activity.')),
      ),
    ).toEqual([]);
    expect(routes.filter((r) => r.url.startsWith('/ops/v1/activity')).map((r) => r.method)).toEqual([
      'GET',
      'GET',
    ]);
    expect(routes.filter((r) => r.action?.startsWith('activity.')).map((r) => r.method)).toEqual([
      'GET',
      'GET',
    ]);
    expect(
      await codeOfError(
        t.db.withPlatform((tx) => sql`update platform.operator_action set result = 'failed'`.execute(tx.db)),
      ),
    ).toBe('42501');
    expect(
      await codeOfError(t.db.withPlatform((tx) => sql`delete from platform.operator_action`.execute(tx.db))),
    ).toBe('42501');
  });
});

describe('an invite that is still open, and one that ran out', () => {
  it('an invited address can be sent again (200, role updated); after 7 days the invite stops working until it is sent again', async () => {
    const LATER = 'later.person@team.example.invalid';
    const first = await owner().call('POST', '/operators', {
      email: LATER,
      role: 'billing',
      reason: 'new_hire',
    });
    expect(first).toMatchObject({ status: 201, body: { state: 'invited', role: 'billing' } });
    expect(Date.parse(first.body.inviteExpiresAt)).toBe(now().getTime() + 7 * 86_400_000);
    const again = await owner().call('POST', '/operators', {
      email: LATER,
      role: 'support',
      reason: 'new_hire',
    });
    expect(again).toMatchObject({
      status: 200,
      body: { operatorId: first.body.operatorId, role: 'support' },
    });
    expect(mailer.operatorInvites.filter((m) => m.to === LATER)).toHaveLength(2);

    clock.advance(8 * 86_400_000);
    // the owner's own session has ended by now: a fresh owner signs in for the rest
    const fresh = browser();
    const email = 'owner.later@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'owner', at: now() });
    await firstSignIn(fresh, email, codeOf, now);
    const listed = (await fresh.call('GET', '/operators')).body.items.find(
      (o: { operatorId: string }) => o.operatorId === first.body.operatorId,
    );
    expect(Date.parse(listed.inviteExpiresAt)).toBeLessThan(now().getTime());
    // the ran-out invite: a code request answers the same as for anyone, but no code is sent
    const before = mailer.operatorCodes.filter((m) => m.to === LATER).length;
    const late = browser();
    await late.start();
    expect((await late.codeRequest(LATER)).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(mailer.operatorCodes.filter((m) => m.to === LATER)).toHaveLength(before);
    // sent again: it works for 7 more days and the person can sign in
    expect(
      (await fresh.call('POST', '/operators', { email: LATER, role: 'support', reason: 'new_hire' })).status,
    ).toBe(200);
    await firstSignIn(browser(), LATER, codeOf, now);
    const after = (await fresh.call('GET', '/operators')).body.items.find(
      (o: { operatorId: string }) => o.operatorId === first.body.operatorId,
    );
    expect(after).toMatchObject({ state: 'active', inviteExpiresAt: null });
  });
});
