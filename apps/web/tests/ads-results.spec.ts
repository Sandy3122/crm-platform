// M16-12b (part 2): Ads > Connections, What is sent and Log. What can hurt, not the wording: a token that is sent once and never
// kept, the second-factor step-up on Connect, Go live and a hashed phone, Remove, Go live and a hashed phone that ask before
// anything is sent, the version on every change, a rule note that does not stop a save, a lead that is linked only where the API
// allows it, Send again and its refusal, and a person with no right. Synthetic data only. Run at the milestone close.
import type { Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import {
  adWorld,
  conn,
  PAGE,
  platform,
  result,
  resultId,
  rule,
  ruleId,
  stageId,
  visitAds,
} from './support/ad-results';
import { expectNoSeriousViolations, pickRadio, shot, storageText } from './support/forms';
import { forbidden, refuse } from './support/synthetic';

const TOKEN = 'synthetic-token-0001';
const SECOND_FACTOR = /second factor verified in the last 10 minutes/;
const LINK = 'Open the second factor page in a new tab';
// The notes the server may send for a platform and for a rule (`src/modules/adresult/warnings.ts`), except the ones the page words
// itself while a mode is live or test (`connection_not_working`, `no_connection_*`: the Mode test below).
const PLATFORM_WARNINGS = [
  'health_categories',
  'google_hash_medical',
  'meta_website_leads',
  'meta_test_without_test_connection',
  'whatsapp_double_count',
  'whatsapp_no_test',
  'silent_limits',
  'google_sign_in_not_available',
  'no_rule',
  'whatsapp_after_restore',
  'sending_not_available',
  'new_dataset',
  'token_not_checked',
  'test_dataset_is_live',
] as const;
const RULE_WARNINGS = [
  'stage_retired',
  'value_field_gone',
  'purchase_without_value',
  'target_looks_personal',
  'target_looks_contact',
  'later_stage_shorter_wait',
  'whatsapp_event_not_named',
] as const;
const connect = (page: Page, key: string) => page.locator(`[data-connect="${key}"]`);

test('Connections: each state is a word and an icon, Google is not set up here, and no token is on the page', async ({ browser }) => {
  const w = adWorld({
    platforms: [
      platform('meta', {
        waiting: 3,
        connections: [
          conn(1),
          conn(2, { purpose: 'test', status: 'needs_token', token_set: false }),
          conn(3, { purpose: 'whatsapp', wa_account_id: '555000111', health: 'blocked' }),
        ],
      }),
      platform('google', { warnings: ['google_sign_in_not_available'] }),
    ],
  });
  const page = await visitAds(browser, PAGE.connections, w);
  const meta = page.locator('section[data-platform="meta"]');
  await expect(meta.locator('[data-connection="meta-results"] [data-connection-state="working"]')).toBeVisible();
  await expect(meta.locator('[data-connection="meta-test"] [data-connection-state="needs_token"]')).toBeVisible();
  await expect(meta.locator('[data-connection="meta-whatsapp"] [data-connection-state="blocked"]')).toBeVisible();
  // a blocked dataset says by whom, that sending has stopped, and offers no other dataset or name to get round it
  await expect(meta.locator('[data-connection="meta-whatsapp"] [data-connection-say]')).toContainText('Blocked by Meta. Sending has stopped.');
  await expect(meta.locator('[data-connection="meta-whatsapp"] [data-connection-say]')).toContainText('We do not offer another dataset or name to get round it.');
  // this system cannot send yet: said plainly
  await expect(meta.locator('[data-hint="cannot-send"]')).toContainText('Nothing is sent yet.');
  await expect(page.locator('[data-hint="google-not-set-up"]')).toBeVisible();
  // the go-live points for Meta are there, and a link to Meta's own help opens in a new tab without a referrer
  await meta.locator('details summary').click();
  await expect(meta.locator('[data-check]')).toHaveCount(4);
  await expect(meta.locator('[data-checklist="meta"] a').first()).toHaveAttribute('rel', /noopener/);
  expect(await page.content()).not.toMatch(/secret_ref|synthetic-token/);
  await expectNoSeriousViolations(page);
  await shot(page, 'ad-connections-light');
});

test('Connect asks for a second factor, clears the token every time, then sends it once and without If-Match', async ({ browser }) => {
  const w = adWorld({ stepUp: true });
  const page = await visitAds(browser, PAGE.connections, w);
  await connect(page, 'meta-results').click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Dataset number').fill('123 456 789');
  await sheet.getByLabel('Access token').fill(TOKEN);
  await sheet.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(sheet.getByText(SECOND_FACTOR)).toBeVisible();
  await expect(sheet.getByRole('link', { name: LINK })).toBeVisible();
  // the token leaves the form whatever the answer; the dataset number stays
  await expect(sheet.getByLabel('Access token')).toHaveValue('');
  await expect(sheet.getByLabel('Dataset number')).toHaveValue('123 456 789');
  expect(await page.content()).not.toContain(TOKEN);
  w.stepUp = false;
  await sheet.getByLabel('Access token').fill(TOKEN);
  await sheet.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect.poll(() => w.sent.length).toBe(2);
  expectWrite(w.sent.at(-1), {
    method: 'PUT',
    path: '/v1/ad-results/connections/meta/results',
    body: { account_id: '123 456 789', token: TOKEN },
  });
  // saved; nothing is sent yet is said; the platform's note is shown and stops nothing
  await expect(sheet.getByRole('status')).toContainText('Nothing is sent yet.');
  await expect(sheet.getByRole('list', { name: 'Notes about this connection' })).toBeVisible();
  expect(await page.content()).not.toContain(TOKEN);
  expect(await storageText(page)).not.toContain(TOKEN);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('[data-connection="meta-results"] [data-connection-state="working"]')).toBeVisible();
});

