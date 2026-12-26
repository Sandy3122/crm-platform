// A local fake of Meta's Conversions API for the tests of the Meta adapter (M16-13a part 1). It stands in for `fetch` through the
// adapter's test seams and keeps what Meta would keep: every request as it arrived (raw text), the events it counted (with Meta's
// 48-hour removal of repeats, none for WhatsApp), and the requests that hang. It NEVER touches the network: a request to any other
// host, a followed redirect or a use of the global `fetch` is recorded in `strays`, and `assertClean()` fails the test.
// Synthetic data only: ids are made-up digits, the token is made-up letters, Meta's own text is a planted marker that must never
// show up in an answer, an error or a log line.
import { expect, vi } from 'vitest';
import type {
  AccessProblem,
  AdResultMessage,
  PlatformIdKind,
  SimBehaviour,
} from '../../src/platform/adresults/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';

export const FAKE_BASE = 'https://meta-fake.example.invalid';
export const FAKE_VERSION = 'v27.0';
export const DATASETS = {
  results: '600000000000001',
  test: '600000000000002',
  whatsapp: '600000000000003',
} as const;
export const WABA = '700000000000001';
/** a made-up token: letters only */
export const TOKEN = 'synthetictokenabcdefghijklmnopqrstuvwxyz';
/** Meta's own words in an error answer: planted, and expected nowhere in anything the adapter returns, throws or logs */
export const META_TEXT = 'MetaPlantedTextShouldNeverLeak';
export const META_TRACE = 'MetaPlantedTraceShouldNeverLeak';
const HOUR = 3_600_000;

export interface FakeCall {
  readonly method: string;
  readonly url: string;
  /** lower-case header names */
  readonly headers: Readonly<Record<string, string>>;
  /** the raw body text; null when there was none */
  readonly body: string | null;
  readonly redirect: string | undefined;
  readonly at: Date;
}

export type Reply =
  /** 200 and `events_received: 1`; counted */
  | { readonly kind: 'ok' }
  /** any status and body (an object is sent as JSON, a string as it is); counted only when `counts` */
  | {
      readonly kind: 'reply';
      readonly status: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly counts?: boolean;
    }
  /** counted, then the connection breaks (the answer is lost) */
  | { readonly kind: 'lose' }
  /** the connection breaks before anything was counted */
  | { readonly kind: 'drop'; readonly message?: string }
  /** counted; waits for `release` (answers ok) or for the signal (the request fails) */
  | { readonly kind: 'hang' };

/** Meta's error body, with its own texts planted */
export const metaError = (code: number, subcode?: number): unknown => ({
  error: {
    message: `${META_TEXT} message`,
    type: 'OAuthException',
    code,
    ...(subcode === undefined ? {} : { error_subcode: subcode }),
    error_user_title: `${META_TEXT} title`,
    error_user_msg: `${META_TEXT} user message`,
    fbtrace_id: META_TRACE,
  },
});

export const errorReply = (
  status: number,
  code?: number,
  subcode?: number,
  headers?: Record<string, string>,
): Reply => ({
  kind: 'reply',
  status,
  ...(code === undefined
    ? { body: { error: { message: `${META_TEXT} message`, fbtrace_id: META_TRACE } } }
    : { body: metaError(code, subcode) }),
  ...(headers ? { headers } : {}),
});

const ACCESS_CODE: Record<AccessProblem, number> = { expired: 190, no_permission: 10, not_found: 803 };

export interface MetaFake {
  readonly fetch: typeof fetch;
  readonly calls: FakeCall[];
  /** requests to another host, followed redirects and uses of the global fetch: any entry fails `assertClean` */
  readonly strays: string[];
  will(...replies: Reply[]): void;
  willAlways(reply: Reply | null): void;
  expireAccess(code?: AccessProblem): void;
  reconnect(): void;
  block(on: boolean): void;
  release(): void;
  hanging(): number;
  /** event requests that reached the fake (POST .../events) */
  requests(): number;
  counted(target: string, eventId: string, mode?: 'live' | 'test'): number;
  /** the platform id of the last event as Meta read it from the raw text (lead id digit for digit) */
  lastId(): string | null;
  /** the last event request's form fields, decoded */
  lastForm(): URLSearchParams | null;
  lastEvent(): Record<string, unknown>;
  /** fails when anything went anywhere but this fake */
  assertClean(): void;
  uninstall(): void;
}

