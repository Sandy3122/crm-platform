// M4-10: the WhatsApp settings' accessibility, keyboard, phone-width, right-to-left, network and privacy proofs. Synthetic
// data only. The right-to-left runs find things by data-* hooks and roles, never by English words.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { id, refuse } from './support/synthetic';
import { conn, mockWhatsApp, openWa, PAGE, request, template, visit, world } from './support/whatsapp';

const busy = () =>
  world({
    conns: [conn(1, { checklist_confirmed: 4 })],
    templates: [
      template(1, { name: 'test_waiting', awaiting_platform_category: true, sendable: false, blocked_reason: 'awaiting_platform_category', status: 'PENDING', open_sends: 2, affected_bookings: 2 }),
      template(2, { name: 'test_moved', provider_category: 'MARKETING', effective_category: 'marketing', sendable: false, blocked_reason: 'recategorized_to_marketing', open_sends: 5, affected_bookings: 3 }),
    ],
    links: { [id('location', 1)]: conn(1).id },
  });

const STATES: [string, (w: ReturnType<typeof world>) => void][] = [
  ['empty', (w) => { w.conns = []; }],
  ['error', (w) => { w.readRefuse.connections = refuse(500, 'internal', 'x'); }],
  ['not-permitted', (w) => { w.readRefuse.connections = refuse(403, 'forbidden', 'x'); }],
  ['connecting', (w) => { w.requests = [request(1, 'pause', { connection_id: conn(1).id })]; w.pollsUntilDone = 999; }],
  ['failed', (w) => { w.requests = [request(1, 'pause', { connection_id: conn(1).id })]; w.pollsUntilDone = 0; w.outcome = { status: 'failed', error_code: 'keys_refused' }; }],
];

test.describe('axe: no serious or critical violation', () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const dir of ['ltr', 'rtl'] as const) {
      test(`axe ${scheme} ${dir}: the page, the connect sheet, the remove dialog`, async ({ browser }) => {
        const page = await visit(browser, busy(), { scheme, rtl: dir === 'rtl' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await expect(page.locator('[data-section="templates"] li').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `whatsapp-page-${scheme}-${dir}`);
        await page.locator('li[data-connection-state] button').last().click(); // Remove
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `whatsapp-remove-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.getByRole('main').getByRole('button').first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `whatsapp-connect-${scheme}-${dir}`);
      });

      for (const [state, set] of STATES) {
        test(`axe ${scheme} ${dir}: the ${state} state`, async ({ browser }) => {
          test.setTimeout(90_000);
          const w = world();
          set(w);
          const page = await visit(browser, w, { scheme, rtl: dir === 'rtl' });
          await expect(page.locator(`[data-state="${state}"]`).first()).toBeVisible({ timeout: 20_000 });
          await expectNoSeriousViolations(page);
          await shot(page, `whatsapp-${state}-${scheme}-${dir}`);
          await page.context().close();
        });
      }
    }
  }
});

test.describe('keyboard', () => {
  test('Connect opens by keyboard, Escape closes and focus returns; a checklist item toggles with Space', async ({ browser }) => {
    const w = world({ conns: [conn(1, { checklist_confirmed: 3 })] });
    const page = await visit(browser, w);
    const open = page.getByRole('main').getByRole('button', { name: 'Connect a number' });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Connect a WhatsApp number' });
    await expect(dialog.getByLabel('Gallabox account ID')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    const box = page.getByRole('list', { name: 'Setup checklist' }).getByRole('checkbox', { checked: false }).first();
    await box.focus();
    await expect(box).toBeFocused();
    await page.keyboard.press('Space');
    await expect.poll(() => w.sent.length).toBe(1);
    expect(w.sent[0]?.body).toEqual({ confirmed: true });
  });

  test('a Location’s number is chosen by keyboard', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const button = page.locator('[data-section="locations"]').getByRole('button').first();
    await button.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => w.sent.length).toBe(1);
    expect(w.sent[0]?.method).toBe('PUT');
  });
});

test.describe('phone width and right-to-left layout', () => {
  for (const rtl of [false, true]) {
    test(`375 px ${rtl ? 'rtl' : 'ltr'}: no sideways scroll, with the sheet open too`, async ({ browser }) => {
      const page = await visit(browser, busy(), { viewport: { width: 375, height: 800 }, rtl });
      await expect(page.locator('[data-section="templates"] li').first()).toBeVisible();
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(await fits()).toBe(true);
      await shot(page, `whatsapp-phone-${rtl ? 'rtl' : 'ltr'}`);
      await page.getByRole('main').getByRole('button').first().click();
      await expect(page.getByRole('dialog')).toBeVisible();
      expect(await fits()).toBe(true);
    });
  }
});

test.describe('network and privacy', () => {
  test('the page, the sheet and the dialogs make no request to a non-local host', async ({ browser }) => {
    const page = await openWa(browser);
    const outside: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) outside.push(r.url());
    });
    await mockWhatsApp(page, busy());
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('li[data-connection-state]')).toBeVisible();
    await page.getByRole('main').getByRole('button', { name: 'Connect a number' }).click();
    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');
    expect(outside, outside.join(', ')).toHaveLength(0);
  });

  test('no number, name or key is in the address, the title, storage, IndexedDB or any request address', async ({ browser }) => {
    const page = await openWa(browser);
    const requested: string[] = [];
    page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/v1/')) requested.push(r.url()); });
    await mockWhatsApp(page, busy());
    await page.goto(PAGE);
    await expect(page.locator('li[data-connection-state]')).toBeVisible();
    await expect(page.locator('[data-section="templates"] li').first()).toBeVisible();
    const bad = /971|Marina|test_waiting|acct_test|chan_test|MARKER/;
    expect(page.url()).not.toMatch(bad);
    expect(await page.title()).not.toMatch(bad);
    expect(await storageText(page)).not.toMatch(bad);
    expect(await page.evaluate(async () => JSON.stringify(await indexedDB.databases?.()))).not.toMatch(bad);
    expect(requested.length).toBeGreaterThan(4);
    for (const u of requested) {
      expect(u).not.toMatch(bad);
      for (const k of new URL(u).searchParams.keys()) expect(['limit', 'cursor']).toContain(k);
    }
  });

  test('after the session ends (a 401) the number is gone from the page and the browser', async ({ browser }) => {
    const w = world({ refuse: { pause: refuse(401, 'unauthenticated', 'Authentication required') } });
    const page = await visit(browser, w);
    await page.locator('li[data-connection-state]').getByRole('button', { name: 'Pause' }).click();
    await expect(page.locator('[data-phone]')).toHaveCount(0);
    expect(await page.content()).not.toContain('000 0001');
    expect(await storageText(page)).not.toMatch(/971|MARKER/);
  });
});
