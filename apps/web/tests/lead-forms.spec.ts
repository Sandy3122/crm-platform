// M5-09: the Lead forms settings. The page and its sections, creating and changing a hosted form, the key and the embed
// code, the mapping screen (mapped and unmapped, each kind of target) and every refusal in words. Synthetic data only.
import { expect, expectWrite, test } from './fixtures';
import { storageText } from './support/forms';
import { busy, formId, optionId, visit, world } from './support/lead-forms';
import { location, refuse } from './support/synthetic';

const heading = (page: import('@playwright/test').Page, name: string) => page.getByRole('heading', { name, level: 2 });

test.describe('the page', () => {
  test('says plainly that Meta Pages are not available yet and offers no button for them', async ({ browser }) => {
    const page = await visit(browser, world());
    const meta = page.locator('[data-section="meta"]');
    await expect(heading(page, 'Meta Pages')).toBeVisible();
    await expect(meta).toContainText('is not switched on yet');
    await expect(meta.getByRole('button')).toHaveCount(0);
    await expect(meta.getByRole('link')).toHaveCount(0);
  });

  test('lists a form with its status, websites and limits', async ({ browser }) => {
    const page = await visit(browser, busy());
    const cards = page.locator('li[data-form-id]');
    await expect(cards).toHaveCount(2);
    const first = cards.first();
    await expect(first).toContainText('Taking entries');
    await expect(first).toContainText('https://clinic1.example');
    await expect(first).toContainText(/60.*a minute/);
    await expect(first).toContainText(/10.*a minute/);
    await expect(cards.nth(1)).toContainText('Turned off');
    await expect(cards.nth(1)).toContainText('http://localhost:5173');
  });

  test('empty: says what a form is for and offers to create one', async ({ browser }) => {
    const page = await visit(browser, world({ forms: [] }));
    await expect(page.locator('[data-state="empty"]')).toContainText('No website forms yet');
    await expect(page.locator('[data-state="empty"]').getByRole('button', { name: 'Create a website form' })).toBeVisible();
  });

  test('a read that fails shows the error with Try again, which reads again', async ({ browser }) => {
    const w = world({ readRefuse: { forms: refuse(500, 'internal', 'x') } });
    const page = await visit(browser, w);
    await expect(page.locator('[data-state="error"]')).toBeVisible();
    delete w.readRefuse.forms;
    await page.getByRole('button', { name: /try again/i }).click();
    await expect(page.locator('li[data-form-id]')).toHaveCount(1);
  });

  test('a refused read (403) says the person may not see it, and the Meta section stays', async ({ browser }) => {
    const page = await visit(browser, world({ readRefuse: { forms: refuse(403, 'forbidden', 'x') } }));
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.locator('[data-section="meta"]')).toBeVisible();
    await expect(page.locator('li[data-form-id]')).toHaveCount(0);
  });

  test('has the Lead forms entry in the Integrations navigation and the title names no data', async ({ browser }) => {
    const page = await visit(browser, world());
    await expect(page.getByRole('navigation').getByRole('link', { name: 'Lead forms' }).first()).toBeVisible();
    expect(await page.title()).not.toMatch(/TESTKEY|clinic1/);
  });
});

