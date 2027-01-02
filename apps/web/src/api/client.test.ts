// UI0-09: the client rules from PADR-013 and 039, against a recording fake fetch.
import { i18n } from '@lingui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER, createApiClient, IDEMPOTENCY_HEADER, unwrap } from './client';
import { ApiError } from './errors';
import { sessionStore } from './session';

const ORIGIN = 'https://crm.example.invalid';
vi.stubGlobal('location', new URL(`${ORIGIN}/today`)); // read when a client is created
i18n.loadAndActivate({ locale: 'en', messages: {} });

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

function fake(replies: Reply[]) {
  const seen: Request[] = [];
  const fetch = async (req: Request): Promise<Response> => {
    seen.push(req);
    const r = replies.shift() ?? { status: 200, body: {} };
    if (r instanceof Error) throw r;
    const json = r.status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: { 'content-type': json, ...r.headers },
    });
  };
  const slept: number[] = [];
  const onSessionEnded = vi.fn();
  const onPolicyHold = vi.fn();
  const client = createApiClient({
    onPolicyHold,
    fetch,
    sleep: async (ms) => {
      slept.push(ms);
    },
    onSessionEnded,
  });
  return { client, seen, slept, onSessionEnded, onPolicyHold };
}

const session = { tenantId: '00000000-0000-7000-8000-000000000001', expiresAt: '', csrfToken: 'tok' };
const problem = (code: string, status: number) => ({ type: 'about:blank', title: code, status, code });

afterEach(() => sessionStore.set(null));

