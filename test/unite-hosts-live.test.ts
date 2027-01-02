// M15-S2: the Unite API hosts, live (owner, 2026-12-30: no setting may ever need a restart). What must hold:
//   - the host in force is the console value, then the server setting, then the built-in host (sandbox only; production has
//     none, so its polls hold);
//   - a change made in the console reaches a resolver that is already running once its cache window has passed, and a changed
//     host makes a new Unite client, without anything being rebuilt;
//   - only a Unite host over https is ever taken (a business's Unite keys go to it): another host, http, a user or password
//     in the address, a port, a path, a query or a fragment are refused, and the typed value is never logged;
//   - only an owner may change it; the change and a refusal each leave an activity-log row.
// Synthetic data only. No test here reaches Unite: the clients are built, never called.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { type OpsPlatformDeps, opsPlatformRoutes } from '../src/app/ops-platform-routes.ts';
import { uniteClients } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  checkUniteHost,
  UNITE_BUILT_IN_SANDBOX_URL,
  type UniteHostResolver,
  uniteHostResolver,
} from '../src/platform/settings/index.ts';
import { UniteNotConfigured } from '../src/platform/unite/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-30T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const codeOf = (email: string) => mailer.operatorCodeFor(email);
const SERVER = { sandboxUrl: 'http://127.0.0.1:9/unite-fake', productionUrl: undefined };

let t: TestDb;
let api: ApiHarness;
let apiHosts: UniteHostResolver;
let owner: OpsBrowser;
let ownerId: string;
let ip = 0;
const browser = () => new OpsBrowser(api.server.app, { ip: `10.42.0.${++ip}` });

async function rows(operatorId: string, action: string) {
  const root = await t.raw('postgres');
  return (
    await root.query(
      `select action, reason_code, result, result_code from platform.operator_action
        where operator_id = $1 and action = $2 order by at, id`,
      [operatorId, action],
    )
  ).rows;
}

beforeAll(async () => {
  t = await createTestDb();
  apiHosts = uniteHostResolver({ db: t.db, clock, server: SERVER });
  const deps: OpsPlatformDeps = {
    catalogue: buildPermissionCatalogue(),
    signupDailyCap: 200,
    keyInDeployment: () => false,
    configView: () => [],
    sender: null,
    uniteHosts: apiHosts,
  };
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer, routes: [opsPlatformRoutes(deps)] },
  });
  const email = 'owner.unite@ops.example.invalid';
  ownerId = (await makeOperator(t.db, keys, { email, role: 'owner', at: now() })).operatorId;
  owner = browser();
  await firstSignIn(owner, email, codeOf, now);
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('which Unite hosts a console value may name', () => {
  it('a Unite host over https is taken and stored as its origin', () => {
    expect(checkUniteHost('https://ucexternalapiprod.uniteuae.care')).toEqual({
      ok: true,
      origin: 'https://ucexternalapiprod.uniteuae.care',
    });
    expect(checkUniteHost('  HTTPS://API.UniteEMR.org/  ')).toEqual({
      ok: true,
      origin: 'https://api.uniteemr.org',
    });
    expect(checkUniteHost('https://uniteuae.care')).toMatchObject({ ok: true });
  });

  it('anything else is refused, with the reason', () => {
    const refused: [string, string][] = [
      ['https://evil.example', 'host_not_allowed'],
      ['https://uniteuae.care.evil.example', 'host_not_allowed'],
      ['https://notuniteuae.care', 'host_not_allowed'],
      ['https://evil.example\\@uniteuae.care', 'credentials'],
      ['http://api.uniteuae.care', 'not_https'],
      ['https://user:pass@api.uniteuae.care', 'credentials'],
      ['https://api.uniteuae.care:8443', 'port'],
      ['https://api.uniteuae.care/gateway', 'path'],
      ['https://api.uniteuae.care/?a=1', 'query'],
      ['https://api.uniteuae.care?', 'query'],
      ['https://api.uniteuae.care#x', 'fragment'],
      ['https://10.0.0.1', 'host_not_allowed'],
      ['not a url', 'format'],
    ];
    for (const [value, problem] of refused)
      expect(checkUniteHost(value), value).toEqual({ ok: false, problem });
  });
});

