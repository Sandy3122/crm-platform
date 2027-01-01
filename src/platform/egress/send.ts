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
import { isDevelopmentEnv } from '../config/index.ts';
import { isPublicAddress } from './address.ts';
import type { WebhookHeaders } from './signature.ts';

const TIMEOUT_MS = 15_000; // PADR-050
const MAX_ANSWER_BYTES = 64 * 1024; // counted, never kept
const MAX_ADDRESSES_TRIED = 4;
const MAX_RETRY_AFTER_SECONDS = 3 * 24 * 60 * 60; // the whole retry period of PADR-050

export type EgressCode =
  | 'address_invalid' // not https on 443 with a host name
  | 'address_refused' // the name leads to an address that is not public
  | 'dns_failed'
  | 'connect_failed'
  | 'tls_failed'
  | 'no_answer' // connected, but no complete HTTP answer
  | 'request_invalid' // the headers or the body cannot be sent; nothing was
  | 'aborted' // stopped by the caller's signal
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
  /** from `Retry-After`, seconds or a date, at most 3 days; undefined when absent or unreadable */
  retryAfterSeconds: number | undefined;
}

export interface WebhookEgress {
  /** The check alone (when an endpoint is saved): address form and DNS answers. Throws an EgressError. */
  check(url: string): Promise<void>;
  /**
   * Checks and sends. Any HTTP status is an answer, a 3xx too; everything else throws an EgressError. `signal` stops it
   * early (`aborted`). A status that has arrived is returned even when the deadline, `signal` or a
   * broken connection then cuts the body.
   */
  post(request: WebhookPost, signal?: AbortSignal): Promise<EgressAnswer>;
}

/** The part of node's `dns/promises` Resolver used here. */
export interface HostResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  cancel(): void;
}

/** TESTS ONLY, refused unless NODE_ENV is development or test: a fake DNS, a local server behind a public address, its CA, a short deadline. */
export interface EgressTestSeams {
  resolver?: () => HostResolver;
  dial?: (checkedAddress: string) => { host: string; port: number };
  ca?: string;
  timeoutMs?: number;
}

export interface WebhookEgressOptions {
  clock: Clock;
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

// `signal` below is always the helper's own: its reason is an EgressError, `timeout` or `aborted`.

/** The promise, or the reason of `signal` as soon as it fires. */
async function untilStopped<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let onAbort = () => {};
  const cut = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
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
  const ask = async (answers: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await answers();
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw new EgressError('dns_failed');
    }
  };
  try {
    const [v4, v6] = await untilStopped(
      signal,
      Promise.all([ask(() => resolver.resolve4(host)), ask(() => resolver.resolve6(host))]),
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
    const stop = (error: EgressError) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      reject(error);
    };
    const onAbort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new EgressError('timeout')), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (servername !== undefined) socket.once('connect', () => (failure = 'tls_failed'));
    // stays on for the life of the socket: an error between two steps must not crash the process
    socket.on('error', () => stop(new EgressError(failure)));
    socket.once('close', () => stop(new EgressError(failure)));
    socket.once(servername === undefined ? 'connect' : 'secureConnect', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(socket);
    });
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TIME = '(?<h>\\d{2}):(?<m>\\d{2}):(?<s>\\d{2})';
/** RFC 9110 section 5.6.7: the current form, then the two old ones a receiver must still accept (RFC 850, asctime). */
const HTTP_DATES = [
  `[A-Z][a-z]{2}, (?<day>\\d{2}) (?<mon>[A-Z][a-z]{2}) (?<year>\\d{4}) ${TIME} GMT`,
  `[A-Z][a-z]{5,8}, (?<day>\\d{2})-(?<mon>[A-Z][a-z]{2})-(?<year>\\d{2}) ${TIME} GMT`,
  `[A-Z][a-z]{2} (?<mon>[A-Z][a-z]{2}) (?<day>[ \\d]\\d) ${TIME} (?<year>\\d{4})`,
].map((form) => new RegExp(`^${form}$`));

