// M17-20 (Platform settings and maintenance) and M17-21 (E-mail settings and delivery), over HTTP on /ops/v1. What must hold:
//   - a platform app key goes into the secret store at the platform scope and never comes back (save, settings, log row);
//   - the sign-up daily limit set here is the one sign-up uses;
//   - every maintenance page action is the SAME function as its terminal command, previews before it runs, and leaves its
//     activity-log rows (preview / attempted + done / refused);
//   - the e-mail lookup takes one whole address only, answers no address, and its log row holds none; counts are numbers;
//   - another role and a CRM session are refused.
// Synthetic data only (example.test / example.invalid addresses, made-up keys of letters only).
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { type OpsPlatformDeps, opsPlatformRoutes } from '../src/app/ops-platform-routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { pruneMailDeliveries, recordingMailer } from '../src/platform/mail/index.ts';
import { runLoggedAction } from '../src/platform/ops/index.ts';
import {
  InMemorySecretStore,
  PLATFORM_SECRET_SCOPE,
  SecretError,
  type SecretRef,
  type SecretStore,
} from '../src/platform/secrets/index.ts';
import { effectiveSignupDailyCap, savePlatformKey } from '../src/platform/settings/index.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb, UAE_LOCATION } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T12:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);
const secrets = new InMemorySecretStore();
const KEY_VALUE = 'abcdefghijklmnopqrstuvwxyzABCDEFGH'; // made up, letters only

const deps: OpsPlatformDeps = {
  secrets,
  catalogue: buildPermissionCatalogue(),
  hmacKey: keys.hmacKey,
  fingerprintRootKey: randomBytes(32),
  signupDailyCap: 200,
  keyInDeployment: (name) => name === 'smtp_password',
  configView: () => [
    { name: 'CRM_DB_HOST', value: 'db.example.invalid' },
    { name: 'CRM_SMTP_PASSWORD', value: 'set' },
  ],
  sender: { from: 'no-reply@example.test', server: 'smtp.example.test:587', tls: 'starttls' },
};

let t: TestDb;
let api: ApiHarness;
let owner: OpsBrowser;
let ownerId: string;
let ownerSecret: Buffer;
let ip = 0;
const browser = () => new OpsBrowser(api.server.app, { ip: `10.41.0.${++ip}` });

