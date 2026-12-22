// Sending one webhook request (PADR-050 security bullet, PADR-020; M12-12a). The address comes from a customer, so this
// helper is the guard against using our server to reach our own network (server-side request forgery):
//   - only https on port 443 with a host name; no user info, no fragment, no IP address in place of the name;
//   - every A and AAAA answer is asked for and checked; ONE address that is not public refuses the whole request;
//   - the socket is opened to an address that was just checked, given as a number, so there is no second lookup a
//     changed DNS answer could use; TLS still asks for, and verifies, the host name;
//   - one new connection per request, never a pooled one; no redirect is followed; no proxy setting is read (no http
//     agent is involved, and only agents read them);
//   - one deadline for all of it: DNS, connect, TLS, write, answer and body.
// It logs nothing. An error is a fixed code: never the address, the query, the body, a key or the receiver's words.
import { Resolver } from 'node:dns/promises';
import { request } from 'node:http';
import { connect as connectTcp, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import type { Clock } from '../clock/index.ts';
import { isPublicAddress } from './address.ts';
import type { WebhookHeaders } from './signature.ts';

const TIMEOUT_MS = 15_000; // PADR-050
const MAX_ANSWER_BYTES = 64 * 1024; // counted, never kept
const MAX_ADDRESSES_TRIED = 4;

export type EgressCode =
  | 'address_invalid' // not https on 443 with a host name
  | 'address_refused' // the name leads to an address that is not public
  | 'dns_failed'
  | 'connect_failed'
  | 'tls_failed'
  | 'no_answer' // connected, but no complete HTTP answer
  | 'timeout';

export class EgressError extends Error {
  readonly code: EgressCode;
  constructor(code: EgressCode) {
    super(code);
    this.name = 'EgressError';
    this.code = code;
  }
}

export interface WebhookPost {
  url: string;
  /** from `signWebhook`, over exactly these body bytes */
  headers: WebhookHeaders;
  /** JSON, UTF-8 */
  body: Uint8Array;
}

/** What the receiver said. A redirect is just its 3xx status. The body is not returned. */
export interface EgressAnswer {
  status: number;
  /** from `Retry-After`, seconds or a date; undefined when absent or unreadable */
  retryAfterSeconds: number | undefined;
}

export interface WebhookEgress {
  /** The check alone (when an endpoint is saved): address form and DNS answers. Throws an EgressError. */
  check(url: string): Promise<void>;
  /** Checks and sends. Any HTTP status is an answer; everything else throws an EgressError. */
  post(request: WebhookPost): Promise<EgressAnswer>;
}

/** The part of node's `dns/promises` Resolver used here. */
export interface HostResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  cancel(): void;
}

/** TESTS ONLY, refused in production: a fake DNS, a local server behind a public address, its CA, a short deadline. */
export interface EgressTestSeams {
  resolver?: () => HostResolver;
  dial?: (checkedAddress: string) => { host: string; port: number };
  ca?: string;
  timeoutMs?: number;
}

export interface WebhookEgressOptions {
  clock: Clock;
  /** `config.production` */
  production: boolean;
  /** `config.webhookLocalReceivers`: plain-http loopback origins of a developer's machine */
  localReceivers?: readonly string[];
  testSeams?: EgressTestSeams;
}

interface Target {
  /** undefined: a local receiver on loopback, plain http */
  hostname: string | undefined;
  port: number;
  hostHeader: string;
  path: string;
}

const HOST_NAME = /^(?=.{1,253}$)([a-z0-9_-]{1,63}\.)+[a-z0-9-]{1,63}$/;

function readTarget(raw: string, localReceivers: readonly string[]): Target {
  const url = raw.length <= 2048 ? URL.parse(raw) : null;
  if (url === null) throw new EgressError('address_invalid');
  if (url.username !== '' || url.password !== '' || url.hash !== '') throw new EgressError('address_invalid');
  const target = { hostHeader: url.host, path: `${url.pathname}${url.search}` };
  if (localReceivers.includes(url.origin))
    return { ...target, hostname: undefined, port: Number(url.port || 80) };
  // URL has already turned 0x7f.1 and 2130706433 into 127.0.0.1, and :443 into no port
  if (url.protocol !== 'https:' || url.port !== '' || isIP(url.hostname) || !HOST_NAME.test(url.hostname))
    throw new EgressError('address_invalid');
  return { ...target, hostname: url.hostname, port: 443 };
}