function httpDate(value: string, now: Date): number | undefined {
  const g = HTTP_DATES.map((form) => form.exec(value)?.groups).find((groups) => groups !== undefined);
  const month = MONTHS.indexOf(g?.mon ?? '');
  if (g === undefined || month < 0) return undefined;
  let year = Number(g.year);
  if (g.year?.length === 2) {
    year += Math.floor(now.getUTCFullYear() / 100) * 100;
    if (year > now.getUTCFullYear() + 50) year -= 100; // the same section: more than 50 years ahead is the past
  }
  return Date.UTC(year, month, Number(g.day), Number(g.h), Number(g.m), Number(g.s));
}

function retryAfter(value: string | undefined, now: Date): number | undefined {
  if (value === undefined) return undefined;
  let seconds: number;
  if (/^\d+$/.test(value)) seconds = Number(value);
  else {
    const at = httpDate(value, now);
    if (at === undefined) return undefined;
    seconds = Math.max(0, Math.ceil((at - now.getTime()) / 1000));
  }
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

function exchange(
  socket: Socket,
  target: Target,
  post: WebhookPost,
  clock: Clock,
  signal: AbortSignal,
): Promise<EgressAnswer> {
  return new Promise((resolve, reject) => {
    let answer: EgressAnswer | undefined;
    // once a final status has arrived it is the receiver's answer, however the rest of the exchange ends
    const end = (error: EgressError) => (answer ? resolve(answer) : reject(error));
    const failed = () => end(new EgressError('no_answer'));
    signal.addEventListener('abort', () => end(signal.reason), { once: true });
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
      const status = res.statusCode ?? 0;
      if (status < 200) return failed(); // a bare 101: not a final answer
      const got: EgressAnswer = {
        status,
        retryAfterSeconds: retryAfter(res.headers['retry-after'], clock.now()),
      };
      answer = got;
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
        // the receiver has answered; reading more would only cost us
        if (bytes > MAX_ANSWER_BYTES) resolve(got);
      });
      res.on('end', () => resolve(got));
      res.on('error', failed);
    });
    req.end(post.body);
  });
}

/** Node throws at once for some bad input, and its message can hold that input: only the fixed code goes on. */
const asEgressError = (e: unknown, code: EgressCode): EgressError =>
  e instanceof EgressError ? e : new EgressError(code);