test.describe('create and change a form', () => {
  test('creates a form: checks the websites first, sends the body, then shows the key to copy', async ({ browser }) => {
    const w = world({ forms: [] });
    const page = await visit(browser, w);
    await page.locator('[data-state="empty"]').getByRole('button', { name: 'Create a website form' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create a website form' });
    await dialog.getByLabel('Websites allowed to send entries').fill('https://clinic.example/contact');
    await dialog.getByRole('button', { name: 'Create form' }).click();
    await expect(dialog).toContainText('is not a website address');
    expect(w.sent).toHaveLength(0);
    await dialog.getByLabel('Websites allowed to send entries').fill('https://clinic.example\nhttp://localhost:5173');
    await dialog.getByLabel('Entries a minute, one visitor').fill('5');
    await dialog.getByRole('button', { name: 'Create form' }).click();
    const embed = page.locator('[data-embed]');
    await expect(embed).toBeVisible();
    expectWrite(w.sent[0], {
      method: 'POST',
      path: '/v1/integrations/hosted-forms',
      body: { allowed_origins: ['https://clinic.example', 'http://localhost:5173'], rate_limit_per_minute: 60, rate_limit_per_source_per_minute: 5 },
    });
    await expect(embed.locator('[data-form-key]')).toContainText('TESTKEY_FORM_1');
    await expect(page.locator('li[data-form-id]')).toHaveCount(1);
  });

  test('refuses a limit out of range without sending', async ({ browser }) => {
    const w = world({ forms: [] });
    const page = await visit(browser, w);
    await page.locator('[data-state="empty"]').getByRole('button', { name: 'Create a website form' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Websites allowed to send entries').fill('https://clinic.example');
    await dialog.getByLabel('Entries a minute, whole form').fill('20000');
    await dialog.getByRole('button', { name: 'Create form' }).click();
    await expect(dialog).toContainText('Enter a whole number from 1 to 10');
    expect(w.sent).toHaveLength(0);
  });

  test('changes a form: all four settings go in one PUT, and turning it off is said', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Edit' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit website form' });
    await expect(dialog.getByLabel('Websites allowed to send entries')).toHaveValue('https://clinic1.example\nhttps://www.clinic.example');
    await dialog.getByLabel('Entries a minute, whole form').fill('120');
    await dialog.getByRole('button', { name: /Status/ }).click();
    await page.getByRole('option', { name: 'Turned off' }).click();
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], {
      method: 'PUT',
      path: `/v1/integrations/hosted-forms/${formId(1)}`,
      body: {
        status: 'disabled',
        allowed_origins: ['https://clinic1.example', 'https://www.clinic.example'],
        rate_limit_per_minute: 120,
        rate_limit_per_source_per_minute: 10,
      },
    });
    await expect(page.locator('li[data-form-id]')).toContainText('Turned off');
  });

  test('a refusal of the server is shown in the sheet in words and nothing is lost', async ({ browser }) => {
    const w = world({ refuse: { update: refuse(403, 'forbidden', 'Forbidden') } });
    const page = await visit(browser, w);
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Edit' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Entries a minute, whole form').fill('90');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByLabel('Entries a minute, whole form')).toHaveValue('90');
  });
});

test.describe('the key and the embed code', () => {
  test('shows the key and the snippet with its honeypot, submission id and fill time', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Key and embed code' }).click();
    const dialog = page.getByRole('dialog', { name: 'Key and embed code' });
    await expect(dialog.locator('[data-form-key]')).toHaveText('TESTKEY_FORM_1_ABCDEFGHIJKLMNOP');
    const code = (await dialog.locator('[data-snippet]').textContent()) ?? '';
    expect(code).toContain('/v1/public/forms/TESTKEY_FORM_1_ABCDEFGHIJKLMNOP/submissions');
    expect(code).toContain('crypto.randomUUID()');
    expect(code).toContain('elapsed_ms');
    expect(code).toMatch(/name="website"[\s\S]*autocomplete="off"[\s\S]*tabindex="-1"[\s\S]*aria-hidden="true"/);
    await expect(dialog.locator('[data-embed-waiting]')).toContainText('not enabled yet');
    // text only: the snippet is never put into the page
    await expect(page.locator('form#clinic-enquiry')).toHaveCount(0);
    await expect(page.locator('input[name="website"]')).toHaveCount(0);
  });

  test('copies the key and the code, and says so', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Key and embed code' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Copy key' }).click();
    await expect(dialog.getByRole('status').first()).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('TESTKEY_FORM_1_ABCDEFGHIJKLMNOP');
    await dialog.getByRole('button', { name: 'Copy code' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('<form id="clinic-enquiry"');
  });

  test('says when copying is not possible instead of failing silently', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no')) }, configurable: true });
    });
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Key and embed code' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Copy key' }).click();
    await expect(page.getByRole('dialog').getByRole('status').first()).toContainText('Could not copy');
  });

  test('the key is in no storage and no address', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Key and embed code' }).click();
    await expect(page.locator('[data-form-key]')).toBeVisible();
    expect(await storageText(page)).not.toContain('TESTKEY');
    expect(page.url()).not.toContain('TESTKEY');
  });
});

