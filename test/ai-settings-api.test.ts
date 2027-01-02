// M15-IX group C (PADR-110): the business's AI set-up over HTTP on real PostgreSQL, and the operator's AI switches in the console.
// What is tested (AGENTS.md "What we test": permissions, tenant isolation, secrets): a key is checked once through the one
// gateway (a fake provider, never a live vendor), kept in the secret store only and never returned, logged or stored in a column
// (the last 4 characters only); replacing keeps the reference, removing takes the secret away; the model list and the job's model
// warning; the settings and their limits; `ai.assistant.manage` for the whole business and a staff member's own session
// (403 otherwise, nothing written); another business sees none of it; the operator's switch applies to this process at once.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { opsPlatformRoutes } from '../src/app/ops-platform-routes.ts';
import {
  AiGatewayError,
  aiPlatformSwitchResolver,
  createAiService,
  type ProviderAdapter,
  setAiPlatformSwitch,
} from '../src/platform/ai/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { registerAiSettingsRoutes } from '../src/platform/http/routes/ai-settings.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2027-01-02T09:00:00Z');
const registry = new WorkRegistry();
const permissions = buildPermissionCatalogue();
const mailer = new OutboxMailer();
const MANAGE = 'ai.assistant.manage';
// synthetic keys, built in parts so secret scanners do not read them as real ones
const KEY_GOOD = ['synthetic', 'openai', 'Kiwi', '00001111wxyz'].join('-');
const KEY_NEW = ['synthetic', 'openai', 'Lime', '22223333abcd'].join('-');
const KEY_REFUSED = ['synthetic', 'Refused', 'Plum', '44445555qrst'].join('-');

/** A fake provider: the model list answers for any key but a "Refused" one; every key it was given is kept to check. */
const keysSeen: string[] = [];
const fakeVendor: ProviderAdapter = {
  provider: 'openai',
  async listModels(key) {
    keysSeen.push(key);
    if (key.includes('Refused')) throw new AiGatewayError('key_refused');
    return [{ id: 'test-model-1', name: 'Test model one' }, { id: 'test-model-2' }];
  },
  async complete() {
    return { text: 'unused', usage: { in: 1, out: 1 }, stopReason: 'end' };
  },
};

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let secrets: InMemorySecretStore;
let switches: ReturnType<typeof aiPlatformSwitchResolver>;
let owner: OpsBrowser;
let ownerId: string;
let rootClient: Awaited<ReturnType<TestDb['raw']>> | undefined;
const logLines: string[] = [];
let seq = 0;
let ip = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  secrets = new InMemorySecretStore();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  // the operator's switches, read live from the database (the console writes them), as the API process reads them
  switches = aiPlatformSwitchResolver({ db: t.db, clock });
  const ai = createAiService({
    db: t.db,
    clock,
    secrets,
    switches,
    adapters: { openai: fakeVendor, anthropic: { ...fakeVendor, provider: 'anthropic' } },
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    ops: {
      host: OPS_HOST,
      identityKeys: keys,
      mailer,
      routes: [
        opsPlatformRoutes({
          catalogue: permissions,
          signupDailyCap: 200,
          keyInDeployment: () => false,
          configView: () => [],
          sender: null,
          aiSwitches: switches,
        }),
      ],
    },
    configure: (server) =>
      registerAiSettingsRoutes(server.app, { pipeline: server.pipeline, clock, ai, limiter: server.limiter }),
  });
  const email = 'owner.ai@ops.example.invalid';
  ownerId = (await makeOperator(t.db, keys, { email, role: 'owner', at: clock.now() })).operatorId;
  owner = new OpsBrowser(api.server.app, { ip: `10.43.0.${++ip}` });
  await firstSignIn(
    owner,
    email,
    (e) => mailer.operatorCodeFor(e),
    () => clock.now(),
  );
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

