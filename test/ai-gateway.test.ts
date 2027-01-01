// M15-IX-11 (PADR-110, PADR-054 B and F): the one AI gateway. What must hold:
//   - each adapter sends the vendor's documented request (address, headers, body) and reads its answer, against a stubbed
//     fetch: NO test here reaches a vendor;
//   - a key goes in a header, never in a URL; Anthropic is never sent a temperature (API version 2026-10-21 refuses it);
//   - timeouts, the bounded retry on 429/5xx and the typed errors;
//   - the gateway refuses, without calling any vendor, when the platform switch, the provider switch, the business's kill
//     switch or the job switch is off, when no job is configured, when no key is stored, and when a settings read fails;
//   - no key, prompt or output appears in a log line or in the metering record;
//   - the platform switches, on real PostgreSQL: no row is off, a change is live without a restart, a failed read is off.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callVendor } from '../src/platform/ai/http.ts';
import {
  AiGatewayError,
  type AiInteraction,
  aiPlatformSwitchResolver,
  createAiGateway,
  defaultAdapters,
  InMemoryAiConfigStore,
  memoryAiPlatformSwitches,
  modelWarning,
  setAiPlatformSwitch,
} from '../src/platform/ai/index.ts';
import { createAnthropicAdapter } from '../src/platform/ai/providers/anthropic.ts';
import { createGeminiAdapter } from '../src/platform/ai/providers/gemini.ts';
import {
  createOpenAiAdapter,
  createOpenRouterAdapter,
} from '../src/platform/ai/providers/openai-compatible.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';

