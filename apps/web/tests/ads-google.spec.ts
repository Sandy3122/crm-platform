// M16-14a (part A): the Google card on Ads > Connections. What can hurt: a sign-in that starts with bad numbers, a second factor
// that is skipped, a Swap that goes without the version, a button that leads nowhere when this system has no Google client, and a
// way back from Google that leaves a code in the address. Synthetic data only; a page of our own stands in for Google.
import { expect, expectWrite, test } from './fixtures';
import { adWorld, conn, PAGE, platform, visitAds } from './support/ad-results';
import { expectNoSeriousViolations, fieldProblem, shot } from './support/forms';

const SECOND_FACTOR = /second factor verified in the last 10 minutes/;
const google = (over: Parameters<typeof platform>[1] = {}) => platform('google', { sending_available: true, ...over });
const googleConn = (n: number, over: Parameters<typeof conn>[1] = {}) =>
  conn(n, { platform: 'google', account_id: '1234567890', ...over });

test('Google not set up on this system: no sign-in button, a sentence, and the go-live points are there', async ({ browser }) => {
  const w = adWorld({ platforms: [platform('meta'), google({ warnings: ['google_sign_in_not_available'] })] });
  const page = await visitAds(browser, PAGE.connections, w);
  const card = page.locator('section[data-platform="google"]');
  await expect(card.locator('[data-hint="google-not-set-up"]')).toBeVisible();
  await expect(card.locator('[data-connect]')).toHaveCount(0);
  await expect(card.getByText(/developer token/i)).toHaveCount(0);
  await card.locator('details summary').click();
  await expect(card.locator('[data-check]')).toHaveCount(3);
  await expect(card.locator('[data-checklist="google"] a').first()).toHaveAttribute('rel', /noopener/);
});

test('Sign in with Google: numbers are checked first, a second factor is asked for, then Google opens; signing in again carries the version', async ({ browser }) => {
  const w = adWorld({ platforms: [platform('meta'), google()], stepUp: true });
  const page = await visitAds(browser, PAGE.connections, w);
  await page.locator('[data-connect="google-results"]').click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Google Ads account number').fill('12345');
  await sheet.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await sheet.getByLabel('Google Ads account number').fill('123-456-7890');
  await sheet.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(sheet.getByText(SECOND_FACTOR)).toBeVisible();
  w.stepUp = false;
  await sheet.getByLabel(/Manager account number/).fill('987 654 3210');
  await sheet.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page).toHaveURL(/accounts\.google\.com/);
  expectWrite(w.sent.at(-1), {
    method: 'POST',
    path: '/v1/ad-results/connections/google/sign-in',
    body: { account_id: '1234567890', login_account_id: '9876543210' },
  });
  expect(w.sent.at(-1)?.headers['if-match']).toBeUndefined();
  await page.context().close();

  // access ended: Sign in again, with the version of the connection that is shown; a colleague changed it first (412, Reload)
  const w2 = adWorld({
    platforms: [platform('meta'), google({ connections: [googleConn(7, { health: 'access_expired', health_code: 'expired', version: 3 })] })],
  });
  const page2 = await visitAds(browser, PAGE.connections, w2);
  await expect(page2.locator('[data-connection="google-results"] [data-connection-state="access_expired"]')).toBeVisible();
  const again = page2.locator('[data-connect="google-results"]');
  await expect(again).toHaveText(/Sign in again/);
  await again.click();
  const sheet2 = page2.getByRole('dialog');
  const mine = w2.platforms[1]?.connections[0];
  if (mine) mine.version = 4;
  await sheet2.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(sheet2.getByRole('button', { name: 'Reload' })).toBeVisible();
  expect(w2.sent.at(-1)?.headers['if-match']).toBe('"3"');
  await sheet2.getByRole('button', { name: 'Reload' }).click();
  await sheet2.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page2).toHaveURL(/accounts\.google\.com/);
  expect(w2.sent.at(-1)?.headers['if-match']).toBe('"4"');
});

test('The way back from Google: one calm message for each ending, the address is cleaned, focus is on the message', async ({ browser }) => {
  for (const back of ['connected', 'cancelled', 'failed', 'lists_refused'] as const) {
    const w = adWorld({ platforms: [platform('meta'), google({ connections: [googleConn(7)] })] });
    const page = await visitAds(browser, `${PAGE.connections}?google=${back}`, w);
    const note = page.locator(`[data-google-return="${back}"]`);
    await expect(note).toBeVisible();
    await expect(note).toBeFocused();
    if (back === 'connected') await expectNoSeriousViolations(page);
    await expect(page).toHaveURL(/\/ads\/connections$/);
    await note.getByRole('button', { name: 'Dismiss' }).click();
    await expect(note).toHaveCount(0);
    await page.context().close();
  }
  // an unknown value is ignored and also removed from the address
  const w = adWorld({ platforms: [platform('meta'), google()] });
  const page = await visitAds(browser, `${PAGE.connections}?google=something`, w);
  await expect(page).toHaveURL(/\/ads\/connections$/);
  await expect(page.locator('[data-google-return]')).toHaveCount(0);
});

