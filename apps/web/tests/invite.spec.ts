// M10-13b: the /invite page (PADR-071; server side M10-13a: POST /v1/auth/invite, 201 SessionStarted, one 401 for any
// refusal). Real browser against a mocked API. The link is `${origin}/invite#<token>`; the fragment never reaches the
// server, and the page must not keep it. CONTRACT the screen must meet (.orchestration/M10-13/03-plan.md, "13b"):
//   - route /invite, outside the signed-in redirect; reads location.hash, clears it at once (history.replaceState), so
//     neither the address bar, the title, browser storage nor any request URL ever holds the token;
//   - POST /v1/auth/invite {token} (the fragment without the "#"); 201 -> clearClientState() and the normal post-sign-in
//     page (the same as a code sign-in: "/", title "Today · CRM Platform");
//   - any 401 -> ONE state with role=alert and the text "This link is not valid" and a way to the sign-in page; the
//     screen never says whether the link was used, expired, voided or unknown.
// Two tests, within the budget (10 per screen); no theme, direction or wording repeats. Synthetic token and ids only.
import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';
import { SESSION } from './fixtures';
import { mockApi } from './support/synthetic';

const TOKEN = 'i1.01900000-0000-7000-8000-00000000a001.test-secret-0000000000000000';
const PROBLEM_401 = { type: 'about:blank', title: 'Unauthorized', status: 401, code: 'unauthenticated' };

/** A small fake of the /v1/auth routes. `answers` is what POST /v1/auth/invite replies, in turn. */
async function fakeInviteAuth(context: BrowserContext, answers: ('ok' | 'refused')[]) {
  const state = { signedIn: false, posts: [] as { body: unknown; csrf: string | undefined }[] };
  await context.route('**/v1/auth/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/v1/auth/session' && req.method() === 'GET')
      return state.signedIn ? route.fulfill({ json: SESSION }) : route.fulfill({ status: 401, json: PROBLEM_401 });
    if (path === '/v1/auth/invite' && req.method() === 'POST') {
      state.posts.push({ body: req.postDataJSON(), csrf: req.headers()['x-csrf-token'] });
      const answer = answers[state.posts.length - 1] ?? 'refused';
      if (answer === 'refused') return route.fulfill({ status: 401, json: PROBLEM_401 });
      state.signedIn = true;
      return route.fulfill({ status: 201, json: { status: 'signed_in', ...SESSION } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

const storageOf = (page: Page) => page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));

base.describe('invite page', () => {
  base('a valid link signs in and clears the fragment; no token stays in the address, title, storage or any request URL', async ({
    page,
    context,
  }) => {
    const auth = await fakeInviteAuth(context, ['ok']);
    await mockApi(page, {});
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await page.goto(`/invite#${TOKEN}`);
    await expect(page).toHaveURL(/\/$/); // the normal post-sign-in page
    await expect(page).toHaveTitle('Today · CRM Platform');
    expect(auth.posts).toHaveLength(1);
    expect(auth.posts[0]?.body).toEqual({ token: TOKEN });
    expect(page.url()).not.toContain('#');
    expect(page.url()).not.toContain('i1.');
    expect(urls.filter((u) => u.includes(TOKEN) || u.includes('test-secret'))).toEqual([]);
    expect(await page.evaluate(() => window.location.hash)).toBe('');
    expect(await storageOf(page)).not.toContain('test-secret');
    expect(await storageOf(page)).not.toContain(SESSION.csrf_token);
    // going back does not bring the link, and so a second redeem, back
    await page.goBack().catch(() => undefined);
    expect(page.url()).not.toContain('test-secret');
  });

  base('any 401 shows one "link not valid" state, clears the fragment, and does not sign in', async ({ page, context }) => {
    const auth = await fakeInviteAuth(context, ['refused']);
    await mockApi(page, {});
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await page.goto(`/invite#${TOKEN}`);
    const notice = page.getByRole('alert');
    await expect(notice).toContainText('This link is not valid');
    await expect(notice).toHaveCount(1);
    // not told why: no word of used, expired or voided
    await expect(page.locator('body')).not.toContainText(/expired|already used|voided|revoked/i);
    expect(auth.posts).toHaveLength(1);
    expect(page.url()).not.toContain('test-secret');
    expect(page.url()).toContain('/invite');
    expect(urls.filter((u) => u.includes('test-secret'))).toEqual([]);
    expect(await storageOf(page)).not.toContain('test-secret');
    // a signed-in screen stays out of reach: the session was never started
    await page.goto('/today');
    await expect(page).toHaveURL(/\/sign-in$/);
  });
});
