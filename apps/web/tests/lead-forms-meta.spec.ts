// M5-09, the Meta Pages half of the Lead forms settings: the list and its states, every health kind, connect (checks, the
// exact body, the token never kept), following an asynchronous request to its end, every failure code in words, pause,
// resume, reconnect, remove (and a remove Meta did not confirm), and the default Location (If-Match, 412 and Reload).
// Synthetic data only; the access token is a marker that must be found nowhere afterwards.
import type { Locator, Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { storageText } from './support/forms';
import { metaId, metaPage, TOKEN, visit, world } from './support/lead-forms';
import { location, refuse, slow } from './support/synthetic';

const BASE = '/v1/integrations/lead-ads/pages';
/** What a locator says, without the invisible marks that keep a Page name's direction inside a sentence. */
const said = (loc: Locator) => expect.poll(async () => ((await loc.first().textContent()) ?? '').replace(/[\u2066-\u2069]/g, ''));
const section = (page: Page) => page.locator('[data-section="meta"]');
const rowOf = (page: Page, n: number) => section(page).locator(`li[data-page-id="${metaId(n)}"]`);

async function openConnect(page: Page) {
  await section(page).getByRole('button', { name: 'Connect a Facebook Page' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Connect a Facebook Page' });
  await expect(dialog.getByLabel('Page ID')).toBeFocused();
  return dialog;
}

async function fillConnect(dialog: ReturnType<Page['getByRole']>, over: { id?: string; name?: string; token?: string } = {}) {
  await dialog.getByLabel('Page ID').fill(over.id ?? '123456789');
  await dialog.getByLabel('Page name').fill(over.name ?? 'Synthetic Clinic Page');
  await dialog.getByLabel('Page access token').fill(over.token ?? TOKEN);
}

async function expectNoTokenAnywhere(page: Page) {
  expect(await storageText(page)).not.toContain(TOKEN);
  expect(page.url()).not.toContain(TOKEN);
  expect(await page.title()).not.toContain(TOKEN);
  expect(await page.content()).not.toContain(TOKEN);
}

test.describe('the list and its states', () => {
  test('lists a Page with its name, id, health, last check, default Location and connection date', async ({ browser }) => {
    const page = await visit(browser, world());
    const row = rowOf(page, 1);
    await expect(row.locator('[data-page-name]')).toHaveText('Test Page 1');
    await expect(row).toContainText('100000000001');
    await expect(row.locator('[data-health="healthy"]').first()).toHaveText('Healthy');
    await expect(row.locator('[data-fact="location"]')).toHaveText(location().name);
    await expect(row.locator('[data-fact="last-success"]')).toContainText('2030');
    await expect(section(page)).toHaveAttribute('data-meta-state', 'list');
    await expect(section(page).getByRole('heading', { name: 'Meta Pages', level: 2 })).toBeVisible();
  });

  test('says "No successful check yet" and "None chosen" for a new Page', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [metaPage(1, { last_success_at: null, default_location_id: null })] }));
    await expect(rowOf(page, 1).locator('[data-fact="last-success"]')).toHaveText('No successful check yet');
    await expect(rowOf(page, 1).locator('[data-fact="location"]')).toHaveText('None chosen');
  });

  test('tells every health in words and what to do, never by colour alone', async ({ browser }) => {
    const page = await visit(
      browser,
      world({
        pages: [
          metaPage(1),
          metaPage(2, { health: 'token_rejected' }),
          metaPage(3, { health: 'no_lead_access' }),
          metaPage(4, { status: 'paused' }),
          metaPage(5, { status: 'paused', health: 'token_rejected' }),
        ],
      }),
    );
    await expect(rowOf(page, 1).locator('[data-health="healthy"]').first()).toBeVisible();
    await expect(rowOf(page, 2)).toContainText('Needs reconnecting');
    await expect(rowOf(page, 2).locator('[data-callout="health-token_rejected"]')).toContainText('Meta refused the saved access token');
    await expect(rowOf(page, 2).locator('[data-callout="health-token_rejected"]')).toContainText('Reconnect it with a new access token');
    await expect(rowOf(page, 3)).toContainText('No access to');
    await expect(rowOf(page, 3).locator('[data-callout]')).toContainText('Leads Access Manager');
    await expect(rowOf(page, 4)).toContainText('Paused');
    await expect(rowOf(page, 4).locator('[data-callout="health-paused"]')).toContainText('kept but not added to the CRM');
    // a problem that needs an action outranks "paused"
    await expect(rowOf(page, 5)).toHaveAttribute('data-health', 'token_rejected');
    await expect(rowOf(page, 5).getByRole('button', { name: /^Resume/ })).toBeVisible();
    // a Page that needs a new token has Reconnect as its main button; a healthy one does not
    await expect(rowOf(page, 1).getByRole('button', { name: /^Pause/ })).toBeVisible();
    await expect(rowOf(page, 1).getByRole('button', { name: /^Resume/ })).toHaveCount(0);
    await expect(rowOf(page, 4).getByRole('button', { name: /^Pause/ })).toHaveCount(0);
  });

  test('empty: says what a Page is for and offers to connect one', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [] }));
    const empty = section(page).locator('[data-state="empty"]');
    await expect(empty).toContainText('No Facebook Page connected');
    await expect(empty.getByRole('button', { name: 'Connect a Facebook Page' })).toBeVisible();
    await expect(section(page)).toHaveAttribute('data-meta-state', 'empty');
    // the website forms are not affected
    await expect(page.locator('li[data-form-id]')).toHaveCount(1);
  });

  test('loading: a skeleton, then the list', async ({ browser }) => {
    const page = await visit(browser, world(), {}, { [BASE]: slow(1500, (route) => route.fulfill({ json: { data: [metaPage(1)] } })) });
    await expect(section(page).locator('[data-state="loading"]')).toBeVisible();
    await expect(rowOf(page, 1)).toBeVisible();
  });

  test('a read that fails shows the error with Try again, which reads again', async ({ browser }) => {
    const w = world({ readRefuse: { pages: refuse(500, 'internal', 'x') } });
    const page = await visit(browser, w);
    await expect(section(page).locator('[data-state="error"]')).toBeVisible();
    await expect(page.locator('li[data-form-id]')).toHaveCount(1);
    delete w.readRefuse.pages;
    await section(page).getByRole('button', { name: /try again/i }).click();
    await expect(rowOf(page, 1)).toBeVisible();
  });

  test('a refused read (403) says the person may not see it, inside this section only', async ({ browser }) => {
    const page = await visit(browser, world({ readRefuse: { pages: refuse(403, 'forbidden', 'x') } }));
    await expect(section(page).locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(section(page).getByRole('button', { name: 'Connect a Facebook Page' })).toHaveCount(0);
    await expect(page.locator('li[data-form-id]')).toHaveCount(1);
  });

  test('the title and the address name no Page', async ({ browser }) => {
    const page = await visit(browser, world());
    expect(await page.title()).not.toMatch(/Test Page|100000000001/);
    expect(page.url()).not.toMatch(/Test Page|100000000001|page/i);
  });
});

