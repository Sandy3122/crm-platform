// M17-16/17: a read-only session of one of the platform's operators shows its banner on every page (one spec), and the
// hand-off page takes the code out of the address before anything else. Screenshots (light, dark, right-to-left) are local
// only (git-ignored). The API is mocked; no server runs.
import AxeBuilder from '@axe-core/playwright';
import { expect, mockSignedIn, test } from './fixtures';

const LOOK_SESSION = {
  tenant_id: '01900000-0000-7000-8000-00000000a001',
  expires_at: '2030-01-01T00:00:00.000Z',
  csrf_token: 'test-csrf-token-0000000000000000000000000000',
  membership_id: '01900000-0000-7000-8000-00000000c001',
  operator_view: 'look',
};

for (const look of [
  { name: 'light', scheme: 'light' as const, rtl: false, view: 'look' },
  { name: 'dark', scheme: 'dark' as const, rtl: false, view: 'look' },
  { name: 'rtl', scheme: 'light' as const, rtl: true, view: 'look' },
  { name: 'support', scheme: 'light' as const, rtl: false, view: 'support' },
]) {
  test(`the operator banner shows on the page (${look.name})`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: look.scheme, viewport: { width: 1280, height: 800 } });
    if (look.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
    await mockSignedIn(context);
    await context.route('**/v1/auth/session', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ json: { ...LOOK_SESSION, operator_view: look.view } })
        : route.fallback(),
    );
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.locator(`[data-state="operator-${look.view}"]`)).toBeVisible();
    await expect(page.getByText('Operator console')).toBeVisible();
    if (look.name === 'light') {
      // one accessibility check for the screen (light, left to right)
      const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
      expect(r.violations.map((v) => v.id)).toEqual([]);
    }
    await page.screenshot({ path: `screenshots/operator-view-look-${look.name}.png` });
    await context.close();
  });
}

test('the hand-off page clears the code from the address and posts it in the body', async ({ page }) => {
  let body: unknown = null;
  await page.route('**/v1/auth/handoff', (route) => {
    body = route.request().postDataJSON();
    return route.fulfill({ status: 401, contentType: 'application/problem+json', body: '{"status":401,"code":"unauthenticated"}' });
  });
  await page.goto('/handoff#syntheticcodeabcdefghijklmnopqrstuvwxyzABCDEFG');
  await expect(page.getByText('This link is not valid')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  expect(body).toEqual({ code: 'syntheticcodeabcdefghijklmnopqrstuvwxyzABCDEFG' });
});
