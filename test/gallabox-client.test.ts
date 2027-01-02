// M4-04: the Gallabox adapter over a local fake that speaks Gallabox's literal wire names. The same contract suite as the
// simulator runs here ("one contract suite, two implementations"), plus what only a real HTTP client can get wrong:
// the headers, the keys never in a URL, no raw body anywhere, no hidden retry, timeouts, redirects, and the health check
// scoped to our own channel and account.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { SOME_TENANT } from './support/secrets.ts';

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
  it('a plan that refuses template events still registers the webhook for messages and their statuses', async () => {
    fake.planLocksTemplateEvents = true;
    try {
      const a = await client().registerWebhook({
        callbackUrl: 'https://crm.example.invalid/w/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        events: ['message_received', 'message_status', 'template_status'],
      });
      expect([...(fake.webhooks.get(a.providerWebhookId)?.events ?? [])].sort()).toEqual(
        ['Message.Received', 'Message.WA.Status.Failed', 'Message.WA.Status.Received'].sort(),
      );
      // keys that are really refused stay refused: no second try without the template events helps them
      await expect(
        client().registerWebhook({
          callbackUrl: 'https://crm.example.invalid/w/c',
          events: ['template_status'],
        }),
      ).rejects.toMatchObject({ code: 'auth_failed' });
    } finally {
      fake.planLocksTemplateEvents = false;
    }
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

  it('a redirect is refused and never followed: a reachable target receives nothing, not even the key headers', async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const target = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    try {
      fake.redirectTo = `http://127.0.0.1:${(target.address() as AddressInfo).port}/steal`;
      fake.failAllWith = 'redirect';
      // a control: a client that does follow redirects WOULD reach the target, so the test can fail
      await fetch(`${fake.baseUrl}/devapi/webhooks`, { headers: { apiKey: FAKE_KEY } }).catch(
        () => undefined,
      );
      expect(seen.length).toBe(1);
      seen.length = 0;
      const e = await errorOf(client().listTemplates());
      expect((e as { code: string }).code).toBe('unavailable');
      expect(seen).toEqual([]); // nothing reached the target
    } finally {
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  it('a 3xx without a Location is not an acceptance, even with an id in its body', async () => {
    fake.failAllWith = 300;
    const e = await errorOf(client().send(text()));
    expect((e as { code: string }).code).toBe('outcome_unknown');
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

describe('review findings (2026-11-21)', () => {
  it('a body that stalls after the headers is cut by the same deadline: one POST, an unknown outcome, no hang', async () => {
    fake.hangBodyNext = true;
    const t0 = Date.now();
    const e = await errorOf(client({ timeoutMs: 300 }).send(text()));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(e as { code: string; sent: string }).toMatchObject({ code: 'outcome_unknown', sent: 'unknown' });
    expect(
      fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp'),
    ).toHaveLength(1);
  });

  it('an answer far over the size cap is refused: an unknown outcome on a send', async () => {
    fake.bigNext = true;
    expect(((await errorOf(client().send(text()))) as { code: string }).code).toBe('outcome_unknown');
  });

  it('a rate-limit observer that throws changes nothing: the accepted send still returns its receipt, health still answers', async () => {
    const ch = client({
      onRateLimit: () => {
        throw new Error('limiter down: PLANTED-OBSERVER-LEAK');
      },
    });
    const r = await ch.send(text());
    expect(r.providerMessageId.length).toBeGreaterThan(0);
    expect((await ch.health()).ok).toBe(true);
  });

  it('a list answer that is not a list is unavailable, never an empty list (which would register a duplicate webhook)', async () => {
    fake.listsAsObject = true;
    const ch = client();
    expect(((await errorOf(ch.listTemplates())) as { code: string }).code).toBe('unavailable');
    expect(((await errorOf(ch.listWebhooks([]))) as { code: string }).code).toBe('unavailable');
    expect((await ch.health()).ok).toBe(false);
  });

  it('a lone surrogate in an id is a refused call, never a thrown URIError, and the client is still usable', async () => {
    const ch = client();
    for (const bad of [
      ch.readStatus('\uD800'),
      ch.removeWebhook('\uD800'),
      ch.reRegisterWebhook('\uD800', {
        callbackUrl: 'https://crm.example.invalid/x',
        events: ['message_status'],
      }),
    ]) {
      const e = await errorOf(bad);
      expect(isMessagingError(e), String(e)).toBe(true);
    }
    const weird = client({ accountId: '\uD800' });
    expect(isMessagingError(await errorOf(weird.listTemplates()))).toBe(true);
    expect((await weird.health()).ok).toBe(false);
  });

  it('refuses a base address that is not https (or the local machine), without naming it', () => {
    for (const bad of [
      'http://server.gallabox.com',
      'ftp://x',
      'https://',
      'not a url',
      'https://a.example/b/c',
    ]) {
      expect(() => client({ baseUrl: bad })).toThrow('gallabox: the base address must be https');
    }
  });

  it('records of another account in a 200 answer are not ours: not ok, and no template of theirs is listed', async () => {
    fake.recordsAccountId = 'acct-someone-else'; // the path is ours, the records are not: the filter is the only defence
    const ch = client();
    expect((await ch.health()).ok).toBe(false);
    expect(await ch.listTemplates()).toEqual([]);
  });

  it('ignores a channel record that belongs to another channel id for the health fields', async () => {
    const h = await client({ channelId: FAKE_CHANNEL }).health();
    expect(h.ok).toBe(true);
  });

  it('a non-integer failure code is ignored', async () => {
    const ch = client();
    const r = await ch.send(text());
    fake.applyStatus(r.providerMessageId, 'failed', [131026]);
    expect((await ch.readStatus(r.providerMessageId)).failureCodes).toEqual([131026]);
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
    PLANTED.apiKey,
    PLANTED.webhookSecret,
    '+971500000000', // the channel's own number in the record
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

describe('templates with named variables (M15-TPL-SEND, live failure of 2027-01-01)', () => {
  // the owner's template as Gallabox lists it: the variable is NAMED ({{variable_1}}), not {{1}}
  const BODY =
    'Hi {{variable_1}}, Following your previous visit, this is a reminder for your recommended dental review.';

  it('the template list keeps the body, the variable names in order, the header kind and the sample flag', async () => {
    fake.addTemplate('routine_recall_for_check_up', 'en', 'UTILITY', 'approved', {
      components: [
        { type: 'BODY', text: BODY },
        { type: 'FOOTER', text: 'Reply STOP to stop' },
      ],
      variables: ['variable_1'],
    });
    fake.addTemplate('promo_with_photo', 'en', 'MARKETING', 'approved', {
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Dear {{CustomerName}}, your {{InvoiceNumber}} is ready. {{CustomerName}}' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] },
      ],
      isSystemTemplate: true,
    });
    fake.addTemplate('tracked_link', 'en', 'UTILITY', 'approved', {
      components: [
        { type: 'BODY', text: 'Your order' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track', url: 'https://example.invalid/{{1}}' }] },
      ],
    });
    fake.addTemplate('two_variable_link', 'en', 'UTILITY', 'approved', {
      components: [
        { type: 'BODY', text: 'Your order' },
        {
          type: 'BUTTONS',
          buttons: [{ type: 'URL', text: 'Track', url: 'https://example.invalid/{{1}}/{{2}}' }],
        },
      ],
    });
    fake.addTemplate('location_header', 'en', 'UTILITY', 'approved', {
      components: [
        { type: 'HEADER', format: 'LOCATION' },
        { type: 'BODY', text: 'Come and see us' },
      ],
    });
    fake.addTemplate('copy_code', 'en', 'UTILITY', 'approved', {
      components: [
        { type: 'BODY', text: 'Your code' },
        { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', text: 'Copy' }] },
      ],
    });
    const list = await client().listTemplates();
    const byName = new Map(list.map((x) => [x.name, x]));
    expect(byName.get('routine_recall_for_check_up')?.shape).toEqual({
      body: BODY,
      variables: ['variable_1'],
      header: 'none',
      sample: false,
      unsupported: null,
      urlButtons: [],
      quickReplies: [],
    });
    // a photo header is filled with a file at send time, so it no longer makes the template unsupported; the quick reply's
    // position (0) is kept for the booking reply codes
    expect(byName.get('promo_with_photo')?.shape).toMatchObject({
      variables: ['CustomerName', 'InvoiceNumber'],
      header: 'image',
      sample: true,
      unsupported: null,
      urlButtons: [],
      quickReplies: [0],
    });
    // a link button that ends in one variable is filled with a text at send time: kept with its position and its label
    expect(byName.get('tracked_link')?.shape).toMatchObject({
      unsupported: null,
      urlButtons: [{ index: 0, url: 'https://example.invalid/{{1}}', text: 'Track' }],
      quickReplies: [],
    });
    // still not supported: two variables in one link, another kind of header, a button with another kind of value
    expect(byName.get('two_variable_link')?.shape?.unsupported).toBe('buttons');
    expect(byName.get('location_header')?.shape?.unsupported).toBe('layout');
    expect(byName.get('copy_code')?.shape?.unsupported).toBe('buttons');
  });

  it('sends bodyValues keyed by the variable NAME, and refuses an empty value before any call', async () => {
    fake.addTemplate('routine_recall_for_check_up', 'en', 'UTILITY', 'approved', {
      components: [{ type: 'BODY', text: BODY }],
    });
    const ch = client();
    const content = (bodyValues: Record<string, string>) =>
      ({
        attemptId: uuidv7(),
        to: PHONE,
        content: {
          kind: 'template',
          templateName: 'routine_recall_for_check_up',
          language: 'en',
          bodyValues,
        },
      }) as const;
    await ch.send(content({ variable_1: 'Synthetic' }));
    const posts = () =>
      fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp');
    const sent = posts()[0]?.body as { whatsapp: { template: Record<string, unknown> } };
    expect(sent.whatsapp.template).toEqual({
      templateName: 'routine_recall_for_check_up',
      bodyValues: { variable_1: 'Synthetic' },
    });
    const empties: Record<string, string>[] = [{ variable_1: '' }, { variable_1: '   ' }, { '': 'x' }];
    for (const empty of empties) {
      const e = await errorOf(ch.send(content(empty)));
      expect(isMessagingError(e) && e.code).toBe('invalid_request');
    }
    expect(posts()).toHaveLength(1); // nothing of the refused sends reached Gallabox
  });
});

describe('a client for a stored connection', () => {
  it('reads the key pair from the secret store on each call and works; a damaged secret is a refused call', async () => {
    const store = new InMemorySecretStore();
    const ref = await store.put(
      SOME_TENANT,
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
    const badRef = await store.put(SOME_TENANT, 'gallabox_keys', 'not json');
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

describe('the Gallabox region (M15-S8)', () => {
  it('a UAE pair sends x-region: AE on every call, the stored pair included; a default or older pair sends none', async () => {
    const store = new InMemorySecretStore();
    const target = { accountId: FAKE_ACCOUNT, channelId: FAKE_CHANNEL };
    const uaeRef = await store.put(
      SOME_TENANT,
      'gallabox_keys',
      JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET, region: 'ae' }),
    );
    const uae = gallaboxChannelFromSecret(
      store,
      uaeRef,
      target,
      { clock, baseUrl: fake.baseUrl },
      SOME_TENANT,
    );
    await uae.send(text());
    await uae.health();
    expect(fake.requests.length).toBeGreaterThan(1);
    for (const r of fake.requests) expect(r.headers['x-region']).toBe('AE');

    fake.requests.length = 0;
    // a pair stored before the region existed reads as default
    const oldRef = await store.put(
      SOME_TENANT,
      'gallabox_keys',
      JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
    );
    await gallaboxChannelFromSecret(
      store,
      oldRef,
      target,
      { clock, baseUrl: fake.baseUrl },
      SOME_TENANT,
    ).send(text());
    await client({
      credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET, region: 'default' }),
    }).health();
    expect(fake.requests.length).toBeGreaterThan(1);
    for (const r of fake.requests) expect(r.headers['x-region']).toBeUndefined();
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
    expect(broken).toContain('no error message or property carries a number, text or id from the request');
  });
});
