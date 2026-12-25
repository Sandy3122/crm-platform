// M16-07 (A4): Integrations > Incoming webhooks. Adding one (the secret is shown once and is in no address, title or
// storage), the states in words and the wait for a first test, a delivery with a wrong secret and the warnings, matching the
// fields (a path typed by hand when a name is hidden, the whole map sent again), the deliveries that did not become a lead
// (both lists; Dismiss also when the body is gone), new and old secrets, and a person who may not look. Synthetic data only.
// Run at the milestone close.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import {
  entry,
  entryId,
  expectSent,
  INCOMING,
  metaEntry,
  refuseField,
  SECRET,
  SECRET2,
  source,
  sourceId,
  testField,
  visit,
  world,
} from './support/incoming';
import { id, refuse } from './support/synthetic';

const detail = (n: number) => `${INCOMING}?source=${sourceId(n)}`;
const BASE = '/v1/integrations/lead-sources';

test('adds an incoming webhook: the secret is shown once, and it is in no address, title or storage', async ({ browser }) => {
  const w = world({ sources: [] });
  const page = await visit(browser, w);
  await expect(page.getByText('No incoming webhook yet')).toBeVisible();
  await expectNoSeriousViolations(page);
  await page.getByRole('button', { name: 'Add an incoming webhook' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('Website builder');
  await sheet.getByRole('button', { name: 'Add incoming webhook' }).click();
  expectSent(w.sent[0], {
    method: 'POST',
    path: BASE,
    body: { name: 'Website builder', location_id: id('location', 1), source_category: 'website', rate_limit_per_minute: 600 },
  });
  const secret = page.getByRole('dialog', { name: 'Your secret' });
  await expect(secret).toContainText(SECRET);
  await expect(secret).toContainText('It is not shown again');
  await expect(secret.getByRole('button', { name: 'Copy the secret' })).toBeVisible();
  await expect(secret).toContainText('/v1/public/lead-sources/pub-marker-1');
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-secret');
  await page.keyboard.press('Escape');
  await expect(secret).toBeVisible();
  expect(page.url()).not.toContain(SECRET);
  expect(await page.title()).not.toContain(SECRET);
  expect(await storageText(page)).not.toContain(SECRET);
  await secret.getByRole('button', { name: 'Done, I have copied it' }).click();
  await expect(page.getByRole('heading', { name: 'Website builder', level: 1 })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(SECRET);
  expect(page.url()).toContain(`source=${sourceId(1)}`);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Website builder', level: 1 })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(SECRET);
  await expect(page.locator('[data-secrets]')).toContainText('Its value is not shown again.');
});

test('says the state in words, and the page shows a first test when it arrives', async ({ browser }) => {
  const w = world({
    sources: [
      source(1),
      source(2, { tests_received: 1, last_test_at: '2030-03-10T08:00:00.000Z' }),
      source(3, { status: 'active', tests_received: 1, last_received_at: '2030-03-11T07:30:00.000Z' }),
      source(4, { status: 'paused', secrets: [] }),
    ],
    onRead: (world, s) => {
      // the first test arrives while the page waits: the second read of the first source sees it
      if (s.id === sourceId(1) && world.reads >= 1) {
        s.tests_received = 1;
        s.last_test_at = '2030-03-11T08:05:00.000Z';
      }
    },
  });
  const page = await visit(browser, w);
  const row = (n: number) => page.locator(`[data-source-id="${sourceId(n)}"]`);
  await expect(row(1)).toContainText('Send a test from your tool. This page shows it when it arrives.');
  await expect(row(2)).toContainText('We received a test. Now match its fields.');
  await expect(row(3)).toContainText('Active. Last lead');
  await expect(row(4)).toContainText('Make a new secret before you switch this on.');
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-list');
  await row(1).getByRole('link', { name: 'Website builder' }).click();
  await expect(page.locator('[data-test-state]')).toContainText('Waiting for a test');
  await expect(page.locator('[data-test-state]')).toContainText('1 test received', { timeout: 14000 });
  await expect(page.locator('[data-state-text]')).toContainText('We received a test. Now match its fields.');
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-detail');
  // a source that came back from a restore has no secret: the page says so and offers one
  await page.goto(detail(4));
  await expect(page.locator('[data-no-secret]')).toContainText('has no secret');
  await expect(page.getByRole('button', { name: 'New secret' })).toBeVisible();
});

test('a delivery with a wrong secret and the warnings are said; switching on sends the version, a stale page is told', async ({ browser }) => {
  const w = world({
    sources: [
      source(1, {
        tests_received: 1,
        last_test_at: '2030-03-10T08:00:00.000Z',
        last_refused_at: '2030-03-11T07:00:00.000Z',
        last_refused_code: 'wrong_secret',
        warnings: ['no_contact_field', 'id_field_is_contact'],
      }),
    ],
  });
  const page = await visit(browser, w, { path: detail(1) });
  const refused = page.locator('[data-state="refused-wrong_secret"]');
  await expect(refused).toContainText('A delivery with a wrong secret came');
  await expect(refused).toContainText('Anyone who knows the address can cause this');
  await expect(page.locator('[data-state="warnings"]')).toContainText('No field is matched to a phone number or an e-mail');
  await expect(page.locator('[data-state="warnings"]')).toContainText('The id field is a phone number or an e-mail');
  // switching on is never blocked by a warning
  await page.getByRole('button', { name: 'Switch on' }).first().click();
  expectSent(w.sent[0], { method: 'PATCH', path: `${BASE}/${sourceId(1)}`, ifMatch: '"1"', body: { status: 'active' } });
  await expect(page.locator('[data-state-text]')).toContainText('Active.');
  // another person changed it meanwhile
  const s = w.sources[0];
  if (s) s.version = 7;
  await page.getByRole('button', { name: 'Pause' }).first().click();
  await expect(page.getByText('Someone else changed this record')).toBeVisible();
  await page.getByRole('button', { name: 'Reload record' }).click();
  await page.getByRole('button', { name: 'Pause' }).first().click();
  expectSent(w.sent.at(-1), { method: 'PATCH', path: `${BASE}/${sourceId(1)}`, ifMatch: '"7"', body: { status: 'paused' } });
  await expect(page.locator('[data-state-text]')).toContainText('Paused.');
});

test('matches fields: hidden names are counted, a path can be typed, and the whole map is sent again', async ({ browser }) => {
  const w = world({
    sources: [source(1, { tests_received: 1, last_test_at: '2030-03-10T08:00:00.000Z' })],
    tests: {
      [sourceId(1)]: {
        received_at: '2030-03-10T08:00:00.000Z',
        tests_received: 1,
        values_shown: false,
        hidden_fields: 2,
        fields: [
          testField('contact.name', { values: null }),
          testField('answers[name=city].value', { values: null }),
          testField('utm_source', { values: null, automatic: 'visit' }),
        ],
      },
    },
    maps: {
      [sourceId(1)]: [{ path: 'contact.name', kind: 'contact', target: { field: 'full_name' }, updated_at: '2030-03-10T09:00:00.000Z' }],
    },
  });
  const page = await visit(browser, w, { path: detail(1) });
  const field = (path: string) => page.locator(`[data-field="${path}"]`);
  await expect(page.locator('[data-hidden-fields="2"]')).toContainText('2 field names are not shown');
  await expect(page.getByText('Values are shown only to people who may see every contact.')).toBeVisible();
  await expect(field('contact.name')).toContainText('Full name');
  await expect(field('utm_source')).toContainText('saves it with the ad and website details by itself');
  await expectNoSeriousViolations(page);
  // a hidden name: its path is typed, and it is matched as consent
  await page.getByRole('button', { name: 'Match a path I type' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Field path').fill('5551234567');
  await sheet.getByRole('button', { name: /Where the answer goes/ }).click();
  await page.getByRole('option', { name: 'Consent to be contacted' }).click();
  await sheet.getByRole('button', { name: 'Match this field' }).click();
  await expect(sheet).toHaveCount(0);
  expectSent(w.sent[0], {
    method: 'PUT',
    path: `${BASE}/${sourceId(1)}/field-map`,
    ifMatch: '"1"',
    body: {
      mappings: [
        { path: 'contact.name', kind: 'contact', target: { field: 'full_name' } },
        { path: '5551234567', kind: 'consent', target: { channel: 'whatsapp', purpose: 'marketing' } },
      ],
    },
  });
  await expect(field('5551234567')).toContainText('Consent to be contacted by WhatsApp');
  // a field of the ad and website details: a click id is never a URL value, and nothing is sent
  await page.getByRole('button', { name: /^Match:.*answers/ }).click();
  const second = page.getByRole('dialog');
  await second.getByRole('button', { name: /Where the answer goes/ }).click();
  await page.getByRole('option', { name: 'Ad and website details of the lead' }).click();
  await second.getByLabel('Name of the URL value').fill('gclid');
  await second.getByRole('button', { name: 'Match this field' }).click();
  await expect(second).toContainText('This name holds a click id');
  expect(w.sent).toHaveLength(1);
  await second.getByLabel('Name of the URL value').fill('utm_city');
  await second.getByRole('button', { name: 'Match this field' }).click();
  await expect(second).toHaveCount(0);
  expectSent(w.sent[1], {
    method: 'PUT',
    path: `${BASE}/${sourceId(1)}/field-map`,
    ifMatch: '"2"',
    body: {
      mappings: [
        { path: 'contact.name', kind: 'contact', target: { field: 'full_name' } },
        { path: '5551234567', kind: 'consent', target: { channel: 'whatsapp', purpose: 'marketing' } },
        { path: 'answers[name=city].value', kind: 'visit', target: { part: 'value', name: 'utm_city', touch: 'first' } },
      ],
    },
  });
  await shot(page, 'incoming-map');
});

test('leads that did not arrive: both lists, kept_until in words, Dismiss also when the body is gone', async ({ browser }) => {
  const w = world({
    entries: [
      entry(1),
      entry(2, { reason: 'payload_unreadable', kept_until: null }),
      entry(3, { reason: 'repeat_with_other_content', status: 'waiting' }),
    ],
    meta: [metaEntry(1), metaEntry(2)],
    details: {
      [entryId(1)]: {
        inbox_id: entryId(1),
        lead_source_id: sourceId(1),
        received_at: '2030-03-01T09:00:00.000Z',
        status: 'needs_action',
        reason: 'lead_not_identified',
        next_try_at: null,
        kept_until: '2030-03-20T09:00:00.000Z',
        body: 'kept',
        values_shown: false,
        hidden_fields: 1,
        fields: [testField('answers[name=city].value', { values: null })],
      },
    },
  });
  const page = await visit(browser, w, { path: `${INCOMING}?tab=attention` });
  await expect(page.locator('[data-count="attention"]')).toHaveText('5');
  await expect(page.locator('[data-section="stuck-webhook"]')).toBeVisible();
  await expect(page.locator('[data-section="stuck-meta"]')).toContainText('Facebook Page');
  await expect(page.locator('[data-section="stuck-meta"]')).toContainText('Website form');
  const one = page.locator(`[data-entry="${entryId(1)}"]`);
  const gone = page.locator(`[data-entry="${entryId(2)}"]`);
  await expect(one.locator('[data-kept]')).toContainText('The delivery is kept until');
  await expect(gone.locator('[data-kept]')).toContainText('The delivery is deleted. It cannot be tried again.');
  await expect(gone.getByRole('button', { name: /^Try again/ })).toHaveCount(0);
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-attention');
  // what a delivery holds, field by field; names only for a person who may not see the values
  await one.getByRole('button', { name: /^See what came/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('answers[name=city].value');
  await expect(sheet).toContainText('1 field name is not shown');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await one.getByRole('button', { name: /^Try again/ }).click();
  expectSent(w.sent[0], { method: 'POST', path: `/v1/integrations/lead-attention/${entryId(1)}/retry` });
  // the body is deleted already: dismiss still works, after asking
  await gone.getByRole('button', { name: /^Dismiss/ }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('The kept delivery is deleted now.');
  await ask.getByRole('button', { name: 'Dismiss delivery' }).click();
  expectSent(w.sent[1], { method: 'POST', path: `/v1/integrations/lead-attention/${entryId(2)}/dismiss` });
  await expect(gone).toHaveCount(0);
  // the page of one incoming webhook lists only its own, and tries them all again
  await page.goto(detail(1));
  await expect(page.locator('[data-entry]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Try all again' }).click();
  expectSent(w.sent[2], { method: 'POST', path: `${BASE}/${sourceId(1)}/retry-failed` });
});

test('a new secret is shown once and the old one works 24 hours more; a second is refused until the old one is stopped', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: detail(1) });
  await page.getByRole('button', { name: 'New secret' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('The old secret works for 24 more hours');
  await ask.getByRole('button', { name: 'Make new secret' }).click();
  expectSent(w.sent[0], { method: 'POST', path: `${BASE}/${sourceId(1)}/rotate-secret`, ifMatch: '"1"' });
  const shown = page.getByRole('dialog', { name: 'Your new secret' });
  await expect(shown).toContainText(SECRET2);
  await expect(shown).toContainText('The old secret works for 24 more hours');
  expect(await storageText(page)).not.toContain(SECRET2);
  await shown.getByRole('button', { name: 'Done, I have copied it' }).click();
  await expect(page.locator('body')).not.toContainText(SECRET2);
  await expect(page.locator('[data-replaced-secret]')).toContainText('Replaced secret, works until');
  // a second new secret while the old one still works is refused in words
  await page.getByRole('button', { name: 'New secret' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Make new secret' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('A replaced secret still works. Stop it first');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop the old secret now' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop old secret' }).click();
  expectSent(w.sent.at(-1), { method: 'POST', path: `${BASE}/${sourceId(1)}/previous-secret/revoke`, ifMatch: '"2"' });
  await expect(page.locator('[data-replaced-secret]')).toHaveCount(0);
});

test('a person who may not look is told; a limit and a removal are said in words', async ({ browser }) => {
  const denied = world({ readRefuse: { list: refuse(403, 'forbidden', 'Forbidden') } });
  const closed = await visit(browser, denied);
  await expect(closed.getByText('You do not have access to incoming webhooks')).toBeVisible();
  await closed.close();

  const w = world({ refuse: { create: refuseField('request', 'limit_reached') } });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Add an incoming webhook' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('One more');
  await sheet.getByRole('button', { name: 'Add incoming webhook' }).click();
  await expect(sheet).toContainText('You have 100 incoming webhooks. Remove one to add another.');
  await expect(page.getByRole('dialog', { name: 'Your secret' })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('link', { name: 'Website builder' }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove incoming webhook' }).click();
  expectSent(w.sent.at(-1), { method: 'DELETE', path: `${BASE}/${sourceId(1)}`, ifMatch: '"1"' });
  await expect(page.getByText('No incoming webhook yet')).toBeVisible();
  expect(page.url()).not.toContain('source=');
});
