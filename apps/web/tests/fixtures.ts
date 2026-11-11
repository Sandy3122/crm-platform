// Shared Playwright fixture: the staff screens need a session (router.tsx requireSession), so every page
// starts signed in against a mocked GET /v1/auth/session. Synthetic values only; no backend runs in these tests.
import { type BrowserContext, test as base, expect } from '@playwright/test';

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
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await mockSignedIn(context);
    await use(context);
  },
});

export { expect };
