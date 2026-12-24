// UI0-09: sign-in, sign-out and what the browser keeps (PADR-071, PADR-070 §7), against a mocked API.
import AxeBuilder from '@axe-core/playwright';
import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';
import { SESSION, test } from './fixtures';
import { announcer, heard, recordAnnouncements } from './support/announcer';
import { mockApi, notFound, page1 } from './support/synthetic';

// The record screens read the API. These tests look at titles and the return path, not at data, so every record
// call gets a fixed synthetic reply. Without it a record route would call the dev proxy (port 3000) and the result
// would depend on whatever answers there (a 401 there ends the session and sends the page to Today).
const answerRecords = (page: Page) =>
  mockApi(page, {
    '/v1/contacts': page1([]),
    '/v1/companies': page1([]),
    '/v1/inquiries': page1([]),
    '/v1/deals': page1([]),
    '/v1/tasks': page1([]),
    '/v1/contacts/:id': notFound,
  });

const EMAIL = 'mira.test@example.invalid';
const TENANT_B = '01900000-0000-7000-8000-00000000b002';

/** A small fake of the /v1/auth routes. `signedIn` decides GET /v1/auth/session. */
async function fakeAuth(
  context: BrowserContext,
  opts: { signedIn?: boolean; chooseTenant?: boolean; rateLimited?: boolean; codeRequests?: number[] } = {},
) {
  const state = {
    signedIn: opts.signedIn ?? false,
    logoutHeaders: null as Record<string, string> | null,
    codeRequests: 0,
    sessionChecks: 0,
    failSessionCheck: false,
  };
  await context.route('**/v1/auth/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    if (path === '/v1/auth/session' && method === 'GET') {
      state.sessionChecks++;
      if (state.failSessionCheck)
        return route.fulfill({ status: 503, json: { type: 'about:blank', title: 'x', status: 503, code: 'database_unavailable' } });
      return state.signedIn
        ? route.fulfill({ json: SESSION })
        : route.fulfill({ status: 401, json: { type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' } });
    }
    if (path === '/v1/auth/code') {
      state.codeRequests++;
      return route.fulfill({ status: 202, json: {} });
    }
    if (path === '/v1/auth/session' && method === 'POST') {
      const body = req.postDataJSON() as { code: string; tenant_id?: string };
      if (opts.rateLimited)
        return route.fulfill({
          status: 429,
          headers: { 'retry-after': '120' },
          json: { type: 'about:blank', title: 'x', status: 429, code: 'rate_limited' },
        });
      if (body.code !== '123456')
        return route.fulfill({ status: 401, json: { type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' } });
      if (opts.chooseTenant && !body.tenant_id)
        return route.fulfill({ json: { status: 'choose_tenant', tenant_ids: [SESSION.tenant_id, TENANT_B] } });
      state.signedIn = true;
      return route.fulfill({ status: 201, json: { status: 'signed_in', ...SESSION } });
    }
    if (path === '/v1/auth/logout') {
      state.logoutHeaders = req.headers();
      state.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

async function signInThroughUi(page: Page, code = '123456') {
  await page.goto('/sign-in');
  await page.getByLabel('Work e-mail').fill(EMAIL);
  await page.getByRole('button', { name: 'Send code' }).click();
  await page.getByLabel('Code').fill(code);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

// the same as signInThroughUi, but the live region is recorded from the code step on
async function recordAndSignIn(page: Page, code: string) {
  await page.goto('/sign-in');
  await page.getByLabel('Work e-mail').fill(EMAIL);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByLabel('Code')).toBeVisible();
  await recordAnnouncements(page);
  await page.getByLabel('Code').fill(code);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

base.describe('sign-in', () => {
  base('a staff screen without a session goes to sign-in', async ({ page, context }) => {
    await fakeAuth(context);
    await page.goto('/today');
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page).toHaveTitle('Sign in · CRM Platform');
  });

  base('the e-mailed code signs in; the address is never in the URL, title or browser storage', async ({
    page,
    context,
  }) => {
    await fakeAuth(context);
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await signInThroughUi(page);
    await expect(page).toHaveURL(/\/$/);
    await expect(page).toHaveTitle('Today · CRM Platform');
    expect(urls.filter((u) => u.includes(EMAIL) || u.includes('123456'))).toEqual([]);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(stored).not.toContain(EMAIL);
    expect(stored).not.toContain(SESSION.csrf_token);
    expect(await page.evaluate(() => document.cookie)).toBe(''); // the session cookie is HttpOnly
  });

  base('a wrong code shows one message and stays on the code step', async ({ page, context }) => {
    await fakeAuth(context);
    await signInThroughUi(page, '000000');
    await expect(page.getByText('That code is wrong, used or expired')).toBeVisible();
    await expect(page.getByLabel('Code')).toBeVisible();
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  base('a person in several organisations chooses one', async ({ page, context }) => {
    await fakeAuth(context, { chooseTenant: true });
    await signInThroughUi(page);
    await page.getByRole('button', { name: 'Organisation 2' }).click();
    await expect(page).toHaveURL(/\/$/);
  });
});

base.describe('sign-out', () => {
  base('sends the CSRF token, forgets the session and asks the server again next time', async ({
    page,
    context,
  }) => {
    const state = await fakeAuth(context, { signedIn: true });
    await page.goto('/today');
    await page.getByRole('button', { name: /account|user|profile/i }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    expect(state.logoutHeaders?.['x-csrf-token']).toBe(SESSION.csrf_token);
    const asked = page.waitForRequest((r) => r.url().endsWith('/v1/auth/session') && r.method() === 'GET');
    await page.goto('/today');
    await asked; // no copy of the old session was kept in the page
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  base('signing out in one tab sends the other open tabs to sign-in', async ({ context }) => {
    await fakeAuth(context, { signedIn: true });
    const one = await context.newPage();
    const two = await context.newPage();
    await one.goto('/today');
    await two.goto('/inbox');
    await one.getByRole('button', { name: /account|user|profile/i }).click();
    await one.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(two).toHaveURL(/\/sign-in$/);
  });
});

const TITLES: [string, string][] = [
  ['/', 'Today'],
  ['/today', 'Today'],
  ['/inbox', 'Inbox'],
  ['/calendar', 'Calendar'],
  ['/contacts', 'Contacts'],
  ['/companies', 'Companies'],
  ['/leads', 'Leads'],
  ['/deals', 'Deals'],
  ['/activities', 'Activities'],
  ['/reports', 'Reports'],
  ['/settings/workspace/locations', 'Locations'],
  ['/contacts/01900000-0000-7000-8000-00000000c001', 'Contact'],
  ['/contacts/01900000-0000-7000-8000-00000000c001/deals', 'Contact · Deals'],
  ['/no-such-page', 'Page not found'],
  ['/_mock/patient', 'Patient'],
  ['/_mock/inbox', 'Inbox'],
  ['/_mock/today', 'Today'],
  ['/_gallery', 'Gallery'],
];

test.describe('page titles', () => {
  for (const [path, name] of TITLES) {
    test(`${path} has the fixed title "${name}" and nothing from the screen`, async ({ page }) => {
      await answerRecords(page);
      await page.goto(path, { waitUntil: 'networkidle' });
      await expect(page).toHaveTitle(`${name} · CRM Platform`);
    });
  }
});

base.describe('sign-in states (ui-reviewer B1, S1-S7, S12)', () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const dir of ['ltr', 'rtl'] as const) {
      base(`every step has no accessibility violations (${scheme}, ${dir})`, async ({ browser }) => {
        const context = await browser.newContext({ colorScheme: scheme });
        if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
        await fakeAuth(context, { chooseTenant: true });
        const page = await context.newPage();
        const scan = async (step: string) => {
          const r = await new AxeBuilder({ page }).analyze();
          expect(r.violations.map((v) => `${step}: ${v.id} ${v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`)).toEqual([]);
        };
        await page.goto('/sign-in');
        await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
        await scan('email');
        await page.getByLabel('Work e-mail').fill(EMAIL);
        await page.getByRole('button', { name: 'Send code' }).click();
        await page.getByLabel('Code').fill('000000');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await expect(page.getByText('That code is wrong, used or expired')).toBeVisible();
        await scan('code with error');
        await page.getByLabel('Code').fill('123456');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await expect(page.getByRole('button', { name: 'Organisation 1' })).toBeFocused();
        await scan('choose');
        await context.close();
      });
    }
  }

  base('keyboard only: type, Enter, type, Enter', async ({ page, context }) => {
    await fakeAuth(context);
    await page.goto('/sign-in');
    await expect(page.getByLabel('Work e-mail')).toBeFocused();
    await page.keyboard.type(EMAIL);
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Code')).toBeFocused();
    await page.keyboard.type('123456');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/$/);
  });

  base('Enter on an incomplete code explains what is missing and marks the field', async ({ page, context }) => {
    await fakeAuth(context);
    await page.goto('/sign-in');
    await expect(page.getByLabel('Work e-mail')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Enter your work e-mail address.')).toBeVisible();
    await page.getByLabel('Work e-mail').fill(EMAIL);
    await page.keyboard.press('Enter');
    await page.getByLabel('Code').fill('123');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Enter the 6-digit code from the e-mail.')).toBeVisible();
    await expect(page.getByLabel('Code')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Code')).toBeFocused();
  });

  base('a code refused or incomplete after Enter is announced in the live region, and again when it is refused again', async ({
    page,
    context,
  }) => {
    await fakeAuth(context);
    await page.goto('/sign-in');
    await page.getByLabel('Work e-mail').fill(EMAIL);
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Code')).toBeFocused();
    await expect(announcer(page)).toHaveCount(1); // in the page before any message arrives
    await recordAnnouncements(page);
    await page.keyboard.type('123');
    await page.keyboard.press('Enter');
    await expect.poll(() => heard(page)).toEqual(['Enter the 6-digit code from the e-mail.']);
    await page.keyboard.type('000'); // 123000 is not the code the fake accepts
    await page.keyboard.press('Enter');
    const refusal = 'That code is wrong, used or expired. Check it or ask for a new one.';
    await expect(announcer(page)).toHaveText(refusal);
    await page.keyboard.press('Enter'); // the same code again: the same refusal, said again
    await expect.poll(async () => (await heard(page)).filter((m) => m === refusal)).toHaveLength(2);
  });

  base('a refused code after a button press is read once, from the field, not also from the live region', async ({
    page,
    context,
  }) => {
    await fakeAuth(context);
    await page.clock.install();
    await recordAndSignIn(page, '000000');
    await expect(page.getByLabel('Code')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Code')).toBeFocused(); // the refusal has been handled: the focus is on the field
    await page.clock.runFor(1_000); // far past the moment the live region would have spoken
    expect(await heard(page)).toEqual([]);
  });

  base('Enter on an empty e-mail is announced; a refused address after a button press moves focus to the summary', async ({
    page,
    context,
  }) => {
    await fakeAuth(context);
    await page.goto('/sign-in');
    await expect(page.getByLabel('Work e-mail')).toBeFocused();
    await recordAnnouncements(page);
    await page.keyboard.press('Enter');
    await expect.poll(() => heard(page)).toEqual(['Enter your work e-mail address.']);
    await context.route('**/v1/auth/code', (r) =>
      r.fulfill({ status: 400, json: { type: 'about:blank', title: 'x', status: 400, code: 'validation' } }),
    );
    await page.getByLabel('Work e-mail').fill(EMAIL);
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByRole('alert')).toContainText('Enter a valid e-mail address.');
    await expect(page.getByRole('alert')).toBeFocused();
  });

  base('the code step names the address; a wrong code marks the field invalid', async ({ page, context }) => {
    await fakeAuth(context);
    await signInThroughUi(page, '000000');
    await expect(page.getByText(EMAIL)).toBeVisible();
    await expect(page.getByLabel('Code')).toHaveAttribute('aria-invalid', 'true');
  });

  base('a new code clears the old error, says so, and waits before the next one', async ({ page, context }) => {
    const state = await fakeAuth(context);
    await page.clock.install();
    await signInThroughUi(page, '000000');
    await expect(page.getByRole('button', { name: /Send a new code \(\d+ s\)/ })).toBeDisabled();
    await page.clock.runFor(31_000);
    await page.getByRole('button', { name: 'Send a new code' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'We sent a new code' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByLabel('Code')).toBeFocused(); // the resend button is disabled again: the input takes the focus
    expect(state.codeRequests).toBe(2);
  });

  base('too many tries shows how long to wait at once, without a long spinner', async ({ page, context }) => {
    await fakeAuth(context, { rateLimited: true });
    const started = Date.now();
    await signInThroughUi(page);
    await expect(page.getByRole('alert')).toContainText('Try again in 120 seconds');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  base('no network shows the offline message', async ({ page, context }) => {
    await fakeAuth(context);
    await page.goto('/sign-in');
    await context.route('**/v1/auth/code', (r) => r.abort('internetdisconnected'));
    await page.getByLabel('Work e-mail').fill(EMAIL);
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByRole('alert')).toContainText('could not reach the server');
  });

  base('after signing in, the person returns to the screen they asked for', async ({ page, context }) => {
    await fakeAuth(context);
    await answerRecords(page);
    await page.goto('/contacts');
    await expect(page).toHaveURL(/\/sign-in$/);
    await page.getByLabel('Work e-mail').fill(EMAIL);
    await page.getByRole('button', { name: 'Send code' }).click();
    await page.getByLabel('Code').fill('123456');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/contacts$/);
  });

  base('the session check shows a calm message, then a retry when the server fails', async ({ page, context }) => {
    const state = await fakeAuth(context, { signedIn: true });
    state.failSessionCheck = true;
    await page.goto('/today');
    await expect(page.getByRole('heading', { name: 'We could not check your session' })).toBeVisible();
    state.failSessionCheck = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('navigation').first()).toBeVisible();
    expect(state.sessionChecks).toBeGreaterThanOrEqual(2);
  });

  base('someone already signed in who opens /sign-in goes to the app', async ({ page, context }) => {
    await fakeAuth(context, { signedIn: true });
    await page.goto('/sign-in');
    await expect(page).toHaveURL(/\/$/);
  });
});
