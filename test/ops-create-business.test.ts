// M17-07 (PADR-102 point 9): "New business" and "New test business" in the operator console. What must hold:
//   - a business made in the panel equals one made by tools/ops/create-tenant.ts (the same rows in every business table,
//     the same audit actions); the first admin's invite is the only addition (one invite row, one `membership.invited`);
//   - the first admin gets the invite (the dev mail file) and its link signs them in to the CRM; a resend voids the earlier
//     link; once used, a resend is refused (409 invite_accepted);
//   - another plan than the starting one needs the owner (support: 403, logged as plan.set);
//   - the activity log has 'attempted' then 'done' under the business id, and the address is in no answer, log line or
//     activity-log row;
//   - "New test business" calls create-sandbox's function: made once, a repeat changes nothing.
// Synthetic data only; keys are made at run time.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevFileMailer } from '../src/app/dev-mail.ts';
import { opsBusinessPorts } from '../src/app/ops-businesses.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { IdentityKeys } from '../src/platform/identity/index.ts';
import { createInviteService } from '../src/platform/identity/invite.ts';
import type { OperatorRole } from '../src/platform/ops/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { OutboxMailer } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys: IdentityKeys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
const clock = new TestClock('2026-12-26T10:00:00Z');
const opsMailer = new OutboxMailer();
const now = () => clock.now();
const dir = mkdtempSync(join(tmpdir(), 'crm-ops-create-'));
const mailFile = join(dir, 'dev-mail.txt');
const logLines: string[] = [];

let t: TestDb;
let api: ApiHarness;
let ip = 0;
const browsers = new Map<OperatorRole, OpsBrowser>();
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;
let rootClient: Awaited<ReturnType<TestDb['raw']>> | undefined;
const root = async (text: string, params: unknown[] = []) => {
  rootClient ??= await t.raw('postgres');
  return (await rootClient.query(text, params)).rows as Record<string, unknown>[];
};

