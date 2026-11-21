// M4-04: the Gallabox adapter over a local fake that speaks Gallabox's literal wire names. The same contract suite as the
// simulator runs here ("one contract suite, two implementations"), plus what only a real HTTP client can get wrong:
// the headers, the keys never in a URL, no raw body anywhere, no hidden retry, timeouts, redirects, and the health check
// scoped to our own channel and account.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  createGallaboxChannel,
  type GallaboxOptions,
  gallaboxChannelFromSecret,
  isMessagingError,
  type MessagingChannel,
  type RateLimitSnapshot,
} from '../src/platform/messaging/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  FAKE_ACCOUNT,
  FAKE_CHANNEL,
  FAKE_KEY,
  FAKE_SECRET,
  GallaboxFake,
  PLANTED,
} from './support/gallabox-fake.ts';
import { messagingContract } from './support/messaging-contract.ts';

const clock = new TestClock('2026-11-21T08:00:00Z');
let fake: GallaboxFake;

beforeEach(async () => {
  fake = new GallaboxFake();
  await fake.start();
});
afterEach(async () => fake.stop());

function client(extra: Partial<GallaboxOptions> = {}): MessagingChannel {
  return createGallaboxChannel({
    accountId: FAKE_ACCOUNT,
    channelId: FAKE_CHANNEL,
    credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
    clock,
    baseUrl: fake.baseUrl,
    timeoutMs: 2000,
    ...extra,
  });
}
const PHONE = { kind: 'phone', digits: '971500000001' } as const;
const text = (body = 'Synthetic hello') =>
  ({ attemptId: uuidv7(), to: PHONE, content: { kind: 'text', body } }) as const;
const errorOf = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('the contract, over the Gallabox client and the fake', () => {
  for (const c of messagingContract) {
    it(c.name, async () => {
      await c.run(fake.harness(client()));
    });
  }
});

describe('what goes on the wire', () => {
  it('sends the two key headers and nothing secret in any URL, for every call', async () => {
    const ch = client();
    await ch.send(text());
    await ch.listTemplates();
    await ch.registerWebhook({
      callbackUrl: 'https://crm.example.invalid/w/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      events: ['message_status'],
    });
    await ch.listWebhooks([]);
    await ch.mirrorConsent(PHONE, { message: true, marketing: false });
    await ch.health();
    expect(fake.requests.length).toBeGreaterThan(5);
    for (const r of fake.requests) {
      expect(r.headers.apikey).toBe(FAKE_KEY);
      expect(r.headers.apisecret).toBe(FAKE_SECRET);
      expect(r.url).not.toMatch(/apikey|apisecret|api_key|secret/i); // the query-string variant is never used
      expect(r.url).not.toContain(FAKE_KEY);
      expect(r.url).not.toContain('971500000001'); // no number in a URL
    }
  });

  it('sends a text in notification mode with the phone digits, and a template by name with no language field', async () => {
    const ch = client();
    await ch.send({ ...text('Hi'), displayName: 'Synthetic Person' });
    fake.addTemplate('visit_reminder', 'en', 'UTILITY', 'approved');
    await ch.send({
      attemptId: uuidv7(),
      to: PHONE,
      content: {
        kind: 'template',
        templateName: 'visit_reminder',
        language: 'en',
        bodyValues: { Name: 'Synthetic' },
      },
    });
    const posts = fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp');
    expect(posts[0]?.body).toEqual({
      channelId: FAKE_CHANNEL,
      channelType: 'whatsapp',
      recipient: { name: 'Synthetic Person', phone: '971500000001' },
      context: { type: 'notification' },
      whatsapp: { type: 'text', text: { body: 'Hi' } },
    });
    const tpl = posts[1]?.body as { whatsapp: { template: Record<string, unknown> } };
    expect(tpl.whatsapp.template).toEqual({
      templateName: 'visit_reminder',
      bodyValues: { Name: 'Synthetic' },
    });
    expect(JSON.stringify(posts[1]?.body)).not.toContain('"language"');
  });

  it('does not put a name into the consent upsert, so a real name is never overwritten by a number', async () => {
    await client().mirrorConsent(PHONE, { message: true, marketing: true });
    const up = fake.requests.find((r) => r.url === '/devapi/contacts/upsert');
    expect(up?.body).toEqual({ phone: ['+971500000001'], messageOptIn: true, marketingOptIn: true });
  });

  it('maps our events to Gallabox event names, and a rotated webhook keeps its enabled flag', async () => {
    const ch = client();
    const a = await ch.registerWebhook({
      callbackUrl: 'https://crm.example.invalid/w/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      events: ['message_received', 'message_status', 'template_status'],
    });
    expect([...(fake.webhooks.get(a.providerWebhookId)?.events ?? [])].sort()).toEqual(
      [
        'Message.Received',
        'Message.WA.Status.Failed',
        'Message.WA.Status.Received',
        'Template.Status',
      ].sort(),
    );
    const listed = await ch.listWebhooks([]);
    expect([...(listed[0]?.events ?? [])].sort()).toEqual([
      'message_received',
      'message_status',
      'template_status',
    ]);
  });
});