/** The promise, or `timeout` as soon as the deadline passes. */
async function beforeDeadline<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let onAbort = () => {};
  const cut = new Promise<never>((_, reject) => {
    onAbort = () => reject(new EgressError('timeout'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, cut]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Every address of the name, all of them public, IPv4 first. */
async function resolvePublic(host: string, resolver: HostResolver, signal: AbortSignal): Promise<string[]> {
  // "no record of this type" is an empty answer; any other failure means we do not know every address: refuse
  const ask = (answers: Promise<string[]>) =>
    answers.catch((e: unknown) => {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw new EgressError('dns_failed');
    });
  try {
    const [v4, v6] = await beforeDeadline(
      signal,
      Promise.all([ask(resolver.resolve4(host)), ask(resolver.resolve6(host))]),
    );
    const all = [...v4, ...v6];
    if (all.length === 0) throw new EgressError('dns_failed');
    if (!all.every(isPublicAddress)) throw new EgressError('address_refused');
    return all;
  } finally {
    resolver.cancel();
  }
}

type Dial = { host: string; port: number; servername: string | undefined; ca: string | undefined };

/** One connection to one numeric address, ready to use. Cut after `ms`. */
function open({ host, port, servername, ca }: Dial, ms: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let failure: EgressCode = 'connect_failed';
    const socket: Socket =
      servername === undefined
        ? connectTcp({ host, port })
        : connectTls({
            host,
            port,
            servername, // SNI, and the name the certificate must carry
            rejectUnauthorized: true, // stated, so NODE_TLS_REJECT_UNAUTHORIZED cannot turn it off
            minVersion: 'TLSv1.2',
            ALPNProtocols: ['http/1.1'],
            ...(ca === undefined ? {} : { ca }),
          });
    const stop = (code: EgressCode) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      reject(new EgressError(code));
    };
    const onAbort = () => stop('timeout');
    const timer = setTimeout(onAbort, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (servername !== undefined) socket.once('connect', () => (failure = 'tls_failed'));
    // stays on for the life of the socket: an error between two steps must not crash the process
    socket.on('error', () => stop(failure));
    socket.once('close', () => stop(failure));
    socket.once(servername === undefined ? 'connect' : 'secureConnect', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(socket);
    });
  });
}

function retryAfter(value: string | undefined, now: Date): number | undefined {
  if (value === undefined) return undefined;
  if (/^\d{1,9}$/.test(value)) return Number(value);
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

function exchange(socket: Socket, target: Target, post: WebhookPost, clock: Clock): Promise<EgressAnswer> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new EgressError('no_answer'));
    // createConnection without an agent: this socket, this one request, `Connection: close`
    const req = request({
      createConnection: () => socket,
      method: 'POST',
      path: target.path,
      setHost: false,
      headers: {
        host: target.hostHeader,
        'content-type': 'application/json',
        'content-length': post.body.byteLength,
        'user-agent': 'CRM-Webhooks/1',
        'webhook-id': post.headers['webhook-id'],
        'webhook-timestamp': post.headers['webhook-timestamp'],
        'webhook-signature': post.headers['webhook-signature'],
      },
    });
    req.on('error', failed);
    req.on('close', failed); // after an answer this changes nothing
    req.on('response', (res) => {
      const answer: EgressAnswer = {
        status: res.statusCode ?? 0,
        retryAfterSeconds: retryAfter(res.headers['retry-after'], clock.now()),
      };
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
        // the receiver has answered; reading more would only cost us
        if (bytes > MAX_ANSWER_BYTES) resolve(answer);
      });
      res.on('end', () => resolve(answer));
      res.on('error', failed);
    });
    req.end(post.body);
  });
}

export function createWebhookEgress(options: WebhookEgressOptions): WebhookEgress {
  const { clock, production, localReceivers = [], testSeams } = options;
  if (production && (localReceivers.length > 0 || testSeams !== undefined))
    throw new Error('webhook egress: local receivers and test settings are refused in production');
  const newResolver = testSeams?.resolver ?? (() => new Resolver());
  const timeoutMs = testSeams?.timeoutMs ?? TIMEOUT_MS;

  async function withDeadline<T>(work: (signal: AbortSignal, endsAt: number) => Promise<T>): Promise<T> {
    const deadline = new AbortController();
    const endsAt = performance.now() + timeoutMs;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      return await work(deadline.signal, endsAt);
    } finally {
      clearTimeout(timer);
    }
  }

  async function connectChecked(
    { hostname, port }: Target,
    signal: AbortSignal,
    endsAt: number,
  ): Promise<Socket> {
    if (hostname === undefined)
      return open(
        { host: '127.0.0.1', port, servername: undefined, ca: undefined },
        endsAt - performance.now(),
        signal,
      );
    const addresses = (await resolvePublic(hostname, newResolver(), signal)).slice(0, MAX_ADDRESSES_TRIED);
    let last = new EgressError('connect_failed');
    for (const [i, address] of addresses.entries()) {
      const to = testSeams?.dial?.(address) ?? { host: address, port };
      // a dead address may use only its share of the time that is left, so the next one still gets a turn
      const share = (endsAt - performance.now()) / (addresses.length - i);
      try {
        return await open({ ...to, servername: hostname, ca: testSeams?.ca }, share, signal);
      } catch (e) {
        if (!(e instanceof EgressError)) throw e;
        last = e;
        if (signal.aborted) break;
      }
    }
    throw last;
  }

  return {
    async check(url) {
      const { hostname } = readTarget(url, localReceivers);
      if (hostname === undefined) return;
      await withDeadline((signal) => resolvePublic(hostname, newResolver(), signal));
    },
    async post(post) {
      const target = readTarget(post.url, localReceivers);
      return withDeadline(async (signal, endsAt) => {
        const socket = await connectChecked(target, signal, endsAt);
        try {
          return await beforeDeadline(signal, exchange(socket, target, post, clock));
        } finally {
          socket.destroy();
        }
      });
    },
  };
}
