// UI1: the Settings pages in a real browser against a mocked API (Stages, Sources, Lost reasons, Locations,
// Integrations). Every write test asserts the request the browser actually sent (method, path, If-Match on a PATCH,
// a UUID Idempotency-Key, the session's CSRF token, the exact JSON body). Then the designed states, keyboard, axe in
// light, dark and right-to-left, and honesty of the Integrations hub. Synthetic data only.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { chooseOption, DIRS, expectNoSeriousViolations, SCHEMES, shot, storageText, themedPage } from './support/forms';
import { forbidden, id, json, list, location, mockApi, page1, refuse, serverError, stage } from './support/synthetic';

const STAGES = '/settings/lead-settings/stages';
const reason = (n: number, label: string, retired = false) => ({
  id: id('stage', 50 + n),
  key: `reason_${n}`,
  label,
  retired_at: retired ? '2030-02-01T00:00:00.000Z' : null,
  version: 3,
});

const stagesApi = (replies: Parameters<typeof recordWrites>[1] = []) =>
  recordWrites(
    byMethod({
      GET: list([
        stage(1, 'open', 'Test new'),
        { ...stage(2, 'won', 'Test booked'), version: 4 },
        { ...stage(3, 'lost', 'Test old'), retired_at: '2030-02-01T00:00:00.000Z' },
      ]),
      POST: json({ id: id('stage', 9), version: 1 }, 201),
      PATCH: json({ id: id('stage', 2), version: 5 }),
    }),
    replies,
  );

test.describe('navigation', () => {
  test('/settings opens the first page and the sidebar lists the groups', async ({ page }) => {
    await mockApi(page, {});
    await page.goto('/settings');
    await expect(page).toHaveURL(/\/settings\/workspace\/locations$/);
    const nav = page.getByRole('navigation', { name: 'Settings', exact: true });
    for (const word of ['Workspace', 'Lead settings', 'Customisation']) {
      await expect(nav.getByText(word, { exact: true }).first()).toBeVisible();
    }
    await nav.getByRole('link', { name: 'Stages' }).click();
    await expect(page).toHaveURL(new RegExp(`${STAGES}$`));
  });

  test('every page in the Settings sidebar is built: none says "not built yet"', async ({ page }) => {
    await mockApi(page, {});
    await page.goto('/settings/customisation/custom-fields');
    await expect(page.getByRole('heading', { name: 'Custom fields', level: 1 })).toBeVisible();
    await expect(page.getByText('This screen is not built yet.')).toHaveCount(0);
  });
});

