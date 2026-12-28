// M9-09: Settings > Account > IP restrictions in a real browser against a mocked API. One sample screen (light theme,
// left-to-right): AGENTS.md's testing budget, no per-theme or per-direction repeats. Synthetic addresses only.
//
// Written from the task's criteria BEFORE the screen exists. The contract these tests assume (nothing of it is in
// api/openapi.yaml yet; the builder adds it, and a name that must change is changed here with a reason, not worked around):
//  * route      /settings/account/ip-restrictions, heading "IP restrictions", a table of the entries
//  * API        GET  /v1/security/ip-allowlist       -> { data: [{ id, cidr, label|null, created_at }], caller_ip }
//               POST /v1/security/ip-allowlist       body { cidr, label?, acknowledge_lockout? } -> 201 the entry
//               DELETE /v1/security/ip-allowlist/{id}[?acknowledge_lockout=true] -> 204
//               a write that would leave the caller outside a non-empty list: 409 `ip_lockout` unless acknowledged
//  * controls   fields "Address range" and "Label", button "Add address range", per row a button "Remove <cidr>"
//  * lock-out   an `alertdialog` (the one ConfirmDialog): Cancel is first and has the initial focus, the main button is last
//  * when asked (owner decision 2026-12-11): the first range added (0 -> 1) and any removal that leaves the list non-empty ask
//               BEFORE sending, whether or not the caller stays inside; removing the last range and adding to a non-empty list
//               ask nothing. Confirming that question sends the write UNACKNOWLEDGED, so the server's own check decides about the
//               caller: only a 409 `ip_lockout` opens the precise "lock yourself out" question, and only confirming it sends
//               `acknowledge_lockout`. The same 409 is the fallback when the list on screen was stale.
// What the tests do NOT pin: wording of messages, whether the screen asks the server first or checks `caller_ip` itself.
import type { Page } from '@playwright/test';
import { expect, expectWrite, SESSION, test } from './fixtures';
import { expectNoSeriousViolations, storageText, themedPage } from './support/forms';
import { CALLER, entry, ipWorld, OTHER_RANGE, OWN_RANGE, PAGE, THIRD_RANGE } from './support/ip-restrictions';
import { forbidden, mockApi } from './support/synthetic';

const KEY = '/v1/security/ip-allowlist';
const rows = (page: Page) => page.getByRole('table').getByRole('row');
const rowOf = (page: Page, cidr: string) => rows(page).filter({ hasText: cidr });
const cidrField = (page: Page) => page.getByLabel('Address range', { exact: true });
const labelField = (page: Page) => page.getByLabel('Label');
const addButton = (page: Page) => page.getByRole('button', { name: 'Add address range', exact: true });
const dialog = (page: Page) => page.getByRole('alertdialog');

async function addRange(page: Page, cidr: string, label?: string) {
  await cidrField(page).fill(cidr);
  if (label) await labelField(page).fill(label);
  await addButton(page).click();
}