async function rows(operatorId: string, action: string) {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select action, business_id, reason_code, ticket, result, result_code from platform.operator_action
        where operator_id = $1 and action = $2 order by at, id`,
      [operatorId, action],
    )
  ).rows;
}
/** every column of every log row of an operator, as one text (to prove an address or a key is nowhere in it) */
async function allLogText(operatorId: string): Promise<string> {
  const root = await t.raw('postgres');
  return JSON.stringify(
    (await root.query(`select * from platform.operator_action where operator_id = $1`, [operatorId])).rows,
  );
}

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [opsPlatformRoutes(deps)] },
  });
  const email = 'owner.platform@ops.example.invalid';
  ownerId = (await makeOperator(t.db, keys, { email, role: 'owner', at: now() })).operatorId;
  owner = browser();
  ownerSecret = (await firstSignIn(owner, email, codeOf, now)).secret;
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('M17-20 platform settings', () => {
  it('a platform key needs the step-up, is stored at the platform scope and is never shown back', async () => {
    clock.advance(11 * 60_000); // the sign-in's code is no longer fresh
    const before = await owner.call('GET', '/platform/settings');
    expect(before.status).toBe(200);
    expect(before.body.keys.find((k: { name: string }) => k.name === 'meta_app_secret')).toEqual({
      name: 'meta_app_secret',
      set: false,
      changedAt: null,
      inDeployment: false,
    });
    const body = { value: KEY_VALUE, reason: 'key_rotation' };
    expect(await owner.call('PUT', '/platform/keys/meta_app_secret', body)).toMatchObject({
      status: 403,
      body: { code: 'step_up_required' },
    });
    expect((await owner.call('POST', '/auth/step-up', { code: codeAt(ownerSecret, now()) })).status).toBe(
      200,
    );
    const saved = await owner.call('PUT', '/platform/keys/meta_app_secret', body);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ name: 'meta_app_secret', set: true, changedAt: now().toISOString() });
    const after = await owner.call('GET', '/platform/settings');
    expect(JSON.stringify(after.body)).not.toContain(KEY_VALUE);
    expect(after.body.keys.find((k: { name: string }) => k.name === 'meta_app_secret')).toMatchObject({
      set: true,
    });

    // the value is in the store, at the platform scope, under the ref the row names; a second save rotates it in place
    const root = await t.raw('postgres');
    const ref = (
      await root.query(`select secret_ref from platform.platform_key where name = 'meta_app_secret'`)
    ).rows[0].secret_ref as SecretRef;
    expect(await secrets.reveal(ref, PLATFORM_SECRET_SCOPE)).toBe(KEY_VALUE);
    clock.advance(60_000);
    const next = `${KEY_VALUE}xyz`;
    expect((await owner.call('PUT', '/platform/keys/meta_app_secret', { ...body, value: next })).status).toBe(
      200,
    );
    expect(await secrets.reveal(ref, PLATFORM_SECRET_SCOPE)).toBe(next);
    expect((await root.query(`select count(*)::int as n from platform.platform_key`)).rows[0].n).toBe(1);

    // the store is written outside the row's transaction, so each save is logged 'attempted' then 'done'
    expect(await rows(ownerId, 'platform_key.set')).toEqual([
      expect.objectContaining({ result: 'refused', result_code: 'step_up_required' }),
      expect.objectContaining({ result: 'attempted', reason_code: 'key_rotation' }),
      expect.objectContaining({ result: 'done', reason_code: 'key_rotation' }),
      expect.objectContaining({ result: 'attempted' }),
      expect.objectContaining({ result: 'done' }),
    ]);
    expect(await allLogText(ownerId)).not.toContain(KEY_VALUE);
    // a value too short, an unknown key: refused and logged, nothing stored
    expect(
      (await owner.call('PUT', '/platform/keys/meta_app_secret', { ...body, value: 'short' })).status,
    ).toBe(422);
    expect((await owner.call('PUT', '/platform/keys/not_a_key', body)).status).toBe(404);
  });

  it('a business id never opens a platform key, erasing a business leaves them alone, and no business has the nil id', async () => {
    const root = await t.raw('postgres');
    const ref = (
      await root.query(`select secret_ref from platform.platform_key where name = 'meta_app_secret'`)
    ).rows[0].secret_ref as SecretRef;
    const biz = (await makeTenant(t.db, 'Platform Key Scope')).tenantId;
    await expect(secrets.reveal(ref, biz)).rejects.toMatchObject({ code: 'secret_of_other_business' });
    await expect(secrets.rotate(ref, KEY_VALUE, biz)).rejects.toMatchObject({
      code: 'secret_of_other_business',
    });
    await secrets.put(biz, 'test.scope', 'abcdefghijkl');
    expect(await secrets.removeAllOf(biz)).toBe(1);
    expect(await secrets.reveal(ref, PLATFORM_SECRET_SCOPE)).toMatch(/^[a-zA-Z]+$/);
    // the platform scope is never "a business" for the calls that act on everything it holds
    await expect(secrets.removeAllOf(PLATFORM_SECRET_SCOPE)).rejects.toMatchObject({ code: 'invalid' });
    expect(await secrets.reveal(ref, PLATFORM_SECRET_SCOPE)).toMatch(/^[a-zA-Z]+$/);
    // nor can a business be made with that id: provisioning refuses it, and so does the table
    await expect(
      provisionTenant(t.db, {
        tenantId: PLATFORM_SECRET_SCOPE,
        name: 'Nil Business',
        countryCode: 'AE',
        locations: [{ name: 'Nil main', ...UAE_LOCATION }],
        firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: 'admin-of-nil' },
      }),
    ).rejects.toThrow(/nil uuid/);
    await expect(
      root.query(`update platform.tenant set id = '00000000-0000-0000-0000-000000000000' where id = $1`, [
        biz,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a new key whose value the store refuses leaves no row behind', async () => {
    const refusing = {
      putAt: async () => {
        throw new SecretError('unavailable');
      },
    } as unknown as SecretStore;
    await expect(
      savePlatformKey(t.db, refusing, {
        name: 'meta_verify_token',
        value: KEY_VALUE,
        operatorId: ownerId,
        at: now(),
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    const root = await t.raw('postgres');
    expect(
      (
        await root.query(
          `select count(*)::int as n from platform.platform_key where name = 'meta_verify_token'`,
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it('the sign-up daily limit set here is the one sign-up uses', async () => {
    expect(await t.db.withPlatform(({ db: tx }) => effectiveSignupDailyCap(tx, 200))).toBe(200);
    const r = await owner.call('PUT', '/platform/settings/signup-limit', { value: 25, reason: 'abuse_wave' });
    expect(r).toMatchObject({ status: 200, body: { value: 25, deploymentValue: 200 } });
    expect(await t.db.withPlatform(({ db: tx }) => effectiveSignupDailyCap(tx, 200))).toBe(25);
    expect(await rows(ownerId, 'settings.signup_limit')).toEqual([
      expect.objectContaining({ result: 'done', reason_code: 'abuse_wave' }),
    ]);
    expect(
      (await owner.call('PUT', '/platform/settings/signup-limit', { value: -1, reason: 'x' })).status,
    ).toBe(422);
  });
});

describe('M17-20 maintenance', () => {
  it('each page action is the same function as its terminal command', () => {
    const uses: [string, string][] = [
      ['tools/ops/clear-erased-messages.ts', 'clearErasedMessages'],
      ['tools/ops/backfill-role-templates.ts', 'backfillRoleTemplatesRun'],
      ['tools/ops/renew-feed.ts', 'renewFeedRun'],
      ['tools/ops/ad-results-stop.ts', 'adResultsStopRun'],
      ['tools/ops/restore-tenant.ts', 'leadCheck'],
      ['tools/ops/secret-orphans.ts', 'secretOrphans'],
      ['tools/ops/clear-ip-allowlist.ts', 'clearIpAllowlistAsOperator'],
    ];
    const routes = readFileSync('src/app/ops-platform-routes.ts', 'utf8');
    for (const [tool, fn] of uses) {
      expect(readFileSync(tool, 'utf8'), tool).toContain(`${fn}(`);
      expect(routes, fn).toContain(`${fn}(`);
    }
  });

  it('a preview changes nothing and is logged as a preview; the run is logged attempted then done', async () => {
    const biz = await makeTenant(t.db, 'Platform Maintenance One');
    const path = `/businesses/${biz.tenantId}/maintenance/renew-feed`;
    const p = await owner.call('POST', path, { mode: 'preview', reason: 'feed_leak' });
    expect(p).toMatchObject({ status: 200, body: { count: 1, businesses: [] } });
    const run = await owner.call('POST', path, { mode: 'run', reason: 'feed_leak' });
    expect(run).toMatchObject({
      status: 200,
      body: { count: 1, businesses: [{ businessId: biz.tenantId, failed: false }] },
    });
    expect(await rows(ownerId, 'maintenance.renew_feed')).toEqual([
      {
        action: 'maintenance.renew_feed',
        business_id: biz.tenantId,
        reason_code: 'feed_leak',
        ticket: null,
        result: 'preview',
        result_code: null,
      },
      {
        action: 'maintenance.renew_feed',
        business_id: biz.tenantId,
        reason_code: 'feed_leak',
        ticket: null,
        result: 'attempted',
        result_code: null,
      },
      {
        action: 'maintenance.renew_feed',
        business_id: biz.tenantId,
        reason_code: 'feed_leak',
        ticket: null,
        result: 'done',
        result_code: null,
      },
    ]);

    // the other jobs answer their previews (ids and counts only)
    for (const job of ['clear-erased-messages', 'backfill-role-templates', 'renew-feed']) {
      const r = await owner.call('POST', `/platform/maintenance/${job}`, {
        mode: 'preview',
        reason: 'routine_check',
      });
      expect(r.status, job).toBe(200);
    }
    const stop = await owner.call('POST', '/platform/maintenance/ad-results-stop', {
      mode: 'preview',
      platform: 'meta',
      stopReason: 'incident',
      reason: 'routine_check',
    });
    expect(stop).toMatchObject({ status: 200, body: { businesses: expect.any(Array) } });
    const orphans = await owner.call('POST', '/platform/maintenance/secret-orphans', {
      mode: 'preview',
      reason: 'routine_check',
      businessId: biz.tenantId,
    });
    // the in-memory store cannot list its own secrets: the job's own refusal, answered and logged as the command's
    expect(orphans).toMatchObject({
      status: 409,
      body: { errors: [{ field: 'job', code: 'store_cannot_list' }] },
    });
    expect(await rows(ownerId, 'maintenance.secret_orphans')).toEqual([
      expect.objectContaining({ result: 'refused', result_code: 'conflict', business_id: biz.tenantId }),
    ]);
    const ipList = await owner.call('POST', `/businesses/${biz.tenantId}/maintenance/clear-ip-allowlist`, {
      mode: 'preview',
      reason: 'locked_out',
      ticket: 'SUP-12',
    });
    expect(ipList).toMatchObject({ status: 200, body: { removed: 0 } });
    expect(await rows(ownerId, 'maintenance.clear_ip_allowlist')).toEqual([
      expect.objectContaining({ result: 'preview', ticket: 'SUP-12', business_id: biz.tenantId }),
    ]);
  });

  it('an unknown business is refused and the refusal is logged', async () => {
    const ghost = '0193f1a0-0000-7000-8000-00000000abcd';
    const r = await owner.call('POST', `/businesses/${ghost}/maintenance/renew-feed`, {
      mode: 'run',
      reason: 'feed_leak',
    });
    expect(r).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect((await rows(ownerId, 'maintenance.renew_feed')).filter((x) => x.business_id === ghost)).toEqual([
      expect.objectContaining({ result: 'attempted' }),
      expect.objectContaining({ result: 'refused', result_code: 'not_found' }),
    ]);
  });

  it('the partner key check accepts a public key and refuses a private one; the config view holds no secret', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pub = await owner.call('POST', '/platform/maintenance/partner-key-check', {
      publicJwk: { ...publicKey.export({ format: 'jwk' }), alg: 'ES256' },
      reason: 'partner_onboarding',
    });
    expect(pub).toMatchObject({ status: 200, body: { usable: true, algorithm: 'ES256' } });
    const priv = await owner.call('POST', '/platform/maintenance/partner-key-check', {
      publicJwk: { ...privateKey.export({ format: 'jwk' }), alg: 'ES256' },
      reason: 'partner_onboarding',
    });
    expect(priv).toMatchObject({ status: 200, body: { usable: false } });
    const cfg = await owner.call('GET', '/platform/config');
    expect(cfg.status).toBe(200);
    expect(cfg.body.settings).toContainEqual({ name: 'CRM_SMTP_PASSWORD', value: 'set' });
  });
  it('a run that finished but where some businesses failed is logged failed / incomplete, never done', async () => {
    const meta = { action: 'maintenance.renew_feed', reasonCode: 'routine_maintenance', ticket: null };
    const actor = { operatorId: ownerId, role: 'owner' as const };
    const someFailed = (o: { businesses: { failed: boolean }[] }) => o.businesses.some((b) => b.failed);
    await runLoggedAction(
      t.db,
      clock,
      actor,
      meta,
      async () => ({ businesses: [{ failed: false }, { failed: true }] }),
      someFailed,
    );
    await runLoggedAction(
      t.db,
      clock,
      actor,
      meta,
      async () => ({ businesses: [{ failed: false }] }),
      someFailed,
    );
    expect((await rows(ownerId, 'maintenance.renew_feed')).slice(-4)).toEqual([
      expect.objectContaining({ result: 'attempted' }),
      expect.objectContaining({ result: 'failed', result_code: 'incomplete' }),
      expect.objectContaining({ result: 'attempted' }),
      expect.objectContaining({ result: 'done', result_code: null }),
    ]);
  });
});

describe('M17-21 e-mail', () => {
  it('lists the system mails with a preview made of sample values; a test mail is logged without its address', async () => {
    const list = await owner.call('GET', '/platform/email');
    expect(list.status).toBe(200);
    expect(list.body.sender).toEqual(deps.sender);
    expect(list.body.mails.map((m: { kind: string }) => m.kind)).toContain('login_code');
    const one = await owner.call('GET', '/platform/email/mails/login_code');
    expect(one.status).toBe(200);
    expect(one.body.text).toContain('123456');
    expect((await owner.call('GET', '/platform/email/mails/nothing_here')).status).toBe(404);

    const to = 'tester@example.test';
    const sent = await owner.call('POST', '/platform/email/test-send', { to, reason: 'mail_check' });
    expect(sent).toMatchObject({ status: 202, body: { sent: true } });
    expect(mailer.testMessages.map((m) => m.to)).toEqual([to]);
    expect(await rows(ownerId, 'email.test_send')).toEqual([
      expect.objectContaining({ result: 'attempted' }),
      expect.objectContaining({ result: 'done' }),
    ]);
    expect(await allLogText(ownerId)).not.toContain('tester');
    expect(
      (await owner.call('POST', '/platform/email/test-send', { to: 'not an address', reason: 'mail_check' }))
        .status,
    ).toBe(422);
  });

  it('counts are numbers per kind and business; the lookup takes one whole address and logs none', async () => {
    const biz = await makeTenant(t.db, 'Platform Mail One');
    const inner = new OutboxMailer();
    const rec = recordingMailer(inner, { db: t.db, clock, hmacKey: keys.hmacKey, flushEveryMs: 3_600_000 });
    const person = 'Someone.Real@Example.Test';
    await rec.mailer.sendLoginCode({ to: person, code: '123456' });
    await rec.mailer.sendLoginCode({ to: 'other@example.test', code: '654321' });
    await rec.mailer.sendInvite({
      to: person,
      link: 'https://app.example.test/invite#abc',
      businessId: biz.tenantId,
    });
    await rec.flush();
    rec.stop();

    const counts = await owner.call('GET', '/platform/email/deliveries?days=7');
    expect(counts.status).toBe(200);
    expect(counts.body.byKind).toContainEqual({ kind: 'login_code', sent: 2, failed: 0, bounced: 0 });
    expect(counts.body.byBusiness).toContainEqual({
      businessId: biz.tenantId,
      sent: 1,
      failed: 0,
      bounced: 0,
    });
    expect(JSON.stringify(counts.body)).not.toContain('@');

    const found = await owner.call('POST', '/platform/email/lookup', {
      address: '  someone.real@example.test ',
      reason: 'delivery_question',
    });
    expect(found.status).toBe(200);
    expect(found.body.deliveries.filter((d: { kind: string }) => d.kind === 'login_code')).toHaveLength(1);
    expect(JSON.stringify(found.body)).not.toContain('@');
    for (const partial of ['someone.real', '@example.test', 'someone.real@', 'a@b@example.test']) {
      const r = await owner.call('POST', '/platform/email/lookup', {
        address: partial,
        reason: 'delivery_question',
      });
      expect(r.status, partial).toBe(422);
    }
    // no pattern matching: a wildcard is just another address, with no deliveries
    const wild = await owner.call('POST', '/platform/email/lookup', {
      address: '%@example.test',
      reason: 'delivery_question',
    });
    expect(wild).toMatchObject({ status: 200, body: { deliveries: [] } });
    // a small budget per operator (ten a minute across the API copies): refused with 429, and the refusal is logged
    let limited = 0;
    for (let i = 0; i < 12 && limited === 0; i++) {
      const r = await owner.call('POST', '/platform/email/lookup', {
        address: 'nobody@example.test',
        reason: 'delivery_question',
      });
      if (r.status === 429) limited = i + 1;
      else expect(r.status).toBe(200);
    }
    expect(limited).toBeGreaterThan(0);
    expect((await rows(ownerId, 'email.lookup')).at(-1)).toMatchObject({
      result: 'refused',
      result_code: 'rate_limited',
    });
    expect(await allLogText(ownerId)).not.toMatch(/someone|nobody|example\.test/i);
    clock.advance(2 * 60_000);
  });
  it('the 90-day clean-up deletes a row of 91 days and keeps one of 89, in its own transaction', async () => {
    const root = await t.raw('postgres');
    const day = 86_400_000;
    const ids = (
      await root.query(
        `insert into platform.mail_delivery (at, kind, result, address_hash) values
           ($1, 'login_code', 'sent', $3), ($2, 'login_code', 'sent', $3) returning id`,
        [new Date(now().getTime() - 91 * day), new Date(now().getTime() - 89 * day), randomBytes(32)],
      )
    ).rows.map((r) => r.id as string);
    expect(await pruneMailDeliveries(t.db, clock)).toBeGreaterThanOrEqual(1);
    const left = (await root.query(`select id from platform.mail_delivery where id = any($1)`, [ids])).rows;
    expect(left.map((r) => r.id)).toEqual([ids[1]]);
  });
});

describe('who may use the Platform pages', () => {
  it('support is refused (logged); a CRM session is 401', async () => {
    const email = 'support.platform@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'support', at: now() });
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    const refused: [method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown][] = [
      ['GET', '/platform/settings'],
      ['PUT', '/platform/settings/signup-limit', { value: 1, reason: 'x' }],
      ['PUT', '/platform/keys/meta_app_secret', { value: KEY_VALUE, reason: 'x' }],
      ['POST', '/platform/maintenance/renew-feed', { mode: 'preview', reason: 'x' }],
      ['GET', '/platform/email'],
      ['POST', '/platform/email/lookup', { address: 'someone@example.test', reason: 'x' }],
    ];
    for (const [method, path, body] of refused)
      expect((await b.call(method, path, body)).body.code, path).toBe('role_forbidden');
    expect((await rows(operatorId, 'settings.read'))[0]).toMatchObject({
      result: 'refused',
      result_code: 'role_forbidden',
    });

    const tenant = await makeTenant(t.db, 'Platform CRM Session');
    const crm = await makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, now());
    const r = await api.server.app.inject({
      method: 'GET',
      url: '/ops/v1/platform/settings',
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${crm}` },
    });
    expect(r.statusCode).toBe(401);
  });
});