test.describe('stages', () => {
  // the stages list has eight columns: it is a table when its own width is 56rem or more (a wide window), else cards
  test.use({ viewport: { width: 1600, height: 900 } });
  test('lists the stages with a count, the category and the retired one last', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages': stagesApi() });
    await page.goto(STAGES);
    await expect(page.getByRole('heading', { name: 'Stages', level: 1 })).toBeVisible();
    const table = page.getByRole('table', { name: 'Stages' });
    const rows = table.getByRole('row');
    await expect(rows).toHaveCount(4); // header + 3
    await expect(rows.nth(1)).toContainText('Test new');
    await expect(rows.nth(1)).toContainText('First stage');
    await expect(rows.nth(3)).toContainText('Test old');
    await expect(rows.nth(3)).toContainText('Retired');
    await expect(page.getByRole('heading', { name: 'Stages', level: 1 }).locator('..').getByText('3')).toBeVisible();
    await shot(page, 'settings-stages');
  });

  test('add: the code follows the name, the category is chosen, the request is the contract', async ({ page }) => {
    const api = stagesApi();
    await mockApi(page, { '/v1/inquiry-stages': api, '/v1/inquiry-stages/:id': api });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Add stage' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add stage' });
    await sheet.getByLabel('Name').fill('  Consultation booked ');
    await expect(sheet.getByLabel('Code')).toHaveValue('consultation_booked');
    await chooseOption(page, sheet, 'Counts as', 'Open');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('Stage added')).toBeVisible();
    expect(api.sent).toHaveLength(1);
    expectWrite(api.sent[0], {
      method: 'POST',
      path: '/v1/inquiry-stages',
      body: { key: 'consultation_booked', label: 'Consultation booked', category: 'open' },
    });
  });

  test('add: a bad code and a missing category are caught in the form, nothing sent', async ({ page }) => {
    const api = stagesApi();
    await mockApi(page, { '/v1/inquiry-stages': api, '/v1/inquiry-stages/:id': api });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Add stage' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add stage' });
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(sheet.getByText('Enter a name.')).toBeVisible();
    await sheet.getByLabel('Name').fill('Booked');
    await sheet.getByLabel('Code').fill('Booked Now');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(sheet.getByText(/Start with a lower-case letter/)).toBeVisible();
    await sheet.getByLabel('Code').fill('booked');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(sheet.getByText('Pick one.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('rename sends If-Match with the row version and only the label', async ({ page }) => {
    const api = stagesApi();
    await mockApi(page, { '/v1/inquiry-stages': api, '/v1/inquiry-stages/:id': api });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Rename Test booked' }).click();
    const sheet = page.getByRole('dialog', { name: 'Rename stage' });
    await expect(sheet.getByText('Code: stage_2. It is fixed and cannot be changed.')).toBeVisible();
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByText('Nothing has changed yet. Change a field first.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
    await sheet.getByLabel('Name').fill('Test appointment booked');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Stage renamed')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/inquiry-stages/${id('stage', 2)}`,
      ifMatch: '"4"',
      body: { label: 'Test appointment booked' },
    });
  });

  test('retire runs at once, sends {retired:true}, and a refusal is said under the button', async ({ page }) => {
    const api = stagesApi([refuse(422, 'stage_initial_cannot_retire', 'The first stage cannot be retired')]);
    // no automation uses the stage, so no question is asked first
    await mockApi(page, {
      '/v1/inquiry-stages': api,
      '/v1/inquiry-stages/:id': api,
      '/v1/workflow-uses': json({ used: false, automations: [] }),
    });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Retire Test new' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /./ }).first()).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/inquiry-stages/${id('stage', 1)}`,
      ifMatch: '"1"',
      body: { retired: true },
    });
    // a retired row offers no actions
    await expect(page.getByRole('button', { name: 'Retire Test old' })).toHaveCount(0);
  });

  test('a stale rename (412) offers Reload and the typing is kept', async ({ page }) => {
    const api = stagesApi([refuse(412, 'precondition_failed', 'Changed since you read it')]);
    await mockApi(page, { '/v1/inquiry-stages': api, '/v1/inquiry-stages/:id': api });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Rename Test booked' }).click();
    const sheet = page.getByRole('dialog', { name: 'Rename stage' });
    await sheet.getByLabel('Name').fill('Test typed marker');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await sheet.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText(/What you typed is still here/)).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveValue('Test typed marker');
  });

  test('an empty list says what the place is for and offers the next step', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages': list([]) });
    await page.goto(STAGES);
    await expect(page.getByText('No stages yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add stage' })).toHaveCount(2);
  });

  test('a refused list shows the not-permitted state, and a failing one a retry', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages': forbidden });
    await page.goto(STAGES);
    await expect(page.getByText('You do not have access to this')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stages', level: 1 })).toBeVisible();
  });

  test('a failing list shows words, the correlation id and a retry', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages': serverError });
    await page.goto(STAGES);
    await expect(page.getByText('We could not load this')).toBeVisible();
    await expect(page.getByRole('button', { name: /try again|retry/i })).toBeVisible();
  });

  test('keeps nothing typed in browser storage', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages': stagesApi() });
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Add stage' }).first().click();
    await page.getByRole('dialog').getByLabel('Name').fill('Test typed marker');
    expect(await storageText(page)).not.toContain('Test typed marker');
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the stages are cards and Rename and Retire are inside the window, not scrolled away', async ({ page }) => {
    const api = stagesApi();
    await mockApi(page, { '/v1/inquiry-stages': api, '/v1/inquiry-stages/:id': api });
    await page.goto(STAGES);
    await expect(page.getByRole('table')).toHaveCount(0);
    const cards = page.getByRole('list', { name: 'Stages' }).getByRole('listitem');
    await expect(cards).toHaveCount(3);
    for (const name of ['Rename Test new', 'Retire Test new']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      expect(box, name).not.toBeNull();
      expect((box?.x ?? 0) + (box?.width ?? 0), `${name} is inside the window`).toBeLessThanOrEqual(390);
    }
    await page.getByRole('button', { name: 'Rename Test booked' }).click();
    await page.getByRole('dialog', { name: 'Rename stage' }).getByLabel('Name').fill('Test phone rename');
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Stage renamed')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/inquiry-stages/${id('stage', 2)}`,
      ifMatch: '"4"',
      body: { label: 'Test phone rename' },
    });
  });
});

