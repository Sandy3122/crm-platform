// M4-09: the inbox's accessibility, keyboard, phone-width, right-to-left and network proofs (the names and hooks are
// the contract in the header of inbox.spec.ts). Synthetic data only; the clock is pinned (support/inbox.ts).
// The right-to-left runs (Arabic catalogue) find things by the data-pane / data-state / data-action hooks and by
// position, never by English words, so they stay true whatever Arabic strings are added.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot } from './support/forms';
import { inboxScene, listPane, openInbox, threadPane } from './support/inbox';
import { conversation, heldConversation, json, refuse } from './support/synthetic';

const SCHEMES = ['light', 'dark'] as const;
const DIRS = ['ltr', 'rtl'] as const;
const rows = () => [conversation(1), conversation(2, { opted_out: true, window_open: false, window_expires_at: '2030-03-11T06:00:00.000Z' }), heldConversation(9)];

async function start(browser: Parameters<typeof openInbox>[0], opts: Parameters<typeof openInbox>[1] = {}) {
  const page = await openInbox(browser, opts);
  const s = inboxScene({ rows: rows(), detail: { [conversation(1).id]: { referral_headline: 'Test: free check-up this month' } } });
  await s.install(page);
  await page.goto('/inbox');
  await expect(listPane(page).locator('li button').first()).toBeVisible();
  return { page, s };
}
const rowAt = (page: Page, n: number) => listPane(page).locator('li button').nth(n);

// M15-TPL-SEND follow-up: the send step of a template with a photo header and a link button (tabs, the preview, the link field)
test('axe light ltr: the template send step with its Body, Media and Link buttons tabs', async ({ browser }) => {
  const page = await openInbox(browser, { scheme: 'light', rtl: false });
  const s = inboxScene({
    rows: rows(),
    templates: [
      {
        name: 'test_visit_card',
        language: 'en',
        category: 'transactional',
        meta_category: 'UTILITY',
        body: 'Hi {{variable_1}}, your card is attached.',
        variables: ['variable_1'],
        header: 'image',
        url_buttons: [{ index: 1, url: 'https://example.invalid/visit/{{1}}', text: 'Track visit' }],
      },
    ],
  });
  await s.install(page);
  await page.goto('/inbox');
  await rowAt(page, 0).click();
  await threadPane(page).locator('[data-action="send-template"]').click();
  await page.getByRole('dialog').getByRole('button', { name: /Test visit card/ }).click();
  const form = page.getByRole('dialog', { name: 'Send template message' });
  for (const tab of ['Body', 'Media', 'Link buttons']) {
    await form.getByRole('tab', { name: tab }).click();
    await expectNoSeriousViolations(page);
  }
});

test.describe('axe: no serious or critical violation', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the list, a thread, the template dialog, the held banner, the picker and the booking sheet`, async ({ browser }) => {
        const { page } = await start(browser, { scheme, rtl: dir === 'rtl' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-list-${scheme}-${dir}`);

        await rowAt(page, 0).click();
        await expect(threadPane(page).locator('[data-state^="window-"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-thread-${scheme}-${dir}`);

        await threadPane(page).locator('[data-action="send-template"]').click();
        await expect(page.getByRole('dialog').getByRole('list', { name: 'Templates' }).getByRole('button').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-template-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);

        await threadPane(page).locator('[data-action="book-visit"]').click();
        await expect(page.getByRole('dialog').getByRole('button').first()).toBeVisible();
        await expect(page.getByText(/Loading/)).toHaveCount(0);
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-booking-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);

        await rowAt(page, 2).click();
        await expect(threadPane(page).locator('[data-state="held"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-held-${scheme}-${dir}`);
        await threadPane(page).locator('[data-action="pick-patient"]').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `inbox-picker-${scheme}-${dir}`);
      });

      test(`axe ${scheme} ${dir}: loading, empty, error and not-permitted states`, async ({ browser }) => {
        const states: [string, (s: ReturnType<typeof inboxScene>) => Record<string, (r: import('@playwright/test').Route) => unknown>][] = [
          ['loading', (s) => ({ '/v1/conversations': async (r) => { await new Promise((x) => setTimeout(x, 3000)); return s.list(r); } })],
          ['empty', () => ({ '/v1/conversations': json({ data: [], next_cursor: null }) })],
          ['error', () => ({ '/v1/conversations': refuse(500, 'internal', 'x') })],
          ['not-permitted', () => ({ '/v1/conversations': refuse(403, 'forbidden', 'x') })],
        ];
        for (const [state, over] of states) {
          const page = await openInbox(browser, { scheme, rtl: dir === 'rtl' });
          const s = inboxScene();
          await s.install(page, over(s) as never);
          await page.goto('/inbox');
          await expect(page.locator(`[data-state="${state}"]`)).toBeVisible();
          await expectNoSeriousViolations(page);
          await shot(page, `inbox-${state}-${scheme}-${dir}`);
        }
      });
    }
  }
});

