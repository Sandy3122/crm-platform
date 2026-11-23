// M5-09: the Lead forms settings' accessibility, keyboard, phone-width, right-to-left, network and privacy proofs, and a
// tall screenshot of every state (SHOTS_DIR; never compared, never committed). Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { busy, formId, mockLeadForms, PAGE, visit, world } from './support/lead-forms';
import { refuse, slow } from './support/synthetic';
import { openWa } from './support/whatsapp';

const TALL = { width: 1280, height: 2400 };

const STATES: [string, () => ReturnType<typeof world>][] = [
  ['list', busy],
  ['empty', () => world({ forms: [] })],
  ['error', () => world({ readRefuse: { forms: refuse(500, 'internal', 'x') } })],
  ['not-permitted', () => world({ readRefuse: { forms: refuse(403, 'forbidden', 'x') } })],
];

async function openMap(page: Page) {
  await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Field mapping' }).click();
  await expect(page.locator('[data-section="unmapped"] li[data-unmapped]').first()).toBeVisible();
}

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    const opts = { scheme, rtl: dir === 'rtl', viewport: TALL };
    test.describe(`axe ${scheme} ${dir}`, () => {
      for (const [name, make] of STATES) {
        test(`the ${name} state: axe and a shot`, async ({ browser }) => {
          test.setTimeout(90_000);
          const page = await visit(browser, make(), opts);
          await expect(page.locator('html')).toHaveAttribute('dir', dir);
          if (name === 'list') await expect(page.locator('li[data-form-id]').first()).toBeVisible();
          else await expect(page.locator(`[data-state="${name}"]`).first()).toBeVisible({ timeout: 20_000 });
          await expectNoSeriousViolations(page);
          await shot(page, `lead-forms-${name}-${scheme}-${dir}`);
          await page.context().close();
        });
      }

      test('loading: a skeleton, axe and a shot', async ({ browser }) => {
        test.setTimeout(90_000);
        const page = await openWa(browser, opts);
        await mockLeadForms(page, world(), { '/v1/integrations/hosted-forms': slow(4000, (route) => route.fulfill({ json: { data: [] } })) });
        await page.goto(PAGE);
        await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-loading-${scheme}-${dir}`);
        await page.context().close();
      });

      test('offline: the shared banner, axe and a shot', async ({ browser }) => {
        test.setTimeout(90_000);
        const page = await visit(browser, world(), opts);
        await page.context().setOffline(true);
        await expect(page.locator('[data-state="offline"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-offline-${scheme}-${dir}`);
        await page.context().close();
      });

      test('the mapping screen, the map sheet, the embed sheet and the remove dialog', async ({ browser }) => {
        test.setTimeout(90_000);
        const page = await visit(browser, busy(), opts);
        await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Key and embed code' }).click();
        await expect(page.locator('[data-snippet]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-embed-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Edit' }).click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-edit-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await openMap(page);
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-map-${scheme}-${dir}`);
        await page.locator('[data-mapped="treatment"]').getByRole('button').first().click();
        await expect(page.getByRole('dialog').getByLabel('Implants')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-map-sheet-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.locator('[data-mapped="phone"]').getByRole('button').last().click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-remove-${scheme}-${dir}`);
        await page.context().close();
      });
    });
  }
}

test.describe('keyboard', () => {
  test('Create opens by keyboard, Escape closes and focus returns to the button', async ({ browser }) => {
    const page = await visit(browser, world({ forms: [] }));
    const open = page.locator('[data-state="empty"]').getByRole('button', { name: 'Create a website form' });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Create a website form' });
    await expect(dialog.getByLabel('Websites allowed to send entries')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test('the embed code can be reached and scrolled by keyboard, and Copy works with Enter', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Key and embed code' }).focus();
    await page.keyboard.press('Enter');
    const code = page.locator('[data-snippet]');
    await code.focus();
    await expect(code).toBeFocused();
    await page.getByRole('button', { name: 'Copy code' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeVisible();
  });

  test('a question is mapped by keyboard alone: open, choose a kind, save', async ({ browser }) => {
    const w = busy();
    const page = await visit(browser, w);
    await openMap(page);
    await page.locator('[data-unmapped="budget"]').getByRole('button').focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    const kind = dialog.getByRole('button', { name: /Where the answer goes/ });
    await kind.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: 'Map this question' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => w.sent.length).toBe(1);
    expect((w.sent[0]?.body as { kind: string }).kind).toBe('ignore');
  });
});

test.describe('phone width', () => {
  for (const rtl of [false, true]) {
    test(`375 px ${rtl ? 'rtl' : 'ltr'}: no sideways scroll on the list, the mapping and with a sheet open`, async ({ browser }) => {
      const page = await visit(browser, busy(), { viewport: { width: 375, height: 800 }, rtl });
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      await expect(page.locator('li[data-form-id]').first()).toBeVisible();
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-phone-${rtl ? 'rtl' : 'ltr'}`);
      await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Key and embed code' }).click();
      await expect(page.locator('[data-snippet]')).toBeVisible();
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-phone-embed-${rtl ? 'rtl' : 'ltr'}`);
      await page.keyboard.press('Escape');
      await openMap(page);
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-phone-map-${rtl ? 'rtl' : 'ltr'}`);
      await page.locator('[data-unmapped="budget"]').getByRole('button').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      expect(await fits()).toBe(true);
    });
  }
});

test.describe('network and privacy', () => {
  test('the page, the sheets and the mapping make no request to a non-local host', async ({ browser }) => {
    const page = await openWa(browser);
    const outside: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) outside.push(r.url());
    });
    await mockLeadForms(page, busy());
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('li[data-form-id]').first()).toBeVisible();
    await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('button', { name: 'Key and embed code' }).click();
    await page.keyboard.press('Escape');
    await openMap(page);
    await page.waitForLoadState('networkidle');
    expect(outside, outside.join(', ')).toHaveLength(0);
  });

  test('no key, website or answer is in the address, the title, storage, IndexedDB or any request address', async ({ browser }) => {
    const page = await openWa(browser);
    const requested: string[] = [];
    page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/v1/')) requested.push(r.url()); });
    await mockLeadForms(page, busy());
    await page.goto(PAGE);
    await expect(page.locator('li[data-form-id]').first()).toBeVisible();
    await openMap(page);
    const bad = /TESTKEY|clinic1\.example|Test answer|Dental implants/;
    expect(page.url()).not.toMatch(bad);
    expect(await page.title()).not.toMatch(bad);
    expect(await storageText(page)).not.toMatch(bad);
    expect(await page.evaluate(async () => JSON.stringify(await indexedDB.databases?.()))).not.toMatch(bad);
    expect(requested.length).toBeGreaterThan(3);
    for (const u of requested) {
      expect(u).not.toMatch(bad);
      for (const k of new URL(u).searchParams.keys()) expect(['limit', 'cursor', 'entity_type']).toContain(k);
    }
  });

  test('after the session ends (a 401) the forms are gone from the page', async ({ browser }) => {
    const w = world({ refuse: { update: refuse(401, 'unauthenticated', 'Authentication required') } });
    const page = await visit(browser, w);
    await page.locator('li[data-form-id]').getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('li[data-form-id]')).toHaveCount(0);
    expect(await page.content()).not.toContain('clinic1.example');
    expect(await storageText(page)).not.toMatch(/TESTKEY|clinic1/);
  });
});