describe('errors are classified by status code and never quote anything', () => {
  const cases: Array<[string, number, string, 'no' | 'unknown']> = [
    ['401', 401, 'auth_failed', 'no'],
    ['403', 403, 'auth_failed', 'no'],
    ['429', 429, 'rate_limited', 'no'],
    ['400', 400, 'invalid_request', 'no'],
    ['422', 422, 'invalid_request', 'no'],
    ['404 on a send (the channel)', 404, 'invalid_request', 'no'],
    ['500 on a send', 500, 'outcome_unknown', 'unknown'],
    ['503 on a send', 503, 'outcome_unknown', 'unknown'],
  ];
  for (const [name, status, code, sent] of cases) {
    it(`${name} on a send is ${code}`, async () => {
      fake.failNextWith = status;
      const e = await errorOf(client().send(text()));
      expect(isMessagingError(e)).toBe(true);
      expect((e as { code: string; sent: string }).code).toBe(code);
      expect((e as { sent: string }).sent).toBe(sent);
      expect((e as Error).message).toBe(`messaging: ${code}`);
    });
  }

  it('a read answers 404 as not_found and 5xx as unavailable, never as an unknown outcome', async () => {
    expect(((await errorOf(client().readStatus('nope'))) as { code: string }).code).toBe('not_found');
    fake.failAllWith = 500;
    expect((await errorOf(client().readStatus('x'))) as { code: string; sent: string }).toMatchObject({
      code: 'unavailable',
      sent: 'no',
    });
  });

  it('an unreadable 200 on a send is an unknown outcome; on a read it is unavailable', async () => {
    fake.failAllWith = 'html';
    expect(((await errorOf(client().send(text()))) as { code: string }).code).toBe('outcome_unknown');
    expect(((await errorOf(client().listTemplates())) as { code: string }).code).toBe('unavailable');
  });

  it('a redirect is refused and never followed, so the key headers cannot be sent elsewhere', async () => {
    fake.failAllWith = 'redirect';
    const e = await errorOf(client().listTemplates());
    expect((e as { code: string }).code).toBe('unavailable');
    expect(fake.requests).toHaveLength(1);
  });

  it('a timeout after sending is an unknown outcome and the send is made exactly once', async () => {
    fake.hangNext = true;
    const e = await errorOf(client({ timeoutMs: 150 }).send(text()));
    expect(e as { code: string; sent: string }).toMatchObject({ code: 'outcome_unknown', sent: 'unknown' });
    const sends = fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp');
    expect(sends).toHaveLength(1); // never a second POST
    expect(fake.messages.size).toBe(1);
  });

  it('a stored key pair that cannot be read is a refused call and nothing is sent', async () => {
    const ch = client({
      credentials: async () => {
        throw new Error('secret store down: PLANTED-KEY-LEAK');
      },
    });
    const e = await errorOf(ch.send(text()));
    expect((e as { code: string }).code).toBe('auth_failed');
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e as object))).not.toContain('PLANTED-KEY-LEAK');
    expect(fake.requests).toHaveLength(0);
  });
});

