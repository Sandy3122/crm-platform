// M1-18c1: the Company forms in a real browser (create, edit, archive, restore) against a mocked API. Every submit
// test asserts the request the browser actually sent: method, path, If-Match (PATCH only), a UUID Idempotency-Key,
// the session's X-CSRF-Token and the JSON body (only the fields the schema allows; a PATCH sends only what changed).
// Then every refusal the form can meet, keyboard, axe in light, dark and right-to-left, and privacy.
// Synthetic data only.
import { byMethod, etagged, expect, expectWrite, recordWrites, type Sent, test } from './fixtures';
import {
  DIRS,
  expectNoSeriousViolations,
  SCHEMES,
  shot,
  storageText,
  themedPage,
} from './support/forms';
import {
  type Answer,
  company,
  id,
  json,
  mockApi,
  page1,
  refuse,
  slow,
} from './support/synthetic';

const NEW_ID = id('company', 9);
const ONE = id('company', 1);
const DETAIL = `/companies/${ONE}`;
const MARKER = 'Typed Marker Co';

/** One Company the way the server keeps it: a version, a status, and an If-Match check on every PATCH. */
function store(start: { name?: string; status?: 'active' | 'archived'; version?: number } = {}) {
  const state = { name: start.name ?? 'Test Company 1', status: start.status ?? 'active', version: start.version ?? 2 };
  const read = () => company(1, { name: state.name, status: state.status, version: state.version });
  const answer = recordWrites((route) => {
    const req = route.request();
    if (req.method() === 'GET') return etagged(read(), `"${state.version}"`)(route);
    if (req.headers()['if-match'] !== `"${state.version}"`)
      return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
    const patch = req.postDataJSON() as { name?: string; archived?: boolean };
    if (patch.name !== undefined) state.name = patch.name;
    if (patch.archived !== undefined) state.status = patch.archived ? 'archived' : 'active';
    state.version += 1;
    return json({ id: ONE, version: state.version })(route);
  });
  return Object.assign(answer, { state });
}

const listWith = (replies: Answer[] = [], rows = [company(1)]) =>
  recordWrites(byMethod({ GET: page1(rows), POST: json({ id: NEW_ID, version: 1 }, 201) }), replies);

