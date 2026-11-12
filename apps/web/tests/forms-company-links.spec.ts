// M1-18c2: link and unlink a Company on the Contact's companies tab, in a real browser against a mocked API. Every
// write asserts the request the browser actually sent: method, path, a UUID Idempotency-Key, the session's
// X-CSRF-Token, no If-Match (these routes take none) and the exact body (an unlink has none). Then every refusal the
// form can meet, the confirm dialog (focus, Escape, one request), keyboard, axe in light, dark and right-to-left, and
// privacy. Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { byMethod, expect, expectWrite, recordWrites, type Sent, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, mergedRefusal, SCHEMES, shot, storageText, themedPage } from './support/forms';
import { type Answer, company, contact, id, json, list, mockApi, page1, paged, refuse, slow } from './support/synthetic';

const CONTACT = contact(1);
const DETAIL = `/contacts/${CONTACT.id}/companies`;
const A = company(1);
const B = company(2);
const C = company(3);
const LINK_PATH = (n: number) => `/v1/companies/${id('company', n)}/contacts`;
const UNLINK_PATH = (n: number) => `${LINK_PATH(n)}/${CONTACT.id}`;

/** The tab's companies the way the server keeps them: a link changes what the next GET answers. */
function world(initial: number[] = [1]) {
  const linked = new Set(initial);
  const all = [A, B, C];
  const tab: Answer = (route) => list(all.filter((c) => linked.has(Number(c.id.slice(-1)))))(route);
  const write = (replies: Answer[] = [], afterOk?: (route: Parameters<Answer>[0]) => void) =>
    recordWrites(
      byMethod({
        POST: (route) => {
          const m = /companies\/(.+)\/contacts$/.exec(route.request().url());
          linked.add(Number(m?.[1]?.slice(-1)));
          afterOk?.(route);
          return json({ company_id: m?.[1], contact_id: CONTACT.id, role: null }, 201)(route);
        },
        DELETE: (route) => {
          const m = /companies\/(.+)\/contacts\//.exec(route.request().url());
          linked.delete(Number(m?.[1]?.slice(-1)));
          return json({ company_id: m?.[1], contact_id: CONTACT.id, role: null })(route);
        },
      }),
      replies,
    );
  return { linked, tab, write };
}

async function setup(page: Page, w = world(), picker: Answer = page1([A, B, C]), writes = w.write()) {
  await mockApi(page, {
    '/v1/contacts/:id': json(CONTACT),
    '/v1/contacts/:id/companies': w.tab,
    '/v1/companies': picker,
    '/v1/companies/:id/contacts': writes,
    '/v1/companies/:id/contacts/:id': writes,
  });
  return writes;
}

/** A radio is chosen by pressing its label (the input itself is visually hidden). */
const pick = (sheet: Locator, name: string) => sheet.locator('label').filter({ hasText: name }).first().click();

async function openLink(page: Page) {
  await page.goto(DETAIL);
  await page.getByRole('button', { name: 'Link a company' }).click();
  const sheet = page.getByRole('dialog', { name: 'Link a company' });
  await expect(sheet.getByRole('radio', { name: /Test Company 2/ })).toBeVisible();
  return sheet;
}