test('Replace token carries the version and a 412 keeps the number; Remove asks first and sends the version', async ({ browser }) => {
  const w = adWorld({ platforms: [platform('meta', { version: 4, waiting: 2, mode: 'live', connections: [conn(1, { version: 2 })] }), platform('google')] });
  const page = await visitAds(browser, PAGE.connections, w);
  await connect(page, 'meta-results').click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByLabel('Dataset number')).toHaveValue('123456789012345');
  // a colleague replaced it first
  const mine = w.platforms[0]?.connections[0];
  if (mine) mine.version = 3;
  await sheet.getByLabel('Access token').fill(TOKEN);
  await sheet.getByRole('button', { name: 'Replace token' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent.at(-1), {
    method: 'PUT',
    path: '/v1/ad-results/connections/meta/results',
    ifMatch: '"2"',
    body: { account_id: '123456789012345', token: TOKEN },
  });
  await expect(sheet.getByRole('button', { name: 'Reload' })).toBeVisible();
  await sheet.getByRole('button', { name: 'Reload' }).click();
  await sheet.getByLabel('Access token').fill(TOKEN);
  await sheet.getByRole('button', { name: 'Replace token' }).click();
  await expect.poll(() => w.sent.length).toBe(2);
  expectWrite(w.sent.at(-1), {
    method: 'PUT',
    path: '/v1/ad-results/connections/meta/results',
    ifMatch: '"3"',
    body: { account_id: '123456789012345', token: TOKEN },
  });
  await sheet.getByRole('button', { name: 'Done' }).click();

  // Remove asks first; nothing is sent until the red button
  const before = w.sent.length;
  await page.locator('[data-remove]').first().click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  expect(w.sent).toHaveLength(before);
  await dialog.getByRole('button', { name: 'Remove connection' }).click();
  await expect.poll(() => w.sent.length).toBe(before + 1);
  const last = w.sent.at(-1);
  expect(last?.method).toBe('DELETE');
  expect(last?.headers['if-match']).toBe('"1"');
  await expect(page.locator('[data-connection="meta-results"] [data-connection-state="not_connected"]')).toBeVisible();
});

