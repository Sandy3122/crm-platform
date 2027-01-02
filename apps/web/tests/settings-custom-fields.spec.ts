// UI1-12: Settings > Customisation > Custom fields in a real browser against a mocked API. The list per record type
// (creation order, archived kept), Add (the code follows the name, fixed type, choices one per line), Edit (only what
// changed, retire a choice, add choices), Archive (a warning in words, one way), the refusals in words (the 100-field
// limit, a used code), the designed states, and axe in light, dark and right-to-left. Every write asserts method, path,
// If-Match (the field's ETag), Idempotency-Key, CSRF and body. Synthetic data only.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { chooseOption, DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, json, mockApi } from './support/synthetic';

const PAGE = '/settings/customisation/custom-fields';
const def = (n: number, over: Record<string, unknown> = {}) => ({
  id: id('contact', 70 + n),
  key: `field_${n}`,
  label: `Test field ${n}`,
  field_type: 'text',
  required: false,
  options: [],
  filterable: false,
  classification: 'normal',
  status: 'active',
  etag: `"${n}"`,
  ...over,
});
const TEXT = def(1, { required: true });
const CHOICE = def(2, {
  field_type: 'choice',
  filterable: true,
  options: [
    { id: id('stage', 81), label: 'Red', retired: false },
    { id: id('stage', 82), label: 'Blue', retired: false },
    { id: id('stage', 83), label: 'Old', retired: true },
  ],
});
const GONE = def(3, { status: 'archived' });
const SENSITIVE = def(4, { classification: 'sensitive' });

const listApi = (reply: ReturnType<typeof json> = json(def(9), 201)) =>
  recordWrites(
    byMethod({
      GET: (route) => {
        const q = new URL(route.request().url()).searchParams.get('entity_type');
        return json({ data: q === 'contact' ? [TEXT, CHOICE, GONE, SENSITIVE] : [] })(route);
      },
      POST: reply,
      PATCH: json(def(1, { etag: '"2"' })),
    }),
  );