const ACCOUNTS = [
  { id: '1112223334', name: 'Synthetic Group', manager: true, level: 0, login_account_id: null, test_account: false },
  { id: '5556667778', name: 'Synthetic Marina', manager: false, level: 1, login_account_id: '1112223334', test_account: false },
  { id: '9990001112', name: 'Synthetic Sandbox', manager: false, level: 1, login_account_id: '1112223334', test_account: true },
];
const ACTIONS = {
  '5556667778': {
    owner_id: '1112223334',
    data: [
      { id: '1', name: 'Booked visit', type: 'UPLOAD_CLICKS', category: 'BOOK_APPOINTMENT', counting_type: 'ONE_PER_CLICK', click_window_days: 90, warnings: ['counts_one_per_click'] },
      { id: '2', name: 'Phone call', type: 'AD_CALL', category: 'PHONE_CALL_LEAD', counting_type: 'MANY_PER_CLICK', click_window_days: 20, warnings: ['not_upload_clicks', 'short_click_window'] },
    ],
  },
};

test('Choose from a list: hidden when the server says lists are off; wider access, accounts, conversion actions, then Save with the version', async ({ browser }) => {
  const off = adWorld({ platforms: [platform('meta'), google()] });
  const none = await visitAds(browser, PAGE.connections, off);
  await expect(none.locator('[data-connect="google-results"]')).toBeVisible();
  await expect(none.locator('[data-list]')).toHaveCount(0);
  await none.context().close();

  const w = adWorld({
    lists: true,
    accounts: ACCOUNTS,
    actions: ACTIONS,
    stepUp: true,
    platforms: [platform('meta'), google({ connections: [googleConn(7, { version: 5 })] })],
  });
  const page = await visitAds(browser, PAGE.connections, w);
  await page.locator('[data-list="google-results"]').click();
  const sheet = page.getByRole('dialog');
  // one plain sentence about the wider access; the second factor is asked for, the person goes on
  await expect(sheet.getByText(/See, edit, create, and delete/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Continue to Google' }).click();
  await expect(sheet.getByText(SECOND_FACTOR)).toBeVisible();
  w.stepUp = false;
  await sheet.getByRole('button', { name: 'Continue to Google' }).click();
  await expect(page).toHaveURL(/accounts\.google\.com/);
  expectWrite(w.sent.at(-1), { method: 'POST', path: '/v1/ad-results/connections/google/sign-in', body: { wider: true } });
  expect(w.sent.at(-1)?.headers['if-match']).toBeUndefined();

  // back from Google with the wider access: the list opens at the accounts, and the address is clean
  await page.goto(`${PAGE.connections}?google=pick`);
  const list = page.getByRole('dialog');
  await expect(list.getByRole('radio')).toHaveCount(3);
  await expect(page).toHaveURL(/\/ads\/connections$/);
  await expect(list.getByText('Test account')).toBeVisible();
  await list.locator('[data-account="5556667778"]').click({ force: true });
  await list.getByRole('button', { name: 'Next' }).click();
  await expect(list.locator('[data-list-owner]')).toContainText('1112223334');
  await expect(list.locator('[data-action="2"]')).toContainText(/does not take results/);
  await expect(list.locator('[data-action="2"]')).toContainText(/under 30 days/);
  await expect(list.locator('[data-action="1"]')).toContainText(/one per click/);
  await expectNoSeriousViolations(page);
  w.stepUp = true;
  await list.getByRole('button', { name: 'Save account' }).click();
  await expect(list.getByText(SECOND_FACTOR)).toBeVisible();
  w.stepUp = false;
  await list.getByRole('button', { name: 'Save account' }).click();
  await expect(list.getByRole('status')).toContainText('Saved');
  const saved = w.sent.filter((s) => s.method === 'PUT').at(-1);
  expectWrite(saved, {
    method: 'PUT',
    path: '/v1/ad-results/connections/google/account',
    ifMatch: '"5"',
    body: { account_id: '5556667778', login_account_id: '1112223334' },
  });
});

test('Choose from a list when Google says no: the daily limit is told at once with its time, two-step needed, no access goes back to the first step; Cancel ends the pick', async ({ browser }) => {
  const w = adWorld({
    lists: true,
    accounts: ACCOUNTS,
    platforms: [platform('meta'), google({ connections: [googleConn(7)] })],
    listRefuse: (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '7200' },
        body: JSON.stringify({ type: 'about:blank', title: 'x', status: 429, code: 'rate_limited' }),
      }),
  });
  const page = await visitAds(browser, `${PAGE.connections}?google=pick`, w, { scheme: 'dark', rtl: true, viewport: { width: 390, height: 844 } });
  const list = page.getByRole('dialog');
  // answered at once, not after four waits of the client
  await expect(list.locator('[data-list-failure="text"]')).toContainText('2 hours', { timeout: 5_000 });
  await expect(list.locator('[data-list-failure="text"]')).toContainText('type the numbers');
  await shot(page, 'ad-google-list-limit-phone-dark-rtl');

  w.listRefuse = fieldProblem(400, [{ field: 'account_id', code: 'two_step_needed' }]);
  await list.getByRole('button', { name: 'Read again' }).click();
  await expect(list.locator('[data-list-failure="text"]')).toContainText('2-step verification');

  w.listRefuse = fieldProblem(400, [{ field: 'token', code: 'no_access' }]);
  await list.getByRole('button', { name: 'Read again' }).click();
  await expect(list.locator('[data-list-notice]')).toBeVisible();
  await expect(list.getByRole('button', { name: 'Continue to Google' })).toBeVisible();

  w.listRefuse = null;
  await list.getByRole('button', { name: 'Use my current sign-in instead' }).click();
  await expect(list.getByRole('radio')).toHaveCount(3);
  await list.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => w.sent.some((s) => s.method === 'DELETE' && s.path.endsWith('/google/pick'))).toBe(true);
});

