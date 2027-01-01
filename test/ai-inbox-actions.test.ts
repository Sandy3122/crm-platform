// M15-IX group C (PADR-110 points 7 and 10, PADR-054 A): the inbox's AI actions (summary, reply draft, assist) over HTTP on real
// PostgreSQL, with a fake provider (never a live vendor). What is tested (AGENTS.md "What we test"): each works and answers
// text only; nothing is sent to the customer and no text is stored (the AI log has ids, codes and counts; the audit row names the
// chat and a count); the chat's texts reach the provider as data between markers; a staff member's own session with the chat
// and its bodies is needed (403 / 404 otherwise, another business's chat 404, nothing sent to the provider); without the AI set
// up, or when the provider fails, a clear 400 with the gateway's code; the rate limit. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, registerContactPermissions } from '../src/modules/contact/index.ts';
import {
  createConversation,
  recordMessageStub,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import {
  AiGatewayError,
  type CompleteRequest,
  createAiService,
  memoryAiPlatformSwitches,
  type ProviderAdapter,
  saveAiJob,
  saveAiKey,
  saveAiSettings,
} from '../src/platform/ai/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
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
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

const clock = new TestClock('2027-01-02T09:00:00Z');
const registry = new WorkRegistry();
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];
const KEY = ['synthetic', 'openai', 'Guava', '88889999mnop'].join('-');
// the customer's words and the AI's answer: neither may be stored, logged or audited
const CUSTOMER_TEXT = 'Synthetic question about Saturday opening Tamarind';
const STAFF_TEXT = 'Synthetic staff answer Rambutan';
const ANSWER = 'Synthetic AI answer Durian';

const seen: { key: string; req: CompleteRequest }[] = [];
let failWith: AiGatewayError | undefined;
const fakeVendor: ProviderAdapter = {
  provider: 'openai',
  async listModels() {
    return [{ id: 'test-model-1' }];
  },
  async complete(key, req) {
    seen.push({ key, req });
    if (failWith) throw failWith;
    return { text: `  ${ANSWER}  `, usage: { in: 120, out: 12 }, stopReason: 'end' };
  },
};

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
const secrets = new InMemorySecretStore();
const switches = memoryAiPlatformSwitches({ platformOn: true, providers: { openai: true } });
const logLines: string[] = [];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  const ai = createAiService({ db: t.db, clock, secrets, switches, adapters: { openai: fakeVendor } });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        ai,
        limiter: server.limiter,
      }),
  });
}, 60_000);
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
  loc2: string;
  chat: string;
  otherLocationChat: string;
  agent: Person;
  noBodies: Person; // conversations.view without the body permission
  loc2Only: Person;
  client: Record<string, string>;
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `ai-inbox-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return { cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []), id: m.membershipId };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    id: m.membershipId,
  };
}

const ctxOf = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});

async function chatAt(tenantId: string, locationId: string): Promise<string> {
  return t.db.withTenant(tenantId, async (tx) => {
    const c = ctxOf(tx);
    const contact = await createContact(c, { name: 'Synthetic Customer', locationId });
    const conv = await createConversation(c, { channel: 'whatsapp', contactId: contact.id });
    await recordMessageStub(c, conv.id, {
      direction: 'inbound',
      body: CUSTOMER_TEXT,
      sentAt: new Date(clock.now().getTime() - 60_000),
    });
    await recordMessageStub(c, conv.id, { direction: 'outbound', body: STAFF_TEXT });
    return conv.id;
  });
}

async function world(label: string, setUp = true): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`);
  const loc1 = tn.locationIds[0] as string;
  const loc2 = await t.db.withTenant(tn.tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: `${label} second`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  const agent = await staff(tn.tenantId, FULL);
  if (setUp) {
    const a = { membershipId: agent.id, at: clock.now(), correlationId: uuidv7() };
    await t.db.withTenant(tn.tenantId, (tx) => saveAiSettings(tx, { aiEnabled: true }, a));
    for (const job of ['summary', 'reply_draft', 'assist'] as const)
      await t.db.withTenant(tn.tenantId, (tx) =>
        saveAiJob(
          tx,
          job,
          { provider: 'openai', model: 'test-model-1', enabled: true, modelListed: true },
          a,
        ),
      );
    await saveAiKey((fn) => t.db.withTenant(tn.tenantId, fn), secrets, {
      tenantId: tn.tenantId,
      provider: 'openai',
      value: KEY,
      ...a,
      check: { status: 'ok', code: null },
    });
  }
  const clientId = `ai-inbox-client-${seq}`;
  await makeServiceClient(t.db, tn.tenantId, clientId, FULL);
  return {
    tenantId: tn.tenantId,
    loc1,
    loc2,
    chat: await chatAt(tn.tenantId, loc1),
    otherLocationChat: await chatAt(tn.tenantId, loc2),
    agent,
    noBodies: await staff(tn.tenantId, ['conversations.view', 'conversations.manage', 'locations.view']),
    loc2Only: await staff(tn.tenantId, FULL, loc2),
    client: { authorization: `Bearer ${await api.token({ tenantId: tn.tenantId, clientId })}` },
  };
}