// ---------------------------------------------------------------------------------------------------------------------------
// A stubbed fetch: records every request and answers from a queue

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function stubFetch(answers: Array<Response | (() => Response) | 'network' | 'hang'>) {
  const seen: Seen[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(h.entries()),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = answers.shift();
    if (next === undefined) throw new Error('no answer queued');
    if (next === 'network') throw new TypeError('fetch failed');
    if (next === 'hang')
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    return typeof next === 'function' ? next() : next;
  }) as typeof fetch;
  return { fetch: fn, seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const noSleep = { waits: [] as number[] };
const sleep = async (ms: number) => {
  noSleep.waits.push(ms);
};

// a synthetic key, built in parts so secret scanners do not read it as a real one
const KEY = ['synthetic', 'Key', 'Aardvark', '0123456789'].join('-');
const REQ = {
  model: 'test-model-1',
  system: 'System-text-Quince',
  messages: [
    { role: 'user' as const, text: 'Customer-text-Mango' },
    { role: 'assistant' as const, text: 'Earlier-reply-Fig' },
    { role: 'user' as const, text: 'Customer-text-Papaya' },
  ],
  maxTokens: 300,
  temperature: 0.2,
};

// ---------------------------------------------------------------------------------------------------------------------------
describe('the adapters: request shape and parsing, against a stubbed fetch', () => {
  it('Anthropic: POST /v1/messages, Bearer key and version 2026-10-21, system at the top, never a temperature', async () => {
    const f = stubFetch([
      json(200, {
        content: [
          { type: 'text', text: 'Hello ' },
          { type: 'tool_use', id: 'x', name: 'n', input: {} },
          { type: 'text', text: 'there' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 21, output_tokens: 7 },
      }),
    ]);
    const out = await createAnthropicAdapter({ fetch: f.fetch, sleep }).complete(KEY, REQ);
    expect(out).toEqual({ text: 'Hello there', usage: { in: 21, out: 7 }, stopReason: 'end' });
    const s = f.seen[0] as Seen;
    expect(s.url).toBe('https://api.anthropic.com/v1/messages');
    expect(s.method).toBe('POST');
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.headers['anthropic-version']).toBe('2026-10-21');
    expect(s.headers['content-type']).toBe('application/json');
    expect(s.body).toEqual({
      model: 'test-model-1',
      max_tokens: 300,
      system: 'System-text-Quince',
      messages: [
        { role: 'user', content: 'Customer-text-Mango' },
        { role: 'assistant', content: 'Earlier-reply-Fig' },
        { role: 'user', content: 'Customer-text-Papaya' },
      ],
    });
    expect(s.url).not.toContain(KEY);
  });

  it('Anthropic: refusal and max_tokens map to our stop reasons; the model list follows has_more and after_id', async () => {
    const f = stubFetch([
      json(200, { content: [], stop_reason: 'refusal', usage: { input_tokens: 3, output_tokens: 0 } }),
      json(200, {
        data: [{ id: 'claude-a', display_name: 'A', type: 'model' }],
        has_more: true,
        last_id: 'claude-a',
      }),
      json(200, { data: [{ id: 'claude-b', type: 'model' }], has_more: false, last_id: 'claude-b' }),
    ]);
    const a = createAnthropicAdapter({ fetch: f.fetch, sleep });
    expect((await a.complete(KEY, REQ)).stopReason).toBe('refused');
    expect(await a.listModels(KEY)).toEqual([
      { id: 'claude-a', name: 'A' },
      { id: 'claude-b', name: undefined },
    ]);
    expect(f.seen[1]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(f.seen[2]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a');
    expect(f.seen[1]?.method).toBe('GET');
  });

  it('OpenAI: POST /v1/chat/completions, developer role, max_completion_tokens, temperature when given', async () => {
    const f = stubFetch([
      json(200, {
        choices: [{ message: { role: 'assistant', content: 'Sure.' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 40, completion_tokens: 300 },
      }),
      json(200, { object: 'list', data: [{ id: 'gpt-x', object: 'model' }], has_more: false }),
    ]);
    const a = createOpenAiAdapter({ fetch: f.fetch, sleep });
    expect(await a.complete(KEY, REQ)).toEqual({
      text: 'Sure.',
      usage: { in: 40, out: 300 },
      stopReason: 'max_tokens',
    });
    const s = f.seen[0] as Seen;
    expect(s.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.body).toEqual({
      model: 'test-model-1',
      messages: [
        { role: 'developer', content: 'System-text-Quince' },
        { role: 'user', content: 'Customer-text-Mango' },
        { role: 'assistant', content: 'Earlier-reply-Fig' },
        { role: 'user', content: 'Customer-text-Papaya' },
      ],
      max_completion_tokens: 300,
      temperature: 0.2,
    });
    expect(await a.listModels(KEY)).toEqual([{ id: 'gpt-x', name: undefined }]);
    expect(f.seen[1]?.url).toBe('https://api.openai.com/v1/models');
  });

  it('OpenRouter: system role and max_tokens; a provider error on the choice is a vendor error', async () => {
    const f = stubFetch([
      json(200, {
        choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      }),
      json(200, { choices: [{ finish_reason: 'error', error: { code: 502, message: 'upstream said no' } }] }),
    ]);
    const a = createOpenRouterAdapter({ fetch: f.fetch, sleep });
    expect(await a.complete(KEY, { ...REQ, temperature: undefined })).toEqual({
      text: 'Hi',
      usage: { in: 5, out: 1 },
      stopReason: 'end',
    });
    const s = f.seen[0] as Seen;
    expect(s.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(s.body).toEqual({
      model: 'test-model-1',
      messages: [
        { role: 'system', content: 'System-text-Quince' },
        { role: 'user', content: 'Customer-text-Mango' },
        { role: 'assistant', content: 'Earlier-reply-Fig' },
        { role: 'user', content: 'Customer-text-Papaya' },
      ],
      max_tokens: 300,
    });
    await expect(a.complete(KEY, REQ)).rejects.toMatchObject({ code: 'vendor_error' });
  });

  it('OpenRouter: the model list reads the key first, so a refused key is seen (its model list needs no key)', async () => {
    const ok = stubFetch([
      json(200, { data: { label: 'x' } }),
      json(200, { data: [{ id: 'anthropic/claude-x', name: 'X' }] }),
    ]);
    expect(await createOpenRouterAdapter({ fetch: ok.fetch, sleep }).listModels(KEY)).toEqual([
      { id: 'anthropic/claude-x', name: 'X' },
    ]);
    expect(ok.seen.map((s) => s.url)).toEqual([
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/models?limit=1000&offset=0',
    ]);
    const bad = stubFetch([json(401, { error: { code: 401, message: 'No auth credentials found' } })]);
    await expect(createOpenRouterAdapter({ fetch: bad.fetch, sleep }).listModels(KEY)).rejects.toMatchObject({
      code: 'key_refused',
      status: 401,
    });
    expect(bad.seen).toHaveLength(1);
  });

  it('Gemini: POST models/{model}:generateContent, the key in x-goog-api-key and never in the URL', async () => {
    const f = stubFetch([
      json(200, {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'Answer' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
      }),
      json(200, { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 12 } }),
    ]);
    const a = createGeminiAdapter({ fetch: f.fetch, sleep });
    expect(await a.complete(KEY, { ...REQ, model: 'models/gemini-test' })).toEqual({
      text: 'Answer',
      usage: { in: 12, out: 4 },
      stopReason: 'end',
    });
    const s = f.seen[0] as Seen;
    expect(s.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect(s.url).not.toContain('key=');
    expect(s.headers['x-goog-api-key']).toBe(KEY);
    expect(s.headers.authorization).toBeUndefined();
    expect(s.body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'Customer-text-Mango' }] },
        { role: 'model', parts: [{ text: 'Earlier-reply-Fig' }] },
        { role: 'user', parts: [{ text: 'Customer-text-Papaya' }] },
      ],
      systemInstruction: { parts: [{ text: 'System-text-Quince' }] },
      generationConfig: { maxOutputTokens: 300, temperature: 0.2 },
    });
    expect((await a.complete(KEY, REQ)).stopReason).toBe('refused');
    // a model id that would change the path is refused before any call
    await expect(a.complete(KEY, { ...REQ, model: 'gemini/../../x' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(f.seen).toHaveLength(2);
  });

  it('Gemini: the model list keeps generateContent models only, without the models/ prefix, and follows nextPageToken', async () => {
    const f = stubFetch([
      json(200, {
        models: [
          {
            name: 'models/gemini-a',
            displayName: 'A',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
          { name: 'models/embed-b', supportedGenerationMethods: ['embedContent'] },
        ],
        nextPageToken: 'p2',
      }),
      json(200, { models: [{ name: 'models/gemini-c', supportedGenerationMethods: ['generateContent'] }] }),
    ]);
    expect(await createGeminiAdapter({ fetch: f.fetch, sleep }).listModels(KEY)).toEqual([
      { id: 'gemini-a', name: 'A' },
      { id: 'gemini-c', name: undefined },
    ]);
    expect(f.seen.map((s) => s.url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=p2',
    ]);
  });

  it('Gemini: a bad key (400 API_KEY_INVALID) is key_refused', async () => {
    const f = stubFetch([
      json(400, {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          details: [{ reason: 'API_KEY_INVALID' }],
          message: 'x',
        },
      }),
    ]);
    await expect(createGeminiAdapter({ fetch: f.fetch, sleep }).listModels(KEY)).rejects.toMatchObject({
      code: 'key_refused',
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('timeouts, the bounded retry and typed errors', () => {
  const call = { method: 'GET' as const, url: 'https://api.example.invalid/x', headers: {}, maxBytes: 1000 };

  it('a 503 then a 200: tried again after a short wait', async () => {
    noSleep.waits = [];
    const f = stubFetch([json(503, {}), json(200, { ok: 1 })]);
    expect(await callVendor(call, { fetch: f.fetch, sleep })).toEqual({ ok: 1 });
    expect(f.seen).toHaveLength(2);
    expect(noSleep.waits).toEqual([400]);
  });

  it('the retries are bounded: 3 tries, then vendor_error with the status', async () => {
    const f = stubFetch([json(500, {}), json(502, {}), json(529, {}), json(200, {})]);
    await expect(callVendor(call, { fetch: f.fetch, sleep })).rejects.toMatchObject({
      code: 'vendor_error',
      status: 529,
    });
    expect(f.seen).toHaveLength(3);
  });

  it('a 429 is retried (and honours Retry-After), but a used-up quota is not', async () => {
    noSleep.waits = [];
    const f = stubFetch([json(429, {}, { 'retry-after': '2' }), json(200, { ok: 1 })]);
    expect(await callVendor(call, { fetch: f.fetch, sleep })).toEqual({ ok: 1 });
    expect(noSleep.waits).toEqual([2000]);
    const q = stubFetch([json(429, { error: { code: 'insufficient_quota', message: 'x' } })]);
    await expect(callVendor(call, { fetch: q.fetch, sleep })).rejects.toMatchObject({
      code: 'quota_exhausted',
    });
    expect(q.seen).toHaveLength(1);
  });

  it('a Retry-After longer than 8 seconds ends the retries: rate_limited', async () => {
    const f = stubFetch([json(429, {}, { 'retry-after': '60' })]);
    await expect(callVendor(call, { fetch: f.fetch, sleep })).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
    });
    expect(f.seen).toHaveLength(1);
  });

  it('401 and 403 are key_refused, 404 model_not_found, other 4xx bad_request, none retried', async () => {
    for (const [status, code] of [
      [401, 'key_refused'],
      [403, 'key_refused'],
      [402, 'quota_exhausted'],
      [404, 'model_not_found'],
      [400, 'bad_request'],
    ] as const) {
      const f = stubFetch([json(status, { error: { type: 'x' } })]);
      await expect(callVendor(call, { fetch: f.fetch, sleep })).rejects.toMatchObject({ code, status });
      expect(f.seen).toHaveLength(1);
    }
  });

  it('a timeout is never retried; a failed connection is, within the bound', async () => {
    const f = stubFetch(['hang', json(200, {})]);
    await expect(callVendor(call, { fetch: f.fetch, sleep, timeoutMs: 20 })).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(f.seen).toHaveLength(1);
    const n = stubFetch(['network', 'network', 'network']);
    await expect(callVendor(call, { fetch: n.fetch, sleep })).rejects.toMatchObject({ code: 'network' });
    expect(n.seen).toHaveLength(3);
  });

  it('an answer over the size cap, or not JSON, is invalid_answer; a non-https address is refused before any call', async () => {
    const big = stubFetch([new Response('x'.repeat(2000), { status: 200 })]);
    await expect(callVendor(call, { fetch: big.fetch, sleep })).rejects.toMatchObject({
      code: 'invalid_answer',
    });
    const bad = stubFetch([new Response('<html>', { status: 200 })]);
    await expect(callVendor(call, { fetch: bad.fetch, sleep })).rejects.toMatchObject({
      code: 'invalid_answer',
    });
    const plain = stubFetch([]);
    await expect(
      callVendor({ ...call, url: 'http://api.example.invalid/x' }, { fetch: plain.fetch }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(plain.seen).toHaveLength(0);
  });

  it('an error never carries the URL, the body or the key', async () => {
    const f = stubFetch([json(400, { error: { message: `bad ${KEY} Customer-text-Mango` } })]);
    const e = (await callVendor(
      { ...call, headers: { authorization: `Bearer ${KEY}` } },
      { fetch: f.fetch },
    ).catch((x: unknown) => x)) as AiGatewayError;
    expect(e).toBeInstanceOf(AiGatewayError);
    expect(`${e.message} ${e.stack}`).not.toContain(KEY);
    expect(e.message).not.toContain('Mango');
    expect(e.message).not.toContain('example.invalid');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The gateway

const clock = new TestClock('2027-01-01T10:00:00Z');
const T1 = uuidv7();
const T2 = uuidv7();

function world() {
  const lines: string[] = [];
  const logger = createLogger({
    clock,
    destination: {
      write: (l: string) => {
        lines.push(l);
        return true;
      },
    } as never,
  });
  const secrets = new InMemorySecretStore();
  const config = new InMemoryAiConfigStore(secrets);
  const switches = memoryAiPlatformSwitches({
    platformOn: true,
    providers: { anthropic: true, openai: true },
  });
  const interactions: AiInteraction[] = [];
  const answers: Array<Response | 'network' | 'hang'> = [];
  const f = stubFetch(answers);
  const gateway = createAiGateway({
    switches,
    config,
    clock,
    logger,
    adapters: defaultAdapters({ fetch: f.fetch, sleep }),
    onInteraction: (r) => {
      interactions.push(r);
    },
  });
  return { lines, secrets, config, switches, interactions, answers, seen: f.seen, gateway };
}

async function ready(w: ReturnType<typeof world>, tenant = T1) {
  await w.config.putKey(tenant, 'anthropic', KEY);
  w.config.setSwitches(tenant, { aiEnabled: true });
  w.config.setJobConfig(tenant, 'reply_draft', {
    provider: 'anthropic',
    model: 'claude-test',
    enabled: true,
  });
  w.config.setJobConfig(tenant, 'auto_reply', { provider: 'anthropic', model: 'claude-test', enabled: true });
}

const anthropicOk = (text = 'Output-text-Kiwi') =>
  json(200, {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 50, output_tokens: 9 },
  });

const INPUT = {
  system: 'System-text-Quince',
  messages: [{ role: 'user' as const, text: 'Customer-text-Mango' }],
};

describe('the gateway: ai.run', () => {
  it('runs the job with the business chosen provider, model and key; answers text, usage and stop reason', async () => {
    const w = world();
    await ready(w);
    w.answers.push(anthropicOk());
    const out = await w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT });
    expect(out).toEqual({
      text: 'Output-text-Kiwi',
      usage: { in: 50, out: 9 },
      stopReason: 'end',
      provider: 'anthropic',
      model: 'claude-test',
    });
    expect(w.seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect((w.seen[0]?.body as { model: string } | undefined)?.model).toBe('claude-test');
    expect(w.interactions).toEqual([
      expect.objectContaining({
        tenantId: T1,
        job: 'reply_draft',
        provider: 'anthropic',
        outcome: 'ok',
        tokensIn: 50,
        tokensOut: 9,
      }),
    ]);
  });

  it('caps the output tokens per job (auto_reply at most 600)', async () => {
    const w = world();
    await ready(w);
    w.answers.push(anthropicOk());
    await w.gateway.run({ tenant: T1, job: 'auto_reply', input: { ...INPUT, maxTokens: 5000 } });
    expect((w.seen[0]?.body as { max_tokens: number } | undefined)?.max_tokens).toBe(600);
  });

  it('the platform-wide kill switch off: refused, no vendor called', async () => {
    const w = world();
    await ready(w);
    w.switches.set('platform', false);
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'platform_off',
    });
    expect(w.seen).toHaveLength(0);
  });

  it('a provider switched off by the operator: refused for every business on it, no vendor called', async () => {
    const w = world();
    await ready(w, T1);
    await ready(w, T2);
    w.switches.set('anthropic', false);
    for (const t of [T1, T2])
      await expect(w.gateway.run({ tenant: t, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
        code: 'provider_off',
      });
    expect(w.seen).toHaveLength(0);
    // another provider stays usable
    await w.config.putKey(T2, 'openai', KEY);
    w.config.setJobConfig(T2, 'reply_draft', { provider: 'openai', model: 'gpt-test', enabled: true });
    w.answers.push(
      json(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }),
    );
    expect((await w.gateway.run({ tenant: T2, job: 'reply_draft', input: INPUT })).provider).toBe('openai');
  });

  it("the business's own kill switch off: refused, and another business is not affected", async () => {
    const w = world();
    await ready(w, T1);
    await ready(w, T2);
    w.config.setSwitches(T1, { aiEnabled: false });
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'business_off',
    });
    expect(w.seen).toHaveLength(0);
    w.answers.push(anthropicOk());
    await expect(w.gateway.run({ tenant: T2, job: 'reply_draft', input: INPUT })).resolves.toBeTruthy();
  });

  it('a business that never chose anything has AI off (fail closed)', async () => {
    const w = world();
    await expect(w.gateway.run({ tenant: T1, job: 'summary', input: INPUT })).rejects.toMatchObject({
      code: 'business_off',
    });
  });

  it('the job not switched on, no job configured, no key: each refused, no vendor called', async () => {
    const w = world();
    await ready(w);
    w.config.setJobConfig(T1, 'assist', { provider: 'anthropic', model: 'claude-test', enabled: false });
    await expect(w.gateway.run({ tenant: T1, job: 'assist', input: INPUT })).rejects.toMatchObject({
      code: 'job_off',
    });
    await expect(w.gateway.run({ tenant: T1, job: 'summary', input: INPUT })).rejects.toMatchObject({
      code: 'no_job_config',
    });
    await w.config.removeKey(T1, 'anthropic');
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'no_key',
    });
    expect(w.seen).toHaveLength(0);
  });

  it('a settings read or a switch read that fails is refused, never read as allowed', async () => {
    const w = world();
    await ready(w);
    w.switches.failReads(true);
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'platform_off',
    });
    w.switches.failReads(false);
    const broken = createAiGateway({
      switches: w.switches,
      clock,
      config: {
        forTenant: () => ({
          getSwitches: async () => {
            throw new Error('db down');
          },
          getJobConfig: async () => null,
          getKey: async () => null,
        }),
      },
      adapters: defaultAdapters({ fetch: stubFetch([]).fetch, sleep }),
    });
    await expect(broken.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'config_unavailable',
    });
  });

  it('a secret store that fails is config_unavailable, not "no key"', async () => {
    const w = world();
    await ready(w);
    const failing = new InMemorySecretStore();
    const store = new InMemoryAiConfigStore(failing);
    await store.putKey(T1, 'anthropic', KEY);
    store.setSwitches(T1, { aiEnabled: true });
    store.setJobConfig(T1, 'reply_draft', { provider: 'anthropic', model: 'claude-test', enabled: true });
    failing.reveal = async () => {
      throw new Error('store timeout');
    };
    const g = createAiGateway({
      switches: w.switches,
      config: store,
      clock,
      adapters: defaultAdapters({ fetch: stubFetch([]).fetch }),
    });
    await expect(g.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'config_unavailable',
    });
  });

  it('a vendor error, an empty answer or a vendor safety stop is an error (no AI answer)', async () => {
    const w = world();
    await ready(w);
    w.answers.push(json(500, {}), json(500, {}), json(500, {}));
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'vendor_error',
    });
    w.answers.push(anthropicOk('   '));
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'blocked',
    });
    w.answers.push(json(200, { content: [{ type: 'text', text: 'x' }], stop_reason: 'refusal', usage: {} }));
    await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT })).rejects.toMatchObject({
      code: 'blocked',
    });
    expect(w.interactions.map((i) => i.outcome)).toEqual(['vendor_error', 'blocked', 'blocked']);
  });

  it('input over the caps, or not ending with the customer turn, is refused before anything is read', async () => {
    const w = world();
    await ready(w);
    for (const input of [
      { system: 'x', messages: [] },
      { system: 'x', messages: [{ role: 'assistant' as const, text: 'y' }] },
      { system: 'x'.repeat(40_001), messages: INPUT.messages },
      { ...INPUT, temperature: 3 },
    ])
      await expect(w.gateway.run({ tenant: T1, job: 'reply_draft', input })).rejects.toMatchObject({
        code: 'invalid_input',
      });
    await expect(
      w.gateway.run({ tenant: 'not-a-uuid', job: 'reply_draft', input: INPUT }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(w.seen).toHaveLength(0);
  });

  it('canRun reads the same switches without calling the vendor (a queued auto-reply asks it before sending)', async () => {
    const w = world();
    await ready(w);
    expect(await w.gateway.canRun({ tenant: T1, job: 'auto_reply' })).toEqual({ ok: true });
    w.switches.set('platform', false);
    expect(await w.gateway.canRun({ tenant: T1, job: 'auto_reply' })).toEqual({
      ok: false,
      code: 'platform_off',
    });
    expect(w.seen).toHaveLength(0);
  });
});

