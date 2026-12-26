// M16-07 part A3b: Ads > Meaning of values > "Waiting for a meaning" and "Fill older leads". The waiting values with their counts
// and a meaning given from a row (the sheet starts filled in), the count before any change with what will and will not change,
// start then running then done, a count that is out of date, a stop because a meaning changed, a person who may not do it
// told why, and a fill that is already running. No value is in the address, the title or storage. Synthetic data only.
// Run at the milestone close.
import type { Locator, Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { fieldId, meaningWorld } from './support/ads-meaning';
import { fillState, fillWorld, preview, refuse, unmapped, visitFill } from './support/ads-fill';
import { world as adsWorld, value } from './support/ads';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';

const pick = async (page: Page, scope: Locator | Page, label: RegExp, option: string) => {
  await scope.getByRole('button', { name: label }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
};
const names = () =>
  adsWorld({
    seen: [],
    values: [value('utm_source'), value('utm_campaign'), value('utm_medium'), value('utm_content'), value('gclid', { click_id: true })],
  });
const counted = () =>
  preview({
    fields: [
      { field_id: fieldId(1), would_fill: 300 },
      { field_id: fieldId(2), would_fill: 40 },
    ],
  });
const dialog = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name });
const fillPost = (f: ReturnType<typeof fillWorld>) => f.sent.filter((s) => s.method === 'POST' && s.path === '/v1/tracking/fill');

test('waiting values show with their lead counts; "Give a meaning" starts the sheet filled in, and after the save the fill is offered', async ({ browser }) => {
  const w = meaningWorld({ ads: names() });
  const f = fillWorld({
    preview: counted(),
    unmapped: {
      utm_source: unmapped('utm_source', [['newsletter', 4]]),
      utm_campaign: unmapped('utm_campaign', [['spring_sale', 12], ['winter_push', 1]], { looks_personal_count: 2 }),
    },
  });
  const page = await visitFill(browser, w, f);
  await page.getByRole('tab', { name: 'Waiting for a meaning' }).click();
  // the first kept name is chosen; a click id is never offered
  await expect(page.locator('[data-kind="waiting"]')).toHaveCount(1);
  await page.getByRole('button', { name: /URL value/ }).click();
  await expect(page.getByRole('option', { name: 'gclid' })).toHaveCount(0);
  await page.getByRole('option', { name: 'utm_campaign', exact: true }).click();
  await expect(page.locator('[data-kind="waiting"]')).toHaveCount(2);
  await expect(page.locator('[data-kind="waiting"]').first()).toContainText('12 leads');
  await expect(page.locator('[data-kind="waiting"]').nth(1)).toContainText('1 lead');
  await expect(page.getByText(/2 values look like an e-mail address or a phone number and are not shown/)).toBeVisible();
  await expectNoSeriousViolations(page);
  await shot(page, 'waiting');
  await page.locator('[data-kind="waiting"]').first().getByRole('button', { name: /^Give a meaning to/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('button', { name: /URL value/ })).toContainText('utm_campaign');
  await expect(sheet.getByLabel('Text')).toHaveValue('spring_sale');
  await expect(sheet.locator('label').filter({ hasText: 'is exactly' }).locator('input')).toBeChecked();
  await pick(page, sheet, /Set this field/, 'Product');
  await pick(page, sheet, /To this option/, 'Implants');
  await sheet.getByRole('button', { name: 'Add meaning' }).click();
  expectWrite(w.sent.at(-1), {
    method: 'POST',
    path: '/v1/tracking/value-maps',
    body: { url_name: 'utm_campaign', match: 'exact', pattern: 'spring_sale', case_sensitive: false, field_id: fieldId(1), option_id: 'opt-1-1' },
  });
  // the fill is offered with its count first; "Not now" changes nothing
  const ask = dialog(page, 'Also fill older leads?');
  await expect(ask).toContainText('340 leads would get values.');
  expect(fillPost(f)).toHaveLength(0);
  await ask.getByRole('button', { name: 'Not now' }).click();
  await expect(ask).toHaveCount(0);
  // nothing a person typed or saw is in the address, the title or storage
  expect(new URL(page.url()).pathname).toBe('/ads/meaning');
  expect(new URL(page.url()).search).toBe('');
  const kept = `${page.url()} ${await page.title()} ${await storageText(page)}`;
  for (const secret of ['spring_sale', 'winter_push', 'newsletter']) expect(kept).not.toContain(secret);
});

test('fill: the count first, what will and will not change, then running, then done', async ({ browser }) => {
  const w = meaningWorld();
  const f = fillWorld({ preview: counted() });
  const page = await visitFill(browser, w, f);
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask).toContainText('340 leads would get values.');
  await expect(ask.getByRole('status')).toContainText('340 leads would get values.');
  await expect(ask).toContainText('1,200 leads were checked.');
  await expect(ask).toContainText(/Product.*: 300/);
  await expect(ask).toContainText(/Campaign group.*: 40/);
  for (const line of [
    'Only empty fields are filled.',
    'A field that someone emptied by hand is filled again.',
    'A field that already has a value is never changed.',
    'Source rules work for new leads only.',
    'No message is sent and no automation starts.',
  ])
    await expect(ask).toContainText(line);
  // the count stores nothing and the start has not been sent
  const counts = f.sent.filter((s) => s.path === '/v1/tracking/fill/preview');
  expect(counts).toHaveLength(1);
  expect(counts[0]?.headers['x-csrf-token']).toBeTruthy();
  expect(fillPost(f)).toHaveLength(0);
  await expectNoSeriousViolations(page);
  await shot(page, 'fill-count');
  await ask.getByRole('button', { name: 'Fill older leads' }).click();
  expectWrite(fillPost(f).at(-1), { method: 'POST', path: '/v1/tracking/fill', body: { settings_tag: 'tag-1' } });
  await expect(ask.getByText('Filling older leads…').last()).toBeVisible();
  await shot(page, 'fill-running');
  await expect(ask.getByText('Done', { exact: true }).last()).toBeVisible({ timeout: 12_000 });
  await expect(ask).toContainText('The empty fields were filled from your meanings.');
  await ask.getByRole('button', { name: 'Close' }).click();
  await expect(ask).toHaveCount(0);
  expect(fillPost(f)).toHaveLength(1);
});