const call = async (p: Person | Record<string, string>, path: string, body?: unknown) => {
  const extra: Record<string, string> = body !== undefined ? { 'content-type': 'application/json' } : {};
  const headers = 'cookie' in p ? withSession((p as Person).cookie, extra).headers : { ...p, ...extra };
  const r = await fetch(`${api.base}${path}`, {
    method: 'POST',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const sql = async (q: string, params: unknown[]) => {
  const root = await t.raw('postgres');
  try {
    return (await root.query(q, params)).rows;
  } finally {
    await root.end();
  }
};

let A: World;
let B: World;
beforeAll(async () => {
  A = await world('AI inbox A');
  B = await world('AI inbox B');
}, 60_000);

describe('the three actions', () => {
  it('a summary: the text comes back, the chat went to the provider as data, nothing was sent or stored but the AI log', async () => {
    const before = seen.length;
    const r = await call(A.agent, `/v1/conversations/${A.chat}/ai/summary`, { language: 'en' });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toEqual({ text: ANSWER, provider: 'openai', model: 'test-model-1' });
    expect(seen.length).toBe(before + 1);
    const asked = seen.at(-1) as { key: string; req: CompleteRequest };
    expect(asked.key).toBe(KEY);
    const user = asked.req.messages[0]?.text ?? '';
    expect(user).toContain(CUSTOMER_TEXT);
    expect(user).toMatch(/<<<MESSAGE_[0-9a-f]{24} from=customer>>>\nSynthetic question/);
    expect(user).toMatch(/from=business>>>\nSynthetic staff answer/);
    // no message was added to the chat
    const messages = await sql('select direction from conversation.message_stub where conversation_id = $1', [
      A.chat,
    ]);
    expect(messages).toHaveLength(2);
    // one AI log row, ids and counts only
    const log = await sql('select * from ai.reply_log where tenant_id = $1', [A.tenantId]);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      job: 'summary',
      conversation_id: A.chat,
      requested_by: A.agent.id,
      provider: 'openai',
      model: 'test-model-1',
      outcome: 'ok',
      tokens_in: 120,
      tokens_out: 12,
    });
    const audit = await sql(
      `select data from platform.audit_log where tenant_id = $1 and action = 'conversation.ai_assisted'`,
      [A.tenantId],
    );
    expect(audit.map((a) => a.data)).toEqual([{ job: 'summary', count: 2 }]);
    // no text in the database rows of the AI, the audit trail, the idempotency store or the logs
    const stored = JSON.stringify([
      log,
      await sql('select * from platform.audit_log where tenant_id = $1', [A.tenantId]),
      await sql('select * from platform.idempotency_record where tenant_id = $1', [A.tenantId]),
    ]);
    for (const text of [CUSTOMER_TEXT, ANSWER, KEY]) {
      expect(stored).not.toContain(text);
      expect(logLines.join('\n')).not.toContain(text);
    }
  });

  it('a reply draft uses the business instructions; an assist sends only the text given, and translate needs a language', async () => {
    await t.db.withTenant(A.tenantId, (tx) =>
      saveAiSettings(
        tx,
        { instructions: 'Synthetic rule: be brief' },
        { membershipId: A.agent.id, at: clock.now(), correlationId: uuidv7() },
      ),
    );
    const draft = await call(A.agent, `/v1/conversations/${A.chat}/ai/reply-draft`, {});
    expect(draft.status, draft.text).toBe(200);
    expect(draft.json.text).toBe(ANSWER);
    expect(seen.at(-1)?.req.system).toContain('Synthetic rule: be brief');

    const assist = await call(A.agent, `/v1/conversations/${A.chat}/ai/assist`, {
      instruction: 'shorten',
      text: 'Synthetic long staff text Lychee',
    });
    expect(assist.status, assist.text).toBe(200);
    const sent = seen.at(-1)?.req.messages[0]?.text ?? '';
    expect(sent).toContain('Synthetic long staff text Lychee');
    expect(sent).not.toContain(CUSTOMER_TEXT);
    const noLang = await call(A.agent, `/v1/conversations/${A.chat}/ai/assist`, {
      instruction: 'translate',
      text: 'x',
    });
    expect(noLang.status).toBe(400);
    expect(noLang.json.errors).toEqual([{ field: 'language', code: 'required' }]);
    const translated = await call(A.agent, `/v1/conversations/${A.chat}/ai/assist`, {
      instruction: 'translate',
      text: 'Synthetic greeting',
      language: 'ar',
    });
    expect(translated.status).toBe(200);
    expect(seen.at(-1)?.req.system).toContain('Arabic (ar)');
  });
});

describe('who may ask', () => {
  it('without the body permission 403; another Location or another business 404; a service client 403; the provider is never asked', async () => {
    const before = seen.length;
    expect((await call(A.noBodies, `/v1/conversations/${A.chat}/ai/summary`, {})).status).toBe(403);
    expect((await call(A.loc2Only, `/v1/conversations/${A.chat}/ai/summary`, {})).status).toBe(404);
    const foreign = await call(A.agent, `/v1/conversations/${B.chat}/ai/summary`, {});
    const unknown = await call(A.agent, `/v1/conversations/${uuidv7()}/ai/summary`, {});
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text);
    for (const path of ['summary', 'reply-draft'])
      expect((await call(A.client, `/v1/conversations/${A.chat}/ai/${path}`, {})).status).toBe(403);
    expect(
      (await call(A.client, `/v1/conversations/${A.chat}/ai/assist`, { instruction: 'fix', text: 'x' }))
        .status,
    ).toBe(403);
    expect(seen.length).toBe(before);
    // B's own chat works for B, with B's own key, and writes to B's log only
    expect((await call(B.agent, `/v1/conversations/${B.chat}/ai/summary`, {})).status).toBe(200);
    expect(
      (await sql('select tenant_id from ai.reply_log where conversation_id = $1', [B.chat])).map(
        (r) => r.tenant_id,
      ),
    ).toEqual([B.tenantId]);
  });
});