describe('headers', () => {
  it('a create gets an Idempotency-Key; reads and the auth actions do not', async () => {
    const { client, seen } = fake([]);
    sessionStore.set(session);
    // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
    await (client as any).POST('/v1/patients', { body: {} });
    await client.GET('/v1/locations');
    await client.POST('/v1/auth/logout');
    await client.POST('/v1/auth/code', { body: { email: 'a@example.invalid' } });
    expect(seen.map((r) => r.headers.has(IDEMPOTENCY_HEADER))).toEqual([true, false, false, false]);
  });

  it('search is a read that uses POST: no Idempotency-Key, the CSRF token, and the text only in the body', async () => {
    const { client, seen } = fake([{ status: 200, body: { data: [], next_cursor: null } }]);
    sessionStore.set(session);
    await client.POST('/v1/search', { body: { entity_type: 'contact', name: 'Test', limit: 50 } });
    const req = seen[0] as Request;
    expect(req.headers.has(IDEMPOTENCY_HEADER)).toBe(false);
    expect(req.headers.get(CSRF_HEADER)).toBe('tok');
    expect(req.url).toBe(`${ORIGIN}/v1/search`);
    expect(await req.json()).toEqual({ entity_type: 'contact', name: 'Test', limit: 50 });
  });

  it('an AI key is sent without an Idempotency-Key (the idempotency store would keep its fingerprint) and is never retried', async () => {
    const { client, seen, slept } = fake([
      { status: 429, headers: { 'retry-after': '1' }, body: problem('rate_limited', 429) },
    ]);
    sessionStore.set(session);
    const r = await client.PUT('/v1/ai/keys/{provider}', {
      params: { path: { provider: 'openai' } },
      body: { key: 'sk-test-not-a-real-key', accept_disclosure: true },
    });
    expect(r.response.status).toBe(429);
    expect(seen).toHaveLength(1);
    expect(slept).toEqual([]);
    expect(seen[0]?.headers.has(IDEMPOTENCY_HEADER)).toBe(false);
    expect(seen[0]?.headers.get(CSRF_HEADER)).toBe('tok');
    expect(seen[0]?.url).toBe(`${ORIGIN}/v1/ai/keys/openai`);
  });

  it('the held-records search is audited by the server: no Idempotency-Key, and a 429 is answered at once, never retried', async () => {
    const busy = { status: 429, body: problem('rate_limited', 429), headers: { 'retry-after': '1' } };
    const { client, seen } = fake([busy, { status: 200, body: { data: [], next_cursor: null } }]);
    sessionStore.set(session);
    const r = await client.POST('/v1/search/held', {
      body: { entity_type: 'contact', name: 'Test', limit: 50 },
    });
    expect(r.response.status).toBe(429);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.has(IDEMPOTENCY_HEADER)).toBe(false);
  });

  it('a key the caller chose (a person pressing Save again) is kept', async () => {
    const { client, seen } = fake([]);
    // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
    await (client as any).POST('/v1/patients', { body: {}, headers: { [IDEMPOTENCY_HEADER]: 'k-1' } });
    expect(seen[0]?.headers.get(IDEMPOTENCY_HEADER)).toBe('k-1');
  });

  it('state changes carry the CSRF token of the session; reads do not need it', async () => {
    const { client, seen } = fake([]);
    sessionStore.set(session);
    await client.POST('/v1/auth/logout');
    await client.GET('/v1/locations');
    expect(seen[0]?.headers.get(CSRF_HEADER)).toBe('tok');
    expect(seen[1]?.headers.has(CSRF_HEADER)).toBe(false);
  });

  it('PATCH without If-Match is refused before any request is sent', async () => {
    const { client, seen } = fake([]);
    // biome-ignore lint/suspicious/noExplicitAny: edit routes the contract does not have yet
    const c = client as any;
    await expect(c.PATCH('/v1/patients/{id}', { params: { path: { id: 'x' } }, body: {} })).rejects.toThrow(
      /If-Match/,
    );
    expect(seen).toHaveLength(0);
    await c.PATCH('/v1/patients/{id}', {
      params: { path: { id: 'x' } },
      body: {},
      headers: { 'If-Match': '"3"' },
    });
    expect(seen[0]?.headers.get('If-Match')).toBe('"3"');
  });

  // The server runs every create, edit, action and unlink through one pipeline that requires an Idempotency-Key
  // (src/platform/http/idempotency.ts readKey), and no DELETE in api/openapi.yaml takes If-Match (M1-18c1).
  it('an edit (PATCH) and an unlink (DELETE) get an Idempotency-Key, and a DELETE needs no If-Match', async () => {
    const { client, seen } = fake([]);
    // biome-ignore lint/suspicious/noExplicitAny: routes the contract does not have under these names
    const c = client as any;
    await c.PATCH('/v1/patients/{id}', {
      params: { path: { id: 'x' } },
      body: {},
      headers: { 'If-Match': '"3"' },
    });
    await c.DELETE('/v1/patients/{id}/links/{linkId}', { params: { path: { id: 'x', linkId: 'y' } } });
    expect(seen.map((r) => r.method)).toEqual(['PATCH', 'DELETE']);
    for (const r of seen) expect(r.headers.get(IDEMPOTENCY_HEADER)).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[1]?.headers.has('If-Match')).toBe(false);
  });

  it('two edits get two different keys, and a key the caller chose is kept on an edit too', async () => {
    const { client, seen } = fake([]);
    // biome-ignore lint/suspicious/noExplicitAny: routes the contract does not have under these names
    const c = client as any;
    const opts = { params: { path: { id: 'x' } }, body: {}, headers: { 'If-Match': '"3"' } };
    await c.PATCH('/v1/patients/{id}', opts);
    await c.PATCH('/v1/patients/{id}', opts);
    await c.PATCH('/v1/patients/{id}', {
      ...opts,
      headers: { ...opts.headers, [IDEMPOTENCY_HEADER]: 'k-9' },
    });
    const keys = seen.map((r) => r.headers.get(IDEMPOTENCY_HEADER));
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe('k-9');
  });

  it('an edit that fails on the network is retried with the same key and the same If-Match', async () => {
    const { client, seen } = fake([new TypeError('network'), { status: 200, body: {} }]);
    // biome-ignore lint/suspicious/noExplicitAny: routes the contract does not have under these names
    await (client as any).PATCH('/v1/patients/{id}', {
      params: { path: { id: 'x' } },
      body: { a: 1 },
      headers: { 'If-Match': '"3"' },
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.headers.get(IDEMPOTENCY_HEADER)).toBe(seen[1]?.headers.get(IDEMPOTENCY_HEADER));
    expect(seen[1]?.headers.get('If-Match')).toBe('"3"');
  });

  it('every request goes to the app’s own origin', async () => {
    const { client, seen } = fake([]);
    await client.GET('/v1/locations');
    expect(new URL(seen[0]?.url ?? '').origin).toBe(ORIGIN);
  });
});