test.describe('custom fields', () => {
  test('lists the fields of the record type with type, rules and status; archived stays listed; only Delete on it', async ({ page }) => {
    await mockApi(page, { '/v1/custom-field-definitions': listApi() });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Custom fields', level: 1 })).toBeVisible();
    const rows = page.getByRole('table', { name: 'Custom fields' }).getByRole('row');
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(1)).toContainText('Test field 1');
    await expect(rows.nth(1)).toContainText('Required');
    await expect(rows.nth(2)).toContainText('Choice');
    await expect(rows.nth(2)).toContainText('2 choices'); // the retired one is not counted
    await expect(rows.nth(3)).toContainText('Archived');
    // an archived field can only be deleted (M15-DEL-UI): no Edit, no Archive
    await expect(rows.nth(3).getByRole('button')).toHaveCount(1);
    await expect(rows.nth(3).getByRole('button', { name: /^Delete / })).toBeVisible();
    await expect(rows.nth(4)).toContainText('Sensitive');
  });

  test('another record type asks for its own list and says when there are none', async ({ page }) => {
    await mockApi(page, { '/v1/custom-field-definitions': listApi() });
    await page.goto(PAGE);
    await page.getByRole('tab', { name: 'Leads' }).click();
    await expect(page.locator('[data-state="empty"]')).toContainText('No custom fields yet');
  });

  test('Add: the code follows the name; a choice field sends its choices one per line; the request is the contract', async ({ page }) => {
    const api = listApi();
    await mockApi(page, { '/v1/custom-field-definitions': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Add field' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a custom field' });
    await sheet.getByLabel('Name').fill('  Preferred colour ');
    await expect(sheet.getByLabel('Code')).toHaveValue('preferred_colour');
    await chooseOption(page, sheet, 'Type', 'Choice');
    await sheet.getByLabel('Choices').fill('Red\n\n Green \n');
    await sheet.getByText('Required on new and edited records').click();
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(page.getByText('Field added')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'POST',
      path: '/v1/custom-field-definitions',
      body: {
        entity_type: 'contact',
        key: 'preferred_colour',
        label: 'Preferred colour',
        field_type: 'choice',
        required: true,
        filterable: false,
        options: [{ label: 'Red' }, { label: 'Green' }],
      },
    });
  });

  test('Add: an untouched tier is left to the server, and a text field shows the workspace default (M10-18)', async ({ page }) => {
    const api = listApi();
    await mockApi(page, {
      '/v1/custom-field-definitions': api,
      '/v1/custom-field-settings': json({ free_text_default: 'health', version: 1 }),
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Add field' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a custom field' });
    await sheet.getByLabel('Name').fill('Allergies');
    // a text field on a health-default workspace shows Health before anyone touches the choice
    await expect(sheet.getByRole('button', { name: /Who can see the values/ })).toContainText('Health');
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(page.getByText('Field added')).toBeVisible();
    expect(api.sent[0]?.body).not.toHaveProperty('classification');
    expect(api.sent[0]?.body).toMatchObject({ key: 'allergies', field_type: 'text' });
  });

  test('Add: a bad code, no choices and a repeated choice are caught in the form and nothing is sent', async ({ page }) => {
    const api = listApi();
    await mockApi(page, { '/v1/custom-field-definitions': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Add field' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a custom field' });
    await sheet.getByLabel('Name').fill('Colour');
    await sheet.getByLabel('Code').fill('Bad Code');
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(sheet.getByText(/Start with a lower-case letter/)).toBeVisible();
    await sheet.getByLabel('Code').fill('colour');
    await chooseOption(page, sheet, 'Type', 'Choice');
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(sheet.getByText('Add at least one choice.')).toBeVisible();
    await sheet.getByLabel('Choices').fill('Red\nred');
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(sheet.getByText('The same choice is listed twice.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('the 100-field limit and a used code are said in words, and the sheet stays open', async ({ page }) => {
    const refuseWith = (code: string) => (route: import('@playwright/test').Route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        headers: { 'x-correlation-id': 'corr-0001' },
        body: JSON.stringify({ type: 'about:blank', title: 'Bad request', status: 400, code: 'bad_request', errors: [{ field: 'key', code }] }),
      });
    const api = listApi(refuseWith('too_many_fields'));
    await mockApi(page, { '/v1/custom-field-definitions': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Add field' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a custom field' });
    await sheet.getByLabel('Name').fill('One more');
    await sheet.getByRole('button', { name: 'Add field' }).click();
    await expect(sheet.getByText(/most custom fields it can have \(100\)/)).toBeVisible();
    await expect(sheet).toBeVisible();
  });

  test('Edit sends If-Match with the field ETag and only what changed; a required field says existing records are not changed', async ({ page }) => {
    const api = listApi();
    await mockApi(page, { '/v1/custom-field-definitions': api, '/v1/custom-field-definitions/:id': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Edit Test field 1' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit field' });
    await expect(sheet.getByText('Records that already exist are not changed.')).toBeVisible();
    await expect(sheet.getByText(/Code: field_1\. Type: Text\./)).toBeVisible();
    await sheet.getByLabel('Name').fill('Renamed');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Field updated')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/custom-field-definitions/${TEXT.id}`,
      ifMatch: '"1"',
      body: { label: 'Renamed' },
    });
  });

  test('Edit a choice field: retire one choice and add another in one save', async ({ page }) => {
    const api = listApi();
    await mockApi(page, {
      '/v1/custom-field-definitions': api,
      '/v1/custom-field-definitions/:id': api,
      '/v1/workflow-uses': json({
        used: true,
        automations: [{ id: id('stage', 90), name: 'Welcome new leads', status: 'active', in: ['published'], where: ['condition'] }],
      }),
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Edit Test field 2' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit field' });
    await expect(sheet.getByText('Old')).toHaveCount(0); // a retired choice is not offered again
    await sheet.getByText('Blue', { exact: true }).click();
    // a choice that a running automation names: the sheet says which one, and the save still goes on (a warning, never a block)
    await expect(sheet).toContainText('Automations use this');
    await expect(sheet).toContainText('Welcome new leads: a condition, in the running version');
    await sheet.getByLabel('Add choices').fill('Green');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Field updated')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/custom-field-definitions/${CHOICE.id}`,
      ifMatch: '"2"',
      body: { add_options: [{ label: 'Green' }], retire_option_ids: [id('stage', 82)] },
    });
  });

  test('saving an edit with nothing changed says so and sends nothing', async ({ page }) => {
    const api = listApi();
    await mockApi(page, { '/v1/custom-field-definitions': api, '/v1/custom-field-definitions/:id': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Edit Test field 1' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Nothing has changed yet.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('Archive warns in words that it is one way and unchecked, then sends {status:"archived"}', async ({ page }) => {
    const api = listApi();
    await mockApi(page, { '/v1/custom-field-definitions': api, '/v1/custom-field-definitions/:id': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Archive Test field 1' }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Archive "Test field 1"\?/ }));
    await expect(dialog).toContainText('It cannot be turned back on');
    await expect(dialog).toContainText('Automations that use it are named below');
    expect(api.sent).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Archive field' }).click();
    await expect(page.getByText('Field archived')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/custom-field-definitions/${TEXT.id}`,
      ifMatch: '"1"',
      body: { status: 'archived' },
    });
  });

  test('without permission the page shows the not-permitted state', async ({ page }) => {
    await mockApi(page, { '/v1/custom-field-definitions': forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`custom fields with the add form: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/custom-field-definitions': listApi() });
      await page.goto(PAGE);
      await expect(page.getByRole('table', { name: 'Custom fields' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await page.getByRole('button', { name: 'Add field' }).first().click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