test.describe('the field mapping screen', () => {
  const open = async (browser: import('@playwright/test').Browser, w = busy()) => {
    const page = await visit(browser, w);
    await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Field mapping' }).click();
    await expect(page.getByRole('heading', { name: 'Field mapping', level: 1 })).toBeVisible();
    return { page, w };
  };

  test('lists the mapped questions in words and the unmapped answers with counts and reasons', async ({ browser }) => {
    const { page } = await open(browser);
    const mapped = page.locator('[data-section="mapped"] li[data-mapped]');
    await expect(mapped).toHaveCount(6);
    await expect(page.locator('[data-mapped="phone"]')).toContainText('Contact: Phone number');
    await expect(page.locator('[data-mapped="treatment"]')).toContainText('Enquiry field: treatment');
    await expect(page.locator('[data-mapped="clinic"]')).toContainText('Location: Test Location Marina');
    await expect(page.locator('[data-mapped="offers_ok"]')).toContainText('Consent to be contacted by WhatsApp');
    await expect(page.locator('[data-mapped="referrer_note"]')).toContainText('Ignored');
    const rows = page.locator('[data-section="unmapped"] li[data-unmapped]');
    await expect(rows).toHaveCount(5);
    await expect(page.locator('[data-unmapped="budget"]')).toContainText(/7 answers/);
    await expect(page.locator('[data-unmapped="budget"]')).toContainText('Not mapped yet');
    await expect(page.locator('[data-unmapped="newsletter"]')).toContainText('1 answer');
    const text = await page.locator('main').innerText();
    expect(text).not.toMatch(/no_mapping|unknown_option|unknown_location|checkbox_no_mapping|consent_without_contact_point/);
  });

  test('shows examples only when the server sent them, and says nothing when it sent none', async ({ browser }) => {
    const { page } = await open(browser);
    await expect(page.locator('[data-unmapped="treatment"] [data-samples]')).toContainText('Test answer one');
    await expect(page.locator('[data-unmapped="budget"] [data-samples]')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText(/hidden|not allowed to see/i);
  });

  test('a reason that mapping cannot fix has no map button', async ({ browser }) => {
    const { page } = await open(browser);
    await expect(page.locator('[data-unmapped="offers_ok"]').getByRole('button')).toHaveCount(0);
    await expect(page.locator('[data-unmapped="budget"]').getByRole('button')).toHaveCount(1);
  });

  test('maps an unmapped question to a contact field and the row leaves the list', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.locator('[data-unmapped="budget"]').getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'Map a question' });
    await expect(dialog.getByLabel('Question key')).toHaveValue('budget');
    await dialog.getByRole('button', { name: /Where the answer goes/ }).click();
    await page.getByRole('option', { name: 'Ignore this question' }).click();
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], { method: 'PUT', path: `/v1/integrations/hosted-forms/${formId(1)}/field-maps/budget`, body: { kind: 'ignore', target: {} } });
    await expect(page.locator('[data-unmapped="budget"]')).toHaveCount(0);
    await expect(page.locator('[data-mapped="budget"]')).toContainText('Ignored');
  });

  test('maps a question to a choice field with its answers matched to choices', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.getByRole('button', { name: 'Map a question' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Question key').fill('service');
    await dialog.getByRole('button', { name: /Where the answer goes/ }).click();
    await page.getByRole('option', { name: 'A custom field of the enquiry' }).click();
    await dialog.getByRole('button', { name: /Custom field of the enquiry/ }).click();
    await page.getByRole('option', { name: 'Treatment wanted' }).click();
    await expect(dialog.getByLabel('Implants')).toBeVisible();
    await expect(dialog.getByLabel('Old option')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toContainText('Match at least one answer to a choice');
    expect(w.sent).toHaveLength(0);
    await dialog.getByLabel('Implants').fill('Dental implants\nImplant');
    await dialog.getByLabel('Braces').fill('Braces');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], {
      method: 'PUT',
      path: `/v1/integrations/hosted-forms/${formId(1)}/field-maps/service`,
      body: { kind: 'inquiry_field', target: { field_key: 'treatment', options: { 'Dental implants': optionId(1), Implant: optionId(1), Braces: optionId(2) } } },
    });
  });

  test('maps a question to a Location and to consent evidence', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.getByRole('button', { name: 'Map a question' }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('Question key').fill('branch');
    await dialog.getByRole('button', { name: /Where the answer goes/ }).click();
    await page.getByRole('option', { name: 'The Location' }).click();
    await dialog.getByLabel('Test Location Marina').fill('Marina');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toHaveCount(0);
    expect(w.sent[0]?.body).toEqual({ kind: 'location', target: { values: { Marina: location().id } } });

    await page.getByRole('button', { name: 'Map a question' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Question key').fill('sms_ok');
    await dialog.getByRole('button', { name: /Where the answer goes/ }).click();
    await page.getByRole('option', { name: 'Consent to be contacted' }).click();
    await dialog.getByRole('button', { name: /Channel the person agreed to/ }).click();
    await page.getByRole('option', { name: 'SMS' }).click();
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toHaveCount(0);
    expect(w.sent[1]?.body).toEqual({ kind: 'consent', target: { channel: 'sms', purpose: 'marketing' } });
  });

  test('refuses a key that is not allowed, and the spam-trap name, before sending', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.getByRole('button', { name: 'Map a question' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Question key').fill('Full Name');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toContainText('Start with a lower-case letter');
    await dialog.getByLabel('Question key').fill('website');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toContainText('kept for the spam trap');
    expect(w.sent).toHaveLength(0);
  });

  test('changes an existing mapping with its values filled in', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.getByRole('button', { name: /Change the mapping of .*treatment/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Change the mapping' });
    await expect(dialog.getByLabel('Question key')).toHaveValue('treatment');
    await expect(dialog.getByLabel('Implants')).toHaveValue('Dental implants');
    await dialog.getByLabel('Braces').fill('Brace');
    await dialog.getByRole('button', { name: 'Save mapping' }).click();
    await expect(dialog).toHaveCount(0);
    expect((w.sent[0]?.body as { target: { options: object } }).target.options).toEqual({ 'Dental implants': optionId(1), Brace: optionId(2) });
  });

  test('removes a mapping after a confirmation, with the next answers explained', async ({ browser }) => {
    const { page, w } = await open(browser);
    await page.getByRole('button', { name: /Remove the mapping of .*phone/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('listed as not placed');
    await dialog.getByRole('button', { name: 'Remove mapping' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], { method: 'DELETE', path: `/v1/integrations/hosted-forms/${formId(1)}/field-maps/phone` });
    await expect(page.locator('[data-mapped="phone"]')).toHaveCount(0);
  });

  test('a refused mapping (403) is said in the sheet', async ({ browser }) => {
    const w = busy();
    w.refuse.map = refuse(403, 'forbidden', 'Forbidden');
    const { page } = await open(browser, w);
    await page.locator('[data-unmapped="budget"]').getByRole('button').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
  });

  test('empty: no questions mapped and nothing unmapped', async ({ browser }) => {
    const { page } = await open(browser, world());
    await expect(page.locator('[data-section="mapped"] [data-state="empty"]')).toContainText('No questions mapped yet');
    await expect(page.locator('[data-state="unmapped-empty"]')).toContainText('has a place');
  });

  test('a read that fails shows the error with Try again; a refused read says so', async ({ browser }) => {
    const w = world({ readRefuse: { maps: refuse(500, 'internal', 'x') } });
    const { page } = await open(browser, w);
    await expect(page.locator('[data-state="error"]')).toBeVisible();
    const refused = world({ readRefuse: { maps: refuse(403, 'forbidden', 'x') } });
    const second = await open(browser, refused);
    await expect(second.page.locator('[data-state="not-permitted"]')).toBeVisible();
  });

  test('Back returns to the list with focus on the button that opened the mapping', async ({ browser }) => {
    const { page } = await open(browser);
    await page.getByRole('button', { name: 'Back to forms' }).click();
    await expect(page.locator(`li[data-form-id="${formId(1)}"] [data-action="map"]`)).toBeFocused();
  });

  test('the mapping screen holds no answer in the address, the title or storage', async ({ browser }) => {
    const { page } = await open(browser);
    const bad = /Test answer|Dental implants|budget|TESTKEY/;
    expect(page.url()).not.toMatch(bad);
    expect(await page.title()).not.toMatch(bad);
    expect(await storageText(page)).not.toMatch(bad);
  });
});