describe('rate limit', () => {
  it('hands the headers of every answer to the observer, not only a 429, and dates a 429 from the reset header', async () => {
    const seen: RateLimitSnapshot[] = [];
    const ch = client({ onRateLimit: (s) => seen.push(s) });
    fake.rateLimit = { limit: 60, remaining: 41, reset: 1_790_000_000 };
    await ch.listTemplates();
    await ch.listWebhooks([]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ limit: 60, remaining: 41, resetAt: new Date(1_790_000_000 * 1000) });
    fake.failNextWith = 429;
    const e = (await errorOf(ch.send(text()))) as { code: string; retryAt?: Date };
    expect(e.code).toBe('rate_limited');
    expect(e.retryAt?.getTime()).toBe(1_790_000_000 * 1000);
    expect(seen).toHaveLength(3); // the 429 reached the observer too
  });
});

describe('nothing secret leaves the client (planted-secret and log-capture tests)', () => {
  const secrets = [
    PLANTED.accessToken,
    PLANTED.adminPassword,
    PLANTED.adminUsername,
    PLANTED.apiEndpoint,
    FAKE_KEY,
    FAKE_SECRET,
    'planted-webhook.example.invalid',
    'PLANTED-PATH-TOKEN-zz-5555',
  ];
  const PATH_URL = 'https://crm.example.invalid/webhooks/gallabox/PLANTED-PATH-TOKEN-zz-5555';

  it('the template list and the webhook list reach no return value, error, or output', async () => {
    const out: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(JSON.stringify(a))),
    );
    const w = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never);
    const ew = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never);
    try {
      const ch = client();
      await ch.registerWebhook({ callbackUrl: PATH_URL, events: ['message_status'] });
      const results = [
        await ch.listTemplates(),
        await ch.getTemplate('hello_world', 'en'),
        await ch.health(),
        await ch.listWebhooks([PATH_URL]),
      ];
      fake.failAllWith = 401;
      const errors = [await errorOf(ch.listTemplates()), await errorOf(ch.send(text())), await ch.health()];
      const dump = JSON.stringify([
        results,
        errors.map((e) =>
          e instanceof Error ? [e.message, Object.getOwnPropertyNames(e), String(e.stack)] : e,
        ),
      ]);
      for (const s of secrets) {
        expect(dump).not.toContain(s);
        expect(out.join('\n')).not.toContain(s);
      }
      expect(out).toEqual([]); // the client prints nothing at all
    } finally {
      for (const s of spies) s.mockRestore();
      w.mockRestore();
      ew.mockRestore();
    }
  });

  it('the answers do carry the secrets, so the test above proves something', async () => {
    const raw = await fetch(`${fake.baseUrl}/devapi/accounts/${FAKE_ACCOUNT}/whatsappTemplates`, {
      headers: { apiKey: FAKE_KEY, apiSecret: FAKE_SECRET },
    }).then((r) => r.text());
    expect(raw).toContain(PLANTED.accessToken);
    expect(raw).toContain(PLANTED.adminPassword);
  });

  it('reads only the four health fields of the channel record', async () => {
    const h = await client().health();
    expect(h).toEqual({
      ok: true,
      qualityRating: 'high',
      tier: 'TIER_1K',
      accountStatus: 'APPROVED',
      broadcastLimit: 1000,
    });
  });
});

