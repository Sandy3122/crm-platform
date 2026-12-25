// M16-07: Ads > Websites and the website choice on the form code. Adding a website (the key is not in the address, the title or
// browser storage), the three states, pause with its version, a person who may only read, a 412 that keeps what was typed,
// and the form code with and without a website. Synthetic data only. Run at the milestone close.
import { expect, expectWrite, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { KEY, siteId, visit, WEBSITES, website, world } from './support/ads';
import { busy, visit as visitForms } from './support/lead-forms';
import { refuse } from './support/synthetic';

const detail = (n: number) => `${WEBSITES}?website=${siteId(n)}`;

test('adds a website, lands on its code line, and the key is in no address, title or storage', async ({ browser }) => {
  const w = world({ sites: [] });
  const page = await visit(browser, w);
  await expect(page.getByText('No website yet')).toBeVisible();
  await expectNoSeriousViolations(page);
  await expect(page.getByRole('button', { name: 'Add a website' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Add a website' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('Main website');
  await sheet.getByLabel('Website addresses').fill('https://www.example.test/\nhttps://shop.example.test');
  await sheet.locator('label').filter({ hasText: 'Wait for cookie consent' }).first().click();
  await sheet.getByRole('button', { name: 'Add website' }).click();
  expectWrite(w.sent[0], {
    method: 'POST',
    path: '/v1/tracking/websites',
    body: {
      name: 'Main website',
      allowed_origins: ['https://www.example.test', 'https://shop.example.test'],
      consent_mode: 'wait',
    },
  });
  // the new website opens in place, with the one line to copy: this app's address and the website's key
  await expect(page.getByRole('heading', { name: 'Main website', level: 1 })).toBeVisible();
  await expect(page.getByText('Put the code line on your website, then open the website once.').first()).toBeVisible();
  const line = (await page.locator('code').filter({ hasText: '/t/v1.js' }).textContent()) ?? '';
  expect(line).toContain(`<script async src="${new URL(page.url()).origin}/t/v1.js"`);
  expect(line).toContain(`data-website="${KEY}"`);
  expect(line).toContain('referrerpolicy="no-referrer"');
  expect(page.url()).not.toContain(KEY);
  expect(page.url()).not.toContain('Main');
  expect(await page.title()).not.toMatch(/Main website|wk_marker/);
  expect(await storageText(page)).not.toMatch(/wk_marker|Main website|example\.test/);
  await shot(page, 'websites-detail');
});

test('shows never seen, working and paused in words; pause sends the version and the state follows', async ({ browser }) => {
  const w = world({
    sites: [
      website(1),
      website(2, { last_seen_at: null }),
      website(3, { status: 'paused', consent_mode: 'wait' }),
    ],
  });
  const page = await visit(browser, w);
  await expect(page.locator('[data-website-id]')).toHaveCount(3);
  await expect(page.locator(`[data-website-id="${siteId(1)}"]`)).toContainText('Last seen');
  await expect(page.locator(`[data-website-id="${siteId(2)}"]`)).toContainText('Put the code line on your website');
  await expect(page.locator(`[data-website-id="${siteId(3)}"]`)).toContainText('New visits are not saved.');
  await shot(page, 'websites-list');
  await page.getByRole('link', { name: 'Main website' }).click();
  await expect(page.getByRole('heading', { name: 'Main website', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Pause' }).click();
  expectWrite(w.sent[0], { method: 'PATCH', path: `/v1/tracking/websites/${siteId(1)}`, ifMatch: '"1"', body: { status: 'paused' } });
  await expect(page.locator('[data-state-text]')).toHaveText('New visits are not saved.');
  await expect(page.getByRole('button', { name: 'Switch on again' })).toBeVisible();
});

test('a person who may only read sees the websites and no button that would fail', async ({ browser }) => {
  const page = await visit(browser, world({ may: false, sites: [website(1), website(2)] }));
  await expect(page.locator('[data-website-id]')).toHaveCount(2);
  await expect(page.getByText('You can see your websites but not change them.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add a website' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Main website' }).click();
  await expect(page.getByRole('heading', { name: 'Main website', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0);
  // the code line is still there to copy
  await expect(page.locator('code').filter({ hasText: KEY })).toBeVisible();
});

test('a 412 keeps what was typed, loads the newest version, and sends only the fields that were changed', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: detail(1) });
  // time runs as usual; it is moved forward once below
  await page.clock.install({ time: Date.now() });
  await page.clock.resume();
  await page.getByRole('button', { name: 'Edit' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Website addresses').fill('https://typed.example.test');
  // somebody else renames it and saves first
  const first = w.sites[0];
  if (first) Object.assign(first, { name: 'Renamed by someone', version: 2 });
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  expect(w.sent.at(-1)?.headers['if-match']).toBe('"1"');
  await expect(sheet.getByText('Someone changed this first. Press Reload to see it; what you typed stays.')).toBeVisible();
  await sheet.getByRole('button', { name: 'Reload' }).click();
  await expect(sheet.getByLabel('Website addresses')).toHaveValue('https://typed.example.test');
  await expect(sheet.getByLabel('Name')).toHaveValue('Renamed by someone');
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), {
    method: 'PATCH',
    path: `/v1/tracking/websites/${siteId(1)}`,
    ifMatch: '"2"',
    body: { allowed_origins: ['https://typed.example.test'] },
  });
  // the SAME field changed by both, and the page read the website again meanwhile: the save is still refused, because it
  // carries the version the sheet opened with, and the colleague's name is not overwritten
  await expect(sheet).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit' }).click();
  const again = page.getByRole('dialog');
  await again.getByLabel('Name').fill('Mine');
  let theirs = 0;
  if (first) {
    Object.assign(first, { name: 'Theirs', version: first.version + 1 });
    theirs = first.version;
  }
  const before = w.sent.length;
  // the page reads the website again (a read is old after 30 seconds, and the tab is looked at again)
  await page.clock.fastForward(31_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  await expect(page.locator('h1')).toHaveText('Theirs');
  await again.getByRole('button', { name: 'Save changes' }).click();
  await expect(again.getByText('Someone changed this first. Press Reload to see it; what you typed stays.')).toBeVisible();
  expect(w.sent.length).toBe(before + 1);
  expect(first?.name).toBe('Theirs');
  await again.getByRole('button', { name: 'Reload' }).click();
  await expect(again.getByLabel('Name')).toHaveValue('Mine');
  await again.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), {
    method: 'PATCH',
    path: `/v1/tracking/websites/${siteId(1)}`,
    ifMatch: `"${theirs}"`,
    body: { name: 'Mine' },
  });
});

test('the form code names the website: chosen already with one, a sentence and a link with none, the old code when it may not read', async ({ browser }) => {
  // one website: chosen already, its line is the first thing in the code
  const w = busy();
  const one = await visitForms(browser, w, {}, {
    '/v1/tracking/websites': (route) => route.fulfill({ json: { data: [website(1)] } }),
  });
  await one.locator('li[data-form-id]').first().getByRole('button', { name: 'Key and embed code' }).click();
  const dialog = one.getByRole('dialog', { name: 'Key and embed code' });
  await expect(dialog.getByLabel('Which website is this form on?')).toBeVisible();
  const code = (await dialog.locator('[data-snippet]').textContent()) ?? '';
  expect(code.indexOf(`data-website="${KEY}"`)).toBeGreaterThan(-1);
  expect(code.indexOf('/t/v1.js')).toBeLessThan(code.indexOf('<form'));
  // the form's page (clinic1.example) is not among this website's addresses: a warning, and the code is still given
  await expect(dialog.locator('[data-website-mismatch]')).toContainText('may not be saved');
  await shot(one, 'form-code-mismatch');
  // a website that has the form's address says nothing
  const same = await visitForms(browser, busy(), {}, {
    '/v1/tracking/websites': (route) => route.fulfill({ json: { data: [website(1, { allowed_origins: ['https://clinic1.example'] })] } }),
  });
  await same.locator('li[data-form-id]').first().getByRole('button', { name: 'Key and embed code' }).click();
  await expect(same.getByRole('dialog').getByLabel('Which website is this form on?')).toBeVisible();
  await expect(same.locator('[data-website-mismatch]')).toHaveCount(0);

  // no website: the code has no script line, the sentence says why, and a link leads to Websites
  const none = await visitForms(browser, busy(), {}, {
    '/v1/tracking/websites': (route) => route.fulfill({ json: { data: [] } }),
  });
  await none.locator('li[data-form-id]').first().getByRole('button', { name: 'Key and embed code' }).click();
  const d2 = none.getByRole('dialog', { name: 'Key and embed code' });
  await expect(d2.getByText('Without a website the form works, but the ad is not saved.')).toBeVisible();
  await expect(d2.getByRole('link', { name: 'Add your website' })).toHaveAttribute('href', '/ads/websites');
  expect((await d2.locator('[data-snippet]').textContent()) ?? '').not.toContain('/t/v1.js');

  // may not read the websites: the old code and the same sentence
  const refused = await visitForms(browser, busy(), {}, { '/v1/tracking/websites': refuse(403, 'forbidden', 'Forbidden') });
  await refused.locator('li[data-form-id]').first().getByRole('button', { name: 'Key and embed code' }).click();
  const d3 = refused.getByRole('dialog', { name: 'Key and embed code' });
  await expect(d3.getByText('Without a website the form works, but the ad is not saved.')).toBeVisible();
  expect((await d3.locator('[data-snippet]').textContent()) ?? '').toContain('<form id="lead-form"');
});

test('opening a website keeps keyboard focus on its heading after it loads, and a website that waits for consent shows the consent line', async ({ browser }) => {
  const w = world({ sites: [website(1, { consent_mode: 'wait' })] });
  const page = await visit(browser, w, {}, {
    // a slow answer: the page shows its loading state first and the loaded page replaces it
    '/v1/tracking/websites/:id': async (route) => {
      await new Promise((r) => setTimeout(r, 400));
      await route.fulfill({ json: w.sites[0], headers: { etag: '"1"' } });
    },
  });
  await page.getByRole('link', { name: 'Main website' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Main website', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Main website', level: 1 })).toBeFocused();
  const consent = page.locator('[data-consent-line]');
  await expect(consent).toContainText('window.crmTrackingConsent = true;');
  await expect(consent).toContainText('if (window.crmTracking) window.crmTracking.consent(true);');
  await expect(consent).toContainText('Until then nothing is kept in the browser.');
  await expect(consent.getByRole('button', { name: 'Copy the consent code' })).toBeVisible();
  await shot(page, 'websites-consent-lines');
});