test('What is sent: a radio only chooses and Save mode saves; Go live asks first and needs the second factor; a mode that sends nothing is warned; leaving Live asks first', async ({ browser }) => {
  const w = adWorld({
    platforms: [platform('meta', { version: 4, warnings: [...PLATFORM_WARNINGS] }), platform('google')],
    rules: [rule(1)],
  });
  const page = await visitAds(browser, PAGE.results, w);
  // every note of the platform table is shown, as a sentence with an icon, and stops nothing (the buttons below stay in use)
  const notes = page.getByRole('list', { name: 'Notes about Meta' });
  await expect(notes).toBeVisible();
  for (const code of PLATFORM_WARNINGS) await expect(notes.locator(`[data-note="${code}"]`)).toBeVisible();
  await expect(notes.locator('[data-note]')).toHaveCount(PLATFORM_WARNINGS.length);
  await expect(notes).not.toContainText('cannot word yet');
  const modes = page.getByRole('radiogroup', { name: 'Mode' });
  const save = page.locator('[data-save-mode]');
  await expect(save).toBeDisabled();
  // passing over radios with the arrow keys must never save one
  await modes.getByRole('radio', { name: /^Off/ }).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: /^Live/ })).toBeChecked();
  expect(w.sent).toHaveLength(0);
  await pickRadio(modes, 'Test');
  expect(w.sent).toHaveLength(0);
  await save.click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/ad-results/platforms/meta', ifMatch: '"4"', body: { mode: 'test' } });
  await expect(page.getByRole('radio', { name: /^Test/ })).toBeChecked();

  const before = w.sent.length;
  await pickRadio(modes, 'Live');
  expect(w.sent).toHaveLength(before);
  await save.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-check]')).toHaveCount(4);
  expect(w.sent).toHaveLength(before);
  w.stepUp = true;
  await dialog.getByRole('button', { name: 'Go live' }).click();
  await expect(dialog.getByText(SECOND_FACTOR)).toBeVisible();
  await expect(dialog.getByRole('link', { name: LINK })).toBeVisible();
  w.stepUp = false;
  await dialog.getByRole('button', { name: 'Go live' }).click();
  await expect.poll(() => w.sent.length).toBe(3);
  expectWrite(w.sent.at(-1), { method: 'POST', path: '/v1/ad-results/platforms/meta/go-live', ifMatch: '"5"', body: { confirmed: true } });
  await expect(page.getByRole('radio', { name: /^Live/ })).toBeChecked();

  // live with no working connection: a warning in the Mode section with a way to Connections, and nothing stopped
  const warning = page.locator('[data-section="mode"] [data-warning="connection_not_working"]');
  await expect(warning).toBeVisible();
  await expect(warning.locator('[data-open-connections]')).toHaveAttribute('href', '/ads/connections');
  await expect(warning).toContainText('Live, but nothing is sent: the dataset for results is not connected.');
  // focus went to the chosen radio, not to the page
  await expect(page.getByRole('radio', { name: /^Live/ })).toBeFocused();
  // only WhatsApp rules and a working WhatsApp dataset: nothing is broken, so no "nothing is sent"
  const meta = w.platforms[0];
  if (meta) meta.connections = [conn(1, { purpose: 'whatsapp', wa_account_id: '100200300400500' })];
  w.rules = [rule(1, { channel: 'whatsapp' })];
  await page.reload();
  await expect(page.getByRole('radio', { name: /^Live/ })).toBeChecked();
  await expect(warning).toHaveCount(0);
  // a main rule is added with no main dataset: only that way is said to be broken, the other still sends
  w.rules = [rule(1, { channel: 'whatsapp' }), rule(2)];
  await page.reload();
  await expect(warning).toContainText('still do');
  await expect(warning).not.toContainText('nothing is sent');
  // every way broken: now nothing is sent
  w.rules = [rule(2)];
  await page.reload();
  await expect(warning).toContainText('nothing is sent');

  // leaving Live asks first
  await pickRadio(modes, 'Off');
  await save.click();
  const stop = page.getByRole('alertdialog');
  await expect(stop).toBeVisible();
  expect(w.sent).toHaveLength(3);
  await stop.getByRole('button', { name: 'Stop live sending' }).click();
  await expect.poll(() => w.sent.length).toBe(4);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/ad-results/platforms/meta', ifMatch: '"6"', body: { mode: 'off' } });
  await expect(page.getByRole('radio', { name: /^Off/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Off/ })).toBeFocused();
  await expect(warning).toHaveCount(0);
});

test('What is shared: a hashed phone number asks first and needs the second factor; other switches save at once; off asks nothing', async ({ browser }) => {
  const w = adWorld({ platforms: [platform('meta', { version: 1 }), platform('google')], stepUp: true });
  const page = await visitAds(browser, PAGE.results, w);
  const phone = page.getByRole('switch', { name: 'Send the phone number as a one-way code' });
  await phone.click({ force: true });
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Switch on' }).click();
  await expect(dialog.getByText(SECOND_FACTOR)).toBeVisible();
  w.stepUp = false;
  await dialog.getByRole('button', { name: 'Switch on' }).click();
  await expect.poll(() => w.sent.length).toBe(2);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/ad-results/platforms/meta', ifMatch: '"1"', body: { send_phone_hash: true } });
  await expect(phone).toBeChecked();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  const site = page.getByRole('switch', { name: /Also send results for/ });
  await expect(site).toBeEnabled();
  await site.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => w.sent.length).toBe(3);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/ad-results/platforms/meta', ifMatch: '"2"', body: { send_website_leads: true } });
  const marina = page.getByRole('switch', { name: 'Marina' });
  await expect(marina).toBeEnabled();
  await marina.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => w.sent.length).toBe(4);
  expect((w.sent.at(-1)?.body as { locations: unknown[] }).locations).toHaveLength(1);
  // off asks nothing
  await expect(phone).toBeEnabled();
  await phone.focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect.poll(() => w.sent.length).toBe(5);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: '/v1/ad-results/platforms/meta', ifMatch: '"4"', body: { send_phone_hash: false } });
});