const lower = (h: ConstructorParameters<typeof Headers>[0] | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!h) return out;
  new Headers(h).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
};

const abortError = () => new DOMException('The operation was aborted', 'AbortError');

/** Also puts a trap on the global `fetch` for as long as the fake lives: a use of it is a stray, never a real call. */
export function metaFake(clock: TestClock): MetaFake {
  const calls: FakeCall[] = [];
  const strays: string[] = [];
  const queue: Reply[] = [];
  let always: Reply | null = null;
  let access: AccessProblem | null = null;
  let blocked = false;
  const counts = new Map<string, { n: number; firstAt: number }>();
  const hangs: { release: () => void }[] = [];
  let last: { form: URLSearchParams; data: string; event: Record<string, unknown> } | null = null;

  const trap = vi.fn(async (input: unknown) => {
    strays.push(`the global fetch was used: ${String(input)}`);
    throw new Error('the global fetch is trapped in tests');
  });
  vi.stubGlobal('fetch', trap);

  const count = (dataset: string, event: Record<string, unknown>): void => {
    const key = `${dataset}|${String(event.event_name)}|${String(event.event_id)}`;
    const whatsapp = event.messaging_channel === 'whatsapp';
    const now = clock.now().getTime();
    const had = counts.get(key);
    if (!had || whatsapp || now - had.firstAt >= 48 * HOUR)
      counts.set(key, { n: (had?.n ?? 0) + 1, firstAt: now });
  };

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const fake: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = lower(init?.headers);
    const body =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : null;
    const call: FakeCall = { method, url, headers, body, redirect: init?.redirect, at: clock.now() };
    if (!url.startsWith(`${FAKE_BASE}/`)) {
      strays.push(`another host: ${url}`);
      throw new Error('another host than the fake');
    }
    calls.push(call);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();

    const path = url.slice(FAKE_BASE.length).split('?')[0] ?? '';
    const isEvents = method === 'POST' && /^\/v\d+\.\d+\/\d+\/events$/.test(path);
    const dataset = /^\/v\d+\.\d+\/(\d+)/.exec(path)?.[1] ?? '';

    let reply: Reply | undefined = queue.shift();
    if (!reply && access) reply = errorReply(400, ACCESS_CODE[access]);
    if (!reply && blocked) reply = errorReply(400, 368);
    if (!reply) reply = always ?? { kind: 'ok' };

    if (!isEvents) {
      // the token check: GET /{dataset}?fields=id,name with the token in Authorization only
      if (reply.kind === 'ok') {
        if (headers.authorization === undefined) return json(400, metaError(190));
        return json(200, { id: dataset, name: 'Synthetic dataset' });
      }
    }

    if (isEvents) {
      const form = new URLSearchParams(body ?? '');
      const data = form.get('data') ?? '';
      let event: Record<string, unknown> | undefined;
      try {
        const arr = JSON.parse(data) as unknown;
        if (Array.isArray(arr) && arr.length === 1 && typeof arr[0] === 'object' && arr[0] !== null)
          event = arr[0] as Record<string, unknown>;
      } catch {
        // an unreadable event is answered as Meta does: invalid parameter
      }
      if (!event) return json(400, metaError(100));
      if (!form.get('access_token')) return json(400, metaError(190));
      last = { form, data, event };
      const finish = (counted: boolean) => {
        if (counted) count(dataset, event);
      };
      switch (reply.kind) {
        case 'ok':
          finish(true);
          return json(200, { events_received: 1, messages: [], fbtrace_id: META_TRACE });
        case 'lose':
          finish(true);
          throw new TypeError('fetch failed');
        case 'drop':
          throw new TypeError('fetch failed', { cause: new Error(reply.message ?? 'socket closed') });
        case 'hang': {
          finish(true);
          return await new Promise<Response>((resolve, reject) => {
            const entry = {
              release: () => resolve(json(200, { events_received: 1, messages: [], fbtrace_id: META_TRACE })),
            };
            hangs.push(entry);
            signal?.addEventListener('abort', () => {
              hangs.splice(hangs.indexOf(entry), 1);
              reject(abortError());
            });
          });
        }
        case 'reply': {
          finish(reply.counts === true);
          if (reply.status >= 300 && reply.status < 400) {
            if (init?.redirect === 'error') throw new TypeError('redirect mode is set to error');
            strays.push(`a redirect was followed: ${reply.headers?.location ?? ''}`);
            throw new Error('a redirect must not be followed');
          }
          return json(reply.status, reply.body ?? {}, reply.headers ?? {});
        }
      }
    }
    // a GET with a queued reply (the token check)
    if (reply.kind === 'reply') return json(reply.status, reply.body ?? {}, reply.headers ?? {});
    if (reply.kind === 'hang')
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(abortError()));
      });
    throw new TypeError('fetch failed', {
      cause: new Error(reply.kind === 'drop' && reply.message ? reply.message : 'socket closed'),
    });
  };

  return {
    fetch: fake,
    calls,
    strays,
    will: (...r) => queue.push(...r),
    willAlways: (r) => {
      always = r;
    },
    expireAccess: (code = 'expired') => {
      access = code;
    },
    reconnect: () => {
      access = null;
    },
    block: (on) => {
      blocked = on;
    },
    release: () => {
      for (const h of hangs.splice(0)) h.release();
    },
    hanging: () => hangs.length,
    requests: () => calls.filter((c) => c.method === 'POST').length,
    counted: (target, eventId, mode = 'live') => {
      let n = 0;
      for (const [key, v] of counts) {
        const [dataset, name, id] = key.split('|');
        if (name === target && id === eventId && (dataset === DATASETS.test) === (mode === 'test')) n += v.n;
      }
      return n;
    },
    lastId: () => {
      if (!last) return null;
      return (
        /"lead_id":(\d+)/.exec(last.data)?.[1] ??
        /"ctwa_clid":"([^"]*)"/.exec(last.data)?.[1] ??
        /"fbc":"([^"]*)"/.exec(last.data)?.[1] ??
        null
      );
    },
    lastForm: () => last?.form ?? null,
    lastEvent: () => {
      if (!last) throw new Error('no event request reached the fake');
      return last.event;
    },
    assertClean: () => {
      expect(strays, 'nothing went anywhere but the fake').toEqual([]);
      expect(trap).not.toHaveBeenCalled();
    },
    uninstall: () => {
      vi.unstubAllGlobals();
    },
  };
}