test.describe('link a company', () => {
  test('the request sent is a POST to the company with the contact and the role as a code', async ({ page }) => {
    const writes = await setup(page);
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    await sheet.getByLabel('Role (optional)').fill('Billing contact');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Company linked')).toBeVisible();
    // the tab shows it now (the list was read again)
    await expect(page.getByRole('link', { name: 'Test Company 2' })).toBeVisible();
    expect(writes.sent).toHaveLength(1);
    expectWrite(writes.sent[0], {
      method: 'POST',
      path: LINK_PATH(2),
      body: { contact_id: CONTACT.id, role: 'billing_contact' },
    });
    await expect(page.getByRole('button', { name: 'Link a company' })).toBeFocused();
  });

  test('without a role the body holds the contact only', async ({ page }) => {
    const writes = await setup(page);
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 3');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(page.getByText('Company linked')).toBeVisible();
    expectWrite(writes.sent[0], { method: 'POST', path: LINK_PATH(3), body: { contact_id: CONTACT.id } });
  });

  test('a company already linked says so, and that linking again replaces the role', async ({ page }) => {
    const writes = await setup(page);
    const sheet = await openLink(page);
    await expect(sheet.getByRole('radio', { name: /Test Company 1.*already linked/ })).toBeVisible();
    await expect(sheet.getByRole('status').filter({ hasText: 'Linking it again' })).toHaveCount(0);
    await pick(sheet, 'Test Company 1');
    await expect(sheet.getByRole('status').filter({ hasText: 'Linking it again replaces the role' })).toBeVisible();
    await sheet.getByLabel('Role (optional)').fill('owner');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(page.getByText('Company linked')).toBeVisible();
    expectWrite(writes.sent[0], { method: 'POST', path: LINK_PATH(1), body: { contact_id: CONTACT.id, role: 'owner' } });
  });

  test('the picker has Load more, since the API has no search', async ({ page }) => {
    const picker = paged([[A, B], [C]]);
    await setup(page, world(), picker);
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Link a company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Link a company' });
    await expect(sheet.getByRole('radio')).toHaveCount(2);
    await sheet.getByRole('button', { name: 'Load more' }).click();
    await expect(sheet.getByRole('radio')).toHaveCount(3);
    await expect(sheet.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    expect(picker.calls).toEqual([null, 'cursor-1']);
  });

  test('picker states: empty, and refused', async ({ page }) => {
    await setup(page, world(), page1([]));
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Link a company' }).click();
    const empty = page.getByRole('dialog', { name: 'Link a company' });
    await expect(empty.locator('[data-state="empty"]')).toContainText('No companies to link yet');
    await expect(empty.getByRole('button', { name: 'Link company' })).toBeVisible();
  });

  test('picker refused (403): the sheet says so in words, nothing is sent', async ({ page }) => {
    const writes = await setup(page, world(), refuse(403, 'forbidden', 'Forbidden'));
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Link a company' }).click();
    const sheet = page.getByRole('dialog', { name: 'Link a company' });
    await expect(sheet.locator('[data-state="not-permitted"]')).toBeVisible();
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByText('Pick a company.')).toBeVisible();
    expect(writes.sent).toHaveLength(0);
  });

  test('nothing picked: words under the group, focus on the first choice, nothing sent', async ({ page }) => {
    const writes = await setup(page);
    const sheet = await openLink(page);
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByText('Pick a company.')).toBeVisible();
    await expect(sheet.getByRole('radio').first()).toBeFocused();
    expect(writes.sent).toHaveLength(0);
    await pick(sheet, 'Test Company 2');
    await sheet.getByLabel('Role (optional)').fill('billing/contact');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByText('Start with a letter and use letters, digits and spaces only.')).toBeVisible();
    await expect(sheet.getByLabel('Role (optional)')).toBeFocused();
    await sheet.getByLabel('Role (optional)').fill('x'.repeat(65));
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByText('Use 64 characters or fewer.')).toBeVisible();
    expect(writes.sent).toHaveLength(0);
  });

  test('a double click sends one request, and the button says what it is doing', async ({ page }) => {
    const w = world();
    const writes = await setup(page, w, page1([A, B, C]), recordWrites(byMethod({ POST: slow(600, json({ company_id: B.id, contact_id: CONTACT.id, role: null }, 201)) })));
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    const submit = sheet.getByRole('button', { name: 'Link company' });
    await submit.dblclick();
    await expect(sheet.getByRole('button', { name: 'Linking…' })).toBeFocused();
    await expect(sheet).toHaveCount(0);
    expect(writes.sent).toHaveLength(1);
  });

  test('keyboard: Tab to the button, Enter opens, arrows choose, Enter in the role field sends', async ({ page }) => {
    const writes = await setup(page);
    await page.goto(DETAIL);
    const open = page.getByRole('button', { name: 'Link a company' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'Link a company' });
    await expect(sheet.getByRole('radio').first()).toBeVisible();
    await sheet.getByRole('radio').first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(sheet.getByRole('radio', { name: /Test Company 2/ })).toBeChecked();
    await sheet.getByLabel('Role (optional)').focus();
    await page.keyboard.type('Owner');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Company linked')).toBeVisible();
    expectWrite(writes.sent[0], { method: 'POST', path: LINK_PATH(2), body: { contact_id: CONTACT.id, role: 'owner' } });
    await page.getByRole('button', { name: 'Link a company' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Link a company' })).toBeFocused();
    expect(writes.sent).toHaveLength(1);
  });

  const refusals: { name: string; status: number; code: string; words: RegExp; locked?: boolean }[] = [
    { name: '403', status: 403, code: 'forbidden', words: /You do not have permission/ },
    { name: '409 company_archived', status: 409, code: 'company_archived', words: /archived and accepts no new links/ },
    { name: '409 record_merged locks the form', status: 409, code: 'record_merged', words: /merged into another one/, locked: true },
    { name: '410 locks the form', status: 410, code: 'record_erased', words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', status: 422, code: 'idempotency_key_reused', words: /already sent with different values/ },
    { name: '500', status: 500, code: 'internal', words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: said in words, the choices are kept`, async ({ page }) => {
      const writes = await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [refuse(r.status, r.code, 'x')]));
      const sheet = await openLink(page);
      await pick(sheet, 'Test Company 2');
      await sheet.getByLabel('Role (optional)').fill('owner');
      await sheet.getByRole('button', { name: 'Link company' }).click();
      await expect(sheet.getByRole('alert')).toContainText(r.words);
      await expect(sheet.getByRole('alert')).toBeFocused();
      await expect(sheet.getByLabel('Role (optional)')).toHaveValue('owner');
      expect(writes.sent).toHaveLength(1);
      if (r.locked) {
        await expect(sheet.getByRole('button', { name: 'Link company' })).toHaveCount(0);
        await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
        await expect(sheet.getByLabel('Role (optional)')).toBeDisabled();
      } else {
        await expect(sheet.getByRole('button', { name: 'Link company' })).toBeEnabled();
      }
    });
  }

  test('409 record_merged names where the contact went: a link to it, from the form’s message', async ({ page }) => {
    const survivor = id('contact', 2);
    await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [mergedRefusal(survivor)]));
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByRole('alert')).toContainText('merged into another one');
    await expect(sheet.getByRole('link', { name: 'Open the contact it was merged into' })).toHaveAttribute('href', `/contacts/${survivor}`);
  });

  test('400 with a field error on the role sits under the field', async ({ page }) => {
    const bad: Answer = (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Bad request', status: 400, code: 'bad_request', errors: [{ field: 'role', code: 'invalid' }] }),
      });
    await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [bad]));
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    await sheet.getByLabel('Role (optional)').fill('owner');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByText('This value is not valid. Check it and try again.')).toBeVisible();
    await expect(sheet.getByLabel('Role (optional)')).toBeFocused();
  });

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const tooMany: Answer = (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '1' },
        body: JSON.stringify({ title: 'Too many requests', status: 429, code: 'rate_limited' }),
      });
    const writes = await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [tooMany, tooMany, tooMany, tooMany]));
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(writes.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });
});

test.describe('unlink a company (confirm dialog)', () => {
  const openConfirm = async (page: Page) => {
    await page.goto(DETAIL);
    const row = page.getByRole('button', { name: 'Unlink Test Company 1' });
    await row.click();
    const dialog = page.getByRole('alertdialog', { name: 'Unlink this company?' });
    await expect(dialog).toBeVisible();
    return { row, dialog };
  };

  test('409 record_merged names where the contact went: a link to it, in the dialog', async ({ page }) => {
    const survivor = id('contact', 2);
    await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [mergedRefusal(survivor)]));
    const { dialog } = await openConfirm(page);
    await dialog.getByRole('button', { name: 'Unlink company' }).click();
    await expect(dialog.getByRole('alert')).toContainText('merged into another one');
    await expect(dialog.getByRole('link', { name: 'Open the contact it was merged into' })).toHaveAttribute('href', `/contacts/${survivor}`);
    await expect(dialog.getByRole('button', { name: 'Unlink company' })).toHaveCount(0);
  });

  test('the dialog names the action and the company; focus is on Cancel', async ({ page }) => {
    await setup(page);
    const { dialog } = await openConfirm(page);
    await expect(dialog).toContainText('Test Company 1 will no longer be linked to this contact');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Unlink company' })).toBeVisible();
  });

  test('Escape sends nothing and gives focus back to the Unlink button', async ({ page }) => {
    const writes = await setup(page);
    const { row, dialog } = await openConfirm(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(writes.sent).toHaveLength(0);
  });

  test('Cancel sends nothing; Enter on the opening focus is Cancel, never the action', async ({ page }) => {
    const writes = await setup(page);
    const { row, dialog } = await openConfirm(page);
    await page.keyboard.press('Enter'); // focus is on Cancel
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeFocused();
    expect(writes.sent).toHaveLength(0);
  });

  test('confirming sends one DELETE with no body and no If-Match; the row goes and focus lands on Link a company', async ({
    page,
  }) => {
    const w = world();
    const writes = await setup(page, w, page1([A, B, C]), recordWrites(byMethod({ DELETE: slow(500, (route) => {
      w.linked.delete(1);
      return json({ company_id: A.id, contact_id: CONTACT.id, role: null })(route);
    }) })));
    const { dialog } = await openConfirm(page);
    await dialog.getByRole('button', { name: 'Unlink company' }).dblclick();
    await expect(dialog.getByRole('button', { name: 'Unlinking…' })).toBeFocused();
    await page.keyboard.press('Escape'); // while sending it cannot be dismissed
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Company unlinked')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toHaveCount(0);
    expect(writes.sent).toHaveLength(1);
    expectWrite(writes.sent[0], { method: 'DELETE', path: UNLINK_PATH(1) });
    await expect(page.getByRole('button', { name: 'Link a company' })).toBeFocused();
  });

  const refusals: { name: string; status: number; code: string; words: RegExp; locked?: boolean }[] = [
    { name: '403', status: 403, code: 'forbidden', words: /You do not have permission/ },
    { name: '404 (already unlinked)', status: 404, code: 'not_found', words: /not linked to this company any more/ },
    { name: '409 record_merged locks the dialog', status: 409, code: 'record_merged', words: /merged into another one/, locked: true },
    { name: '410 locks the dialog', status: 410, code: 'record_erased', words: /erased/, locked: true },
    { name: '422 idempotency_key_reused', status: 422, code: 'idempotency_key_reused', words: /already sent with different values/ },
    { name: '500', status: 500, code: 'internal', words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: the dialog stays open and says so`, async ({ page }) => {
      const writes = await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [refuse(r.status, r.code, 'x')]));
      const { dialog } = await openConfirm(page);
      await dialog.getByRole('button', { name: 'Unlink company' }).click();
      await expect(dialog.getByRole('alert')).toContainText(r.words);
      await expect(dialog.getByRole('alert')).toBeFocused();
      expect(writes.sent).toHaveLength(1);
      if (r.locked) {
        await expect(dialog.getByRole('button', { name: 'Unlink company' })).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Close' }).click();
      } else {
        await expect(dialog.getByRole('button', { name: 'Unlink company' })).toBeEnabled();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      }
      await expect(dialog).toHaveCount(0);
      // asked again for the same row: no old message
      if (!r.locked) {
        await page.getByRole('button', { name: 'Unlink Test Company 1' }).click();
        await expect(page.getByRole('alertdialog').getByRole('alert')).toHaveCount(0);
      }
    });
  }
});