describe('retries (PADR-013)', () => {
  it('409 request_in_progress and 429 wait Retry-After and retry with the same key', async () => {
    const { client, seen, slept } = fake([
      { status: 409, body: problem('request_in_progress', 409), headers: { 'retry-after': '2' } },
      { status: 429, body: problem('rate_limited', 429), headers: { 'retry-after': '1' } },
      { status: 201, body: { id: 'p1' } },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
    const r = await (client as any).POST('/v1/patients', { body: { n: 1 } });
    expect(r.response.status).toBe(201);
    expect(slept).toEqual([2000, 1000]);
    const keys = seen.map((s) => s.headers.get(IDEMPOTENCY_HEADER));
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(await Promise.all(seen.map((s) => s.text()))).toEqual(Array(3).fill('{"n":1}'));
  });

  it('no other 4xx is retried: 409 slot_conflict, 412, 422, 400', async () => {
    for (const [code, status] of [
      ['slot_conflict', 409],
      ['stale', 412],
      ['idempotency_key_reused', 422],
      ['bad_request', 400],
    ] as const) {
      const { client, seen } = fake([{ status, body: problem(code, status) }]);
      // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
      const r = await (client as any).POST('/v1/patients', { body: {} });
      expect(`${code} ${r.response.status} ${seen.length}`).toBe(`${code} ${status} 1`);
    }
  });

  it('a network failure of a keyed write is retried with the same key (a timeout is "unknown")', async () => {
    const { client, seen } = fake([new TypeError('network'), { status: 201, body: {} }]);
    // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
    await (client as any).POST('/v1/patients', { body: {} });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.headers.get(IDEMPOTENCY_HEADER)).toBe(seen[1]?.headers.get(IDEMPOTENCY_HEADER));
  });

  it('a network failure of an unkeyed action (sign-in) is not retried: a code works once', async () => {
    const { client, seen } = fake([new TypeError('network')]);
    await expect(
      client.POST('/v1/auth/session', { body: { email: 'a@example.invalid', code: '123456' } }),
    ).rejects.toThrow('network');
    expect(seen).toHaveLength(1);
  });

  it('a 429 on sign-in is answered at once, so the person sees how long to wait', async () => {
    const { client, seen, slept } = fake([
      { status: 429, body: problem('rate_limited', 429), headers: { 'retry-after': '60' } },
    ]);
    const r = await client.POST('/v1/auth/session', { body: { email: 'a@example.invalid', code: '123456' } });
    expect(r.response.status).toBe(429);
    expect(seen).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('gives up after four attempts and returns the last answer', async () => {
    const busy = { status: 429, body: problem('rate_limited', 429), headers: { 'retry-after': '1' } };
    const { client, seen } = fake([busy, busy, busy, busy, busy]);
    const r = await client.GET('/v1/locations');
    expect(r.response.status).toBe(429);
    expect(seen).toHaveLength(4);
  });
});

describe('errors and the session', () => {
  it('unwrap throws an ApiError with code, field errors, correlation id and Retry-After', async () => {
    const { client } = fake([
      {
        status: 400,
        body: { ...problem('bad_request', 400), errors: [{ field: 'email', code: 'format' }] },
        headers: { 'x-correlation-id': 'c-1' },
      },
    ]);
    const e = await client
      .POST('/v1/auth/code', { body: { email: 'x' } })
      .then(unwrap)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    const err = e as ApiError;
    expect([err.status, err.code, err.correlationId]).toEqual([400, 'bad_request', 'c-1']);
    expect(err.fieldErrors).toEqual([{ field: 'email', code: 'format' }]);
    expect(Object.keys(err.toProblemDetails().errors ?? {})).toEqual(['email']);
  });

  it('412 is a stale edit the screen can show as a version conflict', async () => {
    const { client } = fake([{ status: 412, body: problem('precondition_failed', 412) }]);
    // biome-ignore lint/suspicious/noExplicitAny: edit routes the contract does not have yet
    const e = await (client as any)
      .PATCH('/v1/patients/{id}', { params: { path: { id: 'x' } }, body: {}, headers: { 'If-Match': '"1"' } })
      .then(unwrap)
      .catch((x: unknown) => x);
    expect((e as ApiError).isStale).toBe(true);
  });

  it('a 401 outside sign-in ends the session; a wrong sign-in code does not', async () => {
    const { client, onSessionEnded } = fake([
      { status: 401, body: problem('unauthenticated', 401) },
      { status: 401, body: problem('unauthenticated', 401) },
    ]);
    await client.POST('/v1/auth/session', { body: { email: 'a@example.invalid', code: '000000' } });
    expect(onSessionEnded).not.toHaveBeenCalled();
    await client.GET('/v1/locations');
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('M10-19: a held read raises the policy hold, an answered read ends it, a held write does not raise it', async () => {
    const { client, onPolicyHold } = fake([
      { status: 403, body: problem('second_factor_required', 403) },
      { status: 200, body: { data: [] } },
      { status: 403, body: problem('second_factor_required', 403) },
    ]);
    await client.GET('/v1/locations');
    expect(onPolicyHold).toHaveBeenLastCalledWith(true);
    await client.GET('/v1/locations');
    expect(onPolicyHold).toHaveBeenLastCalledWith(false);
    onPolicyHold.mockClear();
    sessionStore.set(session);
    await client.POST('/v1/operator-access-requests/{id}/approve', {
      params: { path: { id: 'x' } },
      body: {},
    } as never);
    expect(onPolicyHold).not.toHaveBeenCalledWith(true);
  });

  // M10-13b fix round 1: the invite link's 401 means "link not valid", not "the session ended" (it would send the page
  // to sign-in and clear state); the two invite routes carry no Idempotency-Key (a repeat is safe by design: a newer
  // invite voids the older link), while an ordinary POST still does.
  it('a 401 from the invite link does not end the session; a 401 from an ordinary route does', async () => {
    const { client, onSessionEnded } = fake([
      { status: 401, body: problem('unauthenticated', 401) },
      { status: 401, body: problem('unauthenticated', 401) },
    ]);
    await client.POST('/v1/auth/invite', { body: { token: 'i1.test.token' } });
    expect(onSessionEnded).not.toHaveBeenCalled();
    await client.GET('/v1/roles');
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('neither invite route sends an Idempotency-Key; an ordinary keyed POST still does', async () => {
    const { client, seen } = fake([]);
    sessionStore.set(session);
    await client.POST('/v1/auth/invite', { body: { token: 'i1.test.token' } });
    await client.POST('/v1/memberships/invites', { body: { email: 'a@example.invalid' } });
    // biome-ignore lint/suspicious/noExplicitAny: a create route the contract does not have yet
    await (client as any).POST('/v1/patients', { body: {} });
    expect(seen.map((r) => r.headers.has(IDEMPOTENCY_HEADER))).toEqual([false, false, true]);
  });

  it('an unknown problem code is kept as it is (codes are additive)', async () => {
    const { client } = fake([{ status: 403, body: problem('some_future_code', 403) }]);
    const e = await client
      .GET('/v1/locations')
      .then(unwrap)
      .catch((x: unknown) => x);
    expect((e as ApiError).code).toBe('some_future_code');
  });
});
