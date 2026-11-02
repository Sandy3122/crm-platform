// Shared Playwright fixture: the staff screens need a session (router.tsx requireSession), so every page
// starts signed in against a mocked GET /v1/auth/session. Synthetic values only; no backend runs in these tests.
import { type BrowserContext, test as base, expect } from '@playwright/test';

export const SESSION = {
  tenant_id: '01900000-0000-7000-8000-00000000a001',
  expires_at: '2030-01-01T00:00:00.000Z',
  csrf_token: 'test-csrf-token-0000000000000000000000000000',
};

export async function mockSignedIn(context: BrowserContext): Promise<void> {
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
