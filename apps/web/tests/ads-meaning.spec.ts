// M16-07: Ads > Meaning of values. The meanings in order with their warnings in words, adding one (a refusal in words, then
// the save), a 412 that keeps what was typed, ordering with two buttons (focus stays, a changed list is told), and the lead
// source rules (a click id can only be "is there", delete asks first), and a person with no right. Synthetic data only.
// Run at the milestone close.
import type { Locator, Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { fieldProblem, expectNoSeriousViolations, shot, storageText } from './support/forms';
import { fieldId, map, mapId, MEANING, meaningWorld, rule, ruleId, visitMeaning } from './support/ads-meaning';

/** the text of a row without the marks that keep a name or a text in its own direction */
const plain = async (loc: Locator): Promise<string> => (await loc.innerText()).replace(/[\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
const row = (page: Page, n: number) => page.locator(`[data-row-id="${mapId(n)}"]`);
const pick = async (page: Page, sheet: Locator, label: RegExp, option: string) => {
  await sheet.getByRole('button', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
};

test('lists the meanings in order; a warning is said in words and stops nothing; no value is in the address, title or storage', async ({ browser }) => {
  const w = meaningWorld({
    maps: [
      map(1),
      map(2, { match: 'exact', pattern: 'implant_dubai', warnings: ['looks_personal'] }),
      map(3, { field_id: fieldId(9), warnings: ['field_archived'] }),
      map(4, { case_sensitive: true, option_id: 'opt-1-2', warnings: ['value_ignored', 'option_archived'] }),
    ],
  });
  const page = await visitMeaning(browser, w);
  await expect(page.locator('[data-kind="map"]')).toHaveCount(4);
  expect(await plain(row(page, 1))).toContain('When utm_campaign starts with gimplant1, set Product to Implants.');
  expect(await plain(row(page, 2))).toContain('When utm_campaign is exactly implant_dubai, set Product to Implants.');
  await expect(row(page, 2).locator('[data-warning="looks_personal"]')).toContainText('This looks like an e-mail address or a phone number.');
  await expect(row(page, 3)).toContainText('a field that is no longer available');
  await expect(row(page, 3).locator('[data-warning="field_archived"]')).toContainText('The field was archived. Choose another field.');
  await expect(row(page, 4)).toContainText('Capital letters matter');
  await expect(row(page, 4).locator('[data-warning="value_ignored"]')).toContainText('This URL value is ignored, so this does nothing now.');
  await expect(row(page, 4).locator('[data-warning="option_archived"]')).toContainText('The option was retired. Choose another option.');
  // the page says what a meaning does and for whom
  await expect(page.getByText(/This works for new leads from now on/)).toBeVisible();
  await expectNoSeriousViolations(page);
  await shot(page, 'meaning-maps');
  expect(page.url()).not.toMatch(/gimplant|utm_|implant/);
  expect(await page.title()).not.toMatch(/gimplant|utm_|implant/);
  expect(await storageText(page)).not.toMatch(/gimplant|utm_|implant/);
});

test('an empty list explains with an example; adding a meaning shows a refusal in words, then saves with the right body', async ({ browser }) => {
  const w = meaningWorld({ maps: [] });
  const page = await visitMeaning(browser, w);
  await expect(page.getByText('No meanings yet')).toBeVisible();
  await expect(page.getByText(/Example: when utm_campaign starts with gimplant, set Product to Implants/)).toBeVisible();
  await page.getByRole('button', { name: 'Add a meaning' }).click();
  const sheet = page.getByRole('dialog');
  // nothing chosen: the form says so before it sends
  await sheet.getByRole('button', { name: /^Add (meaning|rule)$/ }).click();
  await expect(sheet.getByText('Choose a URL value.')).toBeVisible();
  await expect(sheet.getByText('Enter the text to look for.')).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await pick(page, sheet, /URL value/, 'utm_campaign');
  await sheet.getByLabel('Text').fill('  spring ');
  await pick(page, sheet, /Set this field/, 'Product');
  await pick(page, sheet, /To this option/, 'Implants');
  w.refuse.addMap = fieldProblem(400, [{ field: 'field_id', code: 'not_active' }]);
  await sheet.getByRole('button', { name: /^Add (meaning|rule)$/ }).click();
  await expect(sheet.getByText('The field was archived. Choose another field.').first()).toBeVisible();
  await pick(page, sheet, /Set this field/, 'Campaign group');
  await pick(page, sheet, /To this option/, 'Summer');
  await sheet.getByRole('button', { name: /^Add (meaning|rule)$/ }).click();
  expectWrite(w.sent.at(-1), {
    method: 'POST',
    path: '/v1/tracking/value-maps',
    body: { url_name: 'utm_campaign', field_id: fieldId(2), option_id: 'opt-2-2', match: 'starts_with', pattern: 'spring', case_sensitive: false },
  });
  await expect(page.locator('[data-kind="map"]')).toHaveCount(1);
  await expect(page.getByText('Saved.', { exact: true }).first()).toBeVisible();
});

test('a 412 keeps what was typed, loads the newest version, and the next save carries it', async ({ browser }) => {
  const w = meaningWorld();
  const page = await visitMeaning(browser, w);
  await row(page, 1).getByRole('button', { name: /^Edit/ }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Text').fill('typed');
  // somebody else changed it first
  const first = w.maps[0];
  // and also moved it to another option, which this person did not touch
  if (first) Object.assign(first, { version: 2, option_id: 'opt-1-2' });
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: `/v1/tracking/value-maps/${mapId(1)}`, ifMatch: '"1"', body: { pattern: 'typed' } });
  await expect(sheet.getByText(/Someone changed this while you were editing/)).toBeVisible();
  await sheet.getByRole('button', { name: 'Reload' }).click();
  await expect(sheet.getByLabel('Text')).toHaveValue('typed');
  await expect(sheet.getByText(/Reloaded\. What you typed is still here/)).toBeVisible();
  // the colleague's option is the one on screen now, and the save holds only what this person typed
  await expect(sheet.getByRole('button', { name: /To this option/ })).toContainText('Whitening');
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: `/v1/tracking/value-maps/${mapId(1)}`, ifMatch: '"2"', body: { pattern: 'typed' } });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await plain(row(page, 1))).toContain('starts with typed');
});

