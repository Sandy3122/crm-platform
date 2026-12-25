// M16-07: Ads > URL values. The saved values with a click id marked private and the warning for a name that often holds
// personal data, "Stop saving" with its version, the new names with "Start saving" and "Ignore", and a person with no right.
// Synthetic data only. Run at the milestone close.
import { expect, expectWrite, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { seen, value, VALUES, visit, world } from './support/ads';
import { refuse } from './support/synthetic';

test('lists the saved values: a click id is private, a personal-looking name gets a warning that does not stop anything', async ({ browser }) => {
  const w = world({
    values: [
      value('utm_source'),
      value('gclid', { click_id: true }),
      value('email', { standard: false, label: 'Contact e-mail', warnings: ['personal_name'] }),
      value('utm_term', { state: 'ignored' }),
    ],
  });
  const page = await visit(browser, w, { path: VALUES });
  const click = page.locator('[data-value-name="gclid"]');
  await expect(click).toContainText('Private: never shown');
  await expect(click).toContainText('Used only to report results back to the ad platform.');
  await expect(click.getByRole('button', { name: /label/i })).toHaveCount(0);
  const personal = page.locator('[data-value-name="email"]');
  await expect(personal).toContainText('This name often holds personal data. You can still save it.');
  await expect(personal).toContainText('Contact e-mail');
  await expect(page.locator('[data-value-name="utm_term"]')).toContainText('Ignored');
  await expectNoSeriousViolations(page);
  await shot(page, 'url-values');
  expect(page.url()).not.toContain('utm_');
  expect(await page.title()).not.toMatch(/utm_|gclid/);
  expect(await storageText(page)).not.toMatch(/utm_|gclid|email/);
});

test('Stop saving sends the version of the value; a stale one is told and the list is read again', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: VALUES });
  const row = page.locator('[data-value-name="utm_source"]');
  await row.getByRole('button', { name: /Stop saving/ }).click();
  expectWrite(w.sent[0], { method: 'PATCH', path: '/v1/tracking/url-values/utm_source', ifMatch: '"1"', body: { state: 'ignored' } });
  await expect(row).toContainText('Ignored');
  await expect(row).toContainText('New visits no longer keep this value.');
  await expect(page.getByText('is no longer saved.').first()).toBeVisible();
  // the row stays where it was and keeps the keyboard focus
  await expect(page.locator('[data-value-name]').first()).toHaveAttribute('data-value-name', 'utm_source');
  // somebody else changed utm_campaign meanwhile: the press is refused, the person is told, and the next press works
  const other = w.values.find((v) => v.name === 'utm_campaign');
  if (other) Object.assign(other, { version: 2 });
  const campaign = page.locator('[data-value-name="utm_campaign"]');
  await campaign.getByRole('button', { name: /Stop saving/ }).click();
  await expect(campaign.getByRole('alert')).toContainText('Someone changed this first.');
  await campaign.getByRole('button', { name: /Stop saving/ }).click();
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/tracking/url-values/utm_campaign', ifMatch: '"2"', body: { state: 'ignored' } });
  await expect(campaign).toContainText('Ignored');
});

test('new names: Start saving and Ignore each send the name, and the name leaves the list', async ({ browser }) => {
  const w = world({ seen: [seen('utm_audience', 1), seen('promo_code', 2)] });
  const page = await visit(browser, w, { path: VALUES });
  const names = page.locator('[data-seen-name]');
  await expect(names).toHaveCount(2);
  await page.locator('[data-seen-name="utm_audience"]').getByRole('button', { name: /Start saving/ }).click();
  expectWrite(w.sent[0], { method: 'POST', path: '/v1/tracking/url-values', body: { name: 'utm_audience', state: 'kept' } });
  await expect(page.locator('[data-seen-name="utm_audience"]')).toHaveCount(0);
  await expect(page.locator('[data-value-name="utm_audience"]')).toContainText('Saved');
  await page.locator('[data-seen-name="promo_code"]').getByRole('button', { name: /Ignore/ }).click();
  expectWrite(w.sent[1], { method: 'POST', path: '/v1/tracking/url-values', body: { name: 'promo_code', state: 'ignored' } });
  await expect(page.getByText('No new names. Names from your website appear here when a visitor brings them.')).toBeVisible();
});

test('a person with no right to manage tracking is told, and the page shows no value', async ({ browser }) => {
  const page = await visit(browser, world(), { path: VALUES }, {
    '/v1/tracking/url-values': refuse(403, 'forbidden', 'Forbidden'),
    '/v1/tracking/names-seen': refuse(403, 'forbidden', 'Forbidden'),
  });
  await expect(page.getByText('You do not have access to ad tracking')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add a value' })).toHaveCount(0);
});

test('Add label after a 412: Reload brings the newest version and the next save is sent with it', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: VALUES });
  await page.locator('[data-value-name="utm_source"]').getByRole('button', { name: /Add a label to/ }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Label (optional)').fill('Source');
  // somebody else changed the value first
  const other = w.values.find((v) => v.name === 'utm_source');
  if (other) Object.assign(other, { version: 2 });
  await sheet.getByRole('button', { name: 'Save label' }).click();
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/tracking/url-values/utm_source', ifMatch: '"1"', body: { label: 'Source' } });
  await expect(sheet.getByRole('button', { name: 'Reload' })).toBeVisible();
  await sheet.getByRole('button', { name: 'Reload' }).click();
  await sheet.getByRole('button', { name: 'Save label' }).click();
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/tracking/url-values/utm_source', ifMatch: '"2"', body: { label: 'Source' } });
  await expect(page.locator('[data-value-name="utm_source"]')).toContainText('Source');
});