test('Rules: an add checks first and sends the whole rule; a name that looks personal is noted and still saved', async ({ browser }) => {
  const w = adWorld({ platforms: [platform('meta', { version: 1 }), platform('google')] });
  const page = await visitAds(browser, PAGE.results, w);
  await page.locator('[data-add-rule]').click();
  const sheet = page.getByRole('dialog');
  // for WhatsApp ads only the two moments Meta takes are offered
  await pickRadio(sheet, 'WhatsApp ads');
  await sheet.getByRole('button', { name: /When this happens/ }).click();
  await expect(page.getByRole('option')).toHaveCount(2);
  // and the sheet says why the others are not there
  await expect(sheet.locator('[data-hint="whatsapp-events"]')).toContainText('A booked visit, an attended visit and a win are not offered here.');
  await page.keyboard.press('Escape');
  await pickRadio(sheet, 'Forms, website and the rest');
  await sheet.getByRole('button', { name: /When this happens/ }).click();
  await page.getByRole('option', { name: 'Moves to a stage' }).click();
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await expect(sheet.locator('[aria-invalid="true"], [data-invalid="true"]').first()).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await sheet.getByRole('button', { name: /Stage/ }).click();
  await page.getByRole('option', { name: 'Qualified' }).click();
  await sheet.locator('[data-usual="QualifiedLead"]').click();
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent.at(-1), {
    method: 'POST',
    path: '/v1/ad-results/rules',
    body: { platform: 'meta', channel: 'main', event: 'stage_entered', stage_id: stageId(2), target: 'QualifiedLead', wait_minutes: 1440, value_mode: 'none' },
  });
  await expect(page.locator('[data-rule]')).toHaveCount(1);
  // a name that looks like a phone number: a note, never a refusal
  await page.locator('[data-add-rule]').click();
  await sheet.getByLabel(/Send this event name to Meta/).fill('0501234567');
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await expect(page.locator('[data-rule]')).toHaveCount(2);
  await expect(page.locator('[data-note="target_looks_personal"]')).toBeVisible();
  await shot(page, 'ad-results-light');
});

test('Rules: a change sends only what changed with the version; Remove asks first and sends the version', async ({ browser }) => {
  const w = adWorld({
    platforms: [platform('meta', { version: 1, sending_available: true }), platform('google')],
    rules: [
      rule(1, { channel: 'whatsapp', event: 'won', target: 'Purchase', warnings: ['whatsapp_event_not_named'] }),
      rule(2, { in_force: false, warnings: ['stage_retired'] }),
      rule(3, { warnings: [...RULE_WARNINGS] }),
    ],
  });
  const page = await visitAds(browser, PAGE.results, w);
  await expect(page.locator(`[data-rule="${ruleId(2)}"] [data-note="stage_retired"]`)).toBeVisible();
  // every note of a rule is shown at its row, in words
  for (const code of RULE_WARNINGS) await expect(page.locator(`[data-rule="${ruleId(3)}"] [data-note="${code}"]`)).toBeVisible();
  await expect(page.locator(`[data-rule="${ruleId(3)}"] [data-notes]`)).not.toContainText('cannot word yet');
  await page.locator(`[data-edit-rule="${ruleId(1)}"]`).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel(/Send this event name to Meta/).fill('ConvertedLead');
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: `/v1/ad-results/rules/${ruleId(1)}`, ifMatch: '"1"', body: { target: 'ConvertedLead' } });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const second = page.locator(`[data-rule="${ruleId(2)}"]`).getByRole('switch');
  await expect(second).toBeEnabled();
  await second.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => w.sent.length).toBe(2);
  expectWrite(w.sent.at(-1), { method: 'PATCH', path: `/v1/ad-results/rules/${ruleId(2)}`, ifMatch: '"1"', body: { enabled: false } });
  const before = w.sent.length;
  await page.locator(`[data-remove-rule="${ruleId(1)}"]`).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  expect(w.sent).toHaveLength(before);
  await dialog.getByRole('button', { name: 'Remove rule' }).click();
  await expect.poll(() => w.sent.length).toBe(3);
  expectWrite(w.sent.at(-1), { method: 'DELETE', path: `/v1/ad-results/rules/${ruleId(1)}`, ifMatch: '"2"' });
  await expect(page.locator(`[data-rule="${ruleId(1)}"]`)).toHaveCount(0);
});