describe('the health check is scoped to our channel and account', () => {
  it('is not ok for keys that work but belong to another account, or a channel the account does not own', async () => {
    fake.accountId = 'acct-someone-else';
    expect((await client().health()).ok).toBe(false); // the account path does not match: not found
    fake.accountId = FAKE_ACCOUNT;
    fake.clearTemplates();
    fake.channelId = 'chan-another';
    fake.addTemplate('t', 'en', 'UTILITY', 'approved');
    fake.channelId = FAKE_CHANNEL;
    expect((await client().health()).ok).toBe(false); // only another channel's templates: ours is not found
  });

  it('lists only the templates of our channel', async () => {
    fake.channelId = 'chan-another';
    fake.addTemplate('other_channel_template', 'en', 'UTILITY', 'approved');
    fake.channelId = FAKE_CHANNEL;
    const names = (await client().listTemplates()).map((t) => t.name);
    expect(names).toContain('hello_world');
    expect(names).not.toContain('other_channel_template');
  });

  it('maps a category or status it does not know to UNKNOWN, never guessing', async () => {
    fake.addTemplate('odd', 'en', 'SOMETHING_NEW', 'in_review');
    const odd = (await client().listTemplates()).find((t) => t.name === 'odd');
    expect(odd).toMatchObject({ category: 'UNKNOWN', status: 'UNKNOWN' });
  });
});

describe('a client for a stored connection', () => {
  it('reads the key pair from the secret store on each call and works; a damaged secret is a refused call', async () => {
    const store = new InMemorySecretStore();
    const ref = await store.put(
      'gallabox_keys',
      JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
    );
    const ok = gallaboxChannelFromSecret(
      store,
      ref,
      { accountId: FAKE_ACCOUNT, channelId: FAKE_CHANNEL },
      { clock, baseUrl: fake.baseUrl },
    );
    expect((await ok.health()).ok).toBe(true);
    const badRef = await store.put('gallabox_keys', 'not json');
    const bad = gallaboxChannelFromSecret(
      store,
      badRef,
      { accountId: FAKE_ACCOUNT, channelId: FAKE_CHANNEL },
      { clock, baseUrl: fake.baseUrl },
    );
    expect(((await errorOf(bad.send(text()))) as { code: string }).code).toBe('auth_failed');
    expect(((await bad.health()) as { ok: boolean }).ok).toBe(false);
  });
});

describe('mutation checks on the client', () => {
  it('a client that retries a send after an error is caught by the contract', async () => {
    const broken: string[] = [];
    for (const c of messagingContract) {
      const f = new GallaboxFake();
      await f.start();
      const retrying = (url: string | URL | Request, init?: RequestInit): Promise<Response> =>
        fetch(url, init).catch(() => fetch(url, init)); // the hidden retry
      try {
        await c.run(
          f.harness(
            createGallaboxChannel({
              accountId: FAKE_ACCOUNT,
              channelId: FAKE_CHANNEL,
              credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
              clock,
              baseUrl: f.baseUrl,
              timeoutMs: 2000,
              fetch: retrying as typeof fetch,
            }),
          ),
        );
      } catch {
        broken.push(c.name);
      } finally {
        await f.stop();
      }
    }
    expect(broken.some((n) => n.includes('unknown outcome'))).toBe(true);
  });

  it('a client that puts a request value into its error is caught by the contract', async () => {
    const broken: string[] = [];
    for (const c of messagingContract) {
      const f = new GallaboxFake();
      await f.start();
      const real = createGallaboxChannel({
        accountId: FAKE_ACCOUNT,
        channelId: FAKE_CHANNEL,
        credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
        clock,
        baseUrl: f.baseUrl,
        timeoutMs: 2000,
      });
      const leaky: MessagingChannel = {
        ...real,
        send: async (r) => {
          try {
            return await real.send(r);
          } catch (e) {
            if (r.content.kind === 'text') Object.assign(e as object, { detail: r.content.body });
            throw e;
          }
        },
      };
      try {
        await c.run(f.harness(leaky));
      } catch {
        broken.push(c.name);
      } finally {
        await f.stop();
      }
    }
    expect(broken.length).toBeGreaterThan(0);
  });
});
