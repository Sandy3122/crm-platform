// M12-15: Settings > Developers > Webhooks. The list and its states, adding one (the secret is shown once and is gone
// after Done), the detail with health and deliveries, and the dangerous actions in words. Synthetic data only.
import { expect, expectWrite, test } from './fixtures';
import { chooseOption, storageText } from './support/forms';
import { refuse } from './support/synthetic';
import { busy, delivery, endpointId, PAGE, SECRET, visit, world } from './support/webhooks';

const detail = (n: number) => `${PAGE}?endpoint=${endpointId(n)}`;

test.describe('the list', () => {
  test('shows each webhook with its state in words, and the plan count', async ({ browser }) => {
    const page = await visit(browser, busy());
    await expect(page.getByRole('link', { name: 'Booking sync' })).toBeVisible();
    const rows = page.getByRole('row');
    await expect(rows.filter({ hasText: 'Booking sync' })).toContainText('Failing');
    await expect(rows.filter({ hasText: 'Receiver 2' })).toContainText('Paused');
    await expect(rows.filter({ hasText: 'Receiver 3' })).toContainText('Turned off');
    await expect(rows.filter({ hasText: 'Receiver 4' })).toContainText('Client disabled');
    await expect(page.getByText('You use 4 of 10 webhooks on your plan.')).toBeVisible();
    expect(await page.title()).not.toMatch(/hooks1|Booking sync/);
  });

  test('empty, refused and failed reads each say so, and a full plan disables Add', async ({ browser }) => {
    let page = await visit(browser, world({ endpoints: [] }));
    await expect(page.locator('[data-state="empty"]')).toBeVisible();
    page = await visit(browser, world({ readRefuse: { list: refuse(403, 'forbidden', 'x') } }));
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    page = await visit(browser, world({ readRefuse: { list: refuse(500, 'internal', 'x') } }));
    await expect(page.locator('[data-state="error"]')).toBeVisible();
    page = await visit(browser, world({ cap: { current: 3, max: 3 } }));
    await expect(page.locator('[data-state="cap-reached"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add webhook' })).toBeDisabled();
  });
});

test.describe('adding one', () => {
  test('a shared-secret webhook shows its secret once; after Done it is nowhere', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await page.getByRole('button', { name: 'Add webhook' }).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Name').fill('Billing sync');
    await sheet.getByLabel('Address').fill('https://hooks.example.test/billing');
    await chooseOption(page, sheet, 'Service client', 'Partner booking app');
    await sheet.locator('label').filter({ hasText: 'Shared secret' }).first().click();
    await sheet.locator('label').filter({ hasText: 'Bookings' }).first().click();
    await sheet.getByRole('button', { name: 'Add webhook' }).click();
    await expect(sheet.getByText(SECRET)).toBeVisible();
    const sent = w.sent.find((s) => s.method === 'POST');
    expectWrite(sent, {
      method: 'POST',
      path: '/v1/webhook-endpoints',
      body: {
        name: 'Billing sync',
        url: 'https://hooks.example.test/billing',
        service_client_id: w.clients[0]?.id,
        signature_scheme: 'v1',
        subscriptions: [{ resource_type: 'booking', change_types: ['created', 'updated', 'merged', 'erased', 'removed_from_scope'] }],
      },
    });
    expect(await storageText(page)).not.toContain(SECRET);
    expect(page.url()).not.toContain('Billing');
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Billing sync' })).toBeVisible();
    await expect(page.getByText(SECRET)).toHaveCount(0);
    expect(await storageText(page)).not.toContain(SECRET);
    expect(await page.title()).not.toMatch(/Billing|hooks\.example/);
  });

  test('a missing second factor is explained with a way to verify, and what was typed is kept', async ({ browser }) => {
    const w = world({ refuse: { create: refuse(403, 'second_factor_required', 'x') } });
    const page = await visit(browser, w);
    await page.getByRole('button', { name: 'Add webhook' }).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Name').fill('Billing sync');
    await sheet.getByLabel('Address').fill('https://hooks.example.test/billing');
    await chooseOption(page, sheet, 'Service client', 'Partner booking app');
    await sheet.locator('label').filter({ hasText: 'Bookings' }).first().click();
    await sheet.getByRole('button', { name: 'Add webhook' }).click();
    await expect(sheet.getByText(/second factor verified in the last 10 minutes/).first()).toBeVisible();
    await expect(sheet.getByRole('link', { name: /second factor/i })).toHaveAttribute('target', '_blank');
    await expect(sheet.getByLabel('Name')).toHaveValue('Billing sync');
  });
});

test.describe('the detail', () => {
  test('a failing webhook shows what waits, the 95th percentile as the contract words it, and a dead delivery can be replayed', async ({ browser }) => {
    const w = busy();
    const page = await visit(browser, w, { path: detail(1) });
    await expect(page.locator('[data-state="failing"]')).toBeVisible();
    await expect(page.getByText('14 messages, the oldest from', { exact: false })).toBeVisible();
    await expect(page.getByText('95 of 100 answers took 5.4 s or less')).toBeVisible();
    await expect(page.getByText('Slow', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /Send again: / }).first().click();
    const sent = w.sent.find((s) => s.path.endsWith('/replay'));
    expectWrite(sent, { method: 'POST', path: `/v1/webhook-endpoints/${endpointId(1)}/deliveries/${w.deliveries[endpointId(1)]?.[0]?.id}/replay` });
    await expect(page.getByText('Queued to send again')).toBeVisible();
  });

  test('a paused webhook offers Enable again, and a new key and a delete each ask first', async ({ browser }) => {
    const w = busy();
    const page = await visit(browser, w, { path: detail(2) });
    await expect(page.locator('[data-state="paused"]')).toBeVisible();
    await page.getByRole('button', { name: 'Enable again' }).click();
    const enable = w.sent.find((s) => s.path.endsWith('/enable'));
    expect(`${enable?.method} ${enable?.path}`).toBe(`POST /v1/webhook-endpoints/${endpointId(2)}/enable`);
    expect(enable?.headers['if-match']).toBe('"e2-1"');

    await page.getByRole('button', { name: 'Make new key' }).click();
    const ask = page.getByRole('alertdialog');
    await expect(ask).toContainText('Make a new key?');
    await ask.getByRole('button', { name: 'Cancel' }).click();
    expect(w.sent.some((s) => s.path.endsWith('/rotate-key'))).toBe(false);

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Delete this webhook?');
  });

  test('a webhook whose client is disabled says it stays so, and has no Enable again', async ({ browser }) => {
    const page = await visit(browser, busy(), { path: detail(4) });
    await expect(page.locator('[data-state="client-disabled"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Enable again' })).toHaveCount(0);
  });

  test('a delivery older than the replay window has no Send again', async ({ browser }) => {
    const w = busy();
    w.deliveries[endpointId(1)] = [delivery(7, { state: 'dead', created_at: '2030-02-01T07:00:00.000Z' })];
    const page = await visit(browser, w, { path: detail(1) });
    await expect(page.getByRole('row').filter({ hasText: 'Not delivered' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Send again: / })).toHaveCount(0);
  });
});
