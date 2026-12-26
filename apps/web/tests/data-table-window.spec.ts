// M16-19: the table draws only the rows that can be seen (components/patterns/data-table.tsx, use-fixed-rows.ts). These
// specs run against a list of 5,000 made-up rows (five pages of 1,000, loaded with "Load more") and check what a person
// meets: every scroll place has its rows (no blank gap), the keyboard reaches a row that is outside the window and the
// focus stays on a row, a new page does not move what is on the screen, a resized box and a phone are drawn in full,
// and the right-to-left page behaves the same. They were written to run against the old library first and the own hook
// after: each prints a line `SNAP <name> {...}` so the two runs can be compared. Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { contact, mockApi, paged } from './support/synthetic';

const ROW = 36; // compact rows
const PAGES = 5;
const PER_PAGE = 1000;
const BOX = '[data-density="compact"]';

const pages = Array.from({ length: PAGES }, (_, p) => Array.from({ length: PER_PAGE }, (_, i) => contact(p * PER_PAGE + i + 1)));

interface Snap {
  top: number;
  height: number;
  first: number;
  last: number;
  drawn: number;
  contiguous: boolean;
  covered: boolean;
  active: number | null;
  rowFocused: boolean;
  scrollHeight: number;
}

async function snap(page: Page): Promise<Snap> {
  return page.evaluate(
    ({ box, rowH }) => {
      const el = document.querySelector<HTMLElement>(box);
      if (!el) throw new Error('no scroll box');
      const rows = [...el.querySelectorAll<HTMLElement>('tr[data-row-index]')].map((r) => Number(r.dataset.rowIndex));
      const a = document.activeElement;
      const activeRow = a?.closest<HTMLElement>('tr[data-row-index]');
      const count = Number(document.querySelector('table')?.getAttribute('aria-rowcount') ?? '1') - 1;
      const first = rows[0] ?? -1;
      const last = rows.at(-1) ?? -1;
      return {
        top: el.scrollTop,
        height: el.clientHeight,
        first,
        last,
        drawn: rows.length,
        contiguous: rows.every((v, i) => i === 0 || v === (rows[i - 1] ?? 0) + 1),
        // every row that can be seen is drawn: from the one under the top to the one at the bottom of the box
        covered: first <= Math.floor(el.scrollTop / rowH) && last >= Math.min(count - 1, Math.ceil((el.scrollTop + el.clientHeight) / rowH) - 1),
        active: activeRow ? Number(activeRow.dataset.rowIndex) : null,
        rowFocused: a?.matches('tr[data-row-index]') ?? false,
        scrollHeight: el.scrollHeight,
      };
    },
    { box: BOX, rowH: ROW },
  );
}

/** The "N loaded" count, in any digits (Arabic pages write Arabic-Indic ones). */
async function loadedCount(page: Page): Promise<number> {
  const text = (await page.getByText(/ loaded$/).first().textContent()) ?? '';
  const latin = text.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660));
  return Number(latin.replace(/\D/g, ''));
}
const log = (name: string, s: Partial<Snap>) => console.log(`SNAP ${name} ${JSON.stringify(s)}`);

async function open(page: Page, count = PER_PAGE * PAGES): Promise<void> {
  await mockApi(page, { '/v1/contacts': paged(pages) });
  await page.goto('/contacts');
  await expect.poll(() => loadedCount(page)).toBe(PER_PAGE);
  for (let n = 2; n <= count / PER_PAGE; n++) {
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect.poll(() => loadedCount(page)).toBe(n * PER_PAGE);
  }
}

async function scrollTo(page: Page, top: number): Promise<void> {
  await page.evaluate(
    ({ box, y }) => {
      const el = document.querySelector<HTMLElement>(box);
      if (el) el.scrollTop = y === -1 ? el.scrollHeight : y;
    },
    { box: BOX, y: top },
  );
}

