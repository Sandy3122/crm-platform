// M5-09, the Meta Pages half of the Lead forms settings: accessibility (axe in light, dark and right-to-left, sheets and
// dialogs open), keyboard use, focus return, phone width and privacy, and a screenshot of every state (SHOTS_DIR; never
// compared, never committed). Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { metaId, metaPage, mockLeadForms, PAGE, TOKEN, visit, world } from './support/lead-forms';
import { refuse, slow } from './support/synthetic';
import { openWa } from './support/whatsapp';

const TALL = { width: 1280, height: 1800 };
const section = (page: Page) => page.locator('[data-section="meta"]');
const rowOf = (page: Page, n: number) => section(page).locator(`li[data-page-id="${metaId(n)}"]`);

const everyHealth = () =>
  world({
    pages: [
      metaPage(1),
      metaPage(2, { health: 'token_rejected' }),
      metaPage(3, { health: 'no_lead_access' }),
      metaPage(4, { status: 'paused' }),
      metaPage(5, { last_success_at: null, default_location_id: null }),
    ],
  });

const STATES: [string, () => ReturnType<typeof world>, string][] = [
  ['list', everyHealth, 'list'],
  ['empty', () => world({ pages: [] }), 'empty'],
  ['error', () => world({ readRefuse: { pages: refuse(500, 'internal', 'x') } }), 'error'],
  ['not-permitted', () => world({ readRefuse: { pages: refuse(403, 'forbidden', 'x') } }), 'error'],
];

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    const opts = { scheme, rtl: dir === 'rtl', viewport: TALL };
    test.describe(`axe ${scheme} ${dir}`, () => {
      for (const [name, make, state] of STATES) {
        test(`the ${name} state: axe and a shot`, async ({ browser }) => {
          test.setTimeout(90_000);
          const page = await visit(browser, make(), opts);
          await expect(page.locator('html')).toHaveAttribute('dir', dir);
          await expect(section(page)).toHaveAttribute('data-meta-state', state);
          if (name === 'list') await expect(rowOf(page, 5)).toBeVisible();
          else await expect(section(page).locator(`[data-state="${name}"]`).first()).toBeVisible({ timeout: 20_000 });
          await expectNoSeriousViolations(page);
          await shot(page, `lead-forms-meta-${name}-${scheme}-${dir}`);
          await page.context().close();
        });
      }

      test('loading: a skeleton, axe and a shot', async ({ browser }) => {
        test.setTimeout(90_000);
        const page = await openWa(browser, opts);
        await mockLeadForms(page, world(), {
          '/v1/integrations/lead-ads/pages': slow(4000, (route) => route.fulfill({ json: { data: [] } })),
        });
        await page.goto(PAGE);
        await expect(section(page).locator('[data-state="loading"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-loading-${scheme}-${dir}`);
        await page.context().close();
      });

      test('the connect sheet, the reconnect sheet, the Location sheet and the dialogs', async ({ browser }) => {
        test.setTimeout(120_000);
        const page = await visit(browser, everyHealth(), opts);
        await section(page).getByRole('button', { name: /^Connect a Facebook Page/ }).first().click();
        const connect = page.getByRole('dialog');
        await expect(connect.getByLabel('Page ID')).toBeVisible();
        await connect.getByRole('button', { name: 'Connect Facebook Page' }).click();
        await expect(connect.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-connect-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await rowOf(page, 2).locator('[data-action="reconnect"]').click();
        await expect(page.getByRole('dialog').locator('input[type="password"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-reconnect-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await rowOf(page, 1).locator('[data-action="location"]').click();
        await expect(page.getByRole('dialog').getByRole('button', { name: 'Save Location' })).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-location-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await rowOf(page, 1).locator('[data-action="remove"]').click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-remove-${scheme}-${dir}`);
        await page.context().close();
      });

      test('a request in progress, a failed one, a still-open one and a remove Meta did not confirm', async ({ browser }) => {
        test.setTimeout(120_000);
        const w = everyHealth();
        w.ending = { pause: { status: 'pending' }, reconnect: { status: 'failed', code: 'token_refused' }, remove: { status: 'failed', code: 'brand_new_code' as never } };
        const page = await visit(browser, w, opts);
        await rowOf(page, 1).locator('[data-action="pause"]').click();
        await expect(rowOf(page, 1).locator('[data-pending="pause"]')).toBeVisible();
        await rowOf(page, 2).locator('[data-action="reconnect"]').click();
        await page.getByRole('dialog').getByLabel('Page access token').fill(TOKEN);
        await page.getByRole('dialog').getByRole('button', { name: 'Reconnect Facebook Page' }).click();
        await expect(section(page).locator('[data-callout="notice-danger"]')).toBeVisible();
        await rowOf(page, 3).locator('[data-action="remove"]').click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Remove Facebook Page' }).click();
        await expect(section(page).locator('[data-callout="notice-danger"]')).toHaveCount(2);
        await expectNoSeriousViolations(page);
        await shot(page, `lead-forms-meta-requests-${scheme}-${dir}`);
        await page.context().close();
      });
    });
  }
}

test.describe('keyboard', () => {
  test('Connect opens by keyboard, the first field has focus, Escape closes and focus returns to the button', async ({ browser }) => {
    const page = await visit(browser, world({ pages: [] }));
    const open = section(page).locator('[data-state="empty"]').getByRole('button', { name: 'Connect a Facebook Page' });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Connect a Facebook Page' });
    await expect(dialog.getByLabel('Page ID')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test('a Page is connected by keyboard alone, and the token field keeps no value afterwards', async ({ browser }) => {
    const w = world({ pages: [] });
    const page = await visit(browser, w);
    await section(page).getByRole('button', { name: 'Connect a Facebook Page' }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('4455');
    await page.keyboard.press('Tab');
    await page.keyboard.type('Keyboard Page');
    await page.keyboard.press('Tab');
    await page.keyboard.type(TOKEN);
    await page.keyboard.press('Enter'); // a field's Enter sends the form
    await expect.poll(() => w.sent.length).toBe(1);
    expect(w.sent[0]?.body).toEqual({ page_id: '4455', page_name: 'Keyboard Page', access_token: TOKEN });
    await expect(section(page).locator('li[data-page-id]')).toHaveCount(1);
    // the empty state's button is gone: focus did not fall to the page, it is on the new Page's name
    await expect(section(page).locator('li[data-page-id] [data-page-name]')).toBeFocused();
    expect(await storageText(page)).not.toContain(TOKEN);
  });

  test('the remove dialog starts on Cancel, Escape closes it and focus returns to Remove', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const remove = rowOf(page, 1).locator('[data-action="remove"]');
    await remove.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(remove).toBeFocused();
    expect(w.sent).toHaveLength(0);
  });

  // The focus fallback of the dialog looks once, a moment after it closes. On a slow machine the library has not yet
  // given focus back to Remove at that moment: the fallback must then put it on Remove (still there), never on the heading.
  test('cancelling Remove returns focus to Remove on a slow machine too (CPU throttled)', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const remove = rowOf(page, 1).locator('[data-action="remove"]');
    await remove.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 20 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    // give the fallback its look, then ask where focus is: it must still be on Remove
    await page.waitForTimeout(600);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await expect(remove).toBeFocused();
    expect(w.sent).toHaveLength(0);
  });

  test('the sheet of a Page is reached and left by keyboard: Reconnect, token, Escape, focus back', async ({ browser }) => {
    const page = await visit(browser, world());
    const button = rowOf(page, 1).locator('[data-action="reconnect"]');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog').getByLabel('Page access token')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(button).toBeFocused();
  });

  test('every control of a Page is a button with a name that says which Page', async ({ browser }) => {
    const page = await visit(browser, world());
    for (const action of ['location', 'reconnect', 'pause', 'remove']) {
      const b = rowOf(page, 1).locator(`[data-action="${action}"]`);
      await expect(b).toHaveAccessibleName(/Test Page 1/);
    }
  });
});

test.describe('phone width', () => {
  for (const rtl of [false, true]) {
    test(`375 px ${rtl ? 'rtl' : 'ltr'}: no sideways scroll on the list, with a sheet and with a dialog open`, async ({ browser }) => {
      const page = await visit(browser, everyHealth(), { viewport: { width: 375, height: 800 }, rtl });
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      await expect(rowOf(page, 2)).toBeVisible();
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-meta-phone-${rtl ? 'rtl' : 'ltr'}`);
      await rowOf(page, 2).locator('[data-action="reconnect"]').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-meta-phone-sheet-${rtl ? 'rtl' : 'ltr'}`);
      await page.keyboard.press('Escape');
      await rowOf(page, 2).locator('[data-action="remove"]').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      expect(await fits()).toBe(true);
      await shot(page, `lead-forms-meta-phone-dialog-${rtl ? 'rtl' : 'ltr'}`);
    });
  }
});

test.describe('network and privacy', () => {
  test('the section makes no request to a non-local host', async ({ browser }) => {
    const page = await openWa(browser);
    const outside: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) outside.push(r.url());
    });
    await mockLeadForms(page, everyHealth());
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(rowOf(page, 1)).toBeVisible();
    await rowOf(page, 1).locator('[data-action="location"]').click();
    await page.keyboard.press('Escape');
    await page.waitForLoadState('networkidle');
    expect(outside, outside.join(', ')).toHaveLength(0);
  });

  test('no Page name, Page id or token is in the address, the title, storage, IndexedDB or any request address', async ({ browser }) => {
    const page = await openWa(browser);
    const requested: string[] = [];
    const logged: string[] = [];
    page.on('console', (m) => logged.push(m.text()));
    page.on('pageerror', (e) => logged.push(String(e)));
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/v1/')) requested.push(r.url());
    });
    const w = world({ ending: { reconnect: { status: 'failed', code: 'token_refused' } } });
    await mockLeadForms(page, w);
    await page.goto(PAGE);
    await expect(rowOf(page, 1)).toBeVisible();
    await rowOf(page, 1).locator('[data-action="reconnect"]').click();
    await page.getByRole('dialog').getByLabel('Page access token').fill(TOKEN);
    await page.getByRole('dialog').getByRole('button', { name: 'Reconnect Facebook Page' }).click();
    await expect(section(page).locator('[data-callout="notice-danger"]')).toBeVisible();
    const bad = /TESTTOKEN|Test Page 1|100000000001/;
    expect(page.url()).not.toMatch(bad);
    expect(await page.title()).not.toMatch(bad);
    expect(await storageText(page)).not.toMatch(bad);
    expect(await page.evaluate(async () => JSON.stringify(await indexedDB.databases?.()))).not.toMatch(bad);
    // nothing the page logs (console, uncaught errors) holds the token, a Page name or a Page id
    expect(logged.join('\n')).not.toMatch(bad);
    expect(requested.length).toBeGreaterThan(2);
    for (const u of requested) {
      expect(u).not.toMatch(bad);
      for (const k of new URL(u).searchParams.keys()) expect(['limit', 'cursor', 'entity_type']).toContain(k);
    }
  });

  test('after the session ends (a 401) the Pages are gone from the page', async ({ browser }) => {
    const w = world({ refuse: { pause: refuse(401, 'unauthenticated', 'Authentication required') } });
    const page = await visit(browser, w);
    await rowOf(page, 1).locator('[data-action="pause"]').click();
    await expect(page.locator('li[data-page-id]')).toHaveCount(0);
    expect(await page.content()).not.toContain('Test Page 1');
  });
});
