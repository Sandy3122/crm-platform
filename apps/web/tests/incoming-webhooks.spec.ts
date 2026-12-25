// M16-07 (A4): Integrations > Incoming webhooks. Adding one (the secret is shown once and is in no address, title or
// storage), the states in words and the wait for a first test, a delivery with a wrong secret and the warnings, matching the
// fields (a path typed by hand when a name is hidden, the whole map sent again), the deliveries that did not become a lead
// (one place: the Needs attention page, tab "Leads not added yet"; Dismiss also when the body is gone), new and old secrets, and a person who may not look. Synthetic data only.
// Run at the milestone close.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import {
  entry,
  entryId,
  expectSent,
  INCOMING,
  LEADS_PAGE,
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
import { id, location, page1, refuse } from './support/synthetic';

const detail = (n: number) => `${INCOMING}?source=${sourceId(n)}`;
const BASE = '/v1/integrations/lead-sources';

test('adds an incoming webhook: the secret is shown once, and it is in no address, title or storage', async ({ browser }) => {
  const w = world({ sources: [] });
  const page = await visit(browser, w);
  await expect(page.getByText('No incoming webhook yet')).toBeVisible();
  await expectNoSeriousViolations(page);
  await page.getByRole('button', { name: 'Add an incoming webhook' }).click();
  const sheet = page.getByRole('dialog');
  // the two settings few people need are folded away
  await expect(sheet.getByLabel('Deliveries a minute')).toBeHidden();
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
  // focus lands on the secret's Copy button, and the dialog says how to send it
  await expect(secret.getByRole('button', { name: 'Copy the secret' })).toBeFocused();
  await expect(secret.locator('[data-how-to-send]')).toContainText('X-Webhook-Secret');
  await expect(secret.getByRole('button', { name: 'Copy the header name' })).toBeVisible();
  await expect(secret.locator('[data-how-to-send]')).toContainText('Never put the secret in a page of a website');
  await expect(secret).toContainText('/v1/public/lead-sources/pub-marker-1');
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-secret');
  await page.keyboard.press('Escape');
  await expect(secret).toBeVisible();
  expect(page.url()).not.toContain(SECRET);
  expect(await page.title()).not.toContain(SECRET);
  expect(await storageText(page)).not.toContain(SECRET);
  // closing without a copy asks once
  await secret.getByRole('button', { name: 'Done, I have copied it' }).click();
  await expect(secret.locator('[data-state="not-copied"]')).toContainText('You have not copied the secret');
  await secret.getByRole('button', { name: 'Done, I have copied it' }).click();
  await expect(page.getByRole('heading', { name: 'Website builder', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Website builder', level: 1 })).toBeFocused();
  await expect(page.locator('[data-how-to-send]')).toContainText('X-Webhook-Secret');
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
      source(2, { tests_received: 1, last_test_at: '2030-03-10T08:00:00.000Z', warnings: ['no_contact_field'] }),
      source(5, { tests_received: 1, last_test_at: '2030-03-10T08:00:00.000Z' }),
      source(3, { status: 'active', tests_received: 1, last_received_at: '2030-03-11T07:30:00.000Z' }),
      source(4, { status: 'paused', secrets: [] }),
    ],
    onRead: (world, s) => {
      // the first test arrives while the page waits: the second read of the first source sees it
      if (s.id === sourceId(1) && world.reads >= 1) {
        s.tests_received = 1;
        s.last_test_at = '2030-03-11T08:05:00.000Z';
        world.tests[s.id] = {
          received_at: s.last_test_at,
          tests_received: 1,
          values_shown: true,
          hidden_fields: 0,
          fields: [testField('contact.phone', { automatic: 'contact' }), testField('answers.city')],
        };
      }
    },
  });
  const page = await visit(browser, w);
  const row = (n: number) => page.locator(`[data-source-id="${sourceId(n)}"]`);
  await expect(row(1)).toContainText('Send a test from your tool. This page shows it when it arrives.');
  await expect(row(2)).toContainText('We received a test. Now match its fields.');
  await expect(row(5)).toContainText('Ready to switch on');
  await expect(row(3)).toContainText('Active. Last lead');
  await expect(row(4)).toContainText('Make a new secret before you switch this on.');
  await expectNoSeriousViolations(page);
  await shot(page, 'incoming-list');
  await row(1).getByRole('link', { name: 'Website builder' }).click();
  await expect(page.locator('[data-test-state]')).toContainText('Waiting for a test');
  await expect(page.locator('[data-test-state]')).toContainText('1 test received', { timeout: 14000 });
  await expect(page.locator('[data-state-text]')).toContainText('The test looks complete.');
  // step 3 shows the fields of the test that arrived while the page was open
  await expect(page.locator('[data-step="3"] [data-field="answers.city"]')).toBeVisible({ timeout: 14000 });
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
  const page = await visit(
    browser,
    w,
    { path: detail(1) },
    { '/v1/locations': page1([location(), location({ id: id('location', 2), name: 'Test Location Deira' })]) },
  );
  const refused = page.locator('[data-step="1"] [data-state="refused-wrong_secret"]');
  await expect(refused).toContainText('A delivery with a wrong secret came');
  await expect(refused).toContainText('Anyone who knows the address can cause this');
  const warnings = page.locator('[data-step="3"] [data-state="warnings"]');
  await expect(warnings).toContainText('No field is matched to a phone number or an e-mail');
  await expect(warnings).toContainText('The id field is a phone number or an e-mail');
  await expect(page.locator('[data-step="4"]')).toContainText('You can switch on before a test. The page then lists what to check.');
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
  // two people edit one source: the name is changed here while a colleague moves it to another Location. After Reload the
  // save holds only the name, with the version just read: the colleague's Location is not put back
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = page.getByRole('dialog');
  await edit.getByLabel('Name').fill('Website builder 2');
  const live = w.sources[0];
  let fresh = 0;
  if (live) {
    live.location_id = id('location', 2);
    live.version += 1;
    fresh = live.version;
  }
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await edit.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(edit.getByLabel('Name')).toHaveValue('Website builder 2');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toHaveCount(0);
  expectSent(w.sent.at(-1), {
    method: 'PATCH',
    path: `${BASE}/${sourceId(1)}`,
    ifMatch: `"${fresh}"`,
    body: { name: 'Website builder 2' },
  });
});

