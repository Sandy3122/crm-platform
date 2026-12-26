// The Platform pages (M17-20 Settings and Maintenance, M17-21 E-mail) in the browser, with the API mocked. Runs at a milestone
// close only. What must hold: a saved key is never shown back; a run needs a preview of the same inputs; the e-mail lookup
// takes one whole address, in the request body only; another role sees no permission; each screen passes one axe check.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockOpsApi } from './mock-api';
import { BUSINESS, GHOST, mockPlatformApi } from './platform-mock';

const KEY = 'abcdefghijklmnopqrstuvwxyzABCDEF'; // made up, letters only

/** Opens one maintenance tool (a disclosure) and answers its panel. */
async function tool(page: Page, name: string): Promise<Locator> {
  const details = page.locator('details').filter({ has: page.locator('summary', { hasText: name }) });
  await details.locator('summary').click();
  return details;
}

async function chooseReason(page: Page, scope: Locator) {
  await scope.getByRole('button', { name: /reason/i }).first().click();
  await page.getByRole('option', { name: 'Routine check' }).click();
}

test.describe('Platform settings', () => {
  test('a saved key is never shown back; the request carries it once', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/settings');
    await page.getByRole('button', { name: 'Add Meta app secret' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('New key').fill(KEY);
    await expect(dialog.getByLabel('New key')).toHaveAttribute('type', 'password');
    // no reason is chosen for the owner: the save asks for one first
    await dialog.getByRole('button', { name: 'Save key' }).click();
    await expect(dialog.getByText('Choose why you are doing this. It goes in the activity log.')).toBeVisible();
    // the focus goes to the first field with an error
    await expect(dialog.getByRole('button', { name: /reason/i }).first()).toBeFocused();
    await chooseReason(page, dialog);
    await dialog.getByRole('button', { name: 'Save key' }).click();
    await expect(page.getByText('Meta app secret saved.')).toBeVisible();
    expect(await page.content()).not.toContain(KEY);
    const puts = sent.filter((r) => r.method() === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]?.url()).not.toContain(KEY);
  });

  test('the sign-up limit refuses a value out of range before any request', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/settings');
    await page.getByLabel('Sign-ups per day').fill('100001');
    await page.getByRole('button', { name: 'Save limit' }).click();
    await expect(page.getByText('Enter a whole number from 0 to 100000.')).toBeVisible();
    await expect(page.getByLabel('Sign-ups per day')).toBeFocused();
    expect(sent.filter((r) => r.method() === 'PUT')).toHaveLength(0);
  });

  test('support sees no permission and no Platform request is sent', async ({ page }) => {
    await mockOpsApi(page, { role: 'support', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/settings');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    expect(sent).toHaveLength(0);
  });
});

test.describe('Platform maintenance', () => {
  test('Run is offered only after a preview of the same values, and asks to confirm', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/maintenance');
    const card = await tool(page, 'New change-feed id');
    await expect(card.getByRole('button', { name: 'Run' })).toBeDisabled();
    await card.getByLabel(/Business id/).fill(BUSINESS);
    await chooseReason(page, card);
    await card.getByRole('button', { name: 'Preview' }).click();
    await expect(card.getByText('1 feed would get a new id.')).toBeVisible();
    // the keyboard focus moves to the answer
    await expect(card.getByRole('status')).toBeFocused();
    await card.getByRole('button', { name: 'Run' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Run' }).click();
    await expect(card.getByText('Done.')).toBeVisible();
    const modes = sent
      .filter((r) => r.url().endsWith(`/businesses/${BUSINESS}/maintenance/renew-feed`))
      .map((r) => (r.postDataJSON() as { mode: string }).mode);
    expect(modes).toEqual(['preview', 'run']);
  });

  test('an unknown business is answered in words', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockPlatformApi(page);
    await page.goto('/platform/maintenance');
    const card = await tool(page, 'New change-feed id');
    await card.getByLabel(/Business id/).fill(GHOST);
    await chooseReason(page, card);
    await card.getByRole('button', { name: 'Preview' }).click();
    await expect(card.getByText('No business has this id.')).toBeVisible();
  });

  test('clearing an IP allow-list needs a ticket', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/maintenance');
    const card = await tool(page, 'Remove the IP allow-list of a business');
    await card.getByLabel(/Business id/).fill(BUSINESS);
    await chooseReason(page, card);
    await card.getByRole('button', { name: 'Preview' }).click();
    await expect(card.getByText('This action needs a ticket number.')).toBeVisible();
    expect(sent.filter((r) => r.url().includes('clear-ip-allowlist'))).toHaveLength(0);
  });
});

test.describe('Platform e-mail', () => {
  test('the lookup refuses a part of an address, and sends a whole one in the body only', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    const sent = await mockPlatformApi(page);
    await page.goto('/platform/email');
    const card = page.getByRole('region', { name: 'Deliveries to one address' });
    await card.getByLabel('E-mail address').fill('someone@');
    await chooseReason(page, card);
    await card.getByRole('button', { name: 'Find deliveries' }).click();
    await expect(card.getByText('Type one whole e-mail address.')).toBeVisible();
    expect(sent.filter((r) => r.url().includes('/lookup'))).toHaveLength(0);
    await card.getByLabel('E-mail address').fill('someone@example.test');
    await card.getByRole('button', { name: 'Find deliveries' }).click();
    await expect(card.getByText('The mail server did not accept the address.')).toBeVisible();
    const lookups = sent.filter((r) => r.url().includes('/lookup'));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.url()).not.toContain('someone');
    expect(lookups[0]?.postDataJSON()).toMatchObject({ address: 'someone@example.test', reason: 'routine_check' });
    expect(page.url()).not.toContain('someone');
  });

  test('a system e-mail shows its words with sample values; counts are numbers', async ({ page }) => {
    await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
    await mockPlatformApi(page);
    await page.goto('/platform/email');
    await page.getByRole('button', { name: 'Sign-in code', exact: true }).click();
    await expect(page.getByText('Your sign-in code is 123456.')).toBeVisible();
    await expect(page.getByRole('table', { name: 'Per kind' })).toContainText('120');
  });
});

test.describe('Platform pages: one accessibility check per screen', () => {
  for (const path of ['/platform', '/platform/settings', '/platform/maintenance', '/platform/email']) {
    test(`axe: ${path} has no serious or critical violations`, async ({ page }) => {
      await mockOpsApi(page, { role: 'owner', next: 'totp', signedIn: true });
      await mockPlatformApi(page);
      await page.goto(path);
      await page.locator('h1').waitFor();
      await page.waitForLoadState('networkidle');
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious.map((v) => v.id)).toEqual([]);
    });
  }
});