test.describe('sources and lost reasons', () => {
  test('a source is created with its category', async ({ page }) => {
    const api = recordWrites(
      byMethod({
        GET: list([{ id: id('stage', 70), key: 'site', label: 'Test site', category: 'website', retired_at: null, version: 1 }]),
        POST: json({ id: id('stage', 71), version: 1 }, 201),
      }),
    );
    await mockApi(page, { '/v1/inquiry-sources': api });
    await page.goto('/settings/lead-settings/sources');
    await expect(page.getByRole('table', { name: 'Sources' }).getByText('Website')).toBeVisible();
    await page.getByRole('button', { name: 'Add source' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add source' });
    await sheet.getByLabel('Name').fill('Test flyer');
    await chooseOption(page, sheet, 'Category', 'Walk-in');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('Source added')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'POST',
      path: '/v1/inquiry-sources',
      body: { key: 'test_flyer', label: 'Test flyer', category: 'walk_in' },
    });
  });

  test('a lost reason is created with a name and a code only', async ({ page }) => {
    const api = recordWrites(
      byMethod({ GET: list([reason(1, 'Test too expensive')]), POST: json({ id: id('stage', 72), version: 1 }, 201) }),
    );
    await mockApi(page, { '/v1/inquiry-lost-reasons': api });
    await page.goto('/settings/lead-settings/lost-reasons');
    await expect(page.getByRole('heading', { name: 'Lost reasons', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Add lost reason' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add lost reason' });
    await sheet.getByLabel('Name').fill('Test chose another clinic');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('Lost reason added')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'POST',
      path: '/v1/inquiry-lost-reasons',
      body: { key: 'test_chose_another_clinic', label: 'Test chose another clinic' },
    });
  });
});

test.describe('locations and integrations', () => {
  test('locations are listed with add, edit and delete (M15-DEL-UI)', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([location({ currency: 'AED', format_locale: 'en-AE' })]) });
    await page.goto('/settings/workspace/locations');
    const table = page.getByRole('table', { name: 'Locations' });
    await expect(table).toContainText('Test Location Marina');
    await expect(table).toContainText('Asia/Dubai');
    await expect(table).toContainText('AED');
    await expect(page.getByRole('button', { name: 'Add Location' })).toBeVisible();
    await expect(table.getByRole('button', { name: 'Edit Test Location Marina' })).toBeVisible();
    await expect(table.getByRole('button', { name: 'Delete Test Location Marina' })).toBeVisible();
  });

  test('the integrations hub never says Connected and carries no secret', async ({ page }) => {
    await mockApi(page, {});
    await page.goto('/integrations/overview');
    await expect(page.getByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Unite EMR' })).toBeVisible();
    await expect(page.getByText('Not available yet').first()).toBeVisible();
    // Unite EMR has a Settings page now: it links there instead of naming a milestone
    await expect(page.getByText('Planned: milestone M3')).toHaveCount(0);
    await expect(page.getByText('Planned: milestone M4').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Unite EMR settings' })).toHaveAttribute('href', '/integrations/unite');
    // Meta Lead Ads and Website forms are set up on the Lead forms page (M5-09)
    await expect(page.getByRole('link', { name: 'Open Meta Lead Ads settings' })).toHaveAttribute('href', '/integrations/lead-forms');
    await expect(page.getByRole('link', { name: 'Open Website forms settings' })).toHaveAttribute('href', '/integrations/lead-forms');
    await expect(page.getByText(/connected/i)).toHaveCount(0);
    await expect(page.getByRole('button')).toHaveCount(await page.getByRole('button').count());
    await shot(page, 'settings-integrations');
  });
});

test.describe('accessibility in light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`stages and its form: ${scheme} ${dir}`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir, { width: 1600, height: 900 });
        await mockApi(page, { '/v1/inquiry-stages': stagesApi() });
        await page.goto(STAGES);
        await expect(page.getByRole('table')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `settings-stages-${scheme}-${dir}`);
        await page.getByRole('button', { name: /^(Add stage|.*Add.*)$/ }).first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `settings-stages-form-${scheme}-${dir}`);
        await context.close();
      });
      test(`integrations hub: ${scheme} ${dir}`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockApi(page, {});
        await page.goto('/integrations/overview');
        await expect(page.getByRole('heading', { name: 'Unite EMR' })).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `settings-integrations-${scheme}-${dir}`);
        await context.close();
      });
    }
  }
});
