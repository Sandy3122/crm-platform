// M17-05: the operator sign-in flow in a real browser, with the ops API mocked at the network layer. Runs at the
// milestone close with the browser gate. What it guards: the CSRF header on every sign-in call, the QR code drawn in the
// page (no request leaves for an image), the address kept out of the URL, the title and browser storage, and the menu
// that follows the role.
import { expect, test } from '@playwright/test';
import { CSRF_PRE, CSRF_SESSION, CSRF_START, MANUAL_KEY, mockOpsApi } from './mock-api';

const ADDRESS = 'operator@example.test';

test.describe('operator sign-in', () => {
  test('first sign-in: e-mail code, authenticator set-up, then the owner menu', async ({ page, context }) => {
    const otherOrigins: string[] = [];
    context.on('request', (r) => {
      if (new URL(r.url()).host !== 'localhost:4180') otherOrigins.push(r.url());
    });
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp_enrol' });

    await page.goto('/businesses');
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();

    await page.getByLabel('Work e-mail').fill(ADDRESS);
    await page.getByRole('button', { name: 'Send code' }).click();
    const codeField = page.getByLabel('Code from the e-mail');
    await expect(codeField).toBeVisible();
    // the address is not shown again after the request
    await expect(page.getByText(ADDRESS)).toHaveCount(0);

    // a wrong code is said on the field, and the person can try again
    await codeField.fill('111111');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('That code is wrong, used or expired.', { exact: false })).toBeVisible();
    await codeField.fill('246810');
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Set up your authenticator app' })).toBeFocused();
    const qr = page.getByRole('img', { name: 'QR code for your authenticator app' });
    await expect(qr).toBeVisible();
    expect(await qr.evaluate((el) => el.tagName.toLowerCase())).toBe('svg');
    await expect(page.getByTestId('manual-key')).toHaveText(MANUAL_KEY.replace(/(.{4})(?=.)/g, '$1 '));

    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Finish setup and sign in' }).click();

    await expect(page).toHaveURL(/\/$/);
    const menu = page.getByRole('navigation', { name: 'Console' });
    await expect(menu.getByRole('link')).toHaveText([
      'Home',
      'Businesses',
      'People',
      'Money',
      'Notices',
      'Our team',
      'Platform',
      'System health',
      'Activity log',
    ]);
    await expect(menu.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');

    // every call that is not a read carried the token of the answer before it
    const posts = sent.filter((r) => r.method() !== 'GET');
    const token = (path: string) =>
      posts.find((r) => r.url().endsWith(path))?.headers()['x-ops-csrf'] ?? 'missing';
    expect(token('/auth/code-request')).toBe(CSRF_START);
    expect(token('/auth/totp/enrol/start')).toBe(CSRF_PRE);
    expect(token('/auth/totp/enrol/confirm')).toBe(CSRF_PRE);
    expect(posts.every((r) => r.headers()['x-ops-csrf'])).toBe(true);

    // nothing personal outside the page's memory, and nothing sent anywhere else
    expect(page.url()).not.toContain('example.test');
    expect(await page.title()).toBe('Home · Operator console');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
      values: Object.values(localStorage).join(' '),
      cookies: document.cookie,
      worker: 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null,
    }));
    expect(stored.local.every((k) => k === 'crm-theme' || k === 'crm-ops-locale')).toBe(true);
    expect(stored.session).toEqual([]);
    expect(stored.values).not.toContain('example.test');
    expect(stored.values).not.toContain(MANUAL_KEY);
    expect(stored.cookies).toBe('');
    expect(stored.worker).toBeNull();
    expect(otherOrigins).toEqual([]);

    // sign-out sends the session's token, ends the session and comes back to sign-in
    await page.getByRole('button', { name: 'Sign out' }).first().click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByText('You are signed out.')).toBeVisible();
    expect(sent.find((r) => r.url().endsWith('/auth/sign-out'))?.headers()['x-ops-csrf']).toBe(CSRF_SESSION);
  });

  test('a support operator signs in with the authenticator code and sees only their menu', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp' });
    await page.goto('/sign-in');
    await page.getByLabel('Work e-mail').fill(ADDRESS);
    await page.getByRole('button', { name: 'Send code' }).click();
    await page.getByLabel('Code from the e-mail').fill('246810');
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByLabel('Authenticator code').fill('000000');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('That code is not right.', { exact: false })).toBeVisible();
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Sign in' }).click();

    const menu = page.getByRole('navigation', { name: 'Console' });
    await expect(menu.getByRole('link')).toHaveText(['Home', 'Businesses', 'People', 'Notices', 'System health']);
    // a typed address of a page the role does not have: the no-permission state, not the page
    await page.goto('/money');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });
});
