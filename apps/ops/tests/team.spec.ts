// M17-18: Our team in a real browser, with the ops API mocked. Runs at the milestone close with the browser gate. What
// it guards: the invite goes through the authenticator prompt (step-up) and is repeated once after a good code; the
// last-owner refusal is said in plain words; roles other than owner see the no-permission state.
import { expect, test } from '@playwright/test';
import { mockOpsApi } from './mock-api';

test.describe('our team', () => {
  test('owners see the team with roles, states and authenticators', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    await expect(page.getByRole('cell', { name: 'support@ops.example.test' })).toBeVisible();
    await expect(page.getByText('Invited', { exact: true })).toBeVisible();
    await expect(page.getByText('(you)')).toBeVisible();
  });

  test('invite: the authenticator prompt, then the invitation is sent and listed', async ({ page }) => {
    const sent = await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await page.goto('/team');
    await page.getByRole('button', { name: 'Invite an operator' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Invite an operator' });
    await dialog.getByLabel('Work e-mail').fill('new.person@ops.example.test');
    await dialog.getByRole('button', { name: 'Send invitation' }).click();
    // step-up: the console's one prompt opens, a good code repeats the invite once
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByRole('cell', { name: 'new.person@ops.example.test' })).toBeVisible();
    const invites = sent.filter((r) => r.method() === 'POST' && r.url().endsWith('/ops/v1/operators'));
    expect(invites).toHaveLength(2);
    expect(page.url()).not.toContain('new.person');
  });

  test('the last active owner: disabling yourself is refused in plain words', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true, lastOwner: true });
    await page.goto('/team');
    const row = page.getByRole('row').filter({ hasText: 'owner@ops.example.test' });
    await row.getByRole('button', { name: 'Disable' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Disable' }).click();
    await page.getByLabel('Authenticator code').fill('135790');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog.getByRole('alert')).toContainText('This is the last active owner');
  });

  test('support sees the no-permission state', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    await page.goto('/team');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });
});
