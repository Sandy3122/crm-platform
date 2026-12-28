// The console's fetch client: the CSRF header, the one repeat after the authenticator prompt, and a 401 sending the
// person to sign-in. Synthetic values only; no network.
import { describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER, createOpsClient, NETWORK, OpsError, STEP_UP_CANCELLED } from './client.ts';

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

function harness(answers: Array<Response | Error>, opts: { stepUp?: boolean[] } = {}) {
  const sent: Sent[] = [];
  let csrf: string | null = 'tokenone';
  const stepUpAnswers = [...(opts.stepUp ?? [])];
  const onSessionEnded = vi.fn();
  const requestStepUp = vi.fn(async () => stepUpAnswers.shift() ?? false);
  const client = createOpsClient({
    fetch: async (url, init) => {
      sent.push({
        url,
        method: String(init.method),
        headers: { ...(init.headers as Record<string, string>) },
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = answers.shift();
      if (!next) throw new Error('no answer left');
      if (next instanceof Error) throw next;
      return next;
    },
    getCsrf: () => csrf,
    setCsrf: (token) => {
      csrf = token;
    },
    onSessionEnded,
    requestStepUp,
  });
  return { client, sent, onSessionEnded, requestStepUp, csrf: () => csrf };
}

const stepUpRequired = () =>
  json(403, { code: 'step_up_required', status: 403, stepUpRequired: true, title: 'Step-up' });

describe('ops fetch client: CSRF', () => {
  it('sends X-Ops-CSRF on every request that is not a read, and not on reads', async () => {
    const h = harness([json(200, { ok: true }), json(200, {}), new Response(null, { status: 204 })]);
    await h.client.get('/me');
    await h.client.post('/auth/code-request', { email: 'someone@example.test' });
    await h.client.request('DELETE', '/things/one');
    expect(h.sent[0]?.headers[CSRF_HEADER]).toBeUndefined();
    expect(h.sent[1]?.headers[CSRF_HEADER]).toBe('tokenone');
    expect(h.sent[2]?.headers[CSRF_HEADER]).toBe('tokenone');
    expect(h.sent.map((s) => s.url)).toEqual([
      '/ops/v1/me',
      '/ops/v1/auth/code-request',
      '/ops/v1/things/one',
    ]);
  });

  it('takes the token of the last answer that carried one', async () => {
    const h = harness([json(200, { csrfToken: 'tokentwo' }), json(200, {})]);
    await h.client.get('/auth/start');
    expect(h.csrf()).toBe('tokentwo');
    await h.client.post('/auth/code-verify', { email: 'someone@example.test', code: '123456' });
    expect(h.sent[1]?.headers[CSRF_HEADER]).toBe('tokentwo');
  });

  it('does not take a token from a refusal', async () => {
    const h = harness([json(400, { code: 'code_invalid', csrfToken: 'tokenbad' })]);
    await expect(h.client.post('/auth/code-verify', {})).rejects.toMatchObject({ code: 'code_invalid' });
    expect(h.csrf()).toBe('tokenone');
  });
});

describe('ops fetch client: step-up', () => {
  it('opens the prompt on 403 step_up_required and repeats the request once after a good code', async () => {
    const h = harness([stepUpRequired(), json(200, { done: true })], { stepUp: [true] });
    await expect(h.client.post('/businesses/b1/close', { reason: 'r' })).resolves.toEqual({ done: true });
    expect(h.requestStepUp).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({
      method: 'POST',
      url: '/ops/v1/businesses/b1/close',
      body: { reason: 'r' },
    });
    expect(h.sent[1]?.headers[CSRF_HEADER]).toBe('tokenone');
  });

  it('repeats only once: a second step_up_required goes back to the caller', async () => {
    const h = harness([stepUpRequired(), stepUpRequired()], { stepUp: [true, true] });
    await expect(h.client.post('/businesses/b1/close')).rejects.toMatchObject({
      status: 403,
      code: 'step_up_required',
    });
    expect(h.requestStepUp).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(2);
  });

  it('does not repeat when the prompt is closed without a code', async () => {
    const h = harness([stepUpRequired()], { stepUp: [false] });
    await expect(h.client.post('/businesses/b1/close')).rejects.toMatchObject({ code: STEP_UP_CANCELLED });
    expect(h.sent).toHaveLength(1);
  });

  it('never opens the prompt for the step-up call itself', async () => {
    const h = harness([stepUpRequired()], { stepUp: [true] });
    await expect(h.client.post('/auth/step-up', { code: '123456' })).rejects.toBeInstanceOf(OpsError);
    expect(h.requestStepUp).not.toHaveBeenCalled();
  });

  it('does not open the prompt for another 403', async () => {
    const h = harness([json(403, { code: 'role_forbidden' })], { stepUp: [true] });
    await expect(h.client.get('/team')).rejects.toMatchObject({ code: 'role_forbidden' });
    expect(h.requestStepUp).not.toHaveBeenCalled();
  });
});

describe('ops fetch client: 401', () => {
  it('a 401 outside sign-in ends the session (the app shows sign-in)', async () => {
    const h = harness([json(401, { code: 'session_required' })]);
    await expect(h.client.get('/me')).rejects.toMatchObject({ status: 401, code: 'session_required' });
    expect(h.onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('a 401 after the step-up repeat ends the session too', async () => {
    const h = harness([stepUpRequired(), json(401, { code: 'session_required' })], { stepUp: [true] });
    await expect(h.client.post('/businesses/b1/close')).rejects.toMatchObject({ status: 401 });
    expect(h.onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('a 401 during sign-in is the sign-in page’s own answer, not a session end', async () => {
    const h = harness([json(401, { code: 'session_required' })]);
    await expect(h.client.post('/auth/totp/verify', { code: '123456' })).rejects.toMatchObject({
      status: 401,
    });
    expect(h.onSessionEnded).not.toHaveBeenCalled();
  });
});

describe('ops fetch client: answers', () => {
  it('reads the stable code, the wait and the field problems of a refusal', async () => {
    const h = harness([
      json(429, { code: 'rate_limited', retryAfterSeconds: 30 }),
      json(422, { code: 'validation_failed', errors: [{ field: 'reason', code: 'required' }] }),
    ]);
    await expect(h.client.post('/auth/code-request', {})).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 30,
    });
    await expect(h.client.post('/x', {})).rejects.toMatchObject({
      errors: [{ field: 'reason', code: 'required' }],
    });
  });

  it('a failed network is one error with its own code and is not retried', async () => {
    const h = harness([new TypeError('offline')]);
    await expect(h.client.post('/auth/code-request', {})).rejects.toMatchObject({ status: 0, code: NETWORK });
    expect(h.sent).toHaveLength(1);
  });

  it('an answer without a body is undefined', async () => {
    const h = harness([new Response(null, { status: 204 })]);
    await expect(h.client.post('/auth/sign-out')).resolves.toBeUndefined();
  });
});
