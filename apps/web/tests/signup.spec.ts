// M11-16 part C: the public signup pages (/signup), in a real browser against a mocked API (contract of M11-15:
// GET /v1/signup/options, POST /v1/signup/start 202, POST /v1/signup/verify 201 like sign-in). Written for the
// milestone close; not run per task. Four tests, within the budget. Synthetic values only; nothing here is a person.
import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';
import { SESSION } from './fixtures';
import { announcer, heard, recordAnnouncements } from './support/announcer';
import { mockApi } from './support/synthetic';

const PROBLEM_401 = { type: 'about:blank', title: 'Unauthorized', status: 401, code: 'unauthenticated' };
const OPTIONS = { countries: ['AE', 'IN', 'GB'], hosting_country: 'IN' };
const CLINIC = 'Test Dental Clinic';
const EMAIL = 'owner@example.test';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/**
 * A small fake of the signup routes and the session read. Each POST takes the next planned reply. Call it AFTER
 * `mockApi`: its catch-all (a page route) is tried before a context route, and a later page route is tried first.
 */
async function fakeSignup(page: Page, context: BrowserContext, plan: { start?: Reply[]; verify?: Reply[] } = {}) {
  const state = { signedIn: false, starts: [] as unknown[], verifies: [] as unknown[] };
  await page.route('**/v1/signup/options', (route) => route.fulfill({ json: OPTIONS }));
  await page.route('**/v1/signup/start', (route) => {
    state.starts.push(route.request().postDataJSON());
    const r = plan.start?.[state.starts.length - 1] ?? { status: 202, body: {} };
    return route.fulfill({ status: r.status, json: r.body ?? {}, headers: r.headers });
  });
  await page.route('**/v1/signup/verify', (route) => {
    state.verifies.push(route.request().postDataJSON());
    const r = plan.verify?.[state.verifies.length - 1] ?? { status: 201, body: SESSION };
    if (r.status === 201) state.signedIn = true;
    return route.fulfill({ status: r.status, json: r.body ?? PROBLEM_401, headers: r.headers });
  });
  await context.route('**/v1/auth/session', (route) =>
    route.request().method() === 'GET'
      ? state.signedIn
        ? route.fulfill({ json: SESSION })
        : route.fulfill({ status: 401, json: PROBLEM_401 })
      : route.fallback(),
  );
  await context.route('**/v1/auth/session/standing', (route) =>
    route.fulfill({ json: { tenant_state: 'active', tenant_mode: 'normal' } }),
  );
  return state;
}

async function fillDetails(page: Page, country = 'India') {
  await page.getByLabel('Clinic name').fill(CLINIC);
  await page.getByLabel('Your work e-mail').fill(EMAIL);
  await page.getByRole('button', { name: /Country/ }).click();
  await page.getByRole('option', { name: country }).click();
}