test.describe('create', () => {
  test('from the list: the request sent is a POST with only the name, then the new record opens', async ({ page }) => {
    const list = listWith();
    await mockApi(page, {
      '/v1/companies': list,
      '/v1/companies/:id': etagged(company(9, { name: 'Test Company New', version: 1 }), '"1"'),
    });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel('Name').fill('  Test Company New  ');
    await sheet.getByRole('button', { name: 'Create company' }).click();

    await expect(page.getByRole('heading', { name: 'Test Company New', level: 1 })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/companies/${NEW_ID}$`));
    await expect(page.getByText('Company created')).toBeVisible();
    expect(list.sent).toHaveLength(1);
    expectWrite(list.sent[0], { method: 'POST', path: '/v1/companies', body: { name: 'Test Company New' } });
  });

  test('keyboard: Enter on the button opens it, typing and Enter send it, Escape closes it and gives focus back', async ({
    page,
  }) => {
    const list = listWith();
    await mockApi(page, {
      '/v1/companies': list,
      '/v1/companies/:id': etagged(company(9, { name: 'Test Company Keys', version: 1 }), '"1"'),
    });
    await page.goto('/companies');
    const open = page.getByRole('button', { name: 'New company' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await expect(sheet.getByLabel('Name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(list.sent).toHaveLength(0);

    await page.keyboard.press('Enter');
    await expect(sheet.getByLabel('Name')).toBeFocused();
    await page.keyboard.type('Test Company Keys');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Test Company Keys', level: 1 })).toBeVisible();
    expectWrite(list.sent[0], { method: 'POST', path: '/v1/companies', body: { name: 'Test Company Keys' } });
  });

  test('an empty name is caught in the form: words under the field, nothing sent', async ({ page }) => {
    const list = listWith();
    await mockApi(page, { '/v1/companies': list });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByText('Enter a name.')).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(list.sent).toHaveLength(0);
    await sheet.getByLabel('Name').fill('x'.repeat(201));
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByText('Use 200 characters or fewer.')).toBeVisible();
    expect(list.sent).toHaveLength(0);
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const list = recordWrites(
      byMethod({ GET: page1([company(1)]), POST: slow(700, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, {
      '/v1/companies': list,
      '/v1/companies/:id': etagged(company(9, { name: 'Test Company Twice', version: 1 }), '"1"'),
    });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Twice');
    await sheet.getByRole('button', { name: 'Create company' }).dblclick();
    await expect(page.getByRole('heading', { name: 'Test Company Twice', level: 1 })).toBeVisible();
    expect(list.sent).toHaveLength(1);
  });

  test('field error from the server (400 with errors[]) sits under the field, and the field is focused', async ({ page }) => {
    const list = listWith([
      (route) =>
        route.fulfill({
          status: 400,
          contentType: 'application/problem+json',
          headers: { 'x-correlation-id': 'corr-0001' },
          body: JSON.stringify({
            type: 'about:blank',
            title: 'Bad request',
            status: 400,
            code: 'bad_request',
            errors: [{ field: 'name', code: 'maxLength' }],
          }),
        }),
    ]);
    await mockApi(page, { '/v1/companies': list });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Long');
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByText('This is too long. Use a shorter value.')).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet.getByLabel('Name')).toBeFocused();
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Company Long'); // what was typed is kept
    // correcting it clears the message
    await sheet.getByLabel('Name').fill('Test Company Short');
    await expect(sheet.getByText('This is too long. Use a shorter value.')).toHaveCount(0);
  });

  test('422 with a field error is shown under the field too', async ({ page }) => {
    const list = listWith([
      (route) =>
        route.fulfill({
          status: 422,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'about:blank',
            title: 'x',
            status: 422,
            code: 'parameter_out_of_bounds',
            errors: [{ field: 'name', code: 'invalid' }],
          }),
        }),
    ]);
    await mockApi(page, { '/v1/companies': list });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Odd');
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByText('This value is not valid. Check it and try again.')).toBeVisible();
  });

  test('422 idempotency_key_reused: said in words, the typed name is kept', async ({ page }) => {
    const list = listWith([refuse(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request')]);
    await mockApi(page, { '/v1/companies': list });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Reuse');
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByRole('alert')).toContainText('already sent with different values');
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Company Reuse');
  });

  test('429: said in words; the client retried with the same key; a later press gets a new key', async ({ page }) => {
    test.setTimeout(60_000);
    const tooMany: Answer = (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '1' },
        body: JSON.stringify({ type: 'about:blank', title: 'Too many requests', status: 429, code: 'rate_limited' }),
      });
    const list = listWith([tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, {
      '/v1/companies': list,
      '/v1/companies/:id': etagged(company(9, { name: 'Test Company Slow', version: 1 }), '"1"'),
    });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Slow');
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(list.sent).toHaveLength(4);
    const keys = new Set(list.sent.map((s: Sent) => s.headers['idempotency-key']));
    expect(keys.size, 'the client retries one submit under one key').toBe(1);
    await expect(sheet.getByRole('button', { name: 'Create company' })).toBeEnabled();
    await sheet.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByRole('heading', { name: 'Test Company Slow', level: 1 })).toBeVisible();
    expect(list.sent[4]?.headers['idempotency-key']).not.toBe(list.sent[0]?.headers['idempotency-key']);
  });

  test('no answer at all: the same key is sent again for the identical form, a new key once the name changes', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const dropped: Answer = (route) => route.abort('connectionreset');
    const list = listWith([dropped, dropped, dropped, dropped, dropped, dropped, dropped, dropped]);
    await mockApi(page, { '/v1/companies': list });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    const submit = sheet.getByRole('button', { name: 'Create company' });
    await sheet.getByLabel('Name').fill('Test Company Offline');
    await submit.click();
    await expect(sheet.getByRole('alert')).toContainText('could not reach the server', { timeout: 20_000 });
    await submit.click(); // the same form again
    await expect(sheet.getByRole('alert')).toContainText('could not reach the server', { timeout: 20_000 });
    const first = list.sent.slice(0, 4).map((s) => s.headers['idempotency-key']);
    const second = list.sent.slice(4, 8).map((s) => s.headers['idempotency-key']);
    expect(new Set([...first, ...second]).size, 'identical body, unknown outcome: one key throughout').toBe(1);
    await sheet.getByLabel('Name').fill('Test Company Offline Two');
    await submit.click();
    await expect.poll(() => list.sent.length, { timeout: 20_000 }).toBeGreaterThan(8);
    expect(list.sent[8]?.headers['idempotency-key']).not.toBe(first[0]); // a changed body never reuses the key
  });
});

test.describe('edit', () => {
  test('the request sent is a PATCH with If-Match and only the name; the record shows the new name', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Company 1');
    await sheet.getByLabel('Name').fill('Test Company Renamed');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('heading', { name: 'Test Company Renamed', level: 1 })).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Company saved')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/companies/${ONE}`, ifMatch: '"2"', body: { name: 'Test Company Renamed' } });
    expect(Object.keys(rec.sent[0]?.body as object)).not.toContain('custom_fields'); // existing ones stay untouched
  });

  test('nothing changed: told so, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
  });

  test('412: the message offers Reload; Reload keeps what was typed; saving again uses the new version and a new key', async ({
    page,
  }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Mine');
    rec.state.version = 3; // someone else saved first
    rec.state.name = 'Test Company Theirs';
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    expect(rec.sent).toHaveLength(1);
    expect(rec.sent[0]?.headers['if-match']).toBe('"2"');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Company Mine');
    await expect(sheet.getByRole('alert')).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('heading', { name: 'Test Company Mine', level: 1 })).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'PATCH', path: `/v1/companies/${ONE}`, ifMatch: '"3"', body: { name: 'Test Company Mine' } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  test('428 (only a mocked server can answer it): said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [
      refuse(428, 'precondition_required', 'If-Match header required'),
    ]);
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company 428');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('could not be checked against the saved version');
    await expect(sheet.getByLabel('Name')).toHaveValue('Test Company 428');
  });

  test('a record read without an ETag cannot be saved: said in words, nothing sent', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: json(company(1)) }));
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company No Tag');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('could not be checked against the saved version');
    expect(rec.sent).toHaveLength(0);
  });

  test('410: the record was erased, said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [refuse(410, 'record_erased', 'Gone')]);
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Gone');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was erased');
  });

  test('409 record_merged: said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [
      refuse(409, 'record_merged', 'The record was merged into another'),
    ]);
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Merged');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was merged into another');
  });

  test('403: said in words', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [refuse(403, 'forbidden', 'Forbidden')]);
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Denied');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('do not have permission');
  });
});