describe('the host in force, live', () => {
  it('console, then server, then built in; production has no built-in host', async () => {
    const plain = uniteHostResolver({ db: t.db, clock });
    expect(await plain.hostFor('sandbox')).toBe(UNITE_BUILT_IN_SANDBOX_URL);
    expect(await plain.hostFor('production')).toBeUndefined();
    const view = await plain.view();
    expect(view.sandbox).toMatchObject({ source: 'built_in', value: UNITE_BUILT_IN_SANDBOX_URL });
    expect(view.production).toMatchObject({ source: 'none', value: null, builtInValue: null });

    const withServer = uniteHostResolver({ db: t.db, clock, server: SERVER });
    expect(await withServer.hostFor('sandbox')).toBe(SERVER.sandboxUrl);
  });

  it('a console change reaches a running resolver after its cache window, and makes a new client', async () => {
    // a "worker": its own resolver and client cache, made before the change and never rebuilt
    const worker = uniteHostResolver({ db: t.db, clock, server: SERVER, cacheMs: 30_000 });
    const clientFor = uniteClients({
      clock,
      secrets: new InMemorySecretStore(),
      hosts: worker,
      pacerGapMs: 0,
    });
    const conn = {
      id: '0190f1a2-0000-7000-8000-000000000001',
      environment: 'production' as const,
      credentialRef: 'x',
    };
    // production: no host anywhere, so the poll holds
    await expect(clientFor(conn)).rejects.toBeInstanceOf(UniteNotConfigured);
    expect(await worker.hostFor('sandbox')).toBe(SERVER.sandboxUrl);
    const sandbox = { ...conn, environment: 'sandbox' as const };
    const before = await clientFor(sandbox);

    const set = await owner.call('PUT', '/platform/settings/unite-hosts/production', {
      value: 'https://api.uniteemr.org/',
      reason: 'partner_onboarding',
    });
    expect(set).toMatchObject({
      status: 200,
      body: {
        value: 'https://api.uniteemr.org',
        source: 'console',
        consoleValue: 'https://api.uniteemr.org',
      },
    });
    const sb = await owner.call('PUT', '/platform/settings/unite-hosts/sandbox', {
      value: 'https://sandbox.uniteuae.care',
      reason: 'partner_onboarding',
    });
    expect(sb.status).toBe(200);
    // the API's own resolver uses it at once
    expect(await apiHosts.hostFor('production')).toBe('https://api.uniteemr.org');
    // the worker still has its cached read, then picks the change up without a restart
    expect(await worker.hostFor('sandbox')).toBe(SERVER.sandboxUrl);
    clock.advance(31_000);
    expect(await worker.hostFor('production')).toBe('https://api.uniteemr.org');
    expect(await worker.hostFor('sandbox')).toBe('https://sandbox.uniteuae.care');
    expect(await clientFor(conn)).toBeDefined();
    // a changed host is a new client (with its own token from that host)
    const after = await clientFor(sandbox);
    expect(after).not.toBe(before);
    expect(await clientFor(sandbox)).toBe(after);

    // cleared: the server setting again, then (production) nothing
    expect(
      (
        await owner.call('PUT', '/platform/settings/unite-hosts/sandbox', {
          value: '',
          reason: 'routine_check',
        })
      ).body,
    ).toMatchObject({ source: 'server', value: SERVER.sandboxUrl, consoleValue: null });
    expect(
      (
        await owner.call('PUT', '/platform/settings/unite-hosts/production', {
          value: ' ',
          reason: 'routine_check',
        })
      ).body,
    ).toMatchObject({ source: 'none', value: null });
    clock.advance(31_000);
    expect(await worker.hostFor('sandbox')).toBe(SERVER.sandboxUrl);
    await expect(clientFor(conn)).rejects.toBeInstanceOf(UniteNotConfigured);

    expect(await rows(ownerId, 'settings.unite_production_url')).toEqual([
      expect.objectContaining({ result: 'done', reason_code: 'partner_onboarding' }),
      expect.objectContaining({ result: 'done', reason_code: 'routine_check' }),
    ]);
  });

  it('the settings page shows each host and where it comes from', async () => {
    const r = await owner.call('GET', '/platform/settings');
    expect(r.status).toBe(200);
    expect(r.body.uniteHosts).toEqual({
      sandbox: {
        value: SERVER.sandboxUrl,
        source: 'server',
        consoleValue: null,
        serverValue: SERVER.sandboxUrl,
        builtInValue: UNITE_BUILT_IN_SANDBOX_URL,
        changedAt: null,
      },
      production: {
        value: null,
        source: 'none',
        consoleValue: null,
        serverValue: null,
        builtInValue: null,
        changedAt: null,
      },
    });
  });
});