test('order: two buttons per row, saved with all the ids; focus stays on the button; a list that changed is told and read again', async ({ browser }) => {
  const w = meaningWorld();
  const page = await visitMeaning(browser, w);
  await expect(row(page, 1).getByRole('button', { name: /^Move .* up$/ })).toBeDisabled();
  await expect(row(page, 3).getByRole('button', { name: /^Move .* down$/ })).toBeDisabled();
  const down = row(page, 1).getByRole('button', { name: /^Move .*gimplant1.* down$/ });
  await down.click();
  expectWrite(w.sent.at(-1), { method: 'PUT', path: '/v1/tracking/value-maps/order', body: { ids: [mapId(2), mapId(1), mapId(3)] } });
  await expect(page.locator('[data-kind="map"]').nth(1)).toHaveAttribute('data-row-id', mapId(1));
  await expect(row(page, 1).getByRole('button', { name: /^Move .*gimplant1.* down$/ })).toBeFocused();
  await expect(page.getByText('Moved to place 2 of 3.')).toBeAttached();
  // another person added a row: the ids no longer match
  w.maps.push(map(9, { pattern: 'brand_new' }));
  await row(page, 3).getByRole('button', { name: /up$/ }).click();
  await expect(page.locator('[data-order-message]')).toContainText('The list changed. Please order it again.');
  await expect(row(page, 9)).toBeVisible();
});