test.describe('archive and restore', () => {
  test('Archive sends PATCH {archived: true} with If-Match; the record shows archived; Restore sends {archived: false}', async ({
    page,
  }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Archive company' }).click();
    await expect(page.getByRole('button', { name: 'Restore company' })).toBeVisible();
    await expect(page.getByText('Company archived', { exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText('Archived', { exact: true })).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/companies/${ONE}`, ifMatch: '"2"', body: { archived: true } });

    await page.getByRole('button', { name: 'Restore company' }).click();
    await expect(page.getByRole('button', { name: 'Archive company' })).toBeVisible();
    expectWrite(rec.sent[1], { method: 'PATCH', path: `/v1/companies/${ONE}`, ifMatch: '"3"', body: { archived: false } });
  });

  test('409 company_archived: the record page wording, and the record is read again so the badge and the buttons agree', async ({
    page,
  }) => {
    let reads = 0;
    const rec = recordWrites(
      (route) => {
        reads += 1;
        // the first read is the active record; after the refusal the server says it is archived
        return etagged(company(1, { status: reads === 1 ? 'active' : 'archived', version: reads === 1 ? 2 : 3 }), `"${reads === 1 ? 2 : 3}"`)(route);
      },
      [refuse(409, 'company_archived', 'The Company is archived')],
    );
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Archive company' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'accepts no new contacts' });
    await expect(alert).toContainText('This company is archived and accepts no new contacts.');
    await expect(page.getByRole('button', { name: 'Restore company' })).toBeVisible();
    await expect(page.getByRole('main').getByText('Archived', { exact: true })).toBeVisible();
    expect(reads).toBeGreaterThan(1);
  });

  test('while archiving the button is busy and keeps focus; after a refusal focus is on the message', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [
      (route) => slow(600, refuse(422, 'idempotency_key_reused', 'x'))(route),
    ]);
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Archive company' }).click();
    const busy = page.getByRole('button', { name: 'Archiving…' });
    await expect(busy).toHaveAttribute('aria-disabled', 'true');
    await expect(busy).toBeFocused();
    const alert = page.getByRole('alert').filter({ hasText: 'already sent with different values' });
    await expect(alert).toBeFocused();
  });

  test('after Reload on the Archive message, focus goes back to the Archive button', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await expect(page.getByRole('button', { name: 'Archive company' })).toBeVisible();
    rec.state.version = 5;
    await page.getByRole('button', { name: 'Archive company' }).click();
    await page.getByRole('alert').filter({ hasText: 'Someone else saved this record first' }).getByRole('button', { name: 'Reload' }).click();
    await expect(page.getByRole('button', { name: 'Archive company' })).toBeFocused();
  });

  test('412 on Archive offers Reload, which reads the record again', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await expect(page.getByRole('button', { name: 'Archive company' })).toBeVisible(); // the record was read at version 2
    rec.state.version = 5; // someone else saved
    await page.getByRole('button', { name: 'Archive company' }).click();
    const alert = page.getByRole('alert').filter({ hasText: 'Someone else saved this record first' });
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(alert).toHaveCount(0);
    await page.getByRole('button', { name: 'Archive company' }).click();
    await expect(page.getByRole('button', { name: 'Restore company' })).toBeVisible();
    expect(rec.sent[1]?.headers['if-match']).toBe('"5"');
  });
});

test.describe('privacy', () => {
  test('what is typed is in no address, no title and no browser storage', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill(MARKER);
    expect(page.url()).not.toContain('Marker');
    expect(await page.title()).not.toContain('Marker');
    expect(await storageText(page)).not.toContain('Marker');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('heading', { name: MARKER, level: 1 })).toBeVisible();
    expect(page.url()).not.toContain('Marker');
    expect(await page.title()).not.toContain('Marker');
    expect(await storageText(page)).not.toContain('Marker');
  });

  test('Cancel discards what was typed: opening the form again starts clean', async ({ page }) => {
    await mockApi(page, { '/v1/companies': listWith() });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    await page.getByRole('dialog', { name: 'New company' }).getByLabel('Name').fill(MARKER);
    await page.getByRole('dialog', { name: 'New company' }).getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'New company' }).click();
    await expect(page.getByRole('dialog', { name: 'New company' }).getByLabel('Name')).toHaveValue('');
  });

  test('after the session ends (clearClientState) nothing typed remains anywhere', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(company(1), '"2"') }), [
      refuse(401, 'unauthenticated', 'Authentication required'),
    ]);
    await mockApi(page, { '/v1/companies/:id': rec, '/v1/companies': listWith() });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill(MARKER);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    // the 401 ends the session: clearClientState runs and the app leaves the screen (the session mock then lets the
    // sign-in page send the person on to Today), so the form is unmounted and its state with it
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(ONE));
    expect(await page.content()).not.toContain(MARKER);
    expect(await storageText(page)).not.toContain('Marker');
    await page.goto('/companies'); // signed in again (the session mock answers)
    await page.getByRole('button', { name: 'New company' }).click();
    await expect(page.getByRole('dialog', { name: 'New company' }).getByLabel('Name')).toHaveValue('');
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
        await mockApi(page, { '/v1/companies': list });
        // hold the lazy form chunk so the loading state is on screen long enough to check
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(/\/screens\/company\/form\.tsx/, async (route) => {
          await held;
          await route.continue();
        });
        await page.goto('/companies', { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').getByRole('button', { name: /^New / }).click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('[data-state="loading"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `company-new-loading-${scheme}-${dir}`);
        release();
        const name = sheet.locator('input').first();
        await expect(name).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `company-new-empty-${scheme}-${dir}`);
        await name.fill('Test Company Axe');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `company-new-error-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('axe: field errors and the 412 state on the edit sheet', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr');
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Name').fill('');
    await sheet.locator('button[type="submit"]').click();
    await expect(sheet.getByText('Enter a name.')).toBeVisible();
    await expectNoSeriousViolations(page);
    await sheet.getByLabel('Name').fill('Test Company Mine');
    rec.state.version = 3;
    await sheet.locator('button[type="submit"]').click();
    await expect(sheet.getByRole('alert')).toContainText('Someone else saved this record first');
    await expectNoSeriousViolations(page);
    await shot(page, 'company-edit-412-light-ltr');
    await context.close();
  });

  test('390 px phone: the sheet fits and the actions stay reachable', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    await mockApi(page, { '/v1/companies': listWith() });
    await page.goto('/companies', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await expect(sheet.getByRole('button', { name: 'Create company' })).toBeInViewport();
    const box = await sheet.boundingBox();
    expect(box?.width ?? 0).toBeLessThanOrEqual(390);
    await shot(page, 'company-new-phone');
    await context.close();
  });
});

test.describe('fix round 1', () => {
  test('while sending the button says Creating… and keeps focus; Saving… for an edit', async ({ page }) => {
    const list = recordWrites(
      byMethod({ GET: page1([company(1)]), POST: slow(800, json({ id: NEW_ID, version: 1 }, 201)) }),
    );
    await mockApi(page, {
      '/v1/companies': list,
      '/v1/companies/:id': etagged(company(9, { name: 'Test Company Slow', version: 1 }), '"1"'),
    });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    const sheet = page.getByRole('dialog', { name: 'New company' });
    await sheet.getByLabel('Name').fill('Test Company Slow');
    await sheet.getByRole('button', { name: 'Create company' }).click();
    const busy = sheet.getByRole('button', { name: 'Creating…' });
    await expect(busy).toHaveAttribute('aria-disabled', 'true');
    await expect(sheet.locator('form')).toHaveAttribute('aria-busy', 'true');
    await expect(busy).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Test Company Slow', level: 1 })).toBeVisible();
  });

  test('a refusal that is not about the field: focus is on the message; after Reload, on the note', async ({ page }) => {
    const rec = store();
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Mine');
    rec.state.version = 3;
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toBeFocused();
    await sheet.getByRole('alert').getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByRole('status').filter({ hasText: 'What you typed is still here' })).toBeFocused();
  });

  test('the edit sheet names the company it edits (from the record, not the typing); the create sheet makes no false promise', async ({
    page,
  }) => {
    await mockApi(page, { '/v1/companies/:id': store(), '/v1/companies': listWith() });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await expect(sheet.locator('[slot="description"]')).toContainText('Test Company 1');
    await sheet.getByLabel('Name').fill('Something Else Typed');
    await expect(sheet.locator('[slot="description"]')).not.toContainText('Something Else');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await page.goto('/companies');
    await page.getByRole('button', { name: 'New company' }).click();
    await expect(page.getByRole('dialog', { name: 'New company' }).locator('[slot="description"]')).not.toContainText('add more');
  });

  test('410: only Close is offered; closing reads the record again and the page agrees', async ({ page }) => {
    let reads = 0;
    const rec = recordWrites(
      (route) => {
        reads += 1;
        return reads === 1 ? etagged(company(1), '"2"')(route) : refuse(410, 'record_erased', 'Gone')(route);
      },
      [refuse(410, 'record_erased', 'Gone')],
    );
    await mockApi(page, { '/v1/companies/:id': rec });
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Edit company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit company' });
    await sheet.getByLabel('Name').fill('Test Company Gone');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('was erased');
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('[data-state="erased"]')).toBeVisible();
  });
});
