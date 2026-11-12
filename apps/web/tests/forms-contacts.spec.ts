// M1-18c1: the Contact forms in a real browser (create, edit) against a mocked API. Every submit test asserts the
// request the browser actually sent: method, path, If-Match (PATCH only), a UUID Idempotency-Key, the session's
// X-CSRF-Token and the exact JSON body (create: only what was filled in, contact_points as {kind, value, primary?};
// edit: only what changed, never contact_points or custom_fields). Then every refusal the form can meet, keyboard,
// axe in light, dark and right-to-left, and privacy. Synthetic data only (names at "Test", e-mails at
// example.invalid, phones in a fictional range).
import type { Locator, Page } from '@playwright/test';
import { byMethod, etagged, expect, expectWrite, recordWrites, type Sent, test } from './fixtures';
import {
  DIRS,
  expectNoSeriousViolations,
  SCHEMES,
  shot,
  storageText,
  themedPage,
} from './support/forms';
import { type Answer, contact, id, json, mockApi, page1, refuse, slow } from './support/synthetic';

const NEW_ID = id('contact', 9);
const ONE = id('contact', 1);
const DETAIL = `/contacts/${ONE}`;
const LOCATION = id('location', 1);
const MARKER = 'Typed Marker Person';

/** One Contact the way the server keeps it: a version and an If-Match check on every PATCH. */
function store(
  start: { name?: string; dob?: string | null; lang?: string | null; loc?: string | null; version?: number } = {},
) {
  const state = {
    name: start.name ?? 'Test Contact One',
    dob: start.dob === undefined ? '1990-03-10' : start.dob,
    lang: start.lang === undefined ? 'en' : start.lang,
    loc: start.loc === undefined ? LOCATION : start.loc,
    version: start.version ?? 3,
  };
  const read = () =>
    contact(1, {
      name: state.name,
      date_of_birth: state.dob,
      preferred_language: state.lang,
      location_id: state.loc,
      version: state.version,
    });
  const answer = recordWrites((route) => {
    const req = route.request();
    if (req.method() === 'GET') return etagged(read(), `"${state.version}"`)(route);
    if (req.headers()['if-match'] !== `"${state.version}"`)
      return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
    const patch = req.postDataJSON() as Record<string, unknown>;
    if ('name' in patch) state.name = patch.name as string;
    if ('date_of_birth' in patch) state.dob = patch.date_of_birth as string | null;
    if ('preferred_language' in patch) state.lang = patch.preferred_language as string | null;
    if ('location_id' in patch) state.loc = patch.location_id as string | null;
    state.version += 1;
    return json({ id: ONE, version: state.version })(route);
  });
  return Object.assign(answer, { state });
}

const listWith = (replies: Answer[] = []) =>
  recordWrites(byMethod({ GET: page1([contact(1)]), POST: json({ id: NEW_ID, version: 1 }, 201) }), replies);

const created = etagged(contact(9, { name: 'Test Contact New', version: 1 }), '"1"');

/** The create sheet, opened from the list header. */
async function openCreate(page: Page): Promise<Locator> {
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'New contact' }).click();
  const sheet = page.getByRole('dialog', { name: 'New contact' });
  await expect(sheet.getByLabel('Name')).toBeVisible();
  return sheet;
}

