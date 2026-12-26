// Plan and limits, State, Close account, Restore or move (business page), Home's Needs a decision and Platform -> Plans
// (M17-08 to M17-10), with the API mocked. Runs only at the milestone close (owner, 2026-12-21). Budget: at most 10 tests
// per screen (business page 7, Home 1, Plans 2); one accessibility check per screen, inside those tests.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockAccess } from './access-mock';
import { BUSINESS_A, BUSINESS_B, CLOSING_ROWS, mockBusinessActions } from './business-actions-mock';
import { mockBusinesses } from './business-mock';
import { mockHealth } from './health-mock';
import { mockOpsApi } from './mock-api';
import { mockMoney } from './money-mock';

/** One accessibility check per screen (light, left to right): no WCAG 2.2 AA violation. */
async function noAxeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
}

async function why(page: Page, reason: string, ticket = 'OPS-41') {
  await page.getByRole('button', { name: /Reason/ }).last().click();
  await page.getByRole('option', { name: reason }).click();
  await page.locator('input[name="ticket"]').last().fill(ticket);
}

test.describe('business page actions', () => {
  test('support reads the limits; no owner action is offered', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockBusinessActions(page);
    await page.goto(`/businesses/${BUSINESS_A}`);
    await expect(page.getByRole('heading', { name: 'Plan and limits' })).toBeVisible();
    await expect(page.getByRole('row', { name: /Staff seats/ })).toContainText('12');
    await expect(page.getByRole('button', { name: 'Change plan or overrides' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'State' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Close account' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Restore or move' })).toHaveCount(0);
  });

  test('owner: an override outside the bounds is refused before anything is sent', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    const { sent } = await mockBusinessActions(page);
    await page.goto(`/businesses/${BUSINESS_A}`);
    await page.getByRole('button', { name: 'Change plan or overrides' }).click();
    await page.locator('input[name="staff"]').fill('26');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('Keep it between the lowest and the highest.')).toBeVisible();
    await expect(page.locator('input[name="staff"]')).toBeFocused();
    expect(sent.some((r) => r.url().includes('/plan/preview'))).toBe(false);
  });

  test('owner changes the plan: preview, reason and ticket, then the change', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    const { sent } = await mockBusinessActions(page);
    await page.goto(`/businesses/${BUSINESS_A}`);
    await page.getByRole('button', { name: 'Change plan or overrides' }).click();
    await page.locator('input[name="staff"]').fill('20');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('What will happen')).toBeVisible();
    await why(page, 'Moving to a bigger plan');
    await page.getByRole('button', { name: 'Save plan' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Plan saved.' })).toBeVisible();
    const post = sent.find((r) => r.method() === 'POST' && r.url().endsWith(`/businesses/${BUSINESS_A}/plan`));
    expect(post?.postDataJSON()).toEqual({
      planCode: 'plan1',
      overrides: { staff: 20 },
      reason: 'plan_upgrade',
      ticket: 'OPS-41',
    });
  });

  test('owner: suspend previews its impact; a missing business phone is refused in plain words', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    // the page's other sections (support access, look inside, billing, system health) load too, so the refusal is the
    // only alert on the page
    await mockAccess(page);
    await mockMoney(page);
    await mockHealth(page);
    await mockBusinessActions(page, {
      refuse: {
        [`POST /businesses/${BUSINESS_A}/state/suspend`]: {
          status: 409,
          code: 'conflict',
          errorCode: 'clinic_phone_missing',
        },
      },
    });
    await page.goto(`/businesses/${BUSINESS_A}`);
    await expect(page.getByRole('button', { name: 'Reactivate' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Suspend' }).click();
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('Reminders due in the next 7 days')).toBeVisible();
    await expect(page.locator('dd', { hasText: /^14$/ })).toBeVisible();
    await why(page, 'Payment is missing');
    await page.getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByRole('alert')).toContainText('Add a business phone first');
    await expect(page.getByRole('alert')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Set the business phone' }).first()).toBeVisible();
  });

  test('owner: a suspended business offers reactivate and extend, and says nothing changes by itself', async ({
    page,
  }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockBusinessActions(page);
    await page.goto(`/businesses/${BUSINESS_B}`);
    await expect(page.getByRole('button', { name: 'Reactivate' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Extend the suspension' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Suspend' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start maintenance' })).toHaveCount(0);
    await expect(page.getByText('Nothing changes by itself on that day', { exact: false })).toBeVisible();
  });

  test('owner: confirm passes on the admin’s SHA-256 after the authenticator code', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page, { rows: CLOSING_ROWS });
    const { sent } = await mockBusinessActions(page, { closeStep: 3, stepUpFirst: true });
    await page.goto(`/businesses/${BUSINESS_A}`);
    const sha = 'AB'.repeat(32);
    await page.locator('input[name="sha256"]').fill('abc');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('Paste the 64-character SHA-256', { exact: false })).toBeVisible();
    await page.locator('input[name="sha256"]').fill(sha);
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('This is the next step.', { exact: false })).toBeVisible();
    await why(page, 'The business asked to close');
    await page.getByRole('button', { name: 'Business confirms receipt' }).click();
    await page.getByRole('dialog').getByLabel('Authenticator code').fill('135790');
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Receipt confirmed.' })).toBeVisible();
    const runs = sent.filter((r) => r.method() === 'POST' && r.url().endsWith('/close/confirm'));
    expect(runs).toHaveLength(2); // refused for the code once, repeated once after it
    expect(runs[1]?.postDataJSON()).toMatchObject({ sha256: sha.toLowerCase(), ticket: 'OPS-41' });
  });

  test('owner: Restore or move shows the command lines with the id, never the name; the page passes axe', async ({
    page,
  }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockBusinesses(page);
    await mockBusinessActions(page);
    await page.goto(`/businesses/${BUSINESS_A}`);
    await expect(page.getByRole('button', { name: 'Start closing this account' })).toBeVisible();
    await page.getByText('Steps that run on the operations host').click();
    const lines = page.locator('section[aria-labelledby="move-panel"] ol pre');
    await expect(lines.first()).toContainText(`--tenant ${BUSINESS_A}`);
    await expect(page.getByRole('button', { name: /^Copy: Restore this business/ })).toBeVisible();
    await expect(page.locator('section[aria-labelledby="move-panel"]')).not.toContainText('Harbour Smile Studio');
    await noAxeViolations(page);
  });
});

