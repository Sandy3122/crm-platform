// Shared Playwright fixture: the staff screens need a session (router.tsx requireSession), so every page
// starts signed in against a mocked GET /v1/auth/session. Synthetic values only; no backend runs in these tests.
import { type BrowserContext, test as base, expect, type Route } from '@playwright/test';
import type { Answer } from './support/synthetic';

export const SESSION = {
  tenant_id: '01900000-0000-7000-8000-00000000a001',
  expires_at: '2030-01-01T00:00:00.000Z',
  csrf_token: 'test-csrf-token-0000000000000000000000000000',
};

export async function mockSignedIn(context: BrowserContext): Promise<void> {
  // The default for any other API call: a fixed 500. No backend runs in these tests, and without this a call a test
  // forgot to mock would go to the dev proxy (port 3000) and depend on whatever answers there. Registered first, so
  // every other route (this file's session mock, a spec's own mocks) is tried before it.
  await context.route(/\/v1\/(?!auth\/)/, (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: JSON.stringify({ code: 'internal', status: 500, title: 'No backend in these tests' }),
    }),
  );
  await context.route('**/v1/auth/session', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: SESSION }) : route.fallback(),
  );
  // the workspace's standing: open (no bar), unless a spec answers otherwise
  await context.route('**/v1/auth/session/standing', (route) =>
    route.fulfill({ json: { tenant_state: 'active', tenant_mode: 'normal' } }),
  );
}

export const test = base.extend<{ _closeLeakedContexts: void }>({
  context: async ({ context }, use) => {
    await mockSignedIn(context);
    await use(context);
  },
  // M10-15: a context a test opens itself with `browser.newContext()` is not closed by Playwright: the `browser` fixture
  // lives as long as the worker, so the context (a live SPA with timers and polling) kept running until the worker
  // exited. Hundreds of them starved the GitHub runner until it was shut down. This closes, after each test, every
  // context that test opened, and only those (the built-in `context` is Playwright's own and closes itself).
  _closeLeakedContexts: [
    async ({ browser }, use) => {
      const before = new Set(browser.contexts());
      await use();
      const opened = browser.contexts().filter((c) => !before.has(c));
      await Promise.allSettled(opened.map((c) => c.close()));
    },
    { auto: true },
  ],
});

export { expect };

/* ---- writes (M1-18c1): what the browser actually sent is what the tests assert ---- */

/** A record read with its version as the strong ETag header, like the real API (`"3"`). */
export const etagged =
  (body: unknown, etag: string): Answer =>
  (route) =>
    route.fulfill({ status: 200, json: body, headers: { etag } });

/** One write the browser sent. Header names are lower-case (Playwright's own). */
export interface Sent {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** the parsed JSON body, or undefined when there was none */
  body: unknown;
}

/** Answers by HTTP method (a path such as /v1/companies has a GET list and a POST create). */
export const byMethod =
  (answers: Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', Answer>>): Answer =>
  (route) => {
    const answer = answers[route.request().method() as 'GET'];
    return answer ? answer(route) : route.fulfill({ status: 405, body: '' });
  };

/**
 * Wraps an answer so every non-GET request it sees is kept in `sent`, in order. `replies` (optional) answers the
 * 1st, 2nd... write in turn; after the last one `answer` is used.
 */
export function recordWrites(answer: Answer, replies: Answer[] = []): Answer & { sent: Sent[] } {
  const sent: Sent[] = [];
  const wrapped = (route: Route) => {
    const req = route.request();
    if (req.method() === 'GET') return answer(route);
    let body: unknown;
    try {
      body = req.postDataJSON() ?? undefined; // no body is null in Playwright
    } catch {
      body = undefined;
    }
    sent.push({ method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body });
    return (replies[sent.length - 1] ?? answer)(route);
  };
  return Object.assign(wrapped, { sent });
}

const UUID_V = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The contract of one write: method, path, a UUID Idempotency-Key, the CSRF token of the session, `If-Match` on a
 * PATCH (and on nothing else), a JSON body of exactly this shape. Returns the key for tests that compare keys.
 */
export function expectWrite(
  sent: Sent | undefined,
  want: { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; ifMatch?: string; body?: unknown },
): string {
  expect(sent, `a ${want.method} ${want.path} was sent`).toBeDefined();
  if (!sent) return '';
  expect(`${sent.method} ${sent.path}`).toBe(`${want.method} ${want.path}`);
  const key = sent.headers['idempotency-key'] ?? '';
  expect(key, 'Idempotency-Key is a UUID').toMatch(UUID_V);
  expect(sent.headers['x-csrf-token']).toBe(SESSION.csrf_token);
  // a PATCH always carries the version it read; another write only when the test says it must (a publish of the builder)
  if (want.method === 'PATCH' || want.ifMatch !== undefined) expect(sent.headers['if-match']).toBe(want.ifMatch);
  else expect(sent.headers['if-match'], `a ${want.method} sends no If-Match`).toBeUndefined();
  if ('body' in want) {
    expect(sent.headers['content-type']).toContain('application/json');
    expect(sent.body).toEqual(want.body);
  } else {
    // an action with no body (reopen a deal) and an unlink send none, and so no JSON content type
    expect(sent.body, `${want.method} ${want.path} sends no body`).toBeUndefined();
    expect(sent.headers['content-type'] ?? '').not.toContain('application/json');
  }
  return key;
}