/** The edit sheet, opened from the record header. */
async function openEdit(page: Page): Promise<Locator> {
  await page.goto(DETAIL);
  await page.getByRole('button', { name: 'Edit contact' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit contact' });
  await expect(sheet.getByLabel('Name')).toBeVisible();
  return sheet;
}

/** Chooses an option of one of the form's selects (the list opens in a layer outside the sheet). */
async function pick(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

const failWith =
  (status: number, code: string, errors?: { field: string; code: string }[], extra: Record<string, unknown> = {}): Answer =>
  (route) =>
    route.fulfill({
      status,
      contentType: 'application/problem+json',
      headers: { 'x-correlation-id': 'corr-0001' },
      body: JSON.stringify({ type: 'about:blank', title: 'x', status, code, ...(errors ? { errors } : {}), ...extra }),
    });

test.describe('create', () => {
  test('only the name: the request is a POST with just the name, then the new record opens', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('  Test Contact New  ');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/contacts/${NEW_ID}$`));
    await expect(page.getByText('Contact created')).toBeVisible();
    expect(list.sent).toHaveLength(1);
    expectWrite(list.sent[0], { method: 'POST', path: '/v1/contacts', body: { name: 'Test Contact New' } });
  });

  test('every field: details, a phone and a primary e-mail go in the shape the schema allows', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByLabel('Date of birth').fill('1990-03-10');
    await pick(page, sheet.getByRole('button', { name: /Preferred language/ }), 'English');
    await pick(page, sheet.getByRole('button', { name: /Location/ }), 'Test Location Marina');

    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByLabel('Phone number').fill(' +971500000001 ');
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await pick(page, sheet.getByRole('button', { name: /Type/ }).nth(1), 'E-mail');
    await sheet.getByLabel('E-mail address').fill('new.test@example.invalid');
    // the first entry is primary until another is chosen
    await expect(sheet.getByRole('radio', { name: /^Entry 1/ })).toBeChecked();
    await sheet.locator('label').filter({ hasText: /^Entry 2/ }).click(); // the visible label of entry 2
    await expect(sheet.getByRole('radio', { name: /^Entry 1/ })).not.toBeChecked();
    await expect(sheet.getByRole('radio', { name: /^Entry 2/ })).toBeChecked();

    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expect(list.sent).toHaveLength(1);
    expectWrite(list.sent[0], {
      method: 'POST',
      path: '/v1/contacts',
      body: {
        name: 'Test Contact New',
        date_of_birth: '1990-03-10',
        preferred_language: 'en',
        location_id: LOCATION,
        contact_points: [
          { kind: 'phone', value: '+971500000001' },
          { kind: 'email', value: 'new.test@example.invalid', primary: true },
        ],
      },
    });
    const body = list.sent[0]?.body as { contact_points: { primary?: boolean }[]; custom_fields?: unknown; assignee_membership_id?: unknown };
    expect(body.contact_points.filter((p) => p.primary)).toHaveLength(1); // exactly one primary
    expect('custom_fields' in body).toBe(false);
    expect('assignee_membership_id' in body).toBe(false);
  });

  test('removing the primary entry makes the first one left primary; removing all sends no contact_points', async ({
    page,
  }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await sheet.getByLabel('Phone number').first().fill('+971500000001');
    await sheet.getByLabel('Phone number').nth(1).fill('+971500000002');
    await sheet.getByRole('button', { name: 'Remove entry 1' }).click();
    await expect(sheet.getByRole('radio', { name: /^Entry 1/ })).toBeChecked();
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expectWrite(list.sent[0], {
      method: 'POST',
      path: '/v1/contacts',
      body: { name: 'Test Contact New', contact_points: [{ kind: 'phone', value: '+971500000002', primary: true }] },
    });
  });

  test('at most 20 phones and e-mails, exactly one primary', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    for (let i = 0; i < 20; i++) await add.click();
    await expect(add).toBeDisabled();
    await expect(sheet.getByText('You can add up to 20 phones and e-mails.')).toBeVisible();
    for (let i = 0; i < 20; i++)
      await sheet.getByLabel('Phone number').nth(i).fill(`+97150000${String(1000 + i)}`);
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    const points = (list.sent[0]?.body as { contact_points: { kind: string; value: string; primary?: boolean }[] }).contact_points;
    expect(points).toHaveLength(20);
    expect(points.filter((p) => p.primary)).toHaveLength(1);
    expect(points.every((p) => p.kind === 'phone' && p.value.length > 0)).toBe(true);
    expectWrite(list.sent[0], {
      method: 'POST',
      path: '/v1/contacts',
      body: { name: 'Test Contact New', contact_points: points },
    });
  });

  test('checks in the form: name and each entry, in words under the field; nothing sent', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('Enter a name.')).toBeVisible();
    await expect(sheet.getByText('Enter a phone number.')).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByLabel('Name')).toBeFocused();
    expect(list.sent).toHaveLength(0);
    await sheet.getByLabel('Name').fill('x'.repeat(201));
    await sheet.getByLabel('Phone number').fill('y'.repeat(321));
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('Use 200 characters or fewer.')).toBeVisible();
    await expect(sheet.getByText('Use 320 characters or fewer.')).toBeVisible();
    expect(list.sent).toHaveLength(0);
  });

  test('keyboard: Enter opens it, the fields take the keys, Enter sends it, Escape closes it and gives focus back', async ({
    page,
  }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    await page.goto('/contacts');
    const open = page.getByRole('button', { name: 'New contact' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'New contact' });
    await expect(sheet.getByLabel('Name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(list.sent).toHaveLength(0);

    await page.keyboard.press('Enter');
    await expect(sheet.getByLabel('Name')).toBeFocused();
    await page.keyboard.type('Test Contact New');
    await sheet.getByRole('button', { name: /Preferred language/ }).focus();
    await page.keyboard.press('Enter'); // opens the list on "Not set"
    await page.keyboard.press('ArrowDown'); // English
    await page.keyboard.press('Enter');
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toContainText('English');
    await sheet.getByLabel('Name').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expectWrite(list.sent[0], {
      method: 'POST',
      path: '/v1/contacts',
      body: { name: 'Test Contact New', preferred_language: 'en' },
    });
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const list = recordWrites(
      byMethod({ GET: page1([contact(1)]), POST: slow(700, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Create contact' }).dblclick();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expect(list.sent).toHaveLength(1);
  });

  test('400 with the server path contact_points/0/value: under that entry, with what was typed kept', async ({ page }) => {
    const list = listWith([failWith(400, 'bad_request', [{ field: 'contact_points/0/value', code: 'minLength' }])]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByLabel('Phone number').fill('+971500000001');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('Enter at least one character.')).toBeVisible();
    await expect(sheet.getByLabel('Phone number')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByLabel('Phone number')).toBeFocused();
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact New');
    await sheet.getByLabel('Phone number').fill('+971500000009');
    await expect(sheet.getByText('Enter at least one character.')).toHaveCount(0);
  });

  test('400 with the domain code on `value` (no row number): under the entry when there is one', async ({ page }) => {
    const list = listWith([failWith(400, 'bad_request', [{ field: 'value', code: 'invalid_phone' }])]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByLabel('Phone number').fill('12');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('Enter a valid phone number.')).toBeVisible();
    await expect(sheet.getByLabel('Phone number')).toHaveAttribute('aria-invalid', 'true');
  });

  test('400 on `value` with several entries cannot name the entry: it goes into the form message, not lost', async ({
    page,
  }) => {
    const list = listWith([failWith(400, 'bad_request', [{ field: 'value', code: 'invalid_email' }])]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await sheet.getByLabel('Phone number').first().fill('+971500000001');
    await sheet.getByLabel('Phone number').nth(1).fill('+971500000002');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Enter a valid e-mail address.');
  });

  test('400 on the Location and the name: each under its own field; a field the form does not show is not lost', async ({
    page,
  }) => {
    const list = listWith([
      failWith(400, 'bad_request', [
        { field: 'location_id', code: 'unknown' },
        { field: 'name', code: 'maxLength' },
        { field: 'custom_fields', code: 'type' },
      ]),
    ]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await pick(page, sheet.getByRole('button', { name: /Location/ }), 'Test Location Marina');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('This choice is not available. Pick another.')).toBeVisible();
    await expect(sheet.getByText('This is too long. Use a shorter value.')).toBeVisible();
    await expect(sheet.getByRole('alert')).toContainText('This value is not valid');
  });

  test('422 with a field error sits under the field; 422 idempotency_key_reused is said in words', async ({ page }) => {
    const list = listWith([
      failWith(422, 'parameter_out_of_bounds', [{ field: 'name', code: 'invalid' }]),
      refuse(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request'),
    ]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact Odd');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByText('This value is not valid. Check it and try again.')).toBeVisible();
    await sheet.getByLabel('Name').fill('Test Contact Odd Two');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).toContainText('already sent with different values');
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact Odd Two');
  });

  test('429: said in words; the client retried under one key; a later press gets a new key', async ({ page }) => {
    test.setTimeout(60_000);
    const tooMany: Answer = (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '1' },
        body: JSON.stringify({ type: 'about:blank', title: 'Too many requests', status: 429, code: 'rate_limited' }),
      });
    const list = listWith([tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(list.sent).toHaveLength(4);
    expect(new Set(list.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expect(list.sent[4]?.headers['idempotency-key']).not.toBe(list.sent[0]?.headers['idempotency-key']);
  });

  test('no answer at all: the same key for the identical form, a new key once it changes', async ({ page }) => {
    test.setTimeout(60_000);
    const dropped: Answer = (route) => route.abort('connectionreset');
    const list = listWith(Array.from({ length: 8 }, () => dropped));
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    const submit = sheet.getByRole('button', { name: 'Create contact' });
    await sheet.getByLabel('Name').fill('Test Contact Offline');
    await submit.click();
    await expect(sheet.getByRole('alert')).toContainText('could not reach the server', { timeout: 20_000 });
    await submit.click();
    await expect(sheet.getByRole('alert')).toContainText('could not reach the server', { timeout: 20_000 });
    const keys = list.sent.slice(0, 8).map((s) => s.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(1);
    await sheet.getByLabel('Name').fill('Test Contact Offline Two');
    await submit.click();
    await expect.poll(() => list.sent.length, { timeout: 20_000 }).toBeGreaterThan(8);
    expect(list.sent[8]?.headers['idempotency-key']).not.toBe(keys[0]);
  });

  test('403: said in words', async ({ page }) => {
    const list = listWith([refuse(403, 'forbidden', 'Forbidden')]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact Denied');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).toContainText('do not have permission');
  });
});

test.describe('edit', () => {
  test('the request is a PATCH with If-Match and only what changed: the name', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact One');
    await expect(sheet.getByLabel('Date of birth')).toHaveValue('1990-03-10');
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toContainText('English');
    await expect(sheet.getByRole('button', { name: /Location/ })).toContainText('Test Location Marina');
    await sheet.getByLabel('Name').fill('Test Contact Renamed');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact Renamed', level: 1 })).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Contact saved')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], {
      method: 'PATCH',
      path: `/v1/contacts/${ONE}`,
      ifMatch: '"3"',
      body: { name: 'Test Contact Renamed' },
    });
  });

  test('each detail changes alone: date, clearing it, language, Location; never contact_points or custom_fields', async ({
    page,
  }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    let sheet = await openEdit(page);
    await sheet.getByLabel('Date of birth').fill('1991-04-05');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/contacts/${ONE}`, ifMatch: '"3"', body: { date_of_birth: '1991-04-05' } });

    sheet = await openEdit(page);
    await sheet.getByLabel('Date of birth').fill('');
    await pick(page, sheet.getByRole('button', { name: /Preferred language/ }), 'Not set');
    await pick(page, sheet.getByRole('button', { name: /Location/ }), 'Not set');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    expectWrite(rec.sent[1], {
      method: 'PATCH',
      path: `/v1/contacts/${ONE}`,
      ifMatch: '"4"',
      body: { date_of_birth: null, preferred_language: null, location_id: null },
    });
    for (const s of rec.sent) {
      expect(Object.keys(s.body as object)).not.toContain('contact_points');
      expect(Object.keys(s.body as object)).not.toContain('custom_fields');
    }
  });

  test('says contact points cannot be changed here yet, and offers no way to add one', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': store() });
    const sheet = await openEdit(page);
    await expect(sheet.getByText('Phones and e-mails cannot be changed here yet')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Add phone or e-mail' })).toHaveCount(0);
    await expect(sheet.getByLabel('Phone number')).toHaveCount(0);
  });

  test('a language the list does not hold stays visible and is not sent unless changed', async ({ page }) => {
    const rec = store({ lang: 'de' });
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toContainText('German');
    await sheet.getByLabel('Name').fill('Test Contact Renamed');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/contacts/${ONE}`, ifMatch: '"3"', body: { name: 'Test Contact Renamed' } });
  });

  test('a field the API left out for this viewer is not offered', async ({ page }) => {
    const { date_of_birth: _dob, ...withoutDob } = contact(1);
    await mockApi(page, { '/v1/contacts/:id': etagged(withoutDob, '"3"') });
    const sheet = await openEdit(page);
    await expect(sheet.getByLabel('Date of birth')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toBeVisible();
  });

  test('nothing changed: told so, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
  });

  test('400 with a field error on edit sits under the field', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      failWith(400, 'bad_request', [{ field: 'date_of_birth', code: 'invalid' }]),
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Date of birth').fill('1991-04-05');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByText('This value is not valid. Check it and try again.')).toBeVisible();
    await expect(sheet.getByLabel('Date of birth')).toHaveAttribute('aria-invalid', 'true');
  });

  test('412: the message offers Reload; Reload keeps what was typed; saving again uses the new version and a new key', async ({
    page,
  }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Mine');
    rec.state.version = 5; // someone else saved first
    rec.state.name = 'Test Contact Theirs';
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    expect(rec.sent[0]?.headers['if-match']).toBe('"3"');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact Mine');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact Mine', level: 1 })).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], {
      method: 'PATCH',
      path: `/v1/contacts/${ONE}`,
      ifMatch: '"5"',
      body: { name: 'Test Contact Mine' },
    });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  test('428 (only a mocked server can answer it): said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      refuse(428, 'precondition_required', 'If-Match header required'),
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact 428');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('could not be checked against the saved version');
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact 428');
  });

  test('a record read without an ETag cannot be saved: said in words, nothing sent', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: json(contact(1)) }));
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact No Tag');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('could not be checked against the saved version');
    expect(rec.sent).toHaveLength(0);
  });

  test('409 record_merged: said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      refuse(409, 'record_merged', 'The record was merged into another'),
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Merged');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was merged into another');
  });

  test('410: the record was erased, said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [refuse(410, 'record_erased', 'Gone')]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Gone');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was erased');
  });

  test('403 and 429 on edit: said in words', async ({ page }) => {
    test.setTimeout(60_000);
    const tooMany: Answer = (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '1' },
        body: JSON.stringify({ type: 'about:blank', title: 'Too many requests', status: 429, code: 'rate_limited' }),
      });
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      refuse(403, 'forbidden', 'Forbidden'),
      tooMany,
      tooMany,
      tooMany,
      tooMany,
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Denied');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('do not have permission');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests', { timeout: 20_000 });
    expect(rec.sent).toHaveLength(5);
    expect(rec.sent.slice(1).every((s) => s.headers['if-match'] === '"3"')).toBe(true);
  });

  test('a double click on Save changes sends exactly one request', async ({ page }) => {
    const rec = recordWrites(
      byMethod({ GET: etagged(contact(1), '"3"'), PATCH: slow(700, json({ id: ONE, version: 4 })) }),
    );
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Twice');
    await sheet.getByRole('button', { name: 'Save changes' }).dblclick();
    await expect(sheet).toHaveCount(0);
    expect(rec.sent).toHaveLength(1);
  });
});

test.describe('privacy', () => {
  test('what is typed is in no address, no title and no browser storage', async ({ page }) => {
    const list = listWith();
    await mockApi(page, {
      '/v1/contacts': list,
      '/v1/contacts/:id': etagged(contact(9, { name: MARKER, version: 1 }), '"1"'),
    });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill(MARKER);
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByLabel('Phone number').fill('+971500000777');
    await sheet.getByLabel('Date of birth').fill('1990-03-10');
    for (const text of [page.url(), await page.title(), await storageText(page)]) {
      expect(text).not.toContain('Marker');
      expect(text).not.toContain('971500000777');
      expect(text).not.toContain('1990');
    }
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(page.getByRole('heading', { name: MARKER, level: 1 })).toBeVisible();
    for (const text of [page.url(), await page.title(), await storageText(page)]) {
      expect(text).not.toContain('Marker');
      expect(text).not.toContain('971500000777');
    }
  });

  test('Cancel discards what was typed: opening the form again starts clean', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': listWith() });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill(MARKER);
    await sheet.getByRole('button', { name: 'Add phone or e-mail' }).click();
    await sheet.getByLabel('Phone number').fill('+971500000777');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'New contact' }).click();
    const again = page.getByRole('dialog', { name: 'New contact' });
    await expect(again.getByLabel('Name')).toHaveValue('');
    await expect(again.getByLabel('Phone number')).toHaveCount(0);
  });

  test('after the session ends (clearClientState) nothing typed remains anywhere', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      refuse(401, 'unauthenticated', 'Authentication required'),
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec, '/v1/contacts': listWith() });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill(MARKER);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    // the 401 ends the session: clearClientState runs and the app leaves the screen (the session mock then lets the
    // sign-in page send the person on to Today), so the form is unmounted and its state with it
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(ONE));
    expect(await page.content()).not.toContain(MARKER);
    expect(await storageText(page)).not.toContain('Marker');
    await page.goto('/contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await expect(page.getByRole('dialog', { name: 'New contact' }).getByLabel('Name')).toHaveValue('');
    expect(await page.content()).not.toContain(MARKER);
  });
});

test.describe('accessibility and looks', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the sheet empty, with an error, and while loading`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const list = listWith([
          refuse(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request'),
        ]);
        await mockApi(page, { '/v1/contacts': list });
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(/\/screens\/contact\/form\.tsx/, async (route) => {
          await held;
          await route.continue();
        });
        await page.goto('/contacts', { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').getByRole('button', { name: /^New / }).click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('[data-state="loading"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `contact-new-loading-${scheme}-${dir}`);
        release();
        await expect(sheet.locator('input').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `contact-new-empty-${scheme}-${dir}`);
        // with entries open and every client error showing
        await sheet.getByRole('button', { name: /^(Add phone or e-mail)$/ }).click();
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `contact-new-error-${scheme}-${dir}`);
        // and the form-level message
        await sheet.locator('input').first().fill('Test Contact Axe');
        await sheet.locator('input[type="tel"]').fill('+971500000001');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `contact-new-formerror-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('axe: the edit sheet with a field error and with the 412 state', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'dark', 'rtl');
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    await page.goto(DETAIL, { waitUntil: 'networkidle' });
    await page.getByRole('main').getByRole('button', { name: /^Edit / }).click();
    const sheet = page.getByRole('dialog');
    await sheet.locator('input').first().fill('');
    await sheet.locator('button[type="submit"]').click();
    await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
    await expectNoSeriousViolations(page);
    await sheet.locator('input').first().fill('Test Contact Mine');
    rec.state.version = 5;
    await sheet.locator('button[type="submit"]').click();
    await expect(sheet.getByRole('alert')).toBeVisible();
    await expectNoSeriousViolations(page);
    await shot(page, 'contact-edit-412-dark-rtl');
    await context.close();
  });

  test('looks: the edit sheet in light, and the create sheet with entries on a 390 px phone', async ({ browser }) => {
    const wide = await themedPage(browser, 'light', 'ltr');
    await mockApi(wide.page, { '/v1/contacts/:id': store() });
    await wide.page.goto(DETAIL, { waitUntil: 'networkidle' });
    await wide.page.getByRole('main').getByRole('button', { name: /^Edit / }).click();
    await expect(wide.page.getByRole('dialog').getByLabel('Name')).toBeVisible();
    await expectNoSeriousViolations(wide.page);
    await shot(wide.page, 'contact-edit-light-ltr');
    await wide.context.close();

    const phone = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    await mockApi(phone.page, { '/v1/contacts': listWith() });
    await phone.page.goto('/contacts', { waitUntil: 'networkidle' });
    await phone.page.getByRole('button', { name: 'New contact' }).click();
    const sheet = phone.page.getByRole('dialog', { name: 'New contact' });
    await sheet.getByLabel('Name').fill('Test Contact Phone');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await expect(sheet.getByRole('button', { name: 'Create contact' })).toBeInViewport();
    expect((await sheet.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await shot(phone.page, 'contact-new-phone');
    await expectNoSeriousViolations(phone.page);
    await phone.context.close();
  });
});

test.describe('fix round 1', () => {
  test('arrow keys in an entry stay in its fields: the caret moves, the primary choice does not', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    const first = sheet.getByLabel('Phone number').first();
    await first.fill('+971500000001');
    const radios = sheet.getByRole('radio');
    await expect(radios.nth(0)).toBeChecked();
    await first.focus();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(first).toBeFocused(); // focus did not jump to a radio
    expect(await first.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe('+971500000001'.length - 2);
    await page.keyboard.press('ArrowRight');
    expect(await first.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe('+971500000001'.length - 1);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await expect(first).toBeFocused();
    await expect(radios.nth(0)).toBeChecked();
    await expect(radios.nth(1)).not.toBeChecked();
  });

  test('arrow keys in the primary choice itself still move between the entries', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': listWith() });
    const sheet = await openCreate(page);
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await sheet.getByRole('radio').nth(0).focus();
    await page.keyboard.press('ArrowDown');
    await expect(sheet.getByRole('radio').nth(1)).toBeChecked();
  });

  test('while sending: the button says what is happening, is busy, and keeps focus', async ({ page }) => {
    const list = recordWrites(
      byMethod({ GET: page1([contact(1)]), POST: slow(800, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    const busy = sheet.getByRole('button', { name: 'Creating…' });
    await expect(busy).toBeVisible();
    await expect(busy).toHaveAttribute('aria-disabled', 'true'); // inert, but still focusable
    await expect(sheet.locator('form')).toHaveAttribute('aria-busy', 'true');
    await expect(busy).toBeFocused(); // focus never falls to the page behind
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
    expect(list.sent).toHaveLength(1);
  });

  test('while saving an edit the button says Saving…', async ({ page }) => {
    const rec = recordWrites(
      byMethod({ GET: etagged(contact(1), '"3"'), PATCH: slow(800, json({ id: ONE, version: 4 })) }),
    );
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Slow');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('button', { name: 'Saving…' })).toBeFocused();
    await expect(sheet).toHaveCount(0);
  });

  test('after a refusal that is not about one field, focus is on the message', async ({ page }) => {
    const list = listWith([refuse(422, 'idempotency_key_reused', 'x')]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).toBeFocused();
  });

  test('after Reload, focus is on the note that says the typing is kept', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Mine');
    rec.state.version = 5;
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await sheet.getByRole('alert').getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByRole('status').filter({ hasText: 'What you typed is still here' })).toBeFocused();
  });

  test('Reload shows the latest version in every field the person did not touch, and saves only what they typed', async ({
    page,
  }) => {
    const rec = store();
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Mine');
    rec.state.version = 5; // someone else saved first, and changed the language and the date of birth
    rec.state.lang = 'ar';
    rec.state.dob = '1999-01-01';
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await sheet.getByRole('alert').getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toContainText('Arabic');
    await expect(sheet.getByLabel('Date of birth')).toHaveValue('1999-01-01');
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Contact Mine'); // the typing stays
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    expect(rec.sent).toHaveLength(2);
    expectWrite(rec.sent[1], {
      method: 'PATCH',
      path: `/v1/contacts/${ONE}`,
      ifMatch: '"5"',
      body: { name: 'Test Contact Mine' }, // not the language or the date: what is saved equals what is on screen
    });
  });

  test('the edit sheet names the record it edits, from the loaded record and not from what is typed', async ({
    page,
  }) => {
    await mockApi(page, { '/v1/contacts/:id': store() });
    const sheet = await openEdit(page);
    await expect(sheet.locator('[slot="description"]')).toContainText('Test Contact One');
    await sheet.getByLabel('Name').fill('Something Else Typed');
    await expect(sheet.locator('[slot="description"]')).toContainText('Test Contact One');
    await expect(sheet.locator('[slot="description"]')).not.toContainText('Something Else');
    await expect(page.getByRole('dialog', { name: 'Edit contact' })).toBeVisible(); // the title carries no name
    expect(page.url()).not.toContain('Test');
    expect(await page.title()).not.toContain('Test Contact One');
  });

  test('409 record_merged: a link to the surviving record when the server says where; the record is read again when the sheet closes', async ({
    page,
  }) => {
    const survivor = id('contact', 2);
    let reads = 0;
    const rec = recordWrites(
      (route) => {
        reads += 1;
        return etagged(contact(1), '"3"')(route);
      },
      [failWith(409, 'record_merged', undefined, { merged_into: survivor })],
    );
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Merged');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was merged into another');
    // nothing more can be saved: read-only fields, no Save, only Close
    await expect(sheet.getByLabel('Name')).toBeDisabled();
    await expect(sheet.getByLabel('Date of birth')).toBeDisabled();
    await expect(sheet.getByRole('button', { name: /Preferred language/ })).toBeDisabled();
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
    const link = sheet.getByRole('link', { name: 'Open the contact it was merged into' });
    await expect(link).toHaveAttribute('href', `/contacts/${survivor}`);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${survivor}$`));
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(reads).toBeGreaterThan(1);
  });

  test('409 record_merged with no survivor named: plain words, no link', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [
      refuse(409, 'record_merged', 'The record was merged into another'),
    ]);
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Merged');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was merged into another');
    await expect(sheet.getByRole('link')).toHaveCount(0);
    await expect(sheet.getByLabel('Name')).toBeDisabled();
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
  });

  test('410: only Close is offered; closing it reads the record again and the page agrees', async ({ page }) => {
    let reads = 0;
    const rec = recordWrites(
      (route) => {
        reads += 1;
        return reads === 1 ? etagged(contact(1), '"3"')(route) : refuse(410, 'record_erased', 'Gone')(route);
      },
      [refuse(410, 'record_erased', 'Gone')],
    );
    await mockApi(page, { '/v1/contacts/:id': rec });
    const sheet = await openEdit(page);
    await sheet.getByLabel('Name').fill('Test Contact Gone');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was erased');
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await expect(sheet.getByLabel('Name')).toBeDisabled(); // read-only too
    await expect(sheet.getByLabel('Date of birth')).toBeDisabled();
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('[data-state="erased"]')).toBeVisible();
    expect(reads).toBeGreaterThan(1);
  });

  test('a server error on an entry stays with that entry when another is removed', async ({ page }) => {
    const list = listWith([failWith(400, 'bad_request', [{ field: 'contact_points/1/value', code: 'minLength' }])]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await sheet.getByLabel('Phone number').first().fill('+971500000001');
    await sheet.getByLabel('Phone number').nth(1).fill('+971500000002');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByLabel('Phone number').nth(1)).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByLabel('Phone number').first()).not.toHaveAttribute('aria-invalid', 'true');
    await sheet.getByRole('button', { name: 'Remove entry 1' }).click();
    // the entry that had the error is now the only one, and still has it
    await expect(sheet.getByLabel('Phone number')).toHaveValue('+971500000002');
    await expect(sheet.getByLabel('Phone number')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByText('Enter at least one character.')).toBeVisible();
  });

  test('removing the entry that had the server error takes the error with it, and it does not land on another entry', async ({
    page,
  }) => {
    const list = listWith([failWith(400, 'bad_request', [{ field: 'contact_points/0/value', code: 'minLength' }])]);
    await mockApi(page, { '/v1/contacts': list });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await sheet.getByLabel('Phone number').first().fill('+971500000001');
    await sheet.getByLabel('Phone number').nth(1).fill('+971500000002');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByLabel('Phone number').first()).toHaveAttribute('aria-invalid', 'true');
    await sheet.getByRole('button', { name: 'Remove entry 1' }).click();
    await expect(sheet.getByLabel('Phone number')).toHaveValue('+971500000002');
    await expect(sheet.getByLabel('Phone number')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByText('Enter at least one character.')).toHaveCount(0);
  });

  test('each entry is a labelled group, so an error can be tied to "Entry 2"; the value is never echoed', async ({
    page,
  }) => {
    await mockApi(page, { '/v1/contacts': listWith([failWith(400, 'bad_request', [{ field: 'value', code: 'invalid_email' }])]) });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await expect(sheet.getByRole('group', { name: /^Entry 1/ })).toBeVisible();
    await expect(sheet.getByRole('group', { name: /^Entry 2/ })).toBeVisible();
    await sheet.getByLabel('Phone number').first().fill('+971500000001');
    await sheet.getByLabel('Phone number').nth(1).fill('+971500000002');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('alert')).not.toContainText('971500000');
  });

  test('the create sheet does not promise that phones and e-mails can be added later', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': listWith() });
    const sheet = await openCreate(page);
    await expect(sheet.locator('[slot="description"]')).not.toContainText('add the rest later');
    await expect(sheet.locator('[slot="description"]')).toContainText('Phones and e-mails');
  });
});