describe('the gateway: keys and model lists', () => {
  it('a key is stored through the secret store and only its last 4 characters are kept to show', async () => {
    const w = world();
    expect(await w.config.putKey(T1, 'openai', KEY)).toEqual({ last4: '6789' });
    expect(w.secrets.size).toBe(1);
    expect(w.config.last4(T1, 'openai')).toBe('6789');
    // a second business cannot read the first one's key through its own view
    expect(await w.config.forTenant(T2).getKey('openai')).toBeNull();
  });

  it('checkKey reads the vendor list with the key being entered; a refused key answers a code', async () => {
    const w = world();
    w.answers.push(json(200, { data: [{ id: 'claude-test', type: 'model' }], has_more: false }));
    expect(await w.gateway.checkKey({ tenant: T1, provider: 'anthropic', key: KEY })).toEqual({
      ok: true,
      models: [{ id: 'claude-test', name: undefined }],
    });
    w.answers.push(json(401, { error: { type: 'authentication_error' } }));
    expect(await w.gateway.checkKey({ tenant: T1, provider: 'anthropic', key: KEY })).toEqual({
      ok: false,
      code: 'key_refused',
    });
    // a provider the operator has off is not even tried
    expect(await w.gateway.checkKey({ tenant: T1, provider: 'gemini', key: KEY })).toEqual({
      ok: false,
      code: 'provider_off',
    });
  });

  it('listModels uses the stored key; a model not on the list gets a warning, never a refusal', async () => {
    const w = world();
    await ready(w);
    w.answers.push(json(200, { data: [{ id: 'claude-a', type: 'model' }], has_more: false }));
    const models = await w.gateway.listModels({ tenant: T1, provider: 'anthropic' });
    expect(modelWarning(models, 'claude-a')).toBeNull();
    expect(modelWarning(models, 'claude-new')).toBe('model_not_listed');
    expect(modelWarning([], 'claude-new')).toBeNull();
  });
});