test.describe('the table with 5,000 rows', () => {
  test('only a window is drawn, and every scroll place has its rows: top, middle, end', async ({ page }) => {
    await open(page);
    const box = page.locator(BOX);
    await expect(box).toBeVisible();
    await expect(page.getByRole('table')).toHaveAttribute('aria-rowcount', '5001');
    let s = await snap(page);
    expect(s.drawn).toBeLessThan(60);
    expect(s.first).toBe(0);
    for (const [name, top] of [['middle', 2500 * ROW], ['end', -1], ['quarter', 1250 * ROW + 17], ['top', 0]] as const) {
      await scrollTo(page, top);
      await expect.poll(async () => (await snap(page)).covered).toBe(true);
      s = await snap(page);
      expect(s.contiguous).toBe(true);
      expect(s.drawn).toBeLessThan(60);
      log(`scroll-${name}`, { top: s.top, first: s.first, last: s.last, drawn: s.drawn });
    }
    // the rows say what they are: the middle and the end are the right records, and the screen reader's row number follows
    await scrollTo(page, 2500 * ROW);
    await expect(page.getByRole('link', { name: 'Test Contact 2501', exact: true })).toBeVisible();
    await expect(page.locator('tr[data-row-index="2500"]')).toHaveAttribute('aria-rowindex', '2502');
    await scrollTo(page, -1);
    await expect(page.getByRole('link', { name: 'Test Contact 5000', exact: true })).toBeVisible();
    await expect(page.locator('tr[data-row-index="4999"]')).toHaveAttribute('aria-rowindex', '5001');
  });

  test('a fast jump and a scroll in steps never show a blank gap', async ({ page }) => {
    await open(page);
    await expect(page.locator(BOX)).toBeVisible();
    const blank: number[] = [];
    for (const y of [0, 800, 5_000, 41_000, 80_000, 120_000, 150_000, 60_000, 179_000, 3_000]) {
      await scrollTo(page, y);
      // checked straight after the scroll, at the next frame: the rows are there without waiting for a quiet moment
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
      if (!(await snap(page)).covered) blank.push(y);
    }
    expect(blank).toEqual([]);
  });

  test('keyboard: End and Home reach a row outside the window, the focus stays on a row', async ({ page }) => {
    await open(page);
    await page.locator('tr[data-row-index="0"]').focus();
    const steps: [string, number][] = [
      ['End', 4999],
      ['Home', 0],
      ['PageDown', 10],
      ['PageDown', 20],
      ['ArrowDown', 21],
      ['ArrowDown', 22],
      ['ArrowUp', 21],
      ['End', 4999],
      ['ArrowUp', 4998],
      ['PageUp', 4988],
      ['PageUp', 4978],
      ['Home', 0],
    ];
    for (const [key, want] of steps) {
      await page.keyboard.press(key);
      await expect.poll(async () => (await snap(page)).active, { message: `${key} -> row ${want}` }).toBe(want);
      const s = await snap(page);
      expect(s.rowFocused).toBe(true);
      expect(s.covered).toBe(true);
      // the focused row is seen: inside the box, not under the pinned header
      const box = await page.locator(BOX).boundingBox();
      const row = await page.locator(`tr[data-row-index="${want}"]`).boundingBox();
      expect(row && box && row.y >= box.y - 1 && row.y + row.height <= box.y + box.height + 1).toBe(true);
      log(`key-${key}-${want}`, { top: s.top, first: s.first, last: s.last, active: s.active });
    }
    // Enter opens the focused row (the record), so the key reached the right row and not only a row
    await page.keyboard.press('End');
    await expect.poll(async () => (await snap(page)).active).toBe(4999);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/contacts\/01900000-0000-7000-8000-c00000005000$/);
  });

  test('a new page does not move what is on the screen', async ({ page }) => {
    await open(page, PER_PAGE * 2);
    await expect(page.locator(BOX)).toBeVisible();
    await scrollTo(page, -1); // the end of the 2,000 rows
    await expect.poll(async () => (await snap(page)).last).toBe(1999);
    const before = await snap(page);
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect.poll(() => loadedCount(page)).toBe(3000);
    await expect.poll(async () => (await snap(page)).scrollHeight).toBeGreaterThan(before.scrollHeight);
    const after = await snap(page);
    expect(after.top).toBe(before.top);
    expect(after.first).toBe(before.first);
    expect(after.covered).toBe(true);
    expect(after.contiguous).toBe(true);
    log('page-added', { before: before.top, after: after.top, first: after.first, last: after.last });
    // and the new rows can be reached
    await scrollTo(page, -1);
    await expect.poll(async () => (await snap(page)).last).toBe(2999);
  });

  test('a box that is resized draws the rows it now needs', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await open(page, PER_PAGE);
    await expect(page.locator(BOX)).toBeVisible();
    await scrollTo(page, 300 * ROW);
    await expect.poll(async () => (await snap(page)).covered).toBe(true);
    const small = await snap(page);
    await page.setViewportSize({ width: 1280, height: 1400 });
    await expect.poll(async () => (await snap(page)).height).toBeGreaterThan(small.height);
    await expect.poll(async () => (await snap(page)).covered).toBe(true);
    const big = await snap(page);
    expect(big.drawn).toBeGreaterThan(small.drawn);
    await page.setViewportSize({ width: 1280, height: 500 });
    await expect.poll(async () => (await snap(page)).height).toBeLessThan(big.height);
    await expect.poll(async () => (await snap(page)).covered).toBe(true);
    // the rows that are no longer needed go again
    await expect.poll(async () => (await snap(page)).drawn).toBeLessThan(big.drawn);
    const back = await snap(page);
    log('resize', { small: small.drawn, big: big.drawn, back: back.drawn, heights: [small.height, big.height, back.height] });
  });

  test('on a phone the rows are drawn in full, scroll and keyboard work', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await open(page, PER_PAGE * 2);
    await expect(page.locator(BOX)).toBeVisible();
    await scrollTo(page, 700 * ROW);
    await expect.poll(async () => (await snap(page)).covered).toBe(true);
    const s = await snap(page);
    expect(s.contiguous).toBe(true);
    await page.locator('tr[data-row-index]').first().focus();
    await page.keyboard.press('End');
    await expect.poll(async () => (await snap(page)).active).toBe(1999);
    expect((await snap(page)).covered).toBe(true);
    log('phone', { first: s.first, last: s.last, drawn: s.drawn });
  });

  test('right-to-left: the same rows, the same keys', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
    await open(page, PER_PAGE * 2);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await scrollTo(page, 900 * ROW);
    await expect.poll(async () => (await snap(page)).covered).toBe(true);
    const s = await snap(page);
    expect(s.contiguous).toBe(true);
    await page.locator('tr[data-row-index]').first().focus();
    await page.keyboard.press('End');
    await expect.poll(async () => (await snap(page)).active).toBe(1999);
    await page.keyboard.press('Home');
    await expect.poll(async () => (await snap(page)).active).toBe(0);
    log('rtl', { first: s.first, last: s.last, drawn: s.drawn });
  });
});