/** Everything that was written to the console or to stdout and stderr, from `watchOutput` until `stop`. */
export function watchOutput(): { text(): string; stop(): void } {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(' '));
    }),
  );
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => {
    lines.push(String(c));
    return true;
  }) as never);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => {
    lines.push(String(c));
    return true;
  }) as never);
  return {
    text: () => lines.join('\n'),
    stop: () => {
      for (const s of [...spies, out, err]) s.mockRestore();
    },
  };
}

/** The platform id kind of a message (the one key of PLATFORM_ID_KINDS that is set) */
export const kindOfMessage = (m: AdResultMessage): PlatformIdKind | undefined =>
  (['metaLeadId', 'fbc', 'ctwaClid', 'gclid', 'wbraid', 'gbraid'] as const).find(
    (k) => (m as unknown as Record<string, unknown>)[k] !== undefined,
  );

/** The fake's reply for each behaviour of the simulator (for the shared contract) */
export function replyOf(b: SimBehaviour, now: Date): Reply {
  switch (b.kind) {
    case 'accept':
      return { kind: 'ok' };
    case 'lose':
      return { kind: 'lose' };
    case 'hang':
      return { kind: 'hang' };
    case 'busy': {
      if (b.taken === 'maybe') return { kind: 'reply', status: 500, body: {}, counts: true };
      const seconds = b.retryAt ? Math.round((b.retryAt.getTime() - now.getTime()) / 1000) : 0;
      return errorReply(429, 4, undefined, b.retryAt ? { 'retry-after': String(seconds) } : undefined);
    }
    case 'refuse': {
      const n = Number(b.code);
      // a code that is a number is Meta's `error.code`; free text arrives as a string where a number belongs
      return Number.isInteger(n)
        ? errorReply(400, n)
        : { kind: 'reply', status: 400, body: { error: { code: b.code, message: b.code } } };
    }
    default:
      throw new Error(`the fake has no reply for ${b.kind}`);
  }
}