test.describe('privacy', () => {
  test('nothing typed is in the address, the title or storage; after clearClientState nothing remains', async ({ page }) => {
    const MARK = 'zzmarkerrole';
    const w = world();
    await setup(page, w, page1([A, B, C]), recordWrites(byMethod({}), [refuse(401, 'unauthenticated', 'Authentication required')]));
    const sheet = await openLink(page);
    await pick(sheet, 'Test Company 2');
    await sheet.getByLabel('Role (optional)').fill(MARK);
    expect(page.url()).not.toContain(MARK);
    expect(await page.title()).not.toContain(MARK);
    expect(await storageText(page)).not.toContain(MARK);
    await sheet.getByRole('button', { name: 'Link company' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.content()).not.toContain(MARK);
    expect(await storageText(page)).not.toContain(MARK);
    await page.goto(DETAIL);
    await page.getByRole('button', { name: 'Link a company' }).click();
    await expect(page.getByRole('dialog').getByLabel('Role (optional)')).toHaveValue('');
  });
});

test.describe('accessibility and looks', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the link sheet (empty, error, already linked) and the confirm dialog (open, error)`, async ({
        browser,
      }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [refuse(409, 'company_archived', 'x'), refuse(409, 'record_merged', 'x')]));
        await page.goto(DETAIL, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').getByRole('button').filter({ hasText: /^Link |^$/ }).first().click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.getByRole('radio').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `link-empty-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `link-error-${scheme}-${dir}`);
        await sheet.locator('label').first().click();
        await expectNoSeriousViolations(page);
        await shot(page, `link-already-${scheme}-${dir}`);
        await sheet.locator('label').nth(1).click();
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `link-formerror-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toContainText(/merged/);
        await expectNoSeriousViolations(page);
        await shot(page, `link-locked-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: the confirm dialog, open and after a refusal`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await setup(page, world(), page1([A, B, C]), recordWrites(byMethod({}), [refuse(500, 'internal', 'x')]));
        await page.goto(DETAIL, { waitUntil: 'networkidle' });
        await page.getByRole('main').locator('li button').first().click();
        const dialog = page.getByRole('alertdialog');
        await expect(dialog).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unlink-dialog-${scheme}-${dir}`);
        await dialog.locator('button').last().click();
        await expect(dialog.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unlink-dialog-error-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('looks: the link sheet and the dialog on a 390 px phone', async ({ browser }) => {
    const phone = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    await setup(phone.page);
    await phone.page.goto(DETAIL, { waitUntil: 'networkidle' });
    await phone.page.getByRole('button', { name: 'Unlink Test Company 1' }).click();
    const dialog = phone.page.getByRole('alertdialog');
    expect((await dialog.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(phone.page); // waits for the dialog to settle
    await shot(phone.page, 'unlink-dialog-phone');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await phone.page.getByRole('button', { name: 'Link a company' }).click();
    const sheet = phone.page.getByRole('dialog', { name: 'Link a company' });
    await expect(sheet.getByRole('button', { name: 'Link company' })).toBeInViewport();
    expect((await sheet.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'link-phone');
    await phone.context.close();
  });
});

