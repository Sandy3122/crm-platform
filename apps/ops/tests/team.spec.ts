// M17-18: Our team in a real browser, with the ops API mocked. Runs at the milestone close with the browser gate. What
// it guards: the invite goes through the authenticator prompt (step-up) and is repeated once after a good code; the
// last-owner refusal is said in plain words; roles other than owner see the no-permission state.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockOpsApi } from './mock-api';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

async function chooseReason(dialog: ReturnType<Page['getByRole']>, page: Page, name: string) {
  await dialog.getByRole('button', { name: /Reason$/ }).click();
  await page.getByRole('option', { name }).click();
}

test.describe('our team', () => {
  test('owners see the team with roles, states and authenticators', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    await expect(page.getByRole('cell', { name: 'support@ops.example.test' })).toBeVisible();
    await expect(page.getByText('Invite expired', { exact: true })).toBeVisible();
    await expect(page.getByText('(you)')).toBeVisible();
    // no Disable on your own row: another owner does that
    const mine = page.getByRole('row').filter({ hasText: 'owner@ops.example.test' });
    await expect(mine.getByRole('button', { name: 'Disable' })).toHaveCount(0);
    await noAxeViolations(page);
  });

  test('an expired invite is sent again from its row', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    const row = page.getByRole('row').filter({ hasText: 'billing@ops.example.test' });
    await row.getByRole('button', { name: 'Resend invite' }).click();
    const dialog = page.getByRole('alertdialog');
    await chooseReason(dialog, page, 'Joining the team');
    await dialog.getByRole('button', { name: 'Resend invite' }).click();
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(row.getByText('Invited', { exact: true })).toBeVisible();
    const last = sent.filter((r) => r.method() === 'POST' && r.url().endsWith('/ops/v1/operators')).at(-1);
    expect(last?.postDataJSON()).toEqual({ email: 'billing@ops.example.test', role: 'billing', reason: 'new_hire' });
  });

  test('invite: the authenticator prompt, then the invitation is sent and listed', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    await page.getByRole('button', { name: 'Invite an operator' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Invite an operator' });
    await dialog.getByLabel('Work e-mail').fill('new.person@ops.example.test');
    await chooseReason(dialog, page, 'Joining the team');
    await dialog.getByRole('button', { name: 'Send invitation' }).click();
    // step-up: the console's one prompt opens, a good code repeats the invite once
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByRole('cell', { name: 'new.person@ops.example.test' })).toBeVisible();
    const invites = sent.filter((r) => r.method() === 'POST' && r.url().endsWith('/ops/v1/operators'));
    expect(invites).toHaveLength(2);
    expect(page.url()).not.toContain('new.person');
  });

  test('the last active owner: demoting yourself is refused in plain words', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, lastOwner: true });
    await page.goto('/team');
    const row = page.getByRole('row').filter({ hasText: 'owner@ops.example.test' });
    await row.getByRole('button', { name: 'Change role' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: /Role$/ }).click();
    await page.getByRole('option', { name: 'Support' }).click();
    await chooseReason(dialog, page, 'New responsibilities');
    await dialog.getByRole('button', { name: 'Change role' }).click();
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog.getByRole('alert')).toContainText('This is the last active owner');
  });

  test('after Disable, focus lands on that operator', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    const row = page.getByRole('row').filter({ hasText: 'support@ops.example.test' });
    await row.getByRole('button', { name: 'Disable' }).click();
    const dialog = page.getByRole('alertdialog');
    await chooseReason(dialog, page, 'Left the team');
    await dialog.getByRole('button', { name: 'Disable' }).click();
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByText('support@ops.example.test', { exact: true })).toBeFocused();
  });

  test('support sees the no-permission state', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    await page.goto('/team');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });
});