test('fill: nothing to fill, and a check that stopped early says the real number may be higher', async ({ browser }) => {
  const w = meaningWorld();
  const f = fillWorld({ preview: preview({ would_fill: 0, fields: [], leads_scanned: 90 }) });
  const page = await visitFill(browser, w, f);
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask).toContainText('Nothing to fill');
  await expect(ask.getByRole('button', { name: 'Fill older leads' })).toHaveCount(0);
  await ask.getByRole('button', { name: 'Close' }).click();
  f.preview = preview({ complete: false, would_fill: 2400 });
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  await expect(ask).toContainText('At least 2,400 leads would get values.');
  await expect(ask).toContainText('the real number may be higher');
});

test('fill: a person without the right on every location is told why; any other failure can be tried again', async ({ browser }) => {
  const w = meaningWorld();
  const f = fillWorld({ preview: counted(), refuse: { preview: refuse(403, 'forbidden', 'Forbidden') } });
  const page = await visitFill(browser, w, f);
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask).toContainText('only people who can see leads at every location may do it');
  await expect(ask.getByRole('button', { name: 'Fill older leads' })).toHaveCount(0);
  await shot(page, 'fill-refused');
  await ask.getByRole('button', { name: 'Close' }).click();
  f.refuse.preview = refuse(500, 'internal_error', 'Server error');
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  await expect(ask).toContainText('We could not count the older leads');
  await ask.getByRole('button', { name: 'Try again' }).click();
  await expect(ask).toContainText('340 leads would get values.');
});

test('fill: a count that is out of date is counted again, and a stop because a meaning changed offers a new count', async ({ browser }) => {
  const w = meaningWorld();
  const f = fillWorld({ preview: counted(), refuse: { start: refuse(409, 'preview_stale', 'The meanings changed') } });
  const page = await visitFill(browser, w, f);
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask).toContainText('340 leads would get values.');
  f.preview = preview({ would_fill: 350, settings_tag: 'tag-2', fields: [{ field_id: fieldId(1), would_fill: 350 }] });
  await ask.getByRole('button', { name: 'Fill older leads' }).click();
  await expect(ask).toContainText('A meaning changed after the first count');
  await expect(ask).toContainText('350 leads would get values.');
  // the second start carries the new count's tag, then the run stops because a meaning changed meanwhile
  f.states = [fillState({ state: 'stopped', reason: 'settings_changed', started_at: '2030-03-11T08:00:00.000Z' })];
  await ask.getByRole('button', { name: 'Fill older leads' }).click();
  expectWrite(fillPost(f).at(-1), { method: 'POST', path: '/v1/tracking/fill', body: { settings_tag: 'tag-2' } });
  await expect(ask).toContainText('A meaning changed, so it stopped', { timeout: 12_000 });
  f.states = [fillState()];
  f.preview = preview({ would_fill: 20, settings_tag: 'tag-3', fields: [{ field_id: fieldId(1), would_fill: 20 }] });
  await ask.getByRole('button', { name: 'Count again' }).click();
  await expect(ask).toContainText('20 leads would get values.');
});

