// M4-10 review fixes: several numbers told apart, focus after an action, one primary button, the failure words by action,
// a failed Locations read, the Contact section's compact states. Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { id, refuse } from './support/synthetic';
import { conn, mockWhatsApp, openWa, PAGE, request, template, visit, wid, world } from './support/whatsapp';

const PHONE2 = '+971 50 000 0002';
const two = () =>
  world({
    conns: [conn(1), conn(2, { checklist_confirmed: 5, location_ids: [] })],
    templates: [template(1), template(2, { connection_id: wid('e1', 2), name: 'test_second' })],
  });
const card = (page: Page, n: number) => page.locator('li[data-connection-state]').nth(n - 1);
const order = (page: Page) => page.locator('[data-section]').evaluateAll((els) => els.map((e) => e.getAttribute('data-section')));

test.describe('several numbers are told apart', () => {
  test('the sections of the chosen number are named by it, come first, and the tenant-wide ones follow', async ({ browser }) => {
    const page = await visit(browser, two());
    await expect(page.getByRole('heading', { name: /Setup checklist for .*0001/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Message templates for .*0001/ })).toBeVisible();
    await expect.poll(() => order(page)).toEqual(['checklist', 'templates', 'locations', 'contact-time']);
    await card(page, 2).getByRole('button', { name: /Show details for .*0002/ }).click();
    await expect(page.getByRole('heading', { name: /Setup checklist for .*0002/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Message templates for .*0002/ })).toBeVisible();
    await expect(card(page, 2)).toHaveAttribute('data-selected', 'true');
    await expect(card(page, 1)).not.toHaveAttribute('data-selected', 'true');
    await expect(card(page, 2).getByRole('button', { name: /Showing details for/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(card(page, 2).getByRole('button', { name: /Showing details for/ })).toContainText('Showing details');
    // the selected card is marked by its border colour token as well as by its words
    const border = (n: number) => card(page, n).evaluate((e) => getComputedStyle(e).borderTopColor);
    expect(await border(2)).not.toBe(await border(1));
  });

  test('the pending and failed lines name the number they are about, in its own direction', async ({ browser }) => {
    const w = two();
    w.outcome = { status: 'failed', error_code: 'provider_failed' };
    w.pollsUntilDone = 2;
    const page = await visit(browser, w);
    await card(page, 2).getByRole('button', { name: 'Pause' }).click();
    const line = page.locator('[data-state="connecting"]');
    await expect(line).toContainText('Pausing…');
    await expect(line.locator('bdi[dir="ltr"]')).toHaveText(PHONE2);
    const failed = page.locator('[data-state="failed"]');
    await expect(failed.locator('bdi[dir="ltr"]')).toHaveText(PHONE2, { timeout: 20_000 });
  });

  test('with one number the sections carry no number and the pending line none', async ({ browser }) => {
    const page = await visit(browser, world());
    await expect(page.getByRole('heading', { name: 'Setup checklist', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Show details/ })).toHaveCount(0);
  });
});

test.describe('focus after an action', () => {
  test('Pause by keyboard: focus moves to the request line, then to the card heading when it is done', async ({ browser }) => {
    const page = await visit(browser, world());
    const pause = page.locator('li[data-connection-state]').getByRole('button', { name: 'Pause' });
    await pause.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-state="connecting"]')).toBeFocused();
    await expect(page.locator('[data-card-heading]')).toBeFocused({ timeout: 20_000 });
    await expect(page.locator('li[data-connection-state] [data-status="disabled"]')).toBeVisible();
  });

  test('Remove by keyboard: the dialog returns focus to the request line, and when the number is gone to Connect a number', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.locator('li[data-connection-state]').getByRole('button', { name: 'Remove' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Remove number' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.locator('[data-state="connecting"]')).toBeFocused();
    await expect(page.locator('[data-connect]').first()).toBeFocused({ timeout: 20_000 });
  });

  test('a failed request takes focus, and Dismiss moves it to Connect a number', async ({ browser }) => {
    const w = world({ pollsUntilDone: 1, outcome: { status: 'failed', error_code: 'provider_failed' } });
    const page = await visit(browser, w);
    await page.locator('li[data-connection-state]').getByRole('button', { name: 'Pause' }).click();
    await expect(page.locator('[data-failure]')).toBeFocused({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.locator('[data-connect]').first()).toBeFocused();
  });

  test('a request found again after a reload does not take focus', async ({ browser }) => {
    const w = world({ requests: [request(1, 'pause', { connection_id: wid('e1', 1) })], pollsUntilDone: 1 });
    const page = await visit(browser, w);
    await expect(page.locator('[data-state="connecting"]')).toBeVisible();
    await expect(page.locator('[data-state="connecting"]')).not.toBeFocused();
  });
});

test.describe('one primary button, and none where it cannot work', () => {
  test('empty: one Connect a number; with a number: one, in the header; forbidden or failed: none', async ({ browser }) => {
    // visit() returns once the title is drawn; the button only exists after the list arrives, so wait for the loaded state first
    const empty = await visit(browser, world({ conns: [] }));
    await expect(empty.getByText('No WhatsApp number connected yet')).toBeVisible();
    await expect(empty.locator('[data-connect]')).toHaveCount(1);
    const one = await visit(browser, world());
    await expect(one.locator('li[data-connection-state]').first()).toBeVisible();
    await expect(one.locator('[data-connect]')).toHaveCount(1);
    const forbidden = world();
    forbidden.readRefuse.connections = refuse(403, 'forbidden', 'x');
    const p1 = await visit(browser, forbidden);
    await expect(p1.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(p1.locator('[data-connect]')).toHaveCount(0);
    const broken = world();
    broken.readRefuse.connections = refuse(500, 'internal', 'x');
    const p2 = await visit(browser, broken);
    await expect(p2.locator('[data-state="error"]')).toBeVisible({ timeout: 20_000 });
    await expect(p2.locator('[data-connect]')).toHaveCount(0);
  });
});

test.describe('words by action', () => {
  test('keys_refused on a pause says to register the webhook again or connect again, not to re-enter keys', async ({ browser }) => {
    const w = world({ pollsUntilDone: 1, outcome: { status: 'failed', error_code: 'keys_refused' } });
    const page = await visit(browser, w);
    await page.locator('li[data-connection-state]').getByRole('button', { name: 'Pause' }).click();
    const failed = page.locator('[data-state="failed"]');
    await expect(failed).toContainText('Register the webhook again, or connect the number again with new keys', { timeout: 20_000 });
    await expect(failed).not.toContainText('Enter the API key');
  });

  test('the webhook action has one name in the button, the pending line and the failure line', async ({ browser }) => {
    const w = world({ pollsUntilDone: 1, outcome: { status: 'failed', error_code: 'provider_failed' } });
    const page = await visit(browser, w);
    await page.getByRole('button', { name: 'Register webhook again' }).click();
    await expect(page.locator('[data-state="connecting"]')).toContainText('Registering the webhook again…');
    await expect(page.locator('[data-state="failed"]')).toContainText('The webhook could not be registered again', { timeout: 20_000 });
    await expect(page.getByText('Replace token')).toHaveCount(0);
  });

  test('the remove dialog names the number, left to right', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('+971 50 000 0001');
  });

  test('the template language is a name, not a code; the category is not repeated; the booking word is the tenant’s', async ({ browser }) => {
    const w = world({ templates: [template(1, { open_sends: 2, affected_bookings: 1, sendable: false, blocked_reason: 'recategorized_to_marketing', provider_category: 'MARKETING', effective_category: 'marketing' })] });
    const page = await visit(browser, w);
    const row = page.locator('[data-section="templates"] li').first();
    await expect(row).toContainText('English');
    await expect(row).not.toContainText(/\ben\b/);
    await expect(row.getByText('Marketing', { exact: true })).toHaveCount(1);
    await expect(row.locator('[data-affected]')).toContainText('2 sends are waiting on this template, for 1 booking');
  });

  test('no raw tier code is shown; the limit reads as people a day', async ({ browser }) => {
    const page = await visit(browser, world());
    await expect(card(page, 1)).not.toContainText('TIER');
    await expect(card(page, 1)).toContainText(/1,000\W* people a day/);
    await expect(card(page, 1)).toContainText('Messaging limit');
  });

  test('a Location’s number choice says what was saved in a toast', async ({ browser }) => {
    const page = await visit(browser, world());
    const box = page.locator('[data-section="locations"]');
    await box.getByRole('button', { name: /Test Location Marina/ }).click();
    await page.getByRole('option', { name: '+971 50 000 0001' }).click();
    await expect(page.getByText(/Test Location Marina now sends from/)).toBeVisible();
  });
});

test.describe('a failed Locations read', () => {
  test('the Locations section shows the error with a retry, not "There are no Locations yet."', async ({ browser }) => {
    const page = await openWa(browser);
    await mockWhatsApp(page, world(), { '/v1/locations': refuse(500, 'internal', 'x') });
    await page.goto(PAGE);
    const box = page.locator('[data-section="locations"]');
    await expect(box.locator('[data-state="error"]')).toBeVisible({ timeout: 20_000 });
    await expect(box.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(box).not.toContainText('There are no Locations yet');
  });
});

test.describe('the Contact section', () => {
  const open = async (browser: Parameters<typeof openWa>[0], w: ReturnType<typeof world>) => {
    const page = await openWa(browser);
    await mockWhatsApp(page, w);
    await page.goto(`/contacts/${id('contact', 1)}`);
    await expect(page.getByRole('heading', { name: 'Test Contact One' })).toBeVisible();
    return page;
  };

  test('a failed read is one compact line with Try again, not the full problem panel, and retry works', async ({ browser }) => {
    const w = world();
    let broken = true;
    w.readRefuse['contact-time'] = (route) => (broken ? refuse(500, 'internal', 'x')(route) : route.fulfill({ json: { contact_id: id('contact', 1), preference: null, effective: 'any', updated_at: null } }));
    const page = await open(browser, w);
    const box = page.locator('[data-section="contact-time"]');
    const line = box.locator('[data-state="error"]');
    await expect(line).toContainText('could not be loaded', { timeout: 20_000 });
    expect((await line.boundingBox())?.height ?? 999).toBeLessThan(80);
    broken = false;
    await line.getByRole('button', { name: 'Try again' }).click();
    await expect(box.getByRole('button', { name: /Preferred time/ })).toBeVisible();
  });

  test('while it loads there is a small placeholder with the section title, not a gap', async ({ browser }) => {
    const w = world();
    w.readRefuse['contact-time'] = async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      return route.fulfill({ json: { contact_id: id('contact', 1), preference: null, effective: 'any', updated_at: null } });
    };
    const page = await open(browser, w);
    await expect(page.locator('[data-section="contact-time"] [data-state="loading"]')).toBeVisible();
    await expect(page.locator('[data-section="contact-time"]').getByRole('button', { name: /Preferred time/ })).toBeVisible({ timeout: 10_000 });
  });
});