test.describe('connect a Page', () => {
  test('checks the fields first and sends nothing when one is wrong', async ({ browser }) => {
    const w = world({ pages: [] });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog).toContainText('This field is required');
    await expect(dialog.getByLabel('Page ID')).toBeFocused();
    expect(w.sent).toHaveLength(0);
    await dialog.getByLabel('Page ID').fill('12ab');
    await dialog.getByLabel('Page name').fill('Synthetic Clinic Page');
    await dialog.getByLabel('Page access token').fill(TOKEN);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog).toContainText('digits only');
    expect(w.sent).toHaveLength(0);
  });

  test('the token field is a password field with autocomplete off, and the token is never shown back', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [] }));
    const dialog = await openConnect(page);
    const token = dialog.getByLabel('Page access token');
    await expect(token).toHaveAttribute('type', 'password');
    await expect(token).toHaveAttribute('autocomplete', 'new-password');
    await expect(token).toHaveAttribute('spellcheck', 'false');
  });

  test('sends the exact body, follows the request to its end, then lists the Page; the token is kept nowhere', async ({ browser }) => {
    const w = world({ pages: [], pendingPolls: 2 });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], {
      method: 'POST',
      path: BASE,
      body: { page_id: '123456789', page_name: 'Synthetic Clinic Page', access_token: TOKEN },
    });
    // while Meta is being asked, the section says so
    await expect(section(page).locator('[data-pending="connect"]')).toContainText('Connecting');
    await expect(section(page).locator('[data-pending="connect"]')).toContainText('Waiting for Meta');
    await expect(section(page).locator('li[data-page-id]')).toHaveCount(1);
    await expect(section(page).locator('[data-pending]')).toHaveCount(0);
    await expect(page.getByText(/is connected/)).toBeVisible();
    await expect(section(page).locator('li[data-page-id] [data-page-name]')).toHaveText('Synthetic Clinic Page');
    await expectNoTokenAnywhere(page);
    // a second sheet starts empty: nothing was kept
    const again = await openConnect(page);
    await expect(again.getByLabel('Page access token')).toHaveValue('');
    await expect(again.getByLabel('Page ID')).toHaveValue('');
  });

  test('sends the default Location when one is chosen', async ({ browser }) => {
    const w = world({ pages: [] });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: /Default Location/ }).click();
    await page.getByRole('option', { name: location().name }).click();
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], {
      method: 'POST',
      path: BASE,
      body: { page_id: '123456789', page_name: 'Synthetic Clinic Page', access_token: TOKEN, default_location_id: location().id },
    });
  });

  test('the token is cleared from the form even when the send is refused', async ({ browser }) => {
    const w = world({ pages: [], refuse: { connect: refuse(403, 'forbidden', 'Forbidden') } });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByLabel('Page access token')).toHaveValue('');
    await expect(dialog.getByLabel('Page ID')).toHaveValue('123456789');
    await expectNoTokenAnywhere(page);
  });

  test('a server that is not set up says so without blaming one cause', async ({ browser }) => {
    const w = world({ pages: [], refuse: { connect: refuse(503, 'database_unavailable', 'Service not ready') } });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(dialog.getByRole('alert')).toContainText('may not be set up on this server yet');
    await expect(dialog).toBeVisible();
  });

  test('a refusal of a field is shown under the field', async ({ browser }) => {
    const answer = (route: import('@playwright/test').Route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Bad request', status: 400, code: 'bad_request', errors: [{ field: 'default_location_id', code: 'not_found' }] }),
      });
    const page = await visit(browser, world({ pages: [], refuse: { connect: answer } }));
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    // the select it belongs to is marked invalid and says why
    await expect(dialog.locator('[data-invalid="true"]').first()).toBeVisible();
    await expect(dialog).toBeVisible();
  });

  const CODES: [string, RegExp][] = [
    ['invalid_input', /Some of the details were not accepted/],
    ['token_refused', /Meta did not accept the access token/],
    ['no_lead_access', /cannot read this Facebook Page’s leads.*Leads Access Manager/],
    ['page_unavailable', /Check the Page ID, and that the access token is for this Page/],
    ['provider_failed', /Meta could not be reached/],
    ['not_found', /could not be found/],
  ];
  for (const [code, words] of CODES) {
    test(`a connect that ends "${code}" says it in words and shows no code`, async ({ browser }) => {
      const w = world({ pages: [], ending: { connect: { status: 'failed', code: code as never } } });
      const page = await visit(browser, w);
      const dialog = await openConnect(page);
      await fillConnect(dialog);
      await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
      const notice = section(page).locator('[data-callout="notice-danger"]');
      await said(notice).toContain('Could not connect Synthetic Clinic Page');
      await expect(notice).toContainText(words);
      await expect(notice).not.toContainText(code);
      await expect(section(page).locator('li[data-page-id]')).toHaveCount(0);
      await expect(section(page).locator('[data-pending]')).toHaveCount(0);
      await expect(notice.getByRole('button', { name: 'Dismiss this message' })).toBeVisible();
      await notice.getByRole('button', { name: 'Dismiss this message' }).click();
      await expect(notice).toHaveCount(0);
    });
  }

  test('a code the screen does not know gets the general line, not the code', async ({ browser }) => {
    const w = world({ pages: [], ending: { connect: { status: 'failed', code: 'brand_new_code' as never } } });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    const notice = section(page).locator('[data-callout="notice-danger"]');
    await expect(notice).toContainText('The request did not finish');
    await expect(notice).not.toContainText('brand_new_code');
  });

  test('a request that is still open after the wait is said, with where to look', async ({ browser }) => {
    const w = world({ pages: [], ending: { connect: { status: 'pending' } } });
    const page = await visit(browser, w);
    await page.clock.install();
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(section(page).locator('[data-pending="connect"]')).toBeVisible();
    await page.clock.fastForward(125_000);
    const notice = section(page).locator('[data-callout="notice-info"]');
    await said(notice).toContain('Still waiting for Meta about Synthetic Clinic Page');
    await expect(notice).toContainText('Reload this page');
    await expect(section(page).locator('[data-pending]')).toHaveCount(0);
  });
});