test.describe('states after a send: pending, Reload, 409 and 410', () => {
  const VARIANTS = [
    { scheme: 'light', dir: 'ltr', viewport: undefined, name: 'light-ltr' },
    { scheme: 'dark', dir: 'ltr', viewport: undefined, name: 'dark-ltr' },
    { scheme: 'dark', dir: 'rtl', viewport: undefined, name: 'dark-rtl' },
    { scheme: 'light', dir: 'ltr', viewport: { width: 390, height: 780 }, name: 'phone' },
  ] as const;
  for (const v of VARIANTS) {
    test(`${v.name}: each state is clean for axe and looks right`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, v.scheme, v.dir, v.viewport);
      const survivor = id('contact', 2);
      // pending, on a slow create
      await mockApi(page, {
        '/v1/contacts': recordWrites(
          byMethod({ GET: page1([contact(1)]), POST: slow(2500, json({ id: NEW_ID, version: 1 }, 201)) }),
        ),
        '/v1/contacts/:id': created,
      });
      await page.goto('/contacts', { waitUntil: 'networkidle' });
      await page.getByRole('main').getByRole('button', { name: /^New / }).click();
      let sheet = page.getByRole('dialog');
      await sheet.locator('input').first().fill('Test Contact Pending');
      await sheet.locator('button[type="submit"]').click();
      await expect(sheet.locator('form')).toHaveAttribute('aria-busy', 'true');
      await expectNoSeriousViolations(page);
      await shot(page, `contact-pending-${v.name}`);
      await page.close();

      // Reload note after a 412, 409 with a link, 410 with only Close
      const states: { name: string; reply: Answer; expect: RegExp }[] = [
        { name: 'conflict', reply: refuse(412, 'precondition_failed', 'x'), expect: /Someone else saved/ },
        {
          name: 'merged',
          reply: failWith(409, 'record_merged', undefined, { merged_into: survivor }),
          expect: /was merged/,
        },
        { name: 'erased', reply: refuse(410, 'record_erased', 'Gone'), expect: /was erased/ },
      ];
      for (const state of states) {
        const p2 = await context.newPage();
        const rec = recordWrites(byMethod({ GET: etagged(contact(1), '"3"') }), [state.reply]);
        await mockApi(p2, { '/v1/contacts/:id': rec });
        await p2.goto(DETAIL, { waitUntil: 'networkidle' });
        await p2.getByRole('main').getByRole('button', { name: /^Edit / }).click();
        sheet = p2.getByRole('dialog');
        await sheet.locator('input').first().fill('Test Contact Changed');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toContainText(state.expect);
        await expectNoSeriousViolations(p2);
        await shot(p2, `contact-${state.name}-${v.name}`);
        if (state.name === 'conflict') {
          await sheet.getByRole('alert').getByRole('button').click();
          await expect(sheet.getByRole('status').filter({ hasText: /still here/ })).toBeVisible();
          await expectNoSeriousViolations(p2);
          await shot(p2, `contact-reloaded-${v.name}`);
        }
        await p2.close();
      }
      await context.close();
    });
  }
});