describe('refusals', () => {
  it('a foreign host is refused, logged without the value, and nothing is stored', async () => {
    const foreign = 'https://keys-catcher.example';
    const r = await owner.call('PUT', '/platform/settings/unite-hosts/sandbox', {
      value: foreign,
      reason: 'other',
    });
    expect(r).toMatchObject({
      status: 422,
      body: { code: 'validation_failed', errors: [{ field: 'value', code: 'host_not_allowed' }] },
    });
    expect(
      (
        await owner.call('PUT', '/platform/settings/unite-hosts/sandbox', {
          value: 'http://a.uniteuae.care',
          reason: 'other',
        })
      ).body.errors,
    ).toEqual([{ field: 'value', code: 'not_https' }]);
    expect(
      (await owner.call('PUT', '/platform/settings/unite-hosts/staging', { value: '', reason: 'other' }))
        .status,
    ).toBe(404);
    const root = await t.raw('postgres');
    expect(
      (await root.query(`select count(*)::int as n from platform.platform_setting where name like 'unite_%'`))
        .rows[0].n,
    ).toBe(0);
    expect(await rows(ownerId, 'settings.unite_sandbox_url')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ result: 'refused', result_code: 'validation_failed' }),
      ]),
    );
    const log = JSON.stringify((await root.query(`select * from platform.operator_action`)).rows);
    expect(log).not.toContain('keys-catcher');
    // the database refuses a value the code would refuse, even written around it
    await expect(
      root.query(
        `insert into platform.platform_setting (name, value_text, changed_at, changed_by)
         values ('unite_sandbox_url', 'http://a.uniteuae.care/x', now(), $1)`,
        [ownerId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a foreign host written around the code (it passes the database check) is never used', async () => {
    const root = await t.raw('postgres');
    await root.query(
      `insert into platform.platform_setting (name, value_text, changed_at, changed_by)
       values ('unite_sandbox_url', 'https://keys-catcher.example', now(), $1)`,
      [ownerId],
    );
    try {
      const withServer = uniteHostResolver({ db: t.db, clock, server: SERVER });
      expect(await withServer.hostFor('sandbox')).toBe(SERVER.sandboxUrl);
      expect((await withServer.view()).sandbox).toMatchObject({ consoleValue: null, source: 'server' });
      const plain = uniteHostResolver({ db: t.db, clock });
      expect(await plain.hostFor('sandbox')).toBe(UNITE_BUILT_IN_SANDBOX_URL);
      expect((await plain.view()).sandbox).toMatchObject({ consoleValue: null, source: 'built_in' });
    } finally {
      await root.query(`delete from platform.platform_setting where name = 'unite_sandbox_url'`);
    }
  });

  it('support may not change it (logged)', async () => {
    const email = 'support.unite@ops.example.invalid';
    const { operatorId } = await makeOperator(t.db, keys, { email, role: 'support', at: now() });
    const b = browser();
    await firstSignIn(b, email, codeOf, now);
    const r = await b.call('PUT', '/platform/settings/unite-hosts/sandbox', {
      value: 'https://api.uniteuae.care',
      reason: 'other',
    });
    expect(r.body.code).toBe('role_forbidden');
    expect((await rows(operatorId, 'settings.change'))[0]).toMatchObject({
      result: 'refused',
      result_code: 'role_forbidden',
    });
  });
});
