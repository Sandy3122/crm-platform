// The one way a provider adapter talks to its vendor (PADR-110 point 8: fail closed; PADR-054 F: nothing logged here).
//   * plain fetch to the adapter's fixed https address; a business's key goes in a header, never in a URL;
//   * one deadline per attempt that covers the answer's body too; a timeout is never retried (a slow vendor must not hold a
//     customer for minutes: the auto-reply goes to staff instead);
//   * a bounded retry on 429, 500, 502, 503, 504 and 529 (Anthropic's "overloaded") and on a connection that failed, with a
//     short growing wait; a Retry-After longer than 8 seconds ends the retries at once;
//   * the answer is read up to a size cap and parsed as JSON; the error body is read only for its codes (never its words);
//   * an error is an AiGatewayError with a fixed code and the HTTP status: never the URL, the body, a key or a prompt.
// The webhook egress helper (src/platform/egress) is not used: it guards addresses a CUSTOMER typed (DNS pinning, no
// redirects). These addresses are fixed in reviewed code, like the Gallabox and Meta clients, which use fetch the same way.
import { type AiErrorCode, AiGatewayError } from './types.ts';

export const AI_DEFAULT_TIMEOUT_MS = 30_000;
export const AI_DEFAULT_RETRIES = 2;
const MAX_RETRIES = 3;
const MAX_RETRY_AFTER_MS = 8_000;
const ERROR_BODY_MAX = 64 * 1024;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);

/** Test seams: a stubbed fetch, a sleep that does not wait, a deadline, how many retries. */
export interface AiHttpOptions {
  fetch?: typeof fetch | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  timeoutMs?: number | undefined;
  retries?: number | undefined;
}

export interface VendorCall {
  method: 'GET' | 'POST';
  url: string;
  headers: Readonly<Record<string, string>>;
  body?: unknown;
  /** the largest answer accepted, in bytes */
  maxBytes: number;
}

type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Timeout extends Error {}
class TooLarge extends Error {}

/** The body, at most `max` bytes, or TooLarge. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

/** Only the code words of an error body (error.code, type, status, details[].reason), lower case. Never its message. */
function errorCodesOf(text: string): string[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  const err = isObj(body) && isObj(body.error) ? body.error : isObj(body) ? body : undefined;
  if (!err) return [];
  const out: string[] = [];
  for (const k of ['code', 'type', 'status']) {
    const v = err[k];
    if (typeof v === 'string' && v.length <= 80) out.push(v.toLowerCase());
  }
  if (Array.isArray(err.details))
    for (const d of err.details)
      if (isObj(d) && typeof d.reason === 'string' && d.reason.length <= 80) out.push(d.reason.toLowerCase());
  return out;
}

/** The gateway's code for a vendor answer that is not 2xx. */
export function classifyFailure(status: number, codes: readonly string[]): AiErrorCode {
  const has = (w: string) => codes.some((c) => c.includes(w));
  if (has('api_key_invalid') || status === 401 || status === 403) return 'key_refused';
  if (status === 402 || has('insufficient_quota') || has('billing') || has('credit'))
    return 'quota_exhausted';
  if (status === 429) return 'rate_limited';
  if (status === 404) return 'model_not_found';
  if (status >= 500) return 'vendor_error';
  return 'bad_request';
}

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (raw === null) return undefined;
  const s = Number(raw);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** One vendor call with the rules above. Answers the parsed JSON of a 2xx answer. */
export async function callVendor(call: VendorCall, o: AiHttpOptions = {}): Promise<unknown> {
  if (!call.url.startsWith('https://')) throw new AiGatewayError('invalid_input');
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? realSleep;
  const timeoutMs = Math.max(1, o.timeoutMs ?? AI_DEFAULT_TIMEOUT_MS);
  const retries = Math.min(Math.max(0, o.retries ?? AI_DEFAULT_RETRIES), MAX_RETRIES);
  const init: RequestInit = {
    method: call.method,
    headers: {
      accept: 'application/json',
      ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...call.headers,
    },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    redirect: 'error', // a key is never carried to another address
  };

  for (let attempt = 0; ; attempt += 1) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Timeout()), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await doFetch(call.url, { ...init, signal: ctl.signal });
      text = await readCapped(res, res.ok ? call.maxBytes : ERROR_BODY_MAX);
    } catch (e) {
      clearTimeout(timer);
      if (ctl.signal.aborted || e instanceof Timeout) throw new AiGatewayError('timeout');
      if (e instanceof TooLarge) throw new AiGatewayError('invalid_answer');
      // a connection that failed: tried again, within the bound
      if (attempt < retries) {
        await sleep(backoff(attempt));
        continue;
      }
      throw new AiGatewayError('network');
    }
    clearTimeout(timer);
    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new AiGatewayError('invalid_answer', res.status);
      }
    }
    const code = classifyFailure(res.status, errorCodesOf(text));
    const wait = retryAfterMs(res);
    const retryable = RETRY_STATUS.has(res.status) && code !== 'quota_exhausted' && code !== 'key_refused';
    if (retryable && attempt < retries && (wait === undefined || wait <= MAX_RETRY_AFTER_MS)) {
      await sleep(wait ?? backoff(attempt));
      continue;
    }
    throw new AiGatewayError(code, res.status);
  }
}

/** 400 ms, 800 ms, 1.6 s ... (no random part: the tests see the same waits every time). */
function backoff(attempt: number): number {
  return 400 * 2 ** attempt;
}

/** The status class the gateway logs: 2xx / 4xx / 5xx, or the failure that had no answer. */
export function statusClass(e: AiGatewayError | undefined): string {
  if (e === undefined) return '2xx';
  if (e.status !== undefined) return `${Math.floor(e.status / 100)}xx`;
  if (e.code === 'timeout') return 'timeout';
  if (e.code === 'network') return 'network';
  return 'none';
}

/** A model id as a vendor gives one: letters, digits and . _ : / @ + - only, at most 200 characters. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export function checkModelId(model: string): string {
  if (typeof model !== 'string' || !MODEL_ID.test(model)) throw new AiGatewayError('invalid_input');
  return model;
}

/** A non-negative whole number from an answer, else 0. */
export const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