test('a fill that is already running shows on the button and in the dialog, with no new count; the waiting list says what it cannot show', async ({ browser }) => {
  const w = meaningWorld({ ads: names() });
  const f = fillWorld({
    states: [...Array(4).fill(fillState({ state: 'running', started_at: '2030-03-11T07:50:00.000Z' })), fillState()],
    unmapped: { utm_source: unmapped('utm_source', [], { omitted: true }), utm_medium: unmapped('utm_medium', [], { looks_personal_count: 1 }), utm_content: unmapped('utm_content', [['banner_a', 7]], { more: true }) },
    refuse: {},
  });
  const page = await visitFill(browser, w, f);
  await page.getByRole('button', { name: 'Filling older leads…' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask.getByText('Filling older leads…').last()).toBeVisible();
  await expect(ask).toContainText('It goes on in the background');
  expect(f.sent.filter((s) => s.path === '/v1/tracking/fill/preview')).toHaveLength(0);
  await expect(ask.getByText('Done', { exact: true }).last()).toBeVisible({ timeout: 12_000 });
  await ask.getByRole('button', { name: 'Close' }).click();
  // the waiting list: values you may not see, nothing waiting, and more values than shown
  await page.getByRole('tab', { name: 'Waiting for a meaning' }).click();
  await expect(page.getByText('No values to show you')).toBeVisible();
  await pick(page, page, /URL value/, 'utm_medium');
  await expect(page.getByText('Every value has a meaning')).toBeVisible();
  await expect(page.getByText(/1 value looks like an e-mail address/)).toBeVisible();
  f.refuse.unmapped = refuse(500, 'internal_error', 'Server error');
  await pick(page, page, /URL value/, 'utm_content');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-kind="waiting"]')).toHaveCount(1);
  await expect(page.getByText(/There are more values than shown/)).toBeVisible();
});

const giveFirstMeaning = async (page: Page) => {
  await page.getByRole('tab', { name: 'Waiting for a meaning' }).click();
  await page.locator('[data-kind="waiting"]').first().getByRole('button', { name: /^Give a meaning to/ }).click();
  const sheet = page.getByRole('dialog');
  await pick(page, sheet, /Set this field/, 'Product');
  await pick(page, sheet, /To this option/, 'Implants');
  await sheet.getByRole('button', { name: 'Add meaning' }).click();
  await expect(page.getByText('Saved.', { exact: true }).first()).toBeVisible();
};

test('after a save the fill is offered only when some lead would get a value, and never again after a refusal', async ({ browser }) => {
  const w = meaningWorld({ ads: names() });
  const f = fillWorld({ preview: preview({ would_fill: 0, fields: [] }), unmapped: { utm_source: unmapped('utm_source', [['newsletter', 4]]) } });
  const page = await visitFill(browser, w, f);
  const counts = () => f.sent.filter((s) => s.path === '/v1/tracking/fill/preview').length;
  // nothing would change: counted quietly, no dialog
  await giveFirstMeaning(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(counts()).toBe(1);
  // refused: no dialog, and the page does not ask again
  f.refuse.preview = refuse(403, 'forbidden', 'Forbidden');
  await giveFirstMeaning(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(counts()).toBe(2);
  await giveFirstMeaning(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(counts()).toBe(2);
  // the button stays for everybody, and says why when it is not allowed
  f.preview = counted();
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  await expect(dialog(page, 'Fill older leads')).toContainText('340 leads would get values.');
});

test('a fill that stopped while the window was closed is told by the button and above the new count', async ({ browser }) => {
  const w = meaningWorld();
  const f = fillWorld({ preview: counted(), states: [fillState({ state: 'stopped', reason: 'settings_changed', started_at: '2030-03-10T08:00:00.000Z' })] });
  const page = await visitFill(browser, w, f);
  await expect(page.getByText(/The last fill stopped\. Open/)).toBeVisible();
  await page.getByRole('button', { name: 'Fill older leads' }).click();
  const ask = dialog(page, 'Fill older leads');
  await expect(ask).toContainText('The last fill stopped because someone changed a meaning');
  await expect(ask).toContainText('340 leads would get values.');
  await expectNoSeriousViolations(page);
  await shot(page, 'fill-earlier-stop');
});

test('a quiet count that comes back late does not open over something the person opened meanwhile', async ({ browser }) => {
  const w = meaningWorld({ ads: names() });
  const f = fillWorld({ preview: counted(), unmapped: { utm_source: unmapped('utm_source', [['newsletter', 4]]) } });
  const page = await visitFill(browser, w, f);
  // the count after the save is slow
  f.refuse.preview = async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.fulfill({ json: counted() });
  };
  await giveFirstMeaning(page);
  // the first sheet has the same title: wait until it is really gone, so the one checked below is the second
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add a meaning' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Add a meaning');
  await page.waitForTimeout(4000);
  // the answer came back and was dropped: no question, the sheet is still the one open, and focus is still inside it
  await expect(page.getByRole('dialog', { name: 'Also fill older leads?' })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);
});