test.describe('IP restrictions', () => {
  test('lists the tenant\'s ranges with their label and the range', async ({ page }) => {
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office'), entry(2, OTHER_RANGE, 'Branch router'), entry(3, THIRD_RANGE)]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'IP restrictions', level: 1 })).toBeVisible();
    await expect(rows(page)).toHaveCount(4); // header + 3
    await expect(rowOf(page, OWN_RANGE)).toContainText('Head office');
    await expect(rowOf(page, OTHER_RANGE)).toContainText('Branch router');
    await expect(rowOf(page, THIRD_RANGE)).toBeVisible();
  });

  test('adding the first range asks first even when it holds the caller: nothing is sent until confirmed, then exactly the range and label, unacknowledged', async ({ page }) => {
    const w = ipWorld(); // empty: unrestricted today; the first range restricts everyone outside it
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addRange(page, OWN_RANGE, 'Head office');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(OWN_RANGE);
    expect(w.collection.sent, 'nothing is sent while the question is open').toHaveLength(0);
    expect(w.entries).toHaveLength(0);
    await dialog(page).getByRole('button').last().click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, OWN_RANGE)).toContainText('Head office');
    expect(w.collection.sent).toHaveLength(1);
    expectWrite(w.collection.sent[0], {
      method: 'POST',
      path: KEY,
      body: { cidr: OWN_RANGE, label: 'Head office' }, // the caller is inside: the server needs no acknowledgement
    });
    expect(w.acknowledgedPosts()).toHaveLength(0);
    expect(w.entries).toHaveLength(1);
    // the typed range and the address of the caller are not kept by the browser, and the session secrets are not on the page
    const kept = await storageText(page);
    expect(kept).not.toContain('203.0.113');
    expect(await page.getByRole('main').innerText()).not.toContain(SESSION.csrf_token);
    expect(new URL(page.url()).search).toBe('');
  });

  test('adding to a list that already has a range asks nothing (purely additive); only a stale list that leaves the caller out still asks, from the server\'s 409', async ({ page }) => {
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office')]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addRange(page, OTHER_RANGE, 'Branch router'); // 1 -> 2, the caller stays inside
    await expect(rowOf(page, OTHER_RANGE)).toContainText('Branch router');
    await expect(dialog(page)).toHaveCount(0);
    expect(w.collection.sent).toHaveLength(1);
    expectWrite(w.collection.sent[0], { method: 'POST', path: KEY, body: { cidr: OTHER_RANGE, label: 'Branch router' } });
    expect(w.acknowledgedPosts()).toHaveLength(0);
    expect(w.entries).toHaveLength(2);

    // fallback: the list the screen drew is stale (the server's list has no range for the caller), so the server answers 409
    const stale = ipWorld([entry(1, OTHER_RANGE, 'Branch router')]);
    const other = await page.context().newPage();
    await mockApi(other, stale.routes);
    await other.goto(PAGE);
    stale.entries.splice(0, stale.entries.length); // gone on the server after the screen drew it
    stale.entries.push(entry(2, THIRD_RANGE), entry(3, OTHER_RANGE)); // still without the caller
    await addRange(other, '192.0.2.128/25');
    await expect(dialog(other)).toBeVisible();
    expect(stale.entries, 'nothing is saved while the question is open').toHaveLength(2);
    await dialog(other).getByRole('button').last().click();
    await expect(dialog(other)).toHaveCount(0);
    expect(stale.acknowledgedPosts()).toHaveLength(1);
    expect(stale.entries).toHaveLength(3);
  });

  test('an invalid range shows an error on the field and saves nothing', async ({ page }) => {
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office')]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await expect(rowOf(page, OWN_RANGE)).toBeVisible();
    await expect(cidrField(page)).not.toHaveAttribute('aria-invalid', 'true'); // negative control
    await addRange(page, 'not-a-range');
    await expect(cidrField(page)).toHaveAttribute('aria-invalid', 'true');
    const described = await cidrField(page).getAttribute('aria-describedby');
    expect(described, 'the error is tied to the field').toBeTruthy();
    await expect(page.locator(`#${(described ?? '').split(' ').join(', #')}`).first()).not.toBeEmpty();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2); // header + the one that was there
    expect(w.entries).toHaveLength(1);
    expect(w.acknowledgedPosts()).toHaveLength(0);
  });

  test('removing a range from a list that keeps others asks first, even when the caller stays inside: Cancel keeps it, confirming removes it', async ({ page }) => {
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office'), entry(2, OTHER_RANGE, 'Branch router')]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await page.getByRole('button', { name: `Remove ${OTHER_RANGE}` }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toContainText(OTHER_RANGE);
    expect(w.item.sent, 'nothing is sent while the question is open').toHaveLength(0);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, OTHER_RANGE)).toBeVisible();
    expect(w.item.sent).toHaveLength(0);
    expect(w.entries).toHaveLength(2);

    await page.getByRole('button', { name: `Remove ${OTHER_RANGE}` }).click();
    await dialog(page).getByRole('button').last().click();
    await expect(rowOf(page, OTHER_RANGE)).toHaveCount(0);
    await expect(rowOf(page, OWN_RANGE)).toBeVisible();
    expect(w.item.sent).toHaveLength(1);
    expectWrite(w.item.sent[0], { method: 'DELETE', path: `${KEY}/${entry(2, OTHER_RANGE).id}` });
    expect(w.acknowledgedDeletes(), 'the caller stays inside: the server needs no acknowledgement').toHaveLength(0);
    expect(w.entries.map((e) => e.cidr)).toEqual([OWN_RANGE]);
  });

  test('removing the last range asks nothing (it only loosens access) and runs at once', async ({ page }) => {
    const w = ipWorld([entry(1, OTHER_RANGE, 'Branch router')]); // the caller is outside it: the list is already locking them out
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await page.getByRole('button', { name: `Remove ${OTHER_RANGE}` }).click();
    await expect(rowOf(page, OTHER_RANGE)).toHaveCount(0);
    await expect(dialog(page)).toHaveCount(0);
    expect(w.item.sent).toHaveLength(1);
    expectWrite(w.item.sent[0], { method: 'DELETE', path: `${KEY}/${entry(1, OTHER_RANGE).id}` });
    expect(w.acknowledgedDeletes()).toHaveLength(0);
    expect(w.entries).toHaveLength(0);
  });

  test('a first range that leaves the caller outside: the others question, then the server says 409 and the precise lock-out question; only confirming that sends it acknowledged', async ({ page }) => {
    const w = ipWorld(); // empty: unrestricted today; the first range that excludes the caller locks them out
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addRange(page, OTHER_RANGE, 'Branch router');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).not.toContainText('lock yourself out');
    expect(w.collection.sent, 'nothing is sent while the first question is open').toHaveLength(0);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(w.collection.sent).toHaveLength(0);
    expect(w.entries).toHaveLength(0);
    await expect(rowOf(page, OTHER_RANGE)).toHaveCount(0);

    await addRange(page, OTHER_RANGE, 'Branch router'); // the same range again, this time confirmed
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole('button').last().click();
    // the first send carried no acknowledgement; the server refused it, so the precise question is now open
    await expect(dialog(page)).toContainText('lock yourself out');
    await expect(dialog(page)).toContainText(CALLER);
    expect(w.collection.sent).toHaveLength(1);
    expectWrite(w.collection.sent[0], { method: 'POST', path: KEY, body: { cidr: OTHER_RANGE, label: 'Branch router' } });
    expect(w.entries, 'nothing is saved while the lock-out question is open').toHaveLength(0);
    // Cancel on the precise question keeps the list empty
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(w.entries).toHaveLength(0);
    expect(w.acknowledgedPosts()).toHaveLength(0);

    await addRange(page, OTHER_RANGE, 'Branch router');
    await dialog(page).getByRole('button').last().click();
    await expect(dialog(page)).toContainText('lock yourself out');
    await dialog(page).getByRole('button').last().click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, OTHER_RANGE)).toContainText('Branch router');
    expect(w.acknowledgedPosts()).toHaveLength(1);
    expectWrite(w.acknowledgedPosts()[0], {
      method: 'POST',
      path: KEY,
      body: { cidr: OTHER_RANGE, label: 'Branch router', acknowledge_lockout: true },
    });
    expect(w.entries.map((e) => e.cidr)).toEqual([OTHER_RANGE]);
  });

  test('removing the only range that holds the caller: the others question, then 409 and the precise question; Cancel keeps it, confirming removes it acknowledged', async ({ page }) => {
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office'), entry(2, OTHER_RANGE, 'Branch router')]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await page.getByRole('button', { name: `Remove ${OWN_RANGE}` }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).not.toContainText('lock yourself out');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, OWN_RANGE)).toBeVisible();
    expect(w.item.sent).toHaveLength(0);
    expect(w.entries).toHaveLength(2);

    await page.getByRole('button', { name: `Remove ${OWN_RANGE}` }).click();
    await dialog(page).getByRole('button').last().click();
    await expect(dialog(page)).toContainText('lock yourself out');
    expect(w.item.sent, 'one unacknowledged DELETE, refused by the server').toHaveLength(1);
    expect(w.acknowledgedDeletes()).toHaveLength(0);
    expect(w.entries).toHaveLength(2);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, OWN_RANGE)).toBeVisible();
    expect(w.entries).toHaveLength(2);

    await page.getByRole('button', { name: `Remove ${OWN_RANGE}` }).click();
    await dialog(page).getByRole('button').last().click();
    await expect(dialog(page)).toContainText('lock yourself out');
    await dialog(page).getByRole('button').last().click();
    await expect(rowOf(page, OWN_RANGE)).toHaveCount(0);
    expect(w.acknowledgedDeletes()).toHaveLength(1);
    expect(w.entries.map((e) => e.cidr)).toEqual([OTHER_RANGE]);
  });

  test('without permission the page shows the not-permitted state and no way to change the list', async ({ page }) => {
    await mockApi(page, { [KEY]: forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
    await expect(cidrField(page)).toHaveCount(0);
    await expect(addButton(page)).toHaveCount(0);
  });

  test('accessibility (axe, light theme, left-to-right): the list and the open lock-out question', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr');
    const w = ipWorld([entry(1, OWN_RANGE, 'Head office'), entry(2, OTHER_RANGE)]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await expect(rowOf(page, OWN_RANGE)).toBeVisible();
    await expectNoSeriousViolations(page);
    await page.getByRole('button', { name: `Remove ${OWN_RANGE}` }).click();
    await expect(dialog(page)).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('keyboard: fields and Add are reached by Tab, the lock-out question starts on Cancel, Escape closes it and focus returns to Add', async ({ page }) => {
    const w = ipWorld();
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await cidrField(page).focus();
    await page.keyboard.type(OTHER_RANGE);
    await page.keyboard.press('Tab');
    await expect(labelField(page)).toBeFocused();
    await page.keyboard.type('Branch router');
    await page.keyboard.press('Tab');
    await expect(addButton(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused(); // Enter on opening never confirms
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(addButton(page)).toBeFocused();
    expect(w.entries).toHaveLength(0);
    expect(w.acknowledgedPosts()).toHaveLength(0);
    // Tab from Cancel then Enter on the main button confirms by keyboard alone
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    // the dialog opens a frame after Enter and then puts focus on Cancel: a Tab sent before that starts outside it
    await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog(page).getByRole('button').last()).toBeFocused();
    await page.keyboard.press('Enter');
    // the server refused the unacknowledged send: the precise question opens and starts on Cancel again
    await expect(dialog(page)).toContainText('lock yourself out');
    await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
    expect(w.acknowledgedPosts()).toHaveLength(0);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(rowOf(page, OTHER_RANGE)).toBeVisible();
    expect(w.acknowledgedPosts()).toHaveLength(1);
  });
});