/** One deadline for all of `work`; the caller's signal stops it early (`aborted`). */
async function runWithDeadline<T>(
  timeoutMs: number,
  work: (signal: AbortSignal, endsAt: number) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (callerSignal?.aborted) throw new EgressError('aborted');
  const stop = new AbortController();
  const onCallerAbort = () => stop.abort(new EgressError('aborted'));
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const endsAt = performance.now() + timeoutMs;
  const timer = setTimeout(() => stop.abort(new EgressError('timeout')), timeoutMs);
  try {
    return await work(stop.signal, endsAt);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/** A connection to a checked public address of the target (or the local receiver on loopback). */
async function connectTarget(
  { hostname, port }: Target,
  signal: AbortSignal,
  endsAt: number,
  newResolver: () => HostResolver,
  testSeams: EgressTestSeams | undefined,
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
    // a dead address may use only its share of the time that is left, so the next one still gets a turn
    const share = (endsAt - performance.now()) / (addresses.length - i);
    try {
      signal.throwIfAborted();
      const to = testSeams?.dial?.(address) ?? { host: address, port };
      return await open({ ...to, servername: hostname, ca: testSeams?.ca }, share, signal);
    } catch (e) {
      last = asEgressError(e, 'connect_failed');
      if (signal.aborted) break;
    }
  }
  throw last;
}

export function createWebhookEgress(options: WebhookEgressOptions): WebhookEgress {
  const { clock, localReceivers = [], testSeams } = options;
  // asked of the process, not of the caller, and an allow-list: NODE_ENV unset or misspelt is refused too
  if ((localReceivers.length > 0 || testSeams !== undefined) && !isDevelopmentEnv())
    throw new Error(
      'webhook egress: local receivers and test settings are refused unless NODE_ENV is development or test',
    );
  const newResolver = testSeams?.resolver ?? (() => new Resolver());
  const timeoutMs = testSeams?.timeoutMs ?? TIMEOUT_MS;

  const withDeadline = <T>(
    work: (signal: AbortSignal, endsAt: number) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> => runWithDeadline(timeoutMs, work, callerSignal);
  const connectChecked = (target: Target, signal: AbortSignal, endsAt: number): Promise<Socket> =>
    connectTarget(target, signal, endsAt, newResolver, testSeams);

  return {
    async check(url) {
      const { hostname } = readTarget(url, localReceivers);
      if (hostname === undefined) return;
      await withDeadline((signal) => resolvePublic(hostname, newResolver(), signal));
    },
    async post(post, callerSignal) {
      const target = readTarget(post.url, localReceivers);
      return withDeadline(async (signal, endsAt) => {
        const socket = await connectChecked(target, signal, endsAt);
        try {
          signal.throwIfAborted();
          return await exchange(socket, target, post, clock, signal);
        } catch (e) {
          throw asEgressError(e, 'request_invalid');
        } finally {
          socket.destroy();
        }
      }, callerSignal);
    },
  };
}

// ---- M15-S111: fetching one file from an address that came from outside (a WhatsApp media link) ------------------------------
// The same guard as a webhook: https on 443 with a host name, every DNS answer public, the socket opened to a checked address,
// no redirect followed, no proxy, one deadline. GET only, with no credentials of ours. The body is read up to `maxBytes`: a
// bigger file is refused (`too_big`) as soon as its size is known, never held. Nothing is logged; errors are fixed codes.

const DOWNLOAD_TIMEOUT_MS = 60_000;

export type DownloadResult =
  | { kind: 'ok'; status: number; contentType: string | undefined; body: Buffer }
  | { kind: 'too_big' }
  /** any answer that is not 2xx (a redirect too): the body is dropped */
  | { kind: 'status'; status: number };

export interface MediaDownloader {
  /** Throws an EgressError for an address or a connection that fails; an HTTP answer is a result. */
  get(url: string, o: { maxBytes: number; signal?: AbortSignal }): Promise<DownloadResult>;
}

function fetchOnce(
  socket: Socket,
  target: Target,
  maxBytes: number,
  signal: AbortSignal,
): Promise<DownloadResult> {
  return new Promise((resolve, reject) => {
    let done = false;
    const onAbort = () => settle(signal.reason);
    const settle = (r: DownloadResult | EgressError) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      if (r instanceof EgressError) reject(r);
      else resolve(r);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const req = request({
      createConnection: () => socket,
      method: 'GET',
      path: target.path,
      setHost: false,
      headers: { host: target.hostHeader, accept: '*/*', 'user-agent': 'CRM-Media/1' },
    });
    req.on('error', () => settle(new EgressError('no_answer')));
    req.on('close', () => settle(new EgressError('no_answer')));
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 299) {
        res.resume();
        return settle({ kind: 'status', status });
      }
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        return settle({ kind: 'too_big' });
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) {
          res.destroy();
          return settle({ kind: 'too_big' });
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const type = res.headers['content-type'];
        settle({
          kind: 'ok',
          status,
          contentType: typeof type === 'string' ? type : undefined,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', () => settle(new EgressError('no_answer')));
    });
    req.end();
  });
}

export function createMediaDownloader(options: { testSeams?: EgressTestSeams } = {}): MediaDownloader {
  const { testSeams } = options;
  if (testSeams !== undefined && !isDevelopmentEnv())
    throw new Error('media download: test settings are refused unless NODE_ENV is development or test');
  const newResolver = testSeams?.resolver ?? (() => new Resolver());
  const timeoutMs = testSeams?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  return {
    async get(url, o) {
      // no local receivers: a media link is always a public https address
      const target = readTarget(url, []);
      return runWithDeadline(
        timeoutMs,
        async (signal, endsAt) => {
          const socket = await connectTarget(target, signal, endsAt, newResolver, testSeams);
          try {
            signal.throwIfAborted();
            return await fetchOnce(socket, target, o.maxBytes, signal);
          } catch (e) {
            throw asEgressError(e, 'request_invalid');
          } finally {
            socket.destroy();
          }
        },
        o.signal,
      );
    },
  };
}
