// A local fake of the Gallabox API for tests (M4-04). It speaks the literal wire names of the published collection
// (docs/status/GALLABOX-CONTRACT-FACTS.md), including the two answers that carry secrets: the template list embeds the
// provider's channel record with an access token and a password, and the webhook list returns the registered URL.
// Synthetic values only. Nothing here talks to the network beyond 127.0.0.1.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  type ContactRef,
  type MessageStatus,
  type MessagingErrorCode,
  mergeStatus,
  type ProviderTemplate,
} from '../../src/platform/messaging/index.ts';
import type { ContractHarness } from './messaging-contract.ts';

export const FAKE_ACCOUNT = 'acct-fake-1';
export const FAKE_CHANNEL = 'chan-fake-1';
export const FAKE_KEY = 'fake-api-key-synthetic-0001';
export const FAKE_SECRET = 'fake-api-secret-synthetic-0002';
/** Planted into the answers, so a test can prove none of them reaches a return value, an error or an output. */
export const PLANTED = {
  accessToken: 'PLANTED-ACCESS-TOKEN-xyz-1111',
  adminPassword: 'PLANTED-ADMIN-PASSWORD-xyz-2222',
  adminUsername: 'PLANTED-ADMIN-USER-xyz-3333',
  apiKey: 'PLANTED-CHANNEL-API-KEY-xyz-6666',
  webhookSecret: 'PLANTED-WEBHOOK-SECRET-xyz-7777',
  apiEndpoint: 'https://PLANTED-ENDPOINT.example.invalid/xyz-4444',
} as const;

interface StoredMessage {
  id: string;
  status: MessageStatus;
  codes: number[];
  at: Date;
}
interface StoredWebhook {
  id: string;
  requestUrl: string;
  events: string[];
  disabled: boolean;
}
export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

const STATUS_WORD: Record<MessageStatus, string> = {
  accepted: 'queued',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
};

export class GallaboxFake {
  readonly requests: RecordedRequest[] = [];
  readonly messages = new Map<string, StoredMessage>();
  readonly webhooks = new Map<string, StoredWebhook>();
  readonly consent = new Map<string, { message: boolean; marketing: boolean }>();
  readonly #templates: Record<string, unknown>[] = [];
  #server: http.Server | undefined;
  readonly #sockets = new Set<Socket>();
  baseUrl = '';
  /** the account the answers belong to; changed by a test to model keys that belong to another account */
  accountId = FAKE_ACCOUNT;
  channelId = FAKE_CHANNEL;
  failAllWith: number | 'drop' | 'redirect' | 'html' | undefined;
  failNextWith: number | undefined;
  loseNext: { reached: boolean } | undefined;
  /** the next send is accepted and then never answered (a hang) */
  hangNext = false;
  /** the next send is accepted, its headers are sent, and its body stalls half way */
  hangBodyNext = false;
  /** the next send is answered with a body far over any sane size */
  bigNext = false;
  /** the list endpoints answer an object instead of a list */
  listsAsObject = false;
  /** a plan that refuses the `Template.Status` webhook event (403, as Gallabox answers 2026-12-31) */
  planLocksTemplateEvents = false;
  /** the records (not the path) of the template list belong to this account */
  recordsAccountId: string | undefined;
  /** where a 'redirect' fault points */
  redirectTo = 'https://elsewhere.example.invalid/steal';
  rateLimit = { limit: 60, remaining: 59, reset: Math.floor(Date.now() / 1000) + 60 };
  #seq = 0;

  constructor() {
    this.addTemplate('hello_world', 'en', 'UTILITY', 'approved'); // a real account always has one
  }

