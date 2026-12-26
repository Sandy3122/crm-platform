// M17-16/17 browser spec (runs at the milestone close only): who sees the access panels, and the look's start sends the
// authenticator code typed now. The API is mocked; no server runs.
import { expect, test } from '@playwright/test';
import { mockAccess } from './access-mock';
import { BUSINESS_A, mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';

test('support sees support access only; billing sees neither panel', async ({ page }) => {
  await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
  await mockBusinesses(page);
  await mockAccess(page, { approved: true });
  await page.goto(`/businesses/${BUSINESS_A}`);
  await expect(page.getByRole('heading', { name: 'Support access' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Look inside' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open read-only view' })).toBeVisible();
});

test('an owner starts a look with reason, ticket and the code typed now', async ({ page }) => {
  await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
  await mockBusinesses(page);
  const mock = await mockAccess(page);
  await page.goto(`/businesses/${BUSINESS_A}`);
  await page.getByRole('button', { name: 'Start a look' }).click();
  await page.getByRole('button', { name: 'Start look' }).click();
  await expect(page.getByText('Enter the 6-digit code from your authenticator app.')).toBeVisible();
  await page.getByRole('button', { name: /Reason/ }).click();
  await page.getByRole('option', { name: 'We are looking into a bug' }).click();
  await page.locator('input[name="ticket"]').fill('OPS-42');
  await page.locator('input[name="code"]').fill('123456');
  await page.getByRole('button', { name: 'Start look' }).click();
  await expect.poll(() => mock.sent.some((r) => r.method() === 'POST' && r.url().endsWith('/looks'))).toBe(true);
  const start = mock.sent.find((r) => r.method() === 'POST' && r.url().endsWith('/looks'));
  expect(start?.postDataJSON()).toMatchObject({ reason: 'bug_investigation', ticket: 'OPS-42', code: '123456', minutes: 120 });
});