test.describe('fix round 2', () => {
  test('the entry that is primary says so in its own legend, and it follows the choice', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': listWith() });
    const sheet = await openCreate(page);
    const add = sheet.getByRole('button', { name: 'Add phone or e-mail' });
    await add.click();
    await add.click();
    await expect(sheet.getByRole('group', { name: 'Entry 1: Phone, primary' })).toBeVisible();
    await expect(sheet.getByRole('group', { name: 'Entry 2: Phone' })).toBeVisible();
    await sheet.locator('label').filter({ hasText: /^Entry 2/ }).click();
    await expect(sheet.getByRole('group', { name: 'Entry 2: Phone, primary' })).toBeVisible();
    await expect(sheet.getByRole('group', { name: 'Entry 1: Phone' })).toBeVisible();
    await sheet.getByRole('button', { name: /Type/ }).nth(1).click();
    await page.getByRole('option', { name: 'E-mail', exact: true }).click();
    await expect(sheet.getByRole('group', { name: 'Entry 2: E-mail, primary' })).toBeVisible();
  });

  test('while sending, the pending label is announced once: by the button when it has focus, by the status line otherwise', async ({
    page,
  }) => {
    const list = recordWrites(
      byMethod({ GET: page1([contact(1)]), POST: slow(1200, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    const status = sheet.locator('form > [role="status"]');
    // sent from the button: it has focus and the library announces it, so the status line stays silent
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByRole('button', { name: 'Create contact' }).click();
    await expect(sheet.getByRole('button', { name: 'Creating…' })).toBeFocused();
    await expect(status).toHaveText('');
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
  });

  test('while sending with Enter in a field, the status line announces it (the button has no focus)', async ({ page }) => {
    const list = recordWrites(
      byMethod({ GET: page1([contact(1)]), POST: slow(1200, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, { '/v1/contacts': list, '/v1/contacts/:id': created });
    const sheet = await openCreate(page);
    await sheet.getByLabel('Name').fill('Test Contact New');
    await sheet.getByLabel('Name').press('Enter');
    await expect(sheet.locator('form > [role="status"]')).toHaveText('Creating…');
    await expect(page.getByRole('heading', { name: 'Test Contact New', level: 1 })).toBeVisible();
  });
});