base.describe('signup pages', () => {
  base('details, then the code, then the app: country names from the server codes, hosting country in words, nothing personal kept', async ({
    page,
    context,
  }) => {
    await mockApi(page, {});
    const signup = await fakeSignup(page, context);
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await page.goto('/signup');
    await expect(page).toHaveTitle('Create your workspace · CRM Platform');
    await expect(page.getByText('Your data is stored in India.')).toBeVisible();
    await page.getByRole('button', { name: /Country/ }).click();
    await expect(page.getByRole('option')).toHaveCount(3); // only what the server offered
    await expect(page.getByRole('option', { name: 'United Arab Emirates' })).toBeVisible();
    await page.keyboard.press('Escape');

    await fillDetails(page, 'United Arab Emirates');
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByLabel('Code')).toBeVisible();
    expect(signup.starts).toEqual([{ clinic_name: CLINIC, email: EMAIL, country: 'AE' }]);
    await page.getByLabel('Code').fill('123456');
    await page.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page).toHaveURL(/\/$/);
    expect(signup.verifies).toEqual([{ clinic_name: CLINIC, email: EMAIL, country: 'AE', code: '123456' }]);

    expect(page.url()).not.toContain('owner');
    expect(await page.title()).not.toContain('Dental');
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(storage).not.toContain('owner@');
    expect(storage).not.toContain(CLINIC);
    expect(urls.filter((u) => u.includes('owner') || u.includes('Dental'))).toEqual([]);
  });

  base('refusals are in words: missing details, a country no longer offered, a rate limit with when to retry, a wrong code', async ({
    page,
    context,
  }) => {
    await mockApi(page, {});
    await fakeSignup(page, context, {
      start: [
        { status: 400, body: { code: 'validation', status: 400, errors: [{ field: 'country', code: 'not_offered' }] } },
        { status: 429, body: { code: 'rate_limited', status: 429 }, headers: { 'retry-after': '600' } },
        { status: 202 },
      ],
      verify: [{ status: 401 }],
    });
    await page.goto('/signup');
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByText('Enter the name of your clinic.')).toBeVisible();
    await expect(page.getByText('Enter your work e-mail address.')).toBeVisible();
    await expect(page.getByText('Choose the country your clinic is in.')).toBeVisible();

    await fillDetails(page);
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByText('We cannot open a workspace in that country yet')).toBeVisible();
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByRole('alert')).toContainText('Try again in 10 minutes');
    await page.getByRole('button', { name: 'Send code' }).click();
    await page.getByLabel('Code').fill('000000');
    await page.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page.getByText('That code is wrong, used or expired')).toBeVisible(); // on the Code field
    await expect(page.getByLabel('Code')).toBeFocused();
    // the way back keeps what was typed, in memory
    await page.getByRole('button', { name: 'Change details' }).click();
    await expect(page.getByLabel('Clinic name')).toHaveValue(CLINIC);
  });

  base('a refused "send a new code" is said in the summary, the old wrong-code message goes, focus moves to it', async ({
    page,
    context,
  }) => {
    await mockApi(page, {});
    await fakeSignup(page, context, {
      start: [
        { status: 202 },
        { status: 400, body: { code: 'validation', status: 400, errors: [{ field: 'country', code: 'not_offered' }] } },
      ],
      verify: [{ status: 401 }],
    });
    await page.clock.install();
    await page.goto('/signup');
    await fillDetails(page);
    await page.getByRole('button', { name: 'Send code' }).click();
    await page.getByLabel('Code').fill('000000');
    await page.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page.getByText('That code is wrong, used or expired')).toBeVisible();
    await page.clock.fastForward(31_000); // the resend wait is over
    await page.getByRole('button', { name: 'Send a new code' }).click();
    const summary = page.getByRole('alert');
    await expect(summary).toContainText('We cannot open a workspace in that country yet');
    await expect(summary).toContainText('Change details');
    await expect(summary).toBeFocused();
    await expect(page.getByText('That code is wrong, used or expired')).toHaveCount(0);
    await page.getByRole('button', { name: 'Change details' }).click();
    await expect(page.getByLabel('Clinic name')).toHaveValue(CLINIC);
  });

  base('an incomplete or refused code after Enter is announced in the live region, again on the same refusal', async ({
    page,
    context,
  }) => {
    await mockApi(page, {});
    await fakeSignup(page, context, { verify: [{ status: 401 }, { status: 401 }] });
    await page.goto('/signup');
    await expect(page.getByLabel('Clinic name')).toBeFocused();
    await recordAnnouncements(page);
    await page.keyboard.press('Enter'); // Enter in the field that is itself the first one missing
    await expect.poll(() => heard(page)).toEqual(['Enter the name of your clinic.']);
    await fillDetails(page);
    await page.getByRole('button', { name: 'Send code' }).click();
    await expect(page.getByLabel('Code')).toBeFocused();
    await expect(announcer(page)).toHaveCount(1); // in the page before any message arrives
    await recordAnnouncements(page);
    await page.keyboard.type('123');
    await page.keyboard.press('Enter');
    await expect.poll(() => heard(page)).toEqual(['Enter the 6-digit code from the e-mail.']);
    await page.keyboard.type('456');
    await page.keyboard.press('Enter');
    const refusal = /That code is wrong, used or expired/;
    await expect(announcer(page)).toHaveText(refusal);
    await page.keyboard.press('Enter'); // the same code again, refused again, said again
    await expect.poll(async () => (await heard(page)).filter((m) => refusal.test(m))).toHaveLength(2);
  });

  base('a refusal of the e-mail field by the server, after Enter in that field, is announced', async ({ page, context }) => {
    await mockApi(page, {});
    await fakeSignup(page, context, {
      start: [{ status: 400, body: { code: 'validation', status: 400, errors: [{ field: 'email', code: 'format' }] } }],
    });
    await page.goto('/signup');
    await page.getByLabel('Clinic name').fill(CLINIC);
    await page.getByRole('button', { name: /Country/ }).click();
    await page.getByRole('option', { name: 'India' }).click();
    await page.getByLabel('Your work e-mail').fill(EMAIL);
    await recordAnnouncements(page);
    await page.keyboard.press('Enter');
    await expect(page.getByLabel('Your work e-mail')).toBeFocused();
    await expect.poll(() => heard(page)).toEqual(['Check the format of this field.']);
  });

  base('sign-in and signup link to each other', async ({ page, context }) => {
    await mockApi(page, {});
    await fakeSignup(page, context);
    await page.goto('/sign-in');
    await page.getByRole('link', { name: 'Create a workspace' }).click();
    await expect(page).toHaveURL(/\/signup$/);
    await page.getByRole('link', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});