interface Person {
  cookie: string;
  id: string;
}
interface World {
  tenantId: string;
  loc1: string;
  admin: Person;
  agent: Person;
  atOneLocation: Person;
  /** ai.assistant.manage for the whole business, the message bodies at one Location only */
  manageOnly: Person;
  client: Record<string, string>;
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `ai-set-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return { cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []), id: m.membershipId };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    id: m.membershipId,
  };
}

async function world(label: string): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`);
  const clientId = `ai-client-${seq}`;
  await makeServiceClient(t.db, tn.tenantId, clientId, [MANAGE, 'locations.view']);
  return {
    tenantId: tn.tenantId,
    loc1: tn.locationIds[0] as string,
    admin: await staff(tn.tenantId, [MANAGE, 'health_data.view', 'locations.view']),
    agent: await staff(tn.tenantId, ['conversations.view', 'locations.view']),
    atOneLocation: await staff(tn.tenantId, [MANAGE], tn.locationIds[0] as string),
    manageOnly: await (async () => {
      const m = await staff(tn.tenantId, [MANAGE, 'locations.view']);
      await grantPermissions(
        t.db,
        tn.tenantId,
        { kind: 'membership', id: m.id },
        ['health_data.view'],
        tn.locationIds[0] as string,
      );
      return m;
    })(),
    client: { authorization: `Bearer ${await api.token({ tenantId: tn.tenantId, clientId })}` },
  };
}