test('Choose from a list: a 412 on Save then Reload takes the newest version; the same account under two managers saves the manager that was chosen', async ({ browser }) => {
  const twice = [
    ACCOUNTS[0],
    ACCOUNTS[1],
    { id: '4445556667', name: 'Synthetic Other Group', manager: true, level: 0, login_account_id: null, test_account: false },
    { ...ACCOUNTS[1], level: 1, login_account_id: '4445556667' },
  ];
  const w = adWorld({
    lists: true,
    accounts: twice,
    actions: ACTIONS,
    platforms: [platform('meta'), google({ connections: [googleConn(7, { version: 5 })] })],
  });
  const page = await visitAds(browser, `${PAGE.connections}?google=pick`, w);
  const list = page.getByRole('dialog');
  await expect(list.getByRole('radio')).toHaveCount(4);
  // Next with nothing chosen says what to do
  await list.getByRole('button', { name: 'Next' }).click();
  await expect(list.getByText('Choose an account')).toBeVisible();
  // the second row of the same account: its manager is the one that is saved
  await list.getByRole('radio').nth(3).click({ force: true });
  await list.getByRole('button', { name: 'Next' }).click();
  // a colleague changed the connection first
  const mine = w.platforms[1]?.connections[0];
  if (mine) mine.version = 6;
  await list.getByRole('button', { name: 'Save account' }).click();
  await expect(list.getByRole('button', { name: 'Reload' })).toBeVisible();
  expect(w.sent.at(-1)?.headers['if-match']).toBe('"5"');
  await list.getByRole('button', { name: 'Reload' }).click();
  await list.getByRole('button', { name: 'Save account' }).click();
  await expect(list.getByRole('status')).toContainText('Saved');
  expectWrite(w.sent.filter((s) => s.method === 'PUT').at(-1), {
    method: 'PUT',
    path: '/v1/ad-results/connections/google/account',
    ifMatch: '"6"',
    body: { account_id: '5556667778', login_account_id: '4445556667' },
  });
});

test('Choose from a list: Escape ends the pick like Cancel, and "Type the numbers instead" opens the numbers sheet', async ({ browser }) => {
  const w = adWorld({
    lists: true,
    accounts: ACCOUNTS,
    platforms: [platform('meta'), google({ connections: [googleConn(7)] })],
  });
  const page = await visitAds(browser, `${PAGE.connections}?google=pick`, w);
  await expect(page.getByRole('dialog').getByRole('radio')).toHaveCount(3);
  await page.keyboard.press('Escape');
  await expect.poll(() => w.sent.some((s) => s.method === 'DELETE' && s.path.endsWith('/google/pick'))).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.context().close();

  const w2 = adWorld({ lists: true, accounts: ACCOUNTS, platforms: [platform('meta'), google()] });
  const page2 = await visitAds(browser, `${PAGE.connections}?google=pick`, w2);
  const list = page2.getByRole('dialog');
  await expect(list.getByRole('radio')).toHaveCount(3);
  await list.getByRole('button', { name: 'Type the numbers instead' }).click();
  await expect(list.getByLabel('Google Ads account number')).toBeVisible();
  expect(w2.sent.some((s) => s.method === 'DELETE' && s.path.endsWith('/google/pick'))).toBe(true);
});