  /** `extra` overrides or adds fields of the template record (its `components`, `isSystemTemplate`...) */
  addTemplate(
    name: string,
    language: string,
    category: string,
    status: string,
    extra: Record<string, unknown> = {},
  ): void {
    const i = this.#templates.length + 1;
    this.#templates.push({
      _id: `tpl-${i}`,
      accountId: this.accountId,
      channelId: this.channelId,
      status,
      name,
      language,
      category,
      id: `tpl-${i}`,
      components: [{ type: 'BODY', text: 'Synthetic body' }],
      ...extra,
    });
  }
  clearTemplates(): void {
    this.#templates.length = 0;
  }

  async start(): Promise<void> {
    this.#server = http.createServer((req, res) => void this.#handle(req, res));
    this.#server.on('connection', (s) => {
      this.#sockets.add(s);
      s.on('close', () => this.#sockets.delete(s));
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.#server?.address() as AddressInfo | null)?.port}`;
  }
  async stop(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
  }

  #json(res: http.ServerResponse, status: number, body?: unknown): undefined {
    res.writeHead(status, {
      'content-type': 'application/json',
      'x-ratelimit-limit': String(this.rateLimit.limit),
      'x-ratelimit-remaining': String(this.rateLimit.remaining),
      'x-ratelimit-reset': String(this.rateLimit.reset),
    });
    res.end(body === undefined ? undefined : JSON.stringify(body));
    return undefined;
  }

  /** The provider's channel record, with the secrets it really carries (docs example) */
  #channelRecord(): unknown {
    return {
      _id: this.channelId,
      accountId: this.accountId,
      channelType: 'whatsapp',
      id: this.channelId,
      whatsapp: {
        webhookUrl: 'https://planted-webhook.example.invalid/hook',
        whatsappNumber: '+971500000000',
        apiEndpoint: PLANTED.apiEndpoint,
        adminUsername: PLANTED.adminUsername,
        adminPassword: PLANTED.adminPassword,
        accessToken: PLANTED.accessToken,
        apiKey: PLANTED.apiKey,
        wabaId: 'waba-synthetic',
        provider: 'dialog360',
        mode: 'live',
        broadcastLimit: 1000,
        currentTier: 'TIER_1K',
        currentQualityRating: 'GREEN',
        fbAccountStatus: 'APPROVED',
      },
      configurations: { autoReply: {}, welcomeMessage: {} },
    };
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    const url = new URL(req.url ?? '/', 'http://x');
    this.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });

    // faults first
    if (this.failAllWith === 'drop') return void req.socket.destroy();
    if (this.failAllWith === 'redirect') {
      res.writeHead(302, { location: this.redirectTo });
      return void res.end();
    }
    if (this.failAllWith === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return void res.end('<html>not json</html>');
    }
    if (typeof this.failAllWith === 'number') return this.#json(res, this.failAllWith);
    if (req.headers.apikey !== FAKE_KEY || req.headers.apisecret !== FAKE_SECRET) return this.#json(res, 401);

    const path = url.pathname;
    const m = req.method;
    if (this.listsAsObject && m === 'GET' && /(whatsappTemplates|\/webhooks)$/.test(path))
      return this.#json(res, 200, { data: [] });
    const b = (body ?? {}) as Record<string, any>; // biome-ignore lint/suspicious/noExplicitAny: loose JSON

    if (m === 'POST' && path === '/devapi/messages/whatsapp') return this.#send(res, req, b);

    let g = /^\/devapi\/accounts\/([^/]+)\/messages\/([^/]+)\/status$/.exec(path);
    if (m === 'GET' && g) {
      const msg = this.messages.get(decodeURIComponent(g[2] as string));
      if (!msg || g[1] !== this.accountId) return this.#json(res, 404);
      return this.#json(res, 200, {
        id: msg.id,
        recipient_id: '971500000000',
        timestamp: msg.at.toISOString(),
        status: STATUS_WORD[msg.status],
        ...(msg.codes.length ? { errors: msg.codes.map((code) => ({ code, title: 'Synthetic' })) } : {}),
        localMessageId: 'local-synthetic',
      });
    }

    g = /^\/devapi\/accounts\/([^/]+)\/whatsappTemplates$/.exec(path);
    if (m === 'GET' && g) {
      if (g[1] !== this.accountId) return this.#json(res, 404);
      return this.#json(
        res,
        200,
        this.#templates.map((t) => ({
          ...t,
          ...(this.recordsAccountId ? { accountId: this.recordsAccountId } : {}),
          account: { id: this.accountId, name: 'Synthetic' },
          channel: this.#channelRecord(),
        })),
      );
    }

    if (m === 'POST' && path === '/devapi/contacts/upsert') {
      const digits = String((b.phone as string[] | undefined)?.[0] ?? '').replace(/^\+/, '');
      if (!/^[0-9]{7,15}$/.test(digits)) return this.#json(res, 400);
      this.consent.set(digits, { message: b.messageOptIn === true, marketing: b.marketingOptIn === true });
      return this.#json(res, 200, { id: 'contact-synthetic', phone: [digits] });
    }

    if (m === 'POST' && path === '/devapi/webhooks') {
      if (
        typeof b.name !== 'string' ||
        b.name.length === 0 ||
        typeof b.requestUrl !== 'string' ||
        !Array.isArray(b.events) ||
        b.events.length === 0
      )
        return this.#json(res, 400);
      if (this.planLocksTemplateEvents && (b.events as unknown[]).includes('Template.Status'))
        return this.#json(res, 403, {
          status: 'FORBIDDEN',
          message: 'Action not allowed - Please upgrade your plan',
        });
      const id = `wh-${++this.#seq}`;
      this.webhooks.set(id, { id, requestUrl: b.requestUrl, events: b.events, disabled: false });
      return this.#json(res, 200, { id, accountId: this.accountId, events: b.events, disabled: false });
    }
    if (m === 'GET' && path === '/devapi/webhooks') {
      return this.#json(
        res,
        200,
        [...this.webhooks.values()].map((w) => ({
          _id: w.id,
          id: w.id,
          accountId: this.accountId,
          events: w.events,
          disabled: w.disabled,
          requestUrl: w.requestUrl, // carries our path token: the client must drop it
          requestMethod: 'POST',
          secret: PLANTED.webhookSecret,
          requestFailedCount: 0,
        })),
      );
    }
    g = /^\/devapi\/webhooks\/([^/]+)$/.exec(path);
    if (g) {
      const w = this.webhooks.get(decodeURIComponent(g[1] as string));
      if (!w) return this.#json(res, 404);
      if (m === 'PATCH') {
        if (typeof b.requestUrl === 'string') w.requestUrl = b.requestUrl;
        if (Array.isArray(b.events)) w.events = b.events;
        if (typeof b.disabled === 'boolean') w.disabled = b.disabled;
        return this.#json(res, 200, { id: w.id });
      }
      if (m === 'DELETE') {
        this.webhooks.delete(w.id);
        return this.#json(res, 200, {});
      }
    }
    return this.#json(res, 404);
  }

  #send(res: http.ServerResponse, req: http.IncomingMessage, b: Record<string, any>): undefined {
    if (this.failNextWith !== undefined) {
      const s = this.failNextWith;
      this.failNextWith = undefined;
      return this.#json(res, s);
    }
    if (b.channelId !== this.channelId) return this.#json(res, 404);
    const phone = b.recipient?.phone;
    if (typeof phone !== 'string' || !/^[1-9][0-9]{6,14}$/.test(phone)) return this.#json(res, 400);
    const wa = b.whatsapp ?? {};
    if (wa.type === 'text') {
      if (typeof wa.text?.body !== 'string' || wa.text.body.trim() === '') return this.#json(res, 400);
    } else if (wa.type === 'template') {
      const t = this.#templates.find((x) => x.name === wa.template?.templateName);
      if (!t) return this.#json(res, 404);
      if (t.status !== 'approved') return this.#json(res, 400);
    } else return this.#json(res, 400);

    const lose = this.loseNext;
    this.loseNext = undefined;
    if (lose && !lose.reached) return void req.socket.destroy(); // lost before it reached the provider
    const id = randomBytes(12).toString('hex');
    this.messages.set(id, { id, status: 'accepted', codes: [], at: new Date() });
    if (lose?.reached || this.hangNext) {
      this.hangNext = false;
      if (lose?.reached) req.socket.destroy(); // accepted, then the answer was lost
      return; // a hang: no answer at all
    }
    if (this.hangBodyNext) {
      this.hangBodyNext = false;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.write('{"id":'); // and never ends
      return;
    }
    if (this.bigNext) {
      this.bigNext = false;
      return this.#json(res, 202, { id, status: 'ACCEPTED', message: 'x'.repeat(2_000_000) });
    }
    this.#json(res, 202, { id, status: 'ACCEPTED', message: 'Message received and being sent to recipient' });
  }

  /** A provider status event; the provider keeps the furthest state, as the contract requires. */
  applyStatus(id: string, status: MessageStatus, codes: readonly number[] = []): void {
    const m = this.messages.get(id);
    if (!m) throw new Error('fake: unknown message');
    const next = mergeStatus(m.status, status);
    if (next !== m.status) {
      m.status = next;
      m.at = new Date();
      if (next === 'failed') m.codes = [...codes];
    }
  }

  /** The test side of the contract (the same shape the simulator's controls give). */
  harness(channel: ContractHarness['channel']): ContractHarness {
    const code = (c: MessagingErrorCode): number =>
      c === 'auth_failed' ? 401 : c === 'rate_limited' ? 429 : 400;
    // An armed "lose the next send" that the client refused locally (it never reached this server) must not carry over to
    // a later valid send: the simulator consumes it at the start of a send, so the fake does the same from the outside.
    const wrapped: ContractHarness['channel'] = {
      ...channel,
      send: async (r) => {
        try {
          return await channel.send(r);
        } catch (e) {
          if ((e as { code?: string }).code === 'invalid_request') this.loseNext = undefined;
          throw e;
        }
      },
    };
    return {
      channel: wrapped,
      seedTemplate: (t: ProviderTemplate) =>
        this.addTemplate(t.name, t.language, t.category, t.status.toLowerCase()),
      failNextSend: (c) => {
        this.failNextWith = code(c);
      },
      failAll: (c) => {
        this.failAllWith = c === undefined ? undefined : c === 'outcome_unknown' ? 'drop' : code(c);
      },
      loseNextSend: (o) => {
        this.loseNext = o;
      },
      applyStatus: (id, status, codes) => this.applyStatus(id, status, codes),
      disableWebhook: (id) => {
        const w = this.webhooks.get(id);
        if (w) w.disabled = true;
      },
      acceptedCount: () => this.messages.size,
      consentOf: (c: ContactRef) => (c.kind === 'phone' ? this.consent.get(c.digits) : undefined),
    };
  }
}