test.describe('keyboard', () => {
  /** The pane the focused element is in (null: outside both panes) */
  const paneOf = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-pane]')?.getAttribute('data-pane') ?? null);

  test('tab order goes list, then thread, then composer; Enter on a row opens the thread', async ({ browser }) => {
    const { page } = await start(browser);
    // reach the first row with Tab alone
    let reached = false;
    for (let i = 0; i < 40 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await rowAt(page, 0).evaluate((el) => el === document.activeElement);
    }
    expect(reached, 'the first row is reachable with Tab').toBe(true);
    await page.keyboard.press('Enter');
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeVisible();
    // Tab on: the list's remaining controls first, then the thread's, and the composer is reached
    const panes: (string | null)[] = [];
    let atComposer = false;
    for (let i = 0; i < 60 && !atComposer; i++) {
      await page.keyboard.press('Tab');
      panes.push(await paneOf(page));
      atComposer = await threadPane(page).getByRole('textbox', { name: 'Message' }).evaluate((el) => el === document.activeElement);
    }
    expect(atComposer, 'the composer is reached with Tab').toBe(true);
    const firstThread = panes.indexOf('thread');
    expect(firstThread, 'the thread is reached').toBeGreaterThanOrEqual(0);
    expect(panes.slice(firstThread).includes('list'), 'after the thread starts, the list is not visited again before the composer').toBe(false);
  });

  test('Escape closes each dialog and puts focus back on the button that opened it', async ({ browser }) => {
    const { page } = await start(browser);
    await rowAt(page, 0).click();
    for (const hook of ['send-template', 'book-visit']) {
      const trigger = threadPane(page).locator(`[data-action="${hook}"]`);
      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
    await rowAt(page, 2).click();
    const pick = threadPane(page).locator('[data-action="pick-patient"]');
    await pick.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pick).toBeFocused();
  });

  test('no keyboard trap: Tab leaves the thread for the rest of the page, and Shift+Tab comes back', async ({ browser }) => {
    const { page } = await start(browser);
    await rowAt(page, 0).click();
    const box = threadPane(page).getByRole('textbox', { name: 'Message' });
    await box.focus();
    const visited = new Set<string | null>();
    for (let i = 0; i < 80; i++) {
      await page.keyboard.press('Tab');
      visited.add(await paneOf(page));
    }
    expect(visited.has(null) || visited.has('list'), 'focus reaches something outside the thread').toBe(true);
    await box.focus();
    await page.keyboard.press('Shift+Tab');
    expect(await paneOf(page), 'Shift+Tab from the composer stays in the thread').toBe('thread');
  });

  test('a dialog keeps focus inside while open, and Tab never reaches the page behind it', async ({ browser }) => {
    const { page } = await start(browser);
    await rowAt(page, 0).click();
    await threadPane(page).locator('[data-action="send-template"]').click();
    const dlg = page.getByRole('dialog');
    await expect(dlg).toBeVisible();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), `Tab ${i + 1} stays in the dialog`).toBe(true);
    }
  });
});

test.describe('phone width', () => {
  test('one pane at a time with a back control, and the composer is reachable', async ({ browser }) => {
    const { page } = await start(browser, { viewport: { width: 375, height: 800 } });
    await expect(listPane(page)).toBeVisible();
    await expect(threadPane(page)).toBeHidden();
    await rowAt(page, 0).click();
    await expect(threadPane(page)).toBeVisible();
    await expect(listPane(page)).toBeHidden();
    const back = threadPane(page).getByRole('button', { name: 'Back to conversations' });
    await expect(back).toBeVisible();
    await expect(threadPane(page).getByRole('textbox', { name: 'Message' })).toBeInViewport();
    await expect(threadPane(page).getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll').toBe(true);
    await shot(page, 'inbox-phone-thread');
    await back.click();
    await expect(listPane(page)).toBeVisible();
    await expect(threadPane(page)).toBeHidden();
    // negative: the back control exists only on the narrow layout
    const wide = await start(browser);
    await rowAt(wide.page, 0).click();
    await expect(threadPane(wide.page).getByRole('button', { name: 'Back to conversations' })).toBeHidden();
  });

  test('right-to-left at phone width has no sideways scroll either', async ({ browser }) => {
    const { page } = await start(browser, { viewport: { width: 375, height: 800 }, rtl: true });
    await rowAt(page, 0).click();
    await expect(threadPane(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe('right-to-left', () => {
  test('right-to-left layout mirrors', async ({ browser }) => {
    const ltr = await start(browser);
    const rtl = await start(browser, { rtl: true });
    await expect(ltr.page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(rtl.page.locator('html')).toHaveAttribute('dir', 'rtl');
    for (const { page } of [ltr, rtl]) await rowAt(page, 0).click();
    const x = async (p: Page, pane: 'list' | 'thread') => (await p.locator(`[data-pane="${pane}"]`).boundingBox())?.x ?? Number.NaN;
    // the list stays on the inline-start side: left in English, right in Arabic
    expect(await x(ltr.page, 'list')).toBeLessThan(await x(ltr.page, 'thread'));
    expect(await x(rtl.page, 'list')).toBeGreaterThan(await x(rtl.page, 'thread'));
    // text sits at the inline-start edge of its pane (a row's text starts at the right in Arabic)
    expect(await rtl.page.evaluate(() => getComputedStyle(document.querySelector('[data-pane="list"] li button') as Element).direction)).toBe('rtl');
    // no sideways scroll on desktop either
    expect(await rtl.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe('network', () => {
  test('the inbox, a thread, the template dialog and the booking sheet make no request to a non-local host', async ({ browser }) => {
    const page = await openInbox(browser);
    const outside: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (!['localhost', '127.0.0.1'].includes(url.hostname) && url.protocol.startsWith('http')) outside.push(req.url());
    });
    const s = inboxScene({ rows: rows() });
    await s.install(page);
    await page.goto('/inbox', { waitUntil: 'networkidle' });
    await expect(listPane(page).locator('li button').first()).toBeVisible();
    await rowAt(page, 0).click();
    await expect(threadPane(page).locator('[data-state^="window-"]')).toBeVisible();
    await threadPane(page).locator('[data-action="send-template"]').click();
    await expect(page.getByRole('dialog').getByRole('list', { name: 'Templates' }).getByRole('button').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await threadPane(page).locator('[data-action="book-visit"]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(outside, `Third-party requests: ${outside.join(', ')}`).toHaveLength(0);
  });
});