test('matches fields: hidden names are counted, a path can be typed, and the whole map is sent again with the map\'s own version', async ({ browser }) => {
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
      [sourceId(1)]: [
        { path: 'contact.name', kind: 'contact', target: { field: 'full_name' }, updated_at: '2030-03-10T09:00:00.000Z' },
        // matched by another person after this page read the source: it must not be dropped by this save
        { path: 'other.person', kind: 'ignore', target: {}, updated_at: '2030-03-10T09:30:00.000Z' },
      ],
    },
    // the map was saved (version 5) after the source was read (version 1): the save goes against the map's own read
    mapVersion: 5,
  });
  const page = await visit(browser, w, { path: detail(1) });
  const field = (path: string) => page.locator(`[data-field="${path}"]`);
  await expect(page.locator('[data-hidden-fields="2"]')).toContainText('2 field names are not shown');
  await expect(page.getByText('Values are shown only to people who may see every contact.')).toBeVisible();
  await expect(field('contact.name')).toContainText('Full name');
  await expect(field('utm_source')).toContainText('saves it with the ad and website details by itself');
  await expectNoSeriousViolations(page);
  // a hidden name: its path is typed, and it is matched as consent
  await page.getByRole('button', { name: 'Type a field name' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Field name').fill('5551234567');
  await sheet.getByRole('button', { name: /Where the answer goes/ }).click();
  await page.getByRole('option', { name: 'Consent to be contacted' }).click();
  await sheet.getByRole('button', { name: 'Match this field' }).click();
  await expect(sheet).toHaveCount(0);
  expectSent(w.sent[0], {
    method: 'PUT',
    path: `${BASE}/${sourceId(1)}/field-map`,
    ifMatch: '"5"',
    body: {
      mappings: [
        { path: 'contact.name', kind: 'contact', target: { field: 'full_name' } },
        { path: 'other.person', kind: 'ignore', target: {} },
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
    ifMatch: '"6"',
    body: {
      mappings: [
        { path: 'contact.name', kind: 'contact', target: { field: 'full_name' } },
        { path: 'other.person', kind: 'ignore', target: {} },
        { path: '5551234567', kind: 'consent', target: { channel: 'whatsapp', purpose: 'marketing' } },
        { path: 'answers[name=city].value', kind: 'visit', target: { part: 'value', name: 'utm_city', touch: 'first' } },
      ],
    },
  });
  // a save refused because of ANOTHER mapping (a removed Location) names that field, from the list that was sent
  w.refuse.map = refuseField('mappings/1/target/location_id', 'not_writable');
  await page.getByRole('button', { name: /^Match:.*utm_source/ }).click();
  const third = page.getByRole('dialog');
  await third.getByRole('button', { name: /Where the answer goes/ }).click();
  await page.getByRole('option', { name: 'Consent to be contacted' }).click();
  await third.getByRole('button', { name: 'Match this field' }).click();
  await expect(third).toContainText(/The matching of .*other\.person.* was not saved/);
  await shot(page, 'incoming-map');
});

test('leads not added yet: one place with both lists, kept_until in words, Dismiss says what is lost, also when the body is gone', async ({ browser }) => {
  const w = world({
    sources: [source(1), source(2)],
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
  const page = await visit(browser, w, { path: LEADS_PAGE });
  await expect(page.getByRole('tab', { name: /^Leads not added yet/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-count="leads"]')).toHaveText('5');
  await expect(page.locator('[data-section="stuck-webhook"]')).toBeVisible();
  await expect(page.locator('[data-section="stuck-meta"]')).toContainText('Facebook Page');
  await expect(page.locator('[data-section="stuck-meta"]')).toContainText('Website form');
  const one = page.locator(`[data-entry="${entryId(1)}"]`);
  const gone = page.locator(`[data-entry="${entryId(2)}"]`);
  await expect(one.locator('[data-kept]')).toContainText('The delivery is kept until');
  await expect(gone.locator('[data-kept]')).toContainText('The delivery is deleted. It cannot be tried again.');
  await expect(gone.getByRole('button', { name: /^Try again/ })).toHaveCount(0);
  // a repeat with other content needs a person: "Needs you", not "Waiting"
  await expect(page.locator(`[data-entry="${entryId(3)}"]`)).toContainText('Needs you');
  // the words follow the system: a Facebook Page and a form are not told alike
  await expect(page.locator(`[data-entry="${entryId(51)}"]`)).toContainText('The Facebook Page was disconnected');
  await expect(page.locator(`[data-entry="${entryId(52)}"]`)).toContainText('The form was disconnected');
  await expect(page.locator(`[data-entry="${entryId(52)}"]`)).not.toContainText('Facebook');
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
  await expect(ask).toContainText('It leaves this list. What it held was already deleted.');
  await ask.getByRole('button', { name: 'Dismiss delivery' }).click();
  expectSent(w.sent[1], { method: 'POST', path: `/v1/integrations/lead-attention/${entryId(2)}/dismiss` });
  await expect(gone).toHaveCount(0);
  // a kept one says what is lost; an answer "already done" is not worded as a dismissal
  w.dismissResult = 'already_done';
  const repeat = page.locator(`[data-entry="${entryId(3)}"]`);
  await repeat.getByRole('button', { name: /^Dismiss/ }).click();
  await expect(page.getByRole('alertdialog')).toContainText('what it holds is deleted now. This cannot be undone. To keep it, match the missing field and press Try again instead.');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Dismiss delivery' }).click();
  await expect(page.getByText('It is already done: it became a lead or was dismissed.')).toBeVisible();
  // the page of one incoming webhook lists only its own, and tries them all again
  await page.goto(detail(1));
  await expect(page.locator('[data-entry]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Try all again' }).click();
  expectSent(w.sent[3], { method: 'POST', path: `${BASE}/${sourceId(1)}/retry-failed` });
  // only 100 are read over all incoming webhooks: when more wait, a webhook with none in view does not say "nothing waits"
  w.webhookTotal = 150;
  await page.goto(detail(2));
  await expect(page.locator('[data-state="stuck-unknown"]')).toContainText('some of this one may not be shown');
  await expect(page.getByRole('button', { name: 'Try all again' })).toBeVisible();
});

test('a new secret is shown once and the old one works 24 hours more; a second is refused until the old one is stopped', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: detail(1) });
  await page.getByRole('button', { name: 'New secret' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('The old secret works for 24 more hours');
  // the read that follows the change fails: the page and the secret on screen stay
  w.failReads = true;
  await ask.getByRole('button', { name: 'Make new secret' }).click();
  expectSent(w.sent[0], { method: 'POST', path: `${BASE}/${sourceId(1)}/rotate-secret`, ifMatch: '"1"' });
  const shown = page.getByRole('dialog', { name: 'Your new secret' });
  await expect(shown).toContainText(SECRET2);
  await page.waitForTimeout(500);
  await expect(shown).toContainText(SECRET2);
  await expect(shown).toContainText('The old secret works for 24 more hours');
  expect(await storageText(page)).not.toContain(SECRET2);
  await shown.getByRole('button', { name: 'Done, I have copied it' }).click();
  await shown.getByRole('button', { name: 'Done, I have copied it' }).click();
  await expect(page.locator('body')).not.toContainText(SECRET2);
  await expect(page.locator('[data-state="stale"]')).toContainText('We could not refresh this page');
  w.failReads = false;
  await page.locator('[data-state="stale"]').getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-state="stale"]')).toHaveCount(0);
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
  await expect(page.getByRole('alertdialog')).toContainText("Your tool's leads are refused from then on.");
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove incoming webhook' }).click();
  expectSent(w.sent.at(-1), { method: 'DELETE', path: `${BASE}/${sourceId(1)}`, ifMatch: '"1"' });
  await expect(page.getByText('No incoming webhook yet')).toBeVisible();
  expect(page.url()).not.toContain('source=');

  const gone = world();
  const away = await visit(browser, gone, { path: detail(1) });
  // the SAME field changed by both, and the page read the webhook again meanwhile: the save is still refused (it carries
  // the version the sheet opened with), the colleague's name stays, and after Reload the typed name goes with the new version
  await away.getByRole('button', { name: 'Edit', exact: true }).click();
  const again = away.getByRole('dialog');
  await again.getByLabel('Name').fill('Mine');
  const live = gone.sources[0];
  let theirs = 0;
  if (live) {
    live.name = 'Theirs';
    live.version += 1;
    theirs = live.version;
  }
  const count = gone.sent.length;
  // a webhook that waits for its first test is read every 5 seconds: the page behind the sheet shows the colleague's name
  await expect(away.locator('h1').first()).toContainText('Theirs', { timeout: 14000 });
  await again.getByRole('button', { name: 'Save changes' }).click();
  await expect(again).toContainText('Someone changed this first. Press Reload to see it; what you typed stays.');
  expect(gone.sent.length).toBe(count + 1);
  expect(live?.name).toBe('Theirs');
  await again.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(again.getByLabel('Name')).toHaveValue('Mine');
  await again.getByRole('button', { name: 'Save changes' }).click();
  await expect(again).toHaveCount(0);
  expectSent(gone.sent.at(-1), {
    method: 'PATCH',
    path: `${BASE}/${sourceId(1)}`,
    ifMatch: `"${theirs}"`,
    body: { name: 'Mine' },
  });
  // somebody else removes the webhook while a sheet is open: the sheet says so and offers only Close, the page says so and
  // links to the list
  await away.getByRole('button', { name: 'Edit', exact: true }).click();
  const open = away.getByRole('dialog');
  await open.getByLabel('Name').fill('Too late');
  gone.sources = [];
  await open.getByRole('button', { name: 'Save changes' }).click();
  await expect(open).toContainText('Someone removed this incoming webhook. Close this to go back to the list.');
  await expect(open.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await expect(open.getByRole('button', { name: 'Close' })).toBeVisible();
  await open.getByRole('button', { name: 'Close' }).click();
  const note = away.locator('[data-state="removed"]');
  await expect(note).toContainText('Someone removed this incoming webhook.');
  await note.getByRole('link', { name: 'Back to the list' }).click();
  await expect(away.getByText('No incoming webhook yet')).toBeVisible();
});

test('a create that is answered again shows no secret and no address', async ({ browser }) => {
  const w = world({ sources: [], createReplay: true });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Add an incoming webhook' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('Website builder');
  await sheet.getByRole('button', { name: 'Add incoming webhook' }).click();
  const shown = page.getByRole('dialog', { name: 'Your secret' });
  await expect(shown).toContainText('The secret is not shown again');
  await expect(shown.locator('[data-how-to-send]')).toHaveCount(0);
  await expect(shown.getByRole('button', { name: 'Copy the address' })).toHaveCount(0);
  await expect(shown).not.toContainText('/v1/public/lead-sources/');
  await shown.getByRole('button', { name: 'Done' }).click();
  await expect(shown).toHaveCount(0);
});