test.describe('pause, resume, reconnect and remove', () => {
  test('pause does not ask first (it is undone by Resume): one request, a waiting line, then the Page is paused', async ({ browser }) => {
    const w = world({ pendingPolls: 1 });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Pause\W+Test Page 1/ }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expectWrite(w.sent[0], { method: 'POST', path: `${BASE}/${metaId(1)}/pause` });
    // while it runs the Page cannot be changed again, and focus has not fallen to the page behind
    await expect(rowOf(page, 1).locator('[data-pending="pause"]')).toBeVisible();
    await expect(rowOf(page, 1).getByRole('button', { name: /^Remove/ })).toBeDisabled();
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
    await expect(rowOf(page, 1)).toHaveAttribute('data-health', 'paused');
    await expect(rowOf(page, 1).getByRole('button', { name: /^Resume/ })).toBeVisible();
    await expect(rowOf(page, 1).locator('[data-pending]')).toHaveCount(0);
    await expect(rowOf(page, 1).getByRole('button', { name: /^Remove/ })).toBeEnabled();
    // focus is back on a button of the row, not on the page
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BUTTON');
    expect(w.sent).toHaveLength(1);
  });

  test('Cancel of the remove dialog leaves everything as it was and sends nothing', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const open = rowOf(page, 1).getByRole('button', { name: /^Remove/ });
    await open.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(w.sent).toHaveLength(0);
  });

  test('resume sends one request and the Page is healthy again', async ({ browser }) => {
    const w = world({ pages: [metaPage(1, { status: 'paused' })] });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Resume/ }).click();
    expectWrite(w.sent[0], { method: 'POST', path: `${BASE}/${metaId(1)}/resume` });
    await expect(rowOf(page, 1)).toHaveAttribute('data-health', 'healthy');
  });

  test('a refusal of pause (403) is said in the row, and the button works again', async ({ browser }) => {
    const w = world({ refuse: { pause: refuse(403, 'forbidden', 'Forbidden') } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Pause/ }).click();
    await expect(rowOf(page, 1).locator('[data-row-error]')).toBeVisible();
    await expect(rowOf(page, 1).getByRole('button', { name: /^Pause/ })).toBeEnabled();
    expect(w.sent).toHaveLength(1);
  });

  test('a pause that ends failed says so and the Page can be changed again', async ({ browser }) => {
    const w = world({ ending: { pause: { status: 'failed', code: 'not_found' } } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Pause/ }).click();
    await said(section(page).locator('[data-callout="notice-danger"]')).toContain('Could not pause Test Page 1');
    await expect(rowOf(page, 1).getByRole('button', { name: /^Pause/ })).toBeEnabled();
  });

  test('reconnect: a password field, the exact body, the token cleared, and no claim that it is fixed', async ({ browser }) => {
    const w = world({ pages: [metaPage(1, { health: 'token_rejected' })] });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Reconnect/ }).click();
    const dialog = page.getByRole('dialog', { name: /Reconnect .*Test Page 1/ });
    const token = dialog.getByLabel('Page access token');
    await expect(token).toBeFocused();
    await expect(token).toHaveAttribute('type', 'password');
    await expect(dialog).toContainText('The status updates after the next check');
    await dialog.getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    await expect(dialog).toContainText('This field is required');
    expect(w.sent).toHaveLength(0);
    await token.fill(TOKEN);
    await dialog.getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], { method: 'POST', path: `${BASE}/${metaId(1)}/reconnect`, body: { access_token: TOKEN } });
    // the sheet is closed and the Reconnect button is disabled while Meta is asked: focus is not on the page behind
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
    await expect(page.getByText(/is reconnected\. The status updates after the next check/)).toBeVisible();
    // health is written by the next check only: the Page still says it needs reconnecting
    await expect(rowOf(page, 1)).toHaveAttribute('data-health', 'token_rejected');
    await expectNoTokenAnywhere(page);
  });

  test('a reconnect that ends token_refused says it in words', async ({ browser }) => {
    const w = world({ ending: { reconnect: { status: 'failed', code: 'token_refused' } } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Reconnect/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Page access token').fill(TOKEN);
    await dialog.getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    const notice = section(page).locator('[data-callout="notice-danger"]');
    await said(notice).toContain('Could not reconnect Test Page 1');
    await expect(notice).toContainText('Meta did not accept the access token');
    await expectNoTokenAnywhere(page);
  });

  test('remove: the dialog names the Page and says what happens, including the mappings', async ({ browser }) => {
    const w = world({ pendingPolls: 1 });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    const dialog = page.getByRole('alertdialog', { name: /Remove .*Test Page 1\W*\?/ });
    await expect(dialog).toContainText('stops reading new');
    await expect(dialog).toContainText('deletes the saved access token');
    await expect(dialog).toContainText('field mappings for this Page’s forms are kept');
    await expect(dialog).toContainText('used again if you connect it again');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Remove Facebook Page' }).click();
    expectWrite(w.sent[0], { method: 'POST', path: `${BASE}/${metaId(1)}/remove` });
    await expect(rowOf(page, 1).locator('[data-pending="remove"]')).toContainText('Removing');
    await expect(section(page).locator('li[data-page-id]')).toHaveCount(0);
    await expect(page.getByText(/was removed/)).toBeVisible();
    await expect(section(page).locator('[data-state="empty"]')).toBeVisible();
    // focus does not fall to the page: it is on the section's heading
    await expect(section(page).getByRole('heading', { name: 'Meta Pages' })).toBeFocused();
  });

  test('a remove that Meta did not confirm says what is left to do', async ({ browser }) => {
    const w = world({ removeUnconfirmed: true });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Facebook Page' }).click();
    const notice = section(page).locator('[data-callout="notice-warning"]');
    await expect(notice).toContainText('was removed, but Meta did not confirm it');
    await expect(notice).toContainText('emove this app from the Page in Meta');
  });

  test('a remove that ends failed keeps the Page and says why', async ({ browser }) => {
    const w = world({ ending: { remove: { status: 'failed', code: 'provider_failed' } } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Facebook Page' }).click();
    await said(section(page).locator('[data-callout="notice-danger"]')).toContain('Could not remove Test Page 1');
    await expect(rowOf(page, 1)).toBeVisible();
  });
});

test.describe('the default Location', () => {
  async function openLocation(page: Page) {
    await rowOf(page, 1).getByRole('button', { name: /^Change the default Location/ }).click();
    const dialog = page.getByRole('dialog', { name: /Default Location of .*Test Page 1/ });
    await expect(dialog.getByRole('button', { name: /Default Location/ })).toBeVisible();
    return dialog;
  }

  test('reads the one Page for its version, then saves with If-Match and shows the new Location', async ({ browser }) => {
    const second = location({ id: '01900000-0000-7000-8000-f00000000002', name: 'Test Location Downtown' });
    const w = world({ pages: [metaPage(1, { default_location_id: null })] });
    const page = await visit(browser, w, {}, { '/v1/locations': (route) => route.fulfill({ json: { data: [location(), second], next_cursor: null } }) });
    const dialog = await openLocation(page);
    await dialog.getByRole('button', { name: /Default Location/ }).click();
    await page.getByRole('option', { name: 'Test Location Downtown' }).click();
    await dialog.getByRole('button', { name: 'Save Location' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], { method: 'PATCH', path: `${BASE}/${metaId(1)}`, ifMatch: '"1"', body: { default_location_id: second.id } });
    await expect(rowOf(page, 1).locator('[data-fact="location"]')).toHaveText('Test Location Downtown');
  });

  test('"No default Location" sends null', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const dialog = await openLocation(page);
    await dialog.getByRole('button', { name: /Default Location/ }).click();
    await page.getByRole('option', { name: 'No default Location' }).click();
    await dialog.getByRole('button', { name: 'Save Location' }).click();
    expectWrite(w.sent[0], { method: 'PATCH', path: `${BASE}/${metaId(1)}`, ifMatch: '"1"', body: { default_location_id: null } });
    await expect(rowOf(page, 1).locator('[data-fact="location"]')).toHaveText('None chosen');
  });

  test('a stale version (412) says so, Reload reads the Page again, and saving then works', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const dialog = await openLocation(page);
    w.pageVersion = 7; // somebody else saved first
    await dialog.getByRole('button', { name: /Default Location/ }).click();
    await page.getByRole('option', { name: 'No default Location' }).click();
    await dialog.getByRole('button', { name: 'Save Location' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByRole('button', { name: 'Reload' }).click();
    await expect(dialog).toContainText('Reloaded');
    await dialog.getByRole('button', { name: 'Save Location' }).click();
    await expect(dialog).toHaveCount(0);
    expect(w.sent.at(-1)?.headers['if-match']).toBe('"7"');
    await expect(rowOf(page, 1).locator('[data-fact="location"]')).toHaveText('None chosen');
  });

  test('a refused save (403) is said in the sheet and nothing changes', async ({ browser }) => {
    const w = world({ refuse: { patch: refuse(403, 'forbidden', 'Forbidden') } });
    const page = await visit(browser, w);
    const dialog = await openLocation(page);
    await dialog.getByRole('button', { name: /Default Location/ }).click();
    await page.getByRole('option', { name: 'No default Location' }).click();
    await dialog.getByRole('button', { name: 'Save Location' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(rowOf(page, 1).locator('[data-fact="location"]')).toHaveText(location().name);
  });

  test('a read of the one Page that fails shows the error with Try again inside the sheet', async ({ browser }) => {
    const w = world({ readRefuse: { page: refuse(500, 'internal', 'x') } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Change the default Location/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('[data-state="error"]')).toBeVisible();
    delete w.readRefuse.page;
    await dialog.getByRole('button', { name: /try again/i }).click();
    await expect(dialog.getByRole('button', { name: 'Save Location' })).toBeVisible();
  });
});

test.describe('focus with normal motion', () => {
  // every other test runs with reduced motion, where a sheet closes at once; with motion on, the sheet still holds focus
  // while it fades and gives it back to a button that is disabled by then
  test('Reconnect: focus goes to the waiting line, then back to a button of the Page', async ({ browser }) => {
    const w = world({ pages: [metaPage(1, { health: 'token_rejected' })], pendingPolls: 3 });
    const page = await visit(browser, w);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await rowOf(page, 1).getByRole('button', { name: /^Reconnect/ }).click();
    const dialog = page.getByRole('dialog', { name: /Reconnect/ });
    await dialog.getByLabel('Page access token').fill(TOKEN);
    await dialog.getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(rowOf(page, 1).locator('[data-pending="reconnect"]')).toBeFocused();
    await expect(rowOf(page, 1).locator('[data-pending]')).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BUTTON');
    await expect(rowOf(page, 1).locator('button:focus')).toHaveCount(1);
  });

  test('Remove: focus goes to the waiting line, then to the section heading when the Page is gone', async ({ browser }) => {
    const w = world({ pendingPolls: 3 });
    const page = await visit(browser, w);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Facebook Page' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(rowOf(page, 1).locator('[data-pending="remove"]')).toBeFocused();
    await expect(section(page).locator('li[data-page-id]')).toHaveCount(0, { timeout: 15_000 });
    await expect(section(page).getByRole('heading', { name: 'Meta Pages' })).toBeFocused();
  });
});

test.describe('the Remove dialog and waiting leads', () => {
  const warn = /will not be added/;
  test('a paused Page: says leads not in the CRM yet will not be added, and to resume first', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [metaPage(1, { status: 'paused' })] }));
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(warn);
    await expect(dialog).toContainText('Resume it first if you need them');
  });
  test('a Page whose token needs replacing: says the same, and to reconnect first', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [metaPage(1, { health: 'no_lead_access' })] }));
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Reconnect it first if you need them');
  });
  test('a sound Page: no such warning', async ({ browser }) => {
    const page = await visit(browser, world());
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await expect(page.getByRole('alertdialog')).not.toContainText(warn);
  });
});

