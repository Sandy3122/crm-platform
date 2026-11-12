// UI1-08: Settings > Account > Profile in a real browser. Read only: when this sign-in ends and how to sign out, and
// the honest note that name, e-mail and language are not available yet. No secret on the page (the CSRF token, the
// tenant id), nothing stored in the browser, axe in light, dark and right-to-left. Synthetic data only.
import { expect, SESSION, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { mockApi } from './support/synthetic';

const PAGE = '/settings/account/profile';

test.describe('profile', () => {
  test('shows when the sign-in ends and says what is not available yet', async ({ page }) => {
    await mockApi(page, {});
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
    await expect(page.getByText('Ends at the latest')).toBeVisible();
    await expect(page.getByText(/2029|2030/).first()).toBeVisible(); // the session fixture ends 2030-01-01 UTC
    await expect(page.getByText('Your name, e-mail address and language cannot be shown or changed here yet.')).toBeVisible();
  });

  test('shows no secret and keeps nothing in the browser or the address', async ({ page }) => {
    await mockApi(page, {});
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
    const text = await page.getByRole('main').innerText();
    expect(text).not.toContain(SESSION.csrf_token);
    expect(text).not.toContain(SESSION.tenant_id);
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
  });

  test('Sign out ends the session on the server and goes to the sign-in screen', async ({ page }) => {
    await mockApi(page, {});
    let logoutCalls = 0;
    await page.route('**/v1/auth/logout', (route) => {
      logoutCalls += 1;
      return route.fulfill({ status: 204 });
    });
    // after the sign-out the server no longer knows the session, so the sign-in screen stays
    await page.route('**/v1/auth/session', (route) =>
      route.request().method() === 'GET' && logoutCalls > 0
        ? route.fulfill({ status: 401, json: { type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' } })
        : route.fallback(),
    );
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    expect(logoutCalls).toBe(1);
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`profile: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, {});
      await page.goto(PAGE);
      await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