test.describe('home', () => {
  test('needs a decision links each business by id; empty list says so', async ({ page }) => {
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await mockBusinessActions(page, {
      decisionDue: [{ businessId: BUSINESS_B, name: 'Northgate Fitness', state: 'suspended' }],
    });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Northgate Fitness' })).toHaveAttribute(
      'href',
      `/businesses/${BUSINESS_B}`,
    );
    await expect(page).toHaveTitle('Home · Operator console');
    await noAxeViolations(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockOpsApi(page, { role: 'billing', next: 'totp', signedIn: true });
    await page.goto('/');
    await expect(page.getByText('Nothing needs a decision')).toBeVisible();
  });
});

test.describe('plans', () => {
  test('owner edits a plan: a value outside its bounds is refused, then saved with a reason', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const { sent } = await mockBusinessActions(page);
    await page.goto('/platform/plans');
    await expect(page.getByRole('button', { name: 'Edit Plan 1' })).toBeVisible();
    await noAxeViolations(page);
    await page.getByRole('button', { name: 'Edit Plan 1' }).click();
    await expect(page.getByLabel('Screen requests a minute: Lowest override')).toHaveCount(0);
    await page.getByLabel('Staff seats: Value').fill('30');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('Keep it between the lowest and the highest.')).toBeVisible();
    await page.getByLabel('Staff seats: Value').fill('20');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByText('7 businesses are on Plan 1', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: /Reason/ }).click();
    await page.getByRole('option', { name: 'Pricing change' }).click();
    await page.getByRole('button', { name: 'Save plan' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Plan 1 saved.' })).toBeVisible();
    const put = sent.find((r) => r.method() === 'PUT');
    expect(put?.url()).toContain('/plans/plan1');
    expect(put?.postDataJSON()).toMatchObject({ limits: { staff: 20 }, reason: 'pricing_change' });
  });

  test('support and billing get the no-permission state', async ({ page }) => {
    for (const role of ['support', 'billing'] as const) {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await mockOpsApi(page, { role, next: 'totp', signedIn: true });
      await page.goto('/platform/plans');
      await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    }
  });
});