test.describe('review fixes', () => {
  test('a remove Meta did not confirm stays until the page is left, with no way to dismiss it, and says so', async ({ browser }) => {
    const page = await visit(browser, world({ removeUnconfirmed: true }));
    await rowOf(page, 1).getByRole('button', { name: /^Remove/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Facebook Page' }).click();
    const notice = section(page).locator('[data-callout="notice-warning"]');
    await expect(notice).toContainText('Write this down');
    await expect(notice).toContainText('not shown again after you leave this page');
    await expect(notice.getByRole('button')).toHaveCount(0);
    await expect(notice).toHaveAttribute('role', 'alert');
  });

  test('"Not checked yet" for a Page no check has succeeded for, not "Healthy"', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [metaPage(1, { last_success_at: null })] }));
    await expect(rowOf(page, 1)).toHaveAttribute('data-health', 'not_checked');
    await expect(rowOf(page, 1).locator('[data-health="not_checked"]').first()).toHaveText('Not checked yet');
  });

  test('the health banners are part of the page: no live-region role; one empty live region holds the waiting text', async ({ browser }) => {
    const w = world({ pages: [metaPage(1, { health: 'token_rejected' })], pendingPolls: 2 });
    const page = await visit(browser, w);
    await expect(rowOf(page, 1).locator('[data-callout="health-token_rejected"]')).not.toHaveAttribute('role', /.+/);
    const live = section(page).locator('[data-live]');
    await expect(live).toHaveAttribute('role', 'status');
    await expect(live).toHaveText('');
    await rowOf(page, 1).getByRole('button', { name: /^Reconnect/ }).click();
    await page.getByRole('dialog').getByLabel('Page access token').fill(TOKEN);
    await page.getByRole('dialog').getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    await expect(live).toContainText('Reconnecting');
    await expect(rowOf(page, 1).locator('[data-pending]')).toHaveCount(0);
    await expect(live).toHaveText('');
  });

  test('the empty state shows no "0" count, and the website form button sits in its own section header', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [] }));
    await expect(section(page).locator('[data-state="empty"]')).toBeVisible();
    await expect(section(page).getByRole('heading', { name: 'Meta Pages' }).locator('xpath=..')).not.toContainText('0');
    const hosted = page.locator('[data-section="hosted"]');
    await expect(hosted.getByRole('button', { name: 'Create a website form' })).toBeVisible();
    // not in the page header any more
    await expect(page.getByRole('main').locator('header').getByRole('button', { name: 'Create a website form' })).toHaveCount(0);
  });

  test('leaving the page while a request runs: nothing is said afterwards', async ({ browser }) => {
    const w = world({ pages: [], pendingPolls: 2 });
    const page = await visit(browser, w);
    const dialog = await openConnect(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect Facebook Page' }).click();
    await expect(section(page).locator('[data-pending="connect"]')).toBeVisible();
    await page.getByRole('navigation').getByRole('link', { name: 'Overview' }).first().click();
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: 'Integrations' })).toBeVisible();
    await page.waitForTimeout(4500);
    await expect(page.getByText(/is connected/)).toHaveCount(0);
  });

  test('the failed-request line for a reconnect never lists the connect fields', async ({ browser }) => {
    const w = world({ ending: { reconnect: { status: 'failed', code: 'invalid_input' } } });
    const page = await visit(browser, w);
    await rowOf(page, 1).getByRole('button', { name: /^Reconnect/ }).click();
    await page.getByRole('dialog').getByLabel('Page access token').fill(TOKEN);
    await page.getByRole('dialog').getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    const notice = section(page).locator('[data-callout="notice-danger"]');
    await expect(notice).toContainText('The access token was not accepted');
    await expect(notice).not.toContainText('Page name');
  });
});