describe('no key, prompt or output in the logs or the metering record (PADR-054 F)', () => {
  it('log lines carry the provider, model, job, status class and token counts only', async () => {
    const w = world();
    await ready(w);
    w.answers.push(anthropicOk('Output-text-Kiwi'));
    await w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT });
    w.answers.push(json(400, { error: { message: `echo ${KEY} Customer-text-Mango` } }));
    await w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT }).catch(() => undefined);
    w.answers.push(json(401, { error: { message: KEY } }));
    await w.gateway.checkKey({ tenant: T1, provider: 'anthropic', key: KEY });
    w.switches.set('platform', false);
    await w.gateway.run({ tenant: T1, job: 'reply_draft', input: INPUT }).catch(() => undefined);

    expect(w.lines.length).toBeGreaterThanOrEqual(4);
    const needles = [KEY, KEY.slice(-12), 'Quince', 'Mango', 'Kiwi', 'Aardvark'];
    for (const line of w.lines) for (const n of needles) expect(line, 'a log line').not.toContain(n);
    for (const rec of w.interactions) for (const n of needles) expect(JSON.stringify(rec)).not.toContain(n);

    const done = JSON.parse(w.lines[0] as string);
    expect(done).toMatchObject({
      event: 'ai.call_done',
      tenant_id: T1,
      ai_provider: 'anthropic',
      ai_model: 'claude-test',
      ai_job: 'reply_draft',
      status_class: '2xx',
      tokens_in: 50,
      tokens_out: 9,
    });
    // every field is on the logger's allow-list (none dropped)
    for (const line of w.lines) expect(JSON.parse(line).dropped_fields).toBeUndefined();
    const failed = JSON.parse(w.lines[1] as string);
    expect(failed).toMatchObject({ event: 'ai.call_failed', status_class: '4xx', error_code: 'bad_request' });
    const refused = JSON.parse(w.lines[w.lines.length - 1] as string);
    expect(refused).toMatchObject({ event: 'ai.call_refused', error_code: 'platform_off' });
  });

  it('a model name that is not a plain code is logged as "other"', async () => {
    const w = world();
    await ready(w);
    w.config.setJobConfig(T1, 'summary', { provider: 'anthropic', model: 'x'.repeat(80), enabled: true });
    w.answers.push(anthropicOk());
    await w.gateway.run({ tenant: T1, job: 'summary', input: INPUT });
    expect(JSON.parse(w.lines[0] as string).ai_model).toBe('other');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
describe('the platform switches on PostgreSQL: live, fail closed', () => {
  let t: TestDb;
  let operatorId: string;
  beforeAll(async () => {
    t = await createTestDb();
    operatorId = (
      await makeOperator(t.db, testKeys(), {
        email: 'owner.ai@ops.example.invalid',
        role: 'owner',
        at: clock.now(),
      })
    ).operatorId;
  }, 120_000);
  afterAll(async () => {
    await t?.dispose();
  });

  it('no row is off; a change reaches a running resolver after its cache window (at most 30 s), at once after invalidate', async () => {
    const live = new TestClock('2027-01-01T10:00:00Z');
    const r = aiPlatformSwitchResolver({ db: t.db, clock: live, cacheMs: 120_000 });
    expect(await r.state()).toEqual({
      autoReplyPerMinute: 30,
      platformOn: false,
      providers: { anthropic: false, openai: false, gemini: false, openrouter: false },
    });
    await t.db.withPlatform((tx) =>
      setAiPlatformSwitch(tx, { name: 'platform', on: true, operatorId, at: live.now() }),
    );
    await t.db.withPlatform((tx) =>
      setAiPlatformSwitch(tx, { name: 'gemini', on: true, operatorId, at: live.now() }),
    );
    // still the cached values (the cache is clamped to 30 s however long the caller asked)
    expect((await r.state()).platformOn).toBe(false);
    live.advance(30_001);
    expect(await r.state()).toEqual({
      autoReplyPerMinute: 30,
      platformOn: true,
      providers: { anthropic: false, openai: false, gemini: true, openrouter: false },
    });
    // the kill switch
    const before = await t.db.withPlatform((tx) =>
      setAiPlatformSwitch(tx, { name: 'platform', on: false, operatorId, at: live.now() }),
    );
    expect(before).toEqual({ before: true, after: false });
    r.invalidate();
    expect((await r.state()).platformOn).toBe(false);
  });

  it('a read that fails is all off, and reports a code only', async () => {
    const codes: string[] = [];
    const r = aiPlatformSwitchResolver({
      db: {
        withPlatform: async () => {
          throw Object.assign(new Error('boom'), { code: '57P01' });
        },
      } as never,
      clock,
      onReadError: (c) => codes.push(c),
    });
    expect((await r.state()).platformOn).toBe(false);
    expect(codes).toEqual(['57P01']);
  });
});