test('lead source: standard rules are marked, a click id can only be "is there", delete asks first; a person with no right is told', async ({ browser }) => {
  const w = meaningWorld({ rules: [rule(1, { match: 'present', pattern: null, url_name: 'gclid', standard: true }), rule(2)] });
  const page = await visitMeaning(browser, w);
  await page.getByRole('tab', { name: 'Lead source' }).click();
  const first = page.locator(`[data-row-id="${ruleId(1)}"]`);
  await expect(first).toContainText('Standard');
  expect(await plain(first)).toContain('When gclid is there, the source is Google Ads.');
  expect(await plain(page.locator(`[data-row-id="${ruleId(2)}"]`))).toContain('When utm_source is exactly search2, the source is Google Ads.');
  await expectNoSeriousViolations(page);
  await shot(page, 'meaning-rules');
  await page.getByRole('button', { name: 'Add a rule' }).click();
  const sheet = page.getByRole('dialog');
  await pick(page, sheet, /URL value/, 'gclid');
  await expect(sheet.locator('label').filter({ hasText: 'is there' })).toBeVisible();
  await expect(sheet.locator('label').filter({ hasText: 'starts with' })).toHaveCount(0);
  await expect(sheet.getByLabel('Text')).toHaveCount(0);
  await pick(page, sheet, /Then the source is/, 'Meta Ads');
  await sheet.getByRole('button', { name: /^Add (meaning|rule)$/ }).click();
  expectWrite(w.sent.at(-1), {
    method: 'POST',
    path: '/v1/tracking/source-rules',
    body: { url_name: 'gclid', match: 'present', case_sensitive: false, category: 'meta_ads' },
  });
  // delete asks first, and names what happens
  await page.locator(`[data-row-id="${ruleId(2)}"]`).getByRole('button', { name: /^Delete/ }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('Delete this rule?');
  expect(w.sent.at(-1)?.method).toBe('POST');
  await ask.getByRole('button', { name: /^Delete (meaning|rule)$/ }).click();
  expectWrite(w.sent.at(-1), { method: 'DELETE', path: `/v1/tracking/source-rules/${ruleId(2)}` });
  await expect(page.locator(`[data-row-id="${ruleId(2)}"]`)).toHaveCount(0);

  // somebody else deletes a rule while it is open here: the sheet stays with what was typed and says so; no word claims a refresh
  const third = ruleId(1);
  await page.locator(`[data-row-id="${third}"]`).getByRole('button', { name: /^Edit/ }).click();
  const edit = page.getByRole('dialog');
  await pick(page, edit, /Then the source is/, 'Referral');
  w.rules.splice(0, w.rules.length, ...w.rules.filter((r) => r.id !== third));
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit.getByText(/Somebody deleted this while you were editing/)).toBeVisible();
  await expect(edit.getByRole('button', { name: /Then the source is/ })).toContainText('Referral');
  await expect(edit.getByText(/Copy what you need, then close/)).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await edit.getByRole('button', { name: 'Close', exact: true }).last().click();
  // a delete of a rule that is gone already counts as done
  await expect(page.locator(`[data-row-id="${third}"]`)).toHaveCount(0);
  const left = page.locator('[data-kind="rule"]').first();
  const leftId = await left.getAttribute('data-row-id');
  w.rules.splice(0, w.rules.length, ...w.rules.filter((r) => r.id !== leftId));
  await left.getByRole('button', { name: /^Delete/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /^Delete (meaning|rule)$/ }).click();
  await expect(page.getByText('Already deleted.')).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.locator('[data-kind="rule"]')).toHaveCount(0);

  // a person without the right: told in words, no list, no button
  const none = meaningWorld({ ads: { ...w.ads, may: false } });
  const other = await visitMeaning(browser, none);
  await expect(other.getByText('You do not have access to ad tracking')).toBeVisible();
  await expect(other.getByRole('button', { name: 'Add a meaning' })).toHaveCount(0);
  expect(new URL(other.url()).pathname).toBe(MEANING);
});