async function signedIn(role: OperatorRole): Promise<OpsBrowser> {
  const email = `${role}.create@ops.example.invalid`;
  await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.62.0.${++ip}` });
  await firstSignIn(br, email, (e) => opsMailer.operatorCodeFor(e), now);
  return br;
}

/** The newest invite link mailed to `to` (the dev mailer keeps one mail; it is sent after the commit). */
async function linkFor(to: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    try {
      const text = readFileSync(mailFile, 'utf8');
      const m = /^invite: (.+)$/m.exec(text);
      if (text.startsWith(`to: ${to}\n`) && m?.[1]) return m[1];
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('no invite mail');
}
const tokenOf = (link: string) => new URL(link).hash.slice(1);
const accept = (token: string) =>
  api.server.app.inject({
    method: 'POST',
    url: '/v1/auth/invite',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ token }),
  });

function runCommand(args: string[], address: string) {
  const r = spawnSync(process.execPath, ['tools/ops/create-tenant.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 90_000,
    input: `${address}\n`,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
      CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const newBusiness = (name: string, adminEmail: string, more: Record<string, unknown> = {}) => ({
  name,
  countryCode: 'AE',
  timeZone: 'Asia/Dubai',
  currency: 'AED',
  locationName: 'Main branch',
  adminEmail,
  reason: 'new_customer',
  ticket: 'OPS-42',
  ...more,
});

beforeAll(async () => {
  t = await createTestDb();
  const invites = createInviteService({
    db: t.db,
    clock,
    mailer: createDevFileMailer(mailFile),
    keys,
    appOrigin: 'https://app.example.invalid',
  });
  api = await startApi(t.db, clock, {
    invites,
    logSink: (line) => logLines.push(line),
    ops: {
      host: OPS_HOST,
      identityKeys: keys,
      mailer: opsMailer,
      businesses: opsBusinessPorts({ db: t.db, keys, clock, invites }),
    },
  });
  for (const role of ['owner', 'support', 'billing'] as const) browsers.set(role, await signedIn(role));
}, 180_000);
afterAll(async () => {
  await rootClient?.end?.();
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** Rows per business table of one business (every table with a tenant_id column), and its audit actions. */
async function shape(tenantId: string) {
  const tables = await root(
    `select table_schema || '.' || table_name as t from information_schema.columns
      where column_name = 'tenant_id' and table_schema not in ('pg_catalog', 'information_schema')
        and table_name in (select table_name from information_schema.tables where table_type = 'BASE TABLE')
      order by 1`,
  );
  const counts: Record<string, number> = {};
  for (const { t: table } of tables) {
    const n = Number(
      (await root(`select count(*)::int as n from ${table} where tenant_id = $1`, [tenantId]))[0]?.n ?? 0,
    );
    if (n > 0) counts[table as string] = n;
  }
  const audit = (
    await root(
      `select action, actor_type, data from platform.audit_log where tenant_id = $1 order by action`,
      [tenantId],
    )
  ).map((r) => ({ action: r.action, actor: r.actor_type, keys: Object.keys(r.data as object).sort() }));
  const tenant = (
    await root(`select country_code, state, mode, kind from platform.tenant where id = $1`, [tenantId])
  )[0];
  const location = await root(
    `select l.name, l.time_zone, l.phone_country, ll.pack_code, ll.settings from platform.location l
       join platform.location_locale ll on ll.location_id = l.id where l.tenant_id = $1`,
    [tenantId],
  );
  const plan = await root(`select plan_code, overrides from platform.tenant_plan where tenant_id = $1`, [
    tenantId,
  ]);
  return { counts, audit, tenant, location, plan };
}

describe('a business made in the panel equals one made by the command', () => {
  it('the same rows in every business table and the same audit; the invite is the only addition', async () => {
    const cmd = runCommand(
      [
        '--operator',
        'ops-handle',
        '--ticket',
        'OPS-42',
        '--name',
        'Command Made Co',
        '--country',
        'AE',
        '--location',
        'Main branch',
        '--yes',
      ],
      'admin.cmd@example.invalid',
    );
    expect(cmd.code, cmd.out).toBe(0);
    const cmdId = /tenant ([0-9a-f-]{36})/.exec(cmd.out)?.[1] as string;

    const res = await as('support').call(
      'POST',
      '/businesses',
      newBusiness('Panel Made Co', 'admin.panel@example.invalid'),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const panelId = res.body.businessId as string;
    await linkFor('admin.panel@example.invalid');

    const viaCommand = await shape(cmdId);
    const viaPanel = await shape(panelId);
    const { 'iam.membership_invite': invitesMade, ...panelCounts } = viaPanel.counts;
    expect(invitesMade).toBe(1);
    expect(viaCommand.counts['iam.membership_invite']).toBeUndefined();
    // the invite's own audit row is the one more audit row (checked below)
    expect({ ...panelCounts, 'platform.audit_log': (panelCounts['platform.audit_log'] ?? 0) - 1 }).toEqual(
      viaCommand.counts,
    );
    expect(Object.keys(viaCommand.counts)).toEqual(
      expect.arrayContaining(['iam.membership', 'iam.role', 'iam.role_assignment', 'platform.location']),
    );
    const invited = viaPanel.audit.filter((a) => a.action === 'membership.invited');
    expect(invited).toEqual([
      {
        action: 'membership.invited',
        actor: 'operator',
        keys: ['invite_id', 'operator', 'outcome', 'ticket'],
      },
    ]);
    expect(viaPanel.audit.filter((a) => a.action !== 'membership.invited')).toEqual(viaCommand.audit);
    expect(viaPanel.tenant).toEqual(viaCommand.tenant);
    expect(viaPanel.location).toEqual(viaCommand.location);
    expect(viaPanel.plan).toEqual(viaCommand.plan);
  }, 120_000);
});

describe('the first admin gets the invite and takes over', () => {
  it('the mailed link signs the admin in to the CRM; a resend voids the earlier link; after use a resend is refused', async () => {
    const address = 'first.admin.invite@example.invalid';
    const res = await as('owner').call('POST', '/businesses', newBusiness('Invite Path Co', address));
    expect(res.status).toBe(201);
    const id = res.body.businessId as string;
    const first = tokenOf(await linkFor(address));
    expect(first.startsWith(`i1.${id}.`)).toBe(true);

    const resend = await as('support').call('POST', `/businesses/${id}/invite`, {
      reason: 'invite_lost',
      ticket: 'OPS-43',
    });
    expect(resend).toMatchObject({ status: 202, body: {} });
    const second = tokenOf(await linkFor(address));
    expect(second).not.toBe(first);
    expect((await accept(first)).statusCode).toBe(401); // voided by the resend
    const signedIn = await accept(second);
    expect(signedIn.statusCode).toBe(201);
    expect(JSON.parse(signedIn.body)).toMatchObject({ status: 'signed_in', tenant_id: id });

    expect(
      await as('owner').call('POST', `/businesses/${id}/invite`, { reason: 'invite_lost', ticket: 'OPS-44' }),
    ).toMatchObject({ status: 409, body: { code: 'conflict', errors: [{ code: 'invite_accepted' }] } });
    // the resend is its own action in our log, and the business's audit names the operator as the actor
    const resent = await root(
      `select result from platform.operator_action where action = 'business.invite_resend' and business_id = $1 order by at, id`,
      [id],
    );
    expect(resent.map((r) => r.result)).toEqual(['attempted', 'done', 'attempted', 'refused']);
    const support = (await root(`select id from platform.operator where role = 'support' limit 1`))[0]?.id;
    const invited = await root(
      `select actor_type, actor_id from platform.audit_log where tenant_id = $1 and action = 'membership.invited' order by at, id`,
      [id],
    );
    expect(invited.at(-1)).toMatchObject({ actor_type: 'operator', actor_id: support });
  });

  it('a business that is not being set up or active gets no new invite (409 business_state, the refusal logged)', async () => {
    const address = 'suspended.admin@example.invalid';
    const res = await as('owner').call('POST', '/businesses', newBusiness('Paused Invite Co', address));
    const id = res.body.businessId as string;
    await root(`update platform.tenant set state = 'suspended', suspended_at = now() where id = $1`, [id]);
    expect(
      await as('support').call('POST', `/businesses/${id}/invite`, {
        reason: 'invite_lost',
        ticket: 'OPS-45',
      }),
    ).toMatchObject({ status: 409, body: { code: 'conflict', errors: [{ code: 'business_state' }] } });
    const rows = await root(
      `select result, result_code from platform.operator_action where action = 'business.invite_resend' and business_id = $1`,
      [id],
    );
    expect(rows).toEqual([{ result: 'refused', result_code: 'business_state' }]);
  });
});

describe('plans, refusals and the activity log', () => {
  it('another plan than plan1 needs the owner: support 403 (logged as plan.set, nothing made); owner sets it', async () => {
    const before = Number((await root(`select count(*)::int as n from platform.tenant`))[0]?.n);
    const refused = await as('support').call(
      'POST',
      '/businesses',
      newBusiness('Plan Two Co', 'plan.two@example.invalid', { planCode: 'plan2' }),
    );
    expect(refused).toMatchObject({ status: 403, body: { code: 'role_forbidden' } });
    expect(Number((await root(`select count(*)::int as n from platform.tenant`))[0]?.n)).toBe(before);
    const logged = await root(
      `select a.result, a.result_code from platform.operator_action a join platform.operator o on o.id = a.operator_id
        where o.role = 'support' and a.action = 'plan.set'`,
    );
    expect(logged).toEqual([{ result: 'refused', result_code: 'role_forbidden' }]);

    const ok = await as('owner').call(
      'POST',
      '/businesses',
      newBusiness('Plan Two Co', 'plan.two@example.invalid', {
        planCode: 'plan2',
        timeZone: 'Asia/Kolkata',
        currency: 'INR',
      }),
    );
    expect(ok.status).toBe(201);
    const s = await shape(ok.body.businessId);
    expect(s.plan).toMatchObject([{ plan_code: 'plan2' }]);
    expect(s.location).toMatchObject([{ time_zone: 'Asia/Kolkata', settings: { currency: 'INR' } }]);
    expect(s.audit.map((a) => a.action)).toContain('tenant.plan_set');
  });

  it('bad input is 422 naming fields only; the address is in no answer, log line or activity-log row', async () => {
    const bad = await as('owner').call(
      'POST',
      '/businesses',
      newBusiness('Bad Input Co', 'not-an-address', {
        countryCode: 'ZZ',
        timeZone: 'Mars/Base',
        currency: 'ZZZ',
      }),
    );
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: { field: string }) => e.field).sort()).toEqual([
      'countryCode',
      'currency',
      'timeZone',
    ]);
    const badAddress = await as('owner').call(
      'POST',
      '/businesses',
      newBusiness('Bad Address Co', 'not an address'),
    );
    expect(badAddress).toMatchObject({
      status: 422,
      body: { errors: [{ field: 'adminEmail', code: 'format' }] },
    });
    expect(JSON.stringify(badAddress.body)).not.toContain('not an address');

    const made = await root(
      `select a.result, a.business_id, a.reason_code, a.ticket from platform.operator_action a
        join platform.operator o on o.id = a.operator_id
        where o.role = 'owner' and a.action = 'business.create' and a.result in ('attempted', 'done')
        order by a.at, a.id`,
    );
    expect(made.length).toBeGreaterThanOrEqual(4);
    for (const r of made)
      expect(r).toMatchObject({ reason_code: expect.any(String), ticket: expect.stringMatching(/^OPS-/) });
    const everything = JSON.stringify(await root(`select * from platform.operator_action`));
    const logs = logLines.join('\n');
    for (const address of [
      'admin.panel@example.invalid',
      'first.admin.invite@example.invalid',
      'plan.two@example.invalid',
    ]) {
      expect(everything).not.toContain(address);
      expect(logs).not.toContain(address);
    }
  });
});

describe("New test business: create-sandbox's function", () => {
  it('made once with its admin invited; a repeat with the same input changes nothing; another address is refused (409)', async () => {
    const body = {
      partner: 'acme-tools',
      number: 3,
      countryCode: 'AE',
      adminEmail: 'partner.dev@example.invalid',
      reason: 'partner_sandbox',
      ticket: 'OPS-50',
    };
    const first = await as('support').call('POST', '/businesses/test', body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.made).toBe(true);
    await linkFor('partner.dev@example.invalid');
    const kind = await root(`select kind, state from platform.tenant where id = $1`, [first.body.businessId]);
    expect(kind).toEqual([{ kind: 'sandbox', state: 'active' }]);

    const again = await as('owner').call('POST', '/businesses/test', body);
    expect(again).toMatchObject({ status: 200, body: { businessId: first.body.businessId, made: false } });
    const other = await as('owner').call('POST', '/businesses/test', {
      ...body,
      adminEmail: 'someone.else@example.invalid',
    });
    expect(other).toMatchObject({ status: 409, body: { errors: [{ code: 'other_address' }] } });
    const rows = await root(
      `select result from platform.operator_action where action = 'business.create_sandbox' and business_id = $1
        order by at, id`,
      [first.body.businessId],
    );
    expect(rows.map((r) => r.result)).toEqual([
      'attempted',
      'done',
      'attempted',
      'done',
      'attempted',
      'refused',
    ]);
  }, 60_000);
});