test('Log: a lead is linked only where the API allows it; Send again works and a refusal is told; no personal data is on the page', async ({ browser }) => {
  const w = adWorld({
    log: [
      result(1, { value_sent: '250.00', currency_sent: 'AED' }),
      result(2, { state: 'refused', reason: 'platform_refused', provider_code: '100/2804001', lead_id: null, can_send_again: true }),
      result(3, { state: 'waiting', before_live: true, event: 'won', target: 'Purchase' }),
      result(4, { state: 'unknown', reason: 'brand_new_reason' }),
      result(5, { state: 'refused', reason: 'platform_refused', can_send_again: true, platform: 'google', target: 'Booked' }),
    ],
  });
  const page = await visitAds(browser, PAGE.log, w);
  const row = (n: number) => page.locator(`[data-result="${resultId(n)}"]`);
  await expect(page.locator('[data-result]')).toHaveCount(5);
  await expect(page.locator('[data-values-note]')).toBeVisible();
  await expect(row(1).locator('[data-lead-link]')).toBeVisible();
  await expect(row(2).locator('[data-lead-link]')).toHaveCount(0);
  await expect(row(2).locator('[data-lead="not-shown"]')).toBeVisible();
  // a reason the page cannot word: a neutral sentence, never the bare code
  expect(await row(4).innerText()).not.toContain('brand_new_reason');
  expect(await page.content()).not.toMatch(/gclid|ctwa|fbclid|@example/i);
  await expectNoSeriousViolations(page);
  await shot(page, 'ad-log-light');

  // Send again: a refusal is told on its row; the next press works
  w.refuse.sendAgain = (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'x', status: 400, code: 'bad_request', errors: [{ field: 'state', code: 'switched_off' }] }),
    });
  await row(5).getByRole('button', { name: /Send again/ }).click();
  await expect(row(5).getByRole('alert')).toContainText('Google');
  await row(2).getByRole('button', { name: /Send again/ }).click();
  await expect(row(2).locator('[data-result-state="waiting"]')).toBeVisible();
  expect(w.sent.at(-1)?.path).toBe(`/v1/ad-results/${resultId(2)}/send-again`);
  expect(w.sent.at(-1)?.body).toBeUndefined();
  await expect(row(2)).toBeFocused();

  // a filter sends a code and never text
  await page.getByRole('button', { name: /State/ }).click();
  await page.getByRole('option', { name: 'Refused' }).click();
  await expect.poll(() => w.logQueries.at(-1)).toContain('state=refused');
});

test('a person with no right is told so on each page, with no buttons; a failed read can be tried again', async ({ browser }) => {
  for (const path of [PAGE.connections, PAGE.results, PAGE.log]) {
    const w = adWorld({ readRefuse: { platforms: forbidden, rules: forbidden, log: forbidden } });
    const page = await visitAds(browser, path, w);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: /^(Connect|Add rule|Go live|Send again|Remove)/ })).toHaveCount(0);
    await page.context().close();
  }
  // the Allow header without PUT: the controls are not drawn, the page says the person can only look
  for (const path of [PAGE.connections, PAGE.results]) {
    const w = adWorld({ allow: 'GET', platforms: [platform('meta', { connections: [conn(1)] }), platform('google')] });
    const page = await visitAds(browser, path, w);
    await expect(page.locator('[data-view-only]')).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: /^(Connect|Replace|Add rule|Save mode|Remove|Enter a new)/ })).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('switch')).toHaveCount(0);
    await page.context().close();
  }
  const w = adWorld({ readRefuse: { platforms: refuse(500, 'internal', 'x') } });
  const page = await visitAds(browser, PAGE.connections, w);
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('dark and right-to-left: the log and the connections pass the accessibility check', async ({ browser }) => {
  const w = adWorld({
    log: [result(1), result(2, { state: 'refused', reason: 'platform_refused', lead_id: null, can_send_again: true })],
    platforms: [platform('meta', { connections: [conn(1)] }), platform('google')],
  });
  const page = await visitAds(browser, PAGE.log, w, { scheme: 'dark', rtl: true });
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('[data-result]')).toHaveCount(2);
  await expectNoSeriousViolations(page);
  await shot(page, 'ad-log-dark-rtl');
  await page.goto(PAGE.connections);
  await page.locator('[data-connection]').first().waitFor();
  await expectNoSeriousViolations(page);
  await shot(page, 'ad-connections-dark-rtl');
});