const call = async (
  p: Person | Record<string, string>,
  method: string,
  path: string,
  body?: unknown,
  key = true,
) => {
  const extra: Record<string, string> = {
    ...(method === 'GET' || !key ? {} : { 'idempotency-key': uuidv7() }),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const headers = 'cookie' in p ? withSession((p as Person).cookie, extra).headers : { ...p, ...extra };
  const r = await fetch(`${api.base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const root = async () => {
  rootClient ??= await t.raw('postgres');
  return rootClient;
};
const keyRows = async (tenantId: string) =>
  (await (await root()).query('select * from ai.provider_key where tenant_id = $1', [tenantId])).rows;
const everything = async (tenantId: string) => {
  const r = await root();
  const out: unknown[] = [];
  for (const table of [
    'ai.provider_key',
    'ai.job_config',
    'ai.settings',
    'ai.reply_log',
    'platform.audit_log',
  ])
    out.push((await r.query(`select * from ${table} where tenant_id = $1`, [tenantId])).rows);
  return JSON.stringify(out);
};

let A: World;
let B: World;
beforeAll(async () => {
  A = await world('AI set A');
  B = await world('AI set B');
  // the operator's switches on for this file's cases (the console case below turns one off and on again)
  for (const name of ['platform', 'openai', 'anthropic'] as const)
    await t.db.withPlatform((tx) =>
      setAiPlatformSwitch(tx, { name, on: true, operatorId: ownerId, at: clock.now() }),
    );
  switches.invalidate();
}, 60_000);

describe('keys', () => {
  it('a key is checked once, kept in the secret store only and shown by its last 4 characters; replacing keeps the reference; removing takes the secret away', async () => {
    const before = keysSeen.length;
    const saved = await call(
      A.admin,
      'PUT',
      '/v1/ai/keys/openai',
      { key: KEY_GOOD, accept_disclosure: true },
      false,
    );
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({
      provider: 'openai',
      last4: 'wxyz',
      status: 'ok',
      check_code: null,
      models: 2,
    });
    expect(keysSeen.slice(before)).toEqual([KEY_GOOD]); // checked once, with the key entered
    expect(saved.text).not.toContain(KEY_GOOD);
    const [row] = await keyRows(A.tenantId);
    expect(row).toMatchObject({
      provider: 'openai',
      key_last4: 'wxyz',
      status: 'ok',
      disclosure_accepted_by: A.admin.id,
    });
    expect(row.secret_ref).toMatch(/^sec_ai_provider_key_[0-9a-f]{32}$/);
    expect(await secrets.reveal(row.secret_ref, A.tenantId)).toBe(KEY_GOOD);
    // the read never carries the key or its reference
    const view = await call(A.admin, 'GET', '/v1/ai/settings');
    expect(view.status).toBe(200);
    expect(view.json.providers.find((p: Json) => p.provider === 'openai')).toMatchObject({
      allowed: true,
      key: { last4: 'wxyz', status: 'ok' },
    });
    expect(view.text).not.toContain(KEY_GOOD);
    expect(view.text).not.toContain(row.secret_ref);

    // replaced: the same reference, the new value, the new last 4
    const again = await call(
      A.admin,
      'PUT',
      '/v1/ai/keys/openai',
      { key: KEY_NEW, accept_disclosure: true },
      false,
    );
    expect(again.json).toMatchObject({ last4: 'abcd', status: 'ok' });
    const [replaced] = await keyRows(A.tenantId);
    expect(replaced.secret_ref).toBe(row.secret_ref);
    expect(await secrets.reveal(row.secret_ref, A.tenantId)).toBe(KEY_NEW);

    // a key the provider refuses is saved with the warning (warn, do not block)
    const refused = await call(
      A.admin,
      'PUT',
      '/v1/ai/keys/anthropic',
      { key: KEY_REFUSED, accept_disclosure: true },
      false,
    );
    expect(refused.json).toMatchObject({
      provider: 'anthropic',
      status: 'invalid',
      check_code: 'key_refused',
      models: null,
    });

    // removed: the row, then the secret
    expect((await call(A.admin, 'DELETE', '/v1/ai/keys/openai')).status).toBe(204);
    await expect(secrets.reveal(row.secret_ref, A.tenantId)).rejects.toThrow();
    expect((await keyRows(A.tenantId)).map((r) => r.provider)).toEqual(['anthropic']);
    expect((await call(A.admin, 'DELETE', '/v1/ai/keys/openai')).status).toBe(404);
    expect(
      (await call(A.admin, 'PUT', '/v1/ai/keys/mistral', { key: KEY_GOOD, accept_disclosure: true }, false))
        .status,
    ).toBe(404);

    // no key in any table, audit row or log line
    const stored = await everything(A.tenantId);
    for (const k of [KEY_GOOD, KEY_NEW, KEY_REFUSED]) {
      expect(stored).not.toContain(k);
      expect(logLines.join('\n')).not.toContain(k);
    }
    const actions = (
      await (
        await root()
      ).query(
        `select action from platform.audit_log where tenant_id = $1 and action like 'ai.key%' order by at, id`,
        [A.tenantId],
      )
    ).rows.map((r) => r.action);
    expect(actions).toEqual(['ai.key_saved', 'ai.key_replaced', 'ai.key_saved', 'ai.key_removed']);
  });

  it('without the disclosure accepted it is 400; without ai.assistant.manage for the whole business, or as a service client, 403 and nothing is stored or checked', async () => {
    const before = keysSeen.length;
    expect((await call(A.admin, 'PUT', '/v1/ai/keys/gemini', { key: KEY_GOOD }, false)).status).toBe(400);
    for (const who of [A.agent, A.atOneLocation, A.client]) {
      const r = await call(
        who,
        'PUT',
        '/v1/ai/keys/gemini',
        { key: KEY_GOOD, accept_disclosure: true },
        false,
      );
      expect(r.status).toBe(403);
      expect((await call(who, 'GET', '/v1/ai/settings')).status).toBe(403);
      expect((await call(who, 'GET', '/v1/ai/keys/anthropic/models')).status).toBe(403);
      expect((await call(who, 'PUT', '/v1/ai/settings', { ai_enabled: true })).status).toBe(403);
      expect(
        (
          await call(who, 'PUT', '/v1/ai/jobs/summary', {
            provider: 'openai',
            model: 'test-model-1',
            enabled: true,
          })
        ).status,
      ).toBe(403);
    }
    expect(keysSeen.length).toBe(before);
    expect((await keyRows(A.tenantId)).map((r) => r.provider)).not.toContain('gemini');
  });

  it('PADR-110 point 11 note: what lets messages reach a vendor also needs the message bodies for the whole business; reading and turning off do not', async () => {
    const W = await world('AI set bodies');
    const m = W.manageOnly;
    const before = keysSeen.length;
    const refusedWith = async (r: Promise<{ status: number; json: Json }>) => {
      const x = await r;
      return [x.status, x.json?.errors?.[0]?.code];
    };
    const no = [403, 'message_bodies_required'];
    expect(
      await refusedWith(
        call(m, 'PUT', '/v1/ai/keys/openai', { key: KEY_GOOD, accept_disclosure: true }, false),
      ),
    ).toEqual(no);
    expect(await refusedWith(call(m, 'PUT', '/v1/ai/settings', { auto_reply_enabled: true }))).toEqual(no);
    expect(
      await refusedWith(
        call(m, 'PUT', '/v1/ai/jobs/summary', { provider: 'openai', model: 'test-model-1', enabled: true }),
      ),
    ).toEqual(no);
    expect(keysSeen.length).toBe(before);
    expect(await keyRows(W.tenantId)).toEqual([]);
    // reading, other settings and turning things off stay with ai.assistant.manage
    expect((await call(m, 'GET', '/v1/ai/settings')).status).toBe(200);
    expect(
      (await call(m, 'PUT', '/v1/ai/settings', { auto_reply_enabled: false, ai_enabled: true })).status,
    ).toBe(200);
    const off = await call(m, 'PUT', '/v1/ai/jobs/summary', {
      provider: 'openai',
      model: 'test-model-1',
      enabled: false,
    });
    expect(off.status).toBe(200);
    // the same person with the bodies for the whole business may
    await grantPermissions(t.db, W.tenantId, { kind: 'membership', id: m.id }, ['health_data.view']);
    expect((await call(m, 'PUT', '/v1/ai/settings', { auto_reply_enabled: true })).status).toBe(200);
  });

  it('a key shorter than 20 characters is refused (its last 4 would show too much of it)', async () => {
    const r = await call(
      A.admin,
      'PUT',
      '/v1/ai/keys/gemini',
      { key: ['short', 'key', '1234'].join('-'), accept_disclosure: true },
      false,
    );
    expect(r.status).toBe(400);
  });
});

describe('jobs and the model list', () => {
  it('the model list is read with the saved key; a model it does not name is saved with the warning; an unknown job is 404', async () => {
    await call(A.admin, 'PUT', '/v1/ai/keys/openai', { key: KEY_GOOD, accept_disclosure: true }, false);
    const models = await call(A.admin, 'GET', '/v1/ai/keys/openai/models');
    expect(models.json).toEqual({
      provider: 'openai',
      models: [
        { id: 'test-model-1', name: 'Test model one' },
        { id: 'test-model-2', name: null },
      ],
    });
    // no key saved for it: the gateway's code
    const none = await call(A.admin, 'GET', '/v1/ai/keys/gemini/models');
    expect(none.status).toBe(400);
    expect(none.json.errors).toEqual([{ field: 'ai', code: 'provider_off' }]);

    const listed = await call(A.admin, 'PUT', '/v1/ai/jobs/summary', {
      provider: 'openai',
      model: 'test-model-1',
      enabled: true,
    });
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({
      job: 'summary',
      provider: 'openai',
      model: 'test-model-1',
      enabled: true,
      model_listed: true,
      warnings: [],
    });
    const other = await call(A.admin, 'PUT', '/v1/ai/jobs/assist', {
      provider: 'openai',
      model: 'not-in-the-list',
      enabled: true,
    });
    expect(other.json).toMatchObject({ model_listed: false, warnings: ['model_not_listed'] });
    const noKey = await call(A.admin, 'PUT', '/v1/ai/jobs/reply_draft', {
      provider: 'gemini',
      model: 'gemini-x',
      enabled: false,
    });
    expect(noKey.json.warnings).toEqual(['no_key', 'provider_off']);
    expect(
      (await call(A.admin, 'PUT', '/v1/ai/jobs/translate', { provider: 'openai', model: 'm', enabled: true }))
        .status,
    ).toBe(404);
    const view = await call(A.admin, 'GET', '/v1/ai/settings');
    expect(view.json.jobs.map((j: Json) => [j.job, j.model, j.enabled])).toEqual([
      ['summary', 'test-model-1', true],
      ['reply_draft', 'gemini-x', false],
      ['assist', 'not-in-the-list', true],
      ['auto_reply', null, false],
    ]);
  });
});

describe('settings', () => {
  it('the defaults, a change, a value outside its limits (400, nothing written) and the warnings', async () => {
    const W = await world('AI set C');
    const first = await call(W.admin, 'GET', '/v1/ai/settings');
    expect(first.json.settings).toMatchObject({
      ai_enabled: false,
      disclosure: true,
      auto_reply_enabled: false,
      auto_reply_when: 'unassigned',
      reply_cap_per_hour: 10,
      version: 0,
    });
    const saved = await call(W.admin, 'PUT', '/v1/ai/settings', {
      ai_enabled: true,
      auto_reply_enabled: true,
      disclosure: false,
      hours_mode: 'within',
      hours_days: [5, 1, 1],
      link_hosts: ['Example.com.'],
      knowledge: 'We are open from 9 to 6.',
    });
    expect(saved.status).toBe(200);
    expect(saved.json.settings).toMatchObject({
      ai_enabled: true,
      auto_reply_enabled: true,
      hours_days: [1, 5],
      link_hosts: ['example.com'],
      version: 1,
    });
    expect(saved.json.warnings).toEqual(['disclosure_off']);
    for (const [body, field] of [
      [{ reply_cap_per_hour: 11 }, 'reply_cap_per_hour'],
      [{ link_hosts: ['not a host'] }, 'link_hosts'],
      [{ hours_start: 600, hours_end: 600 }, 'hours_end'],
      [{ nonsense: true }, 'nonsense'],
    ] as const) {
      const r = await call(W.admin, 'PUT', '/v1/ai/settings', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.errors[0].field, JSON.stringify(body)).toBe(field);
    }
    expect((await call(W.admin, 'GET', '/v1/ai/settings')).json.settings.version).toBe(1);
  });

  it("isolation: another business's AI set-up", async () => {
    await call(A.admin, 'PUT', '/v1/ai/settings', { ai_enabled: true, instructions: 'Synthetic rules of A' });
    const a = await call(A.admin, 'GET', '/v1/ai/settings');
    const b = await call(B.admin, 'GET', '/v1/ai/settings');
    expect(a.json.settings.instructions).toBe('Synthetic rules of A');
    expect(b.json.settings).toMatchObject({ ai_enabled: false, instructions: '', version: 0 });
    expect(b.json.providers.every((p: Json) => p.key === null)).toBe(true);
    expect(b.json.jobs.every((j: Json) => j.model === null)).toBe(true);
    // B reads no model list with A's key, and cannot remove it
    const models = await call(B.admin, 'GET', '/v1/ai/keys/openai/models');
    expect(models.json.errors).toEqual([{ field: 'ai', code: 'no_key' }]);
    expect((await call(B.admin, 'DELETE', '/v1/ai/keys/openai')).status).toBe(404);
    expect((await keyRows(A.tenantId)).map((r) => r.provider)).toContain('openai');
    expect(await everything(B.tenantId)).not.toContain('Synthetic rules of A');
  });
});

describe('the operator console: the platform AI switch and the switch per provider', () => {
  it('an owner turns a provider off and on with a reason; it applies to this process at once; support may not; an unknown name is 404', async () => {
    const view = await owner.call('GET', '/platform/ai');
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ platformEnabled: true });
    const off = await owner.call('PUT', '/platform/ai/switches/openai', { on: false, reason: 'other' });
    expect(off.status).toBe(200);
    expect(off.body.providers.find((p: Json) => p.provider === 'openai')).toMatchObject({ enabled: false });
    // at once: the gateway of this process refuses the provider now
    const refused = await call(A.admin, 'GET', '/v1/ai/keys/openai/models');
    expect(refused.json.errors).toEqual([{ field: 'ai', code: 'provider_off' }]);
    expect(
      (await owner.call('PUT', '/platform/ai/switches/openai', { on: true, reason: 'other' })).status,
    ).toBe(200);
    expect((await call(A.admin, 'GET', '/v1/ai/keys/openai/models')).status).toBe(200);
    expect(
      (await owner.call('PUT', '/platform/ai/switches/mistral', { on: true, reason: 'other' })).status,
    ).toBe(404);

    const email = 'support.ai@ops.example.invalid';
    await makeOperator(t.db, keys, { email, role: 'support', at: clock.now() });
    const support = new OpsBrowser(api.server.app, { ip: `10.43.0.${++ip}` });
    await firstSignIn(
      support,
      email,
      (e) => mailer.operatorCodeFor(e),
      () => clock.now(),
    );
    const r = await support.call('PUT', '/platform/ai/switches/platform', { on: false, reason: 'other' });
    expect(r.body.code).toBe('role_forbidden');
    expect((await owner.call('GET', '/platform/ai')).body.platformEnabled).toBe(true);
    expect(
      (await support.call('PUT', '/platform/ai/auto-reply-limit', { value: 5, reason: 'other' })).body.code,
    ).toBe('role_forbidden');
  });

  it("the automatic replies' calls per business and minute: 30 until an owner sets it, then the new value at once", async () => {
    expect((await owner.call('GET', '/platform/ai')).body.autoReplyPerMinute).toMatchObject({
      value: 30,
      defaultValue: 30,
      changedAt: null,
    });
    const set = await owner.call('PUT', '/platform/ai/auto-reply-limit', { value: 7, reason: 'other' });
    expect(set.status).toBe(200);
    expect(set.body.autoReplyPerMinute).toMatchObject({ value: 7 });
    expect((await switches.state()).autoReplyPerMinute).toBe(7);
    expect(
      (await owner.call('PUT', '/platform/ai/auto-reply-limit', { value: 0, reason: 'other' })).status,
    ).toBe(422);
  });
});