describe('without the AI set up, or when the provider fails', () => {
  it('answers 400 with field "ai" and the gateway code, and the failed call is logged by its code', async () => {
    const C = await world('AI inbox C', false);
    const path = `/v1/conversations/${C.chat}/ai/summary`;
    const code = async () => (await call(C.agent, path, {})).json.errors?.[0];
    expect(await code()).toEqual({ field: 'ai', code: 'business_off' });
    const a = { membershipId: C.agent.id, at: clock.now(), correlationId: uuidv7() };
    await t.db.withTenant(C.tenantId, (tx) => saveAiSettings(tx, { aiEnabled: true }, a));
    expect(await code()).toEqual({ field: 'ai', code: 'no_job_config' });
    await t.db.withTenant(C.tenantId, (tx) =>
      saveAiJob(
        tx,
        'summary',
        { provider: 'openai', model: 'test-model-1', enabled: false, modelListed: true },
        a,
      ),
    );
    expect(await code()).toEqual({ field: 'ai', code: 'job_off' });
    await t.db.withTenant(C.tenantId, (tx) =>
      saveAiJob(
        tx,
        'summary',
        { provider: 'openai', model: 'test-model-1', enabled: true, modelListed: true },
        a,
      ),
    );
    expect(await code()).toEqual({ field: 'ai', code: 'no_key' });
    await saveAiKey((fn) => t.db.withTenant(C.tenantId, fn), secrets, {
      tenantId: C.tenantId,
      provider: 'openai',
      value: KEY,
      ...a,
      check: { status: 'ok', code: null },
    });
    switches.set('platform', false);
    try {
      expect(await code()).toEqual({ field: 'ai', code: 'platform_off' });
    } finally {
      switches.set('platform', true);
    }
    failWith = new AiGatewayError('quota_exhausted');
    try {
      expect(await code()).toEqual({ field: 'ai', code: 'quota_exhausted' });
    } finally {
      failWith = undefined;
    }
    expect((await call(C.agent, path, {})).status).toBe(200);
    const outcomes = (
      await sql('select outcome from ai.reply_log where tenant_id = $1 order by at, id', [C.tenantId])
    ).map((r) => r.outcome);
    expect(outcomes).toContain('quota_exhausted');
    expect(outcomes.at(-1)).toBe('ok');
  });

  it('is rate limited per person: the 21st call within a minute is 429', async () => {
    const D = await world('AI inbox D');
    const path = `/v1/conversations/${D.chat}/ai/assist`;
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++)
      statuses.push((await call(D.agent, path, { instruction: 'fix', text: 'x' })).status);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
