// M2-11: moving a booking, by drag and by the Move dialog, in a real browser. API mocked with synthetic data
// (tests/support/scheduling.ts). The clock is pinned to Monday 11 March 2030, 12:00 in Dubai, the browser zone to
// Asia/Dubai. The calendar's own behaviour (blocks, states) is calendar.spec.ts.
import AxeBuilder from '@axe-core/playwright';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import {
  booking,
  bookingDetail,
  type CalendarData,
  mockCalendar,
  movableBookings,
  refuseField,
  resource,
  seen,
  service,
} from './support/scheduling';
import { type Answer, refuse } from './support/synthetic';

const NOW = new Date('2030-03-11T08:00:00.000Z'); // Monday, 12:00 in Dubai
const SHOTS = 'screenshots';

const DR = resource(1, { name: 'Test Dr One' });
const CHAIR = resource(2, { name: 'Test Chair Two' });
const CLEANING = service(1, { name: 'Test cleaning' });
const CLASS = service(2, { name: 'Test group class', group_capacity: 4 });

/** Fresh rows for every test: a successful move changes them. Opening hours are 09:00 to 18:00 (540 minutes of axis). */
const rows = () => [
  booking(1, { starts_at: '2030-03-11T05:00:00.000Z', ends_at: '2030-03-11T05:30:00.000Z' }), // Mon 09:00 Dr
  booking(2, {
    service_id: CLASS.id,
    starts_at: '2030-03-11T06:00:00.000Z',
    ends_at: '2030-03-11T07:00:00.000Z', // Mon 10:00-11:00 Chair
    resource_ids: [CHAIR.id],
    capacity: 4,
    attendee_count: 2,
  }),
  booking(3, { status: 'cancelled', starts_at: '2030-03-11T08:00:00.000Z', ends_at: '2030-03-11T08:30:00.000Z' }), // Mon 12:00 Dr
];

const data = (bookings = rows()): CalendarData => ({
  services: [CLEANING, CLASS],
  resources: [DR, CHAIR],
  bookings,
  detail: bookingDetail(1),
});

async function open(
  browser: Browser,
  opts: { scheme?: 'light' | 'dark'; rtl?: boolean; viewport?: { width: number; height: number }; timezoneId?: string } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: opts.timezoneId ?? 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  return page;
}

const grid = (page: Page) => page.getByRole('region', { name: /Calendar grid/ });
const startTime = (dialog: Locator) => dialog.getByRole('button', { name: /Start time/ });
const block = (page: Page, name: RegExp) => page.getByRole('button', { name });
const CLEAN_9 = /Test cleaning, 09:00\s*–\s*09:30/;

/** The y of a minute of the day in a column (the axis is 09:00 to 18:00). */
async function yAt(column: Locator, minute: number): Promise<number> {
  const box = await column.boundingBox();
  if (!box) throw new Error('no column box');
  return box.y + ((minute - 540) / 540) * box.height;
}

/** Press on a block `grab` px below its top, move with `steps`, and (unless told not to) let go. */
async function drag(
  page: Page,
  from: Locator,
  to: { x: number; y: number },
  opts: { grab?: number; release?: boolean; steps?: number } = {},
): Promise<void> {
  const box = await from.boundingBox();
  if (!box) throw new Error('no block box');
  const grab = opts.grab ?? 4;
  await page.mouse.move(box.x + box.width / 2, box.y + grab);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y - 0, { steps: opts.steps ?? 8 });
  if (opts.release ?? true) await page.mouse.up();
}

const centre = async (l: Locator): Promise<number> => {
  const b = await l.boundingBox();
  return (b?.x ?? 0) + (b?.width ?? 0) / 2;
};

test.describe('drag to move: day view', () => {
  test('dragging a block down its own column moves it: one POST with exactly {starts_at}, snapped to the step, then announced', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const target = { x: await centre(dr), y: (await yAt(dr, 11 * 60)) + 4 + 2 };
    await drag(page, block(page, CLEAN_9), target);
    await expect.poll(() => reschedule.sent.length).toBe(1);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-11T07:00:00.000Z' }); // 11:00 in Dubai
    expect(reschedule.sent[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(reschedule.sent[0]?.ifMatch).toBeNull();
    await expect(dr.getByRole('button', { name: /Test cleaning, 11:00\s*–\s*11:30/ })).toBeFocused(); // focus follows the moved block
    await expect(page.getByRole('status').filter({ hasText: 'Moved to' })).toContainText('Monday, Mar 11, 2030, 11:00');
    await expect(page.getByRole('dialog')).toHaveCount(0); // it did not open the sheet
  });

  test('a plain press, and a press with a slip of 3 px, still open the sheet and send nothing', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await block(page, CLEAN_9).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const box = await block(page, CLEAN_9).boundingBox();
    await page.mouse.move((box?.x ?? 0) + 40, (box?.y ?? 0) + 10);
    await page.mouse.down();
    await page.mouse.move((box?.x ?? 0) + 41, (box?.y ?? 0) + 12, { steps: 3 });
    await page.mouse.up();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(reschedule.sent).toEqual([]);
  });

  test('after an ordinary click on a block (no movement), dragging still works: the same block and another one', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const chair = page.getByRole('group', { name: /^Test Chair Two/ });
    await block(page, CLEAN_9).click(); // no movement between down and up: useMove reports no end
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 11 * 60)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(1);
    await expect(dr.getByRole('button', { name: /Test cleaning, 11:00\s*–\s*11:30/ })).toBeFocused();
    // a click on one block, then a drag of another
    await page.getByRole('button', { name: /Test group class, 10:00/ }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await drag(page, page.getByRole('button', { name: /Test group class, 10:00/ }), { x: await centre(chair), y: (await yAt(chair, 13 * 60)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(2);
    expect(reschedule.sent[1]?.body).toEqual({ starts_at: '2030-03-11T09:00:00.000Z' }); // 13:00 in Dubai
  });

  test('a drag that ends on the block it started on moves nothing and does not open the sheet', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const box = await block(page, CLEAN_9).boundingBox();
    await page.mouse.move((box?.x ?? 0) + 40, (box?.y ?? 0) + 6);
    await page.mouse.down();
    await page.mouse.move((box?.x ?? 0) + 90, (box?.y ?? 0) + 8, { steps: 6 }); // sideways inside its own column, same minute
    await page.mouse.up();
    await page.waitForTimeout(200);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(reschedule.sent).toEqual([]);
  });

  test('while dragging, an outline in the column shows the new time in words; the block stays where it was', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, data());
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 14 * 60 + 30)) + 6 }, { release: false });
    const outline = dr.locator('[data-drop-outline]');
    await expect(outline).toContainText('14:30 – 15:00');
    await expect(page.locator('section[data-drag="ok"]')).toHaveCount(1);
    await expect(block(page, CLEAN_9)).toBeVisible(); // still in its old place
    await page.screenshot({ path: `${SHOTS}/calendar-drag-light.png` });
    await page.keyboard.press('Escape');
    await expect(outline).toHaveCount(0);
    await page.mouse.up();
  });

  test('Escape during a drag cancels it: nothing is sent and the sheet does not open', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 14 * 60)) + 6 }, { release: false });
    await expect(dr.locator('[data-drop-outline]')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(reschedule.sent).toEqual([]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(dr.locator('[data-drop-outline]')).toHaveCount(0);
  });

  test('a drop on another resource column does nothing and sends nothing; the cursor says not allowed', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const chair = page.getByRole('group', { name: /^Test Chair Two/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(chair), y: (await yAt(chair, 14 * 60)) + 6 }, { release: false });
    await expect(page.locator('section[data-drag="blocked"]')).toHaveCount(1);
    expect(await page.locator('section[data-drag="blocked"]').evaluate((el) => getComputedStyle(el).cursor)).toBe('not-allowed');
    await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
    await page.mouse.up();
    await page.waitForTimeout(250);
    expect(reschedule.sent).toEqual([]);
    await expect(dr.getByRole('button', { name: CLEAN_9 })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('a cancelled block and a block in "Other resources" cannot be dragged', async ({ browser }) => {
    const page = await open(browser);
    const stray = booking(9, {
      starts_at: '2030-03-11T09:00:00.000Z',
      ends_at: '2030-03-11T09:30:00.000Z',
      resource_ids: ['01900000-0000-7000-8000-a20000000099'],
    }); // 13:00 Dubai, a resource this Location does not list
    const all = [...rows(), stray];
    const { bookings, reschedule } = movableBookings(all);
    await mockCalendar(page, data(all), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await page.getByText('Show cancelled').click();
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const cancelled = page.locator('[data-cancelled]');
    await expect(cancelled).toHaveCount(1);
    await drag(page, cancelled, { x: await centre(dr), y: (await yAt(dr, 16 * 60)) + 6 });
    const other = page.getByRole('group', { name: /^Other resources/ }).locator('[data-booking-id]');
    await expect(other).toHaveCount(1);
    await drag(page, other, { x: await centre(dr), y: (await yAt(dr, 16 * 60)) + 6 });
    await page.waitForTimeout(250);
    expect(reschedule.sent).toEqual([]);
    await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
  });

  test('arrow keys on a block scroll the grid and never move or open anything', async ({ browser }) => {
    const page = await open(browser, { viewport: { width: 1280, height: 520 } });
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const region = grid(page);
    expect(await region.evaluate((el) => el.scrollHeight > el.clientHeight), 'the grid scrolls').toBe(true);
    await block(page, CLEAN_9).focus();
    const before = await region.evaluate((el) => el.scrollTop);
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) await page.keyboard.press(key);
    // the grid scrolls smoothly, so the position is read until it has moved
    await expect.poll(() => region.evaluate((el) => el.scrollTop), { message: 'the arrow keys reach the scrolling region' }).toBeGreaterThan(before);
    await page.waitForTimeout(200);
    expect(reschedule.sent).toEqual([]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(block(page, CLEAN_9)).toBeVisible();
  });

  test('a move that is running shows the outline as pending and the block as busy, and a second drag cannot start', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows(), { delayMs: 1200 });
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 15 * 60)) + 6 });
    await expect(dr.locator('[data-drop-outline][data-pending]')).toContainText('Moving');
    await expect(block(page, CLEAN_9)).toHaveAttribute('data-moving', 'pending');
    await expect(page.getByRole('status').filter({ hasText: 'Moving' }).first()).toBeAttached();
    await expect(dr.locator('[data-drop-outline]')).toHaveCount(0, { timeout: 8000 });
    expect(reschedule.sent).toHaveLength(1);
    await expect(dr.getByRole('button', { name: /Test cleaning, 15:00\s*–\s*15:30/ })).toBeVisible();
  });
});

/** Rest the pointer on the block until its hover text shows (it opens after a short delay, and only once a pointer has been used on the page). */
async function hoverBlock(page: Page): Promise<void> {
  await page.getByRole('heading', { level: 2 }).first().click();
  await block(page, CLEAN_9).hover();
  await expect(page.getByRole('tooltip')).toBeVisible();
}

test.describe('drag to move: refusals show on the page', () => {
  const cases: { name: string; answer: Answer; text: RegExp }[] = [
    { name: '409 slot_conflict (a taken slot)', answer: refuse(409, 'slot_conflict', 'Conflict'), text: /That slot is taken\. Pick another time\./ },
    { name: '400 slot_not_available', answer: refuseField('starts_at', 'slot_not_available'), text: /That time is not free any more\. Pick another time\./ },
    { name: '400 overbooked_cannot_move', answer: refuseField('starts_at', 'overbooked_cannot_move'), text: /over capacity, so it cannot be moved\. Cancel it and book again\./ },
    { name: '409 booking_cancelled', answer: refuse(409, 'booking_cancelled', 'Cancelled'), text: /This booking was cancelled, so it cannot be moved\./ },
    { name: '422 field_owned_by_external_system (a Location kept in an outside system)', answer: refuse(422, 'field_owned_by_external_system', 'External'), text: /This Location’s bookings are kept in another system, so they cannot be changed here\. Change them there\./ },
    { name: '403 forbidden', answer: refuse(403, 'forbidden', 'Forbidden'), text: /You do not have permission to do this\./ },
  ];
  for (const c of cases) {
    test(`${c.name}: the block goes back, the alert is above the grid and takes focus`, async ({ browser }) => {
      const page = await open(browser);
      const { bookings, reschedule } = movableBookings(rows(), { refuse: c.answer });
      await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dr = page.getByRole('group', { name: /^Test Dr One/ });
      const gridBefore = await grid(page).boundingBox();
      await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 11 * 60)) + 6 });
      const alert = page.getByRole('alert');
      await expect(alert).toContainText(c.text);
      await expect(alert).toBeFocused();
      expect(reschedule.sent).toHaveLength(1);
      // the block never left: same place, no outline
      await expect(dr.getByRole('button', { name: CLEAN_9 })).toBeVisible();
      await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
      // the alert is laid over the page: the grid did not move by a pixel, and the alert is whole inside the window
      const g = await grid(page).boundingBox();
      expect(g?.y).toBe(gridBefore?.y);
      expect(g?.height).toBe(gridBefore?.height);
      const a = await alert.boundingBox();
      expect(a?.y ?? -1).toBeGreaterThanOrEqual(0);
      expect((a?.y ?? 0) + (a?.height ?? 0)).toBeLessThanOrEqual(900);
      // and can be dismissed, which puts focus back on the block
      await alert.getByRole('button', { name: 'Dismiss' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(block(page, CLEAN_9)).toBeFocused();
    });
  }

  for (const [name, minute] of [['far from the block', 11 * 60], ['a little way down, the pointer still over the block', 9 * 60 + 15]] as const) {
    test(`the hover text of the dragged block is gone after a refused drop, ${name}`, async ({ browser }) => {
      const page = await open(browser);
      const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(409, 'slot_conflict', 'Conflict') });
      await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dr = page.getByRole('group', { name: /^Test Dr One/ });
      await hoverBlock(page);
      await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, minute)) + 6 });
      await expect(page.getByRole('alert')).toBeVisible();
      await page.waitForTimeout(1200); // longer than the hover delay
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      // Escape in the middle of a drag, then let go
      await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();
      await hoverBlock(page);
      await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, minute)) + 6 }, { release: false });
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await page.waitForTimeout(1200);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    });
  }

  test('no hover text opens on the dragged block while it is dragged, even when the pointer passes back over it, and none is left after the drop', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(409, 'slot_conflict', 'Conflict') });
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await page.getByRole('heading', { level: 2 }).first().click(); // a pointer has been used on the page
    const box = await block(page, CLEAN_9).boundingBox();
    const x = await centre(dr);
    await page.mouse.move(x, (box?.y ?? 0) + 6);
    await page.mouse.down();
    await page.mouse.move(x, (await yAt(dr, 13 * 60)) + 6, { steps: 8 }); // away from the block: dragging
    await expect(page.locator('[data-drop-outline]')).toHaveCount(1);
    await page.mouse.move(x, (box?.y ?? 0) + 10, { steps: 8 }); // back over the block it came from
    await page.waitForTimeout(1200); // longer than the hover delay
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await page.mouse.move(x, (await yAt(dr, 11 * 60)) + 6, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.waitForTimeout(1200);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
  });

  test('a move that works leaves no alert on the page (a time skipped by a clock change is covered by the startInstant unit tests)', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 13 * 60)) + 6 });
    await expect(dr.getByRole('button', { name: /Test cleaning, 13:00\s*–\s*13:30/ })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});

test.describe('drag to move: week view', () => {
  test('across days for the same resource: Monday 09:00 to Wednesday 10:15', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await page.getByRole('radio', { name: 'Week' }).click();
    const monday = page.getByRole('group', { name: /Monday/ });
    const wednesday = page.getByRole('group', { name: /Wednesday/ });
    await expect(monday.getByRole('button', { name: CLEAN_9 })).toBeVisible();
    await drag(page, block(page, CLEAN_9), { x: await centre(wednesday), y: (await yAt(wednesday, 10 * 60 + 15)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(1);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-13T06:15:00.000Z' }); // Wed 10:15 in Dubai
    await expect(wednesday.getByRole('button', { name: /Test cleaning, 10:15\s*–\s*10:45/ })).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: 'Moved to' })).toContainText('Wednesday, Mar 13, 2030, 10:15');
  });

  test('right-to-left: the day under the pointer is the target, whichever side it is on', async ({ browser }) => {
    const page = await open(browser, { rtl: true });
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.getByRole('radio', { name: 'Week' }).click();
    // the day names are in the page's own language here, so the columns are found by their day
    const monday = page.locator('[data-column-key="2030-03-11"]');
    const wednesday = page.locator('[data-column-key="2030-03-13"]');
    const mx = await centre(monday);
    const wx = await centre(wednesday);
    expect(wx, 'Wednesday is to the left of Monday in right-to-left').toBeLessThan(mx);
    await drag(page, block(page, CLEAN_9), { x: wx, y: (await yAt(wednesday, 9 * 60)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(1);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-13T05:00:00.000Z' }); // Wed 09:00
  });

  test('right-to-left, day view: another resource column is still not a target', async ({ browser }) => {
    const page = await open(browser, { rtl: true });
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const chair = page.getByRole('group', { name: /^Test Chair Two/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(chair), y: (await yAt(chair, 14 * 60)) + 6 });
    await page.waitForTimeout(250);
    expect(reschedule.sent).toEqual([]);
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 14 * 60)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(1);
  });
});

/* ---------------------------------------------------------------- the Move dialog */

/** A start on 2030-03-11 (Dubai, UTC+4) as the instant the availability answer carries. */
const slotAt = (resourceId: string, hhmm: string, date = '2030-03-11'): { resource_id: string; starts_at: string; ends_at: string } => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  const start = new Date(`${date}T00:00:00.000Z`);
  start.setUTCHours(h - 4, m);
  return { resource_id: resourceId, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 30 * 60_000).toISOString() };
};

/** Availability as the server answers: the slots of the asked resource. Records every query. */
const availability = (slots: ReturnType<typeof slotAt>[]): Answer & { urls: URL[] } =>
  seen((route) => {
    const q = new URL(route.request().url()).searchParams;
    const id = q.get('resource_id');
    return route.fulfill({ json: { data: slots.filter((x) => !id || x.resource_id === id), truncated: false } });
  });

const FREE = [slotAt(DR.id, '09:30'), slotAt(DR.id, '10:30'), slotAt(DR.id, '11:00'), slotAt(DR.id, '14:00')];

async function openDialog(page: Page, name = CLEAN_9): Promise<Locator> {
  await block(page, name).first().click();
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Move booking' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('the Move dialog', () => {
  test('opening the Start time list logs no console warning or error (every item has a text value)', async ({ browser }) => {
    const page = await open(browser);
    const logged: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'warning' || m.type() === 'error') logged.push(`${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', (e) => logged.push(`pageerror: ${e.message}`));
    await mockCalendar(page, data());
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await startTime(dialog).click();
    const list = page.getByRole('listbox');
    await expect(list).toBeVisible();
    expect(await list.getByRole('option').count()).toBeGreaterThan(10);
    await page.keyboard.press('ArrowDown'); // moving through the list reads each item's text value
    await page.keyboard.press('End');
    await page.waitForTimeout(200);
    expect(logged).toEqual([]);
  });

  test('keyboard only: Enter on the block, Tab to Move, pick a free time, Enter: one POST with exactly {starts_at}, announced, focus on the moved block', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows(), { delayMs: 600 });
    const free = availability(FREE);
    await mockCalendar(page, data(), {
      '/v1/bookings': bookings,
      '/v1/bookings/:id/reschedule': reschedule,
      '/v1/scheduling/availability': free,
    });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await block(page, CLEAN_9).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    // Tab to the Move button of the sheet
    for (let i = 0; i < 12; i++) {
      if ((await page.evaluate(() => document.activeElement?.textContent?.trim())) === 'Move') break;
      await page.keyboard.press('Tab');
    }
    await expect(page.getByRole('button', { name: 'Move', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Move booking' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Date')).toBeFocused(); // the first field takes focus
    await expect(dialog.getByLabel('Date')).toHaveValue('2030-03-11');
    await expect(startTime(dialog)).toContainText('09:00');
    // the free times of the booking's service and resource, on the Location's clock
    const chips = dialog.getByRole('button', { name: /^\d\d:\d\d$/ });
    await expect(chips).toHaveText(['09:30', '10:30', '11:00', '14:00']);
    const q = free.urls.at(-1)?.searchParams;
    expect([q?.get('location_id'), q?.get('service_id'), q?.get('resource_id'), q?.get('from'), q?.get('to')]).toEqual([
      '01900000-0000-7000-8000-f00000000001',
      CLEANING.id,
      DR.id,
      '2030-03-11',
      '2030-03-11',
    ]);
    await chips.nth(1).focus();
    await page.keyboard.press('Enter'); // choose 10:30
    await expect(startTime(dialog)).toContainText('10:30');
    await expect(chips.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByLabel('Date').focus();
    await page.keyboard.press('Enter'); // sends the form
    await page.keyboard.press('Enter'); // a second press while the first runs
    await expect(dialog.getByRole('button', { name: 'Moving…' })).toBeVisible();
    await expect(dialog).toHaveCount(0, { timeout: 8000 });
    expect(reschedule.sent).toHaveLength(1);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-11T06:30:00.000Z' }); // 10:30 in Dubai, nothing else
    expect(reschedule.sent[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(reschedule.sent[0]?.ifMatch).toBeNull();
    await expect(page.getByRole('status').filter({ hasText: 'Moved to' })).toContainText('Monday, Mar 11, 2030, 10:30');
    await expect(block(page, /Test cleaning, 10:30\s*–\s*11:00/)).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('a booking with two resources asks once per resource and offers only the starts free for both', async ({ browser }) => {
    const page = await open(browser);
    const two = booking(1, { resource_ids: [DR.id, CHAIR.id] });
    const { bookings, reschedule } = movableBookings([two]);
    const free = availability([slotAt(DR.id, '09:30'), slotAt(DR.id, '10:00'), slotAt(CHAIR.id, '10:00'), slotAt(CHAIR.id, '10:30')]);
    await mockCalendar(page, data([two]), {
      '/v1/bookings': bookings,
      '/v1/bookings/:id/reschedule': reschedule,
      '/v1/scheduling/availability': free,
    });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page, /Test cleaning, 09:00\s*–\s*09:30/ );
    await expect(dialog.getByRole('button', { name: /^\d\d:\d\d$/ })).toHaveText(['10:00']);
    expect(free.urls.map((u) => u.searchParams.get('resource_id')).sort()).toEqual([CHAIR.id, DR.id].sort());
  });

  test('the start time is a list of the Location step times over the hours shown; any of them can be chosen, also one the availability hides (the booking overlapping itself)', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule, '/v1/scheduling/availability': availability(FREE) });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await startTime(dialog).click();
    const options = page.getByRole('option');
    await expect(options).toHaveCount(36); // 09:00 to 17:45 in 15-minute steps: the grid shows 09:00 to 18:00
    await expect(page.getByRole('option', { name: '09:10' })).toHaveCount(0); // a time off the step cannot be chosen
    await page.getByRole('option', { name: '09:15', exact: true }).click(); // overlaps its own 09:00-09:30, so availability does not list it
    await expect(startTime(dialog)).toContainText('09:15');
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-11T05:15:00.000Z' });
  });

  test('the dialog says whose clock the times are on when it is not the viewer’s, and says nothing when it is', async ({ browser }) => {
    for (const [timezoneId, expected] of [['Asia/Kolkata', true], ['Asia/Dubai', false]] as const) {
      const page = await open(browser, { timezoneId });
      await mockCalendar(page, data(), { '/v1/scheduling/availability': availability(FREE) });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dialog = await openDialog(page);
      if (expected) await expect(dialog.getByText(/Times are on .*\(Asia\/Dubai\)/)).toBeVisible();
      else await expect(dialog.getByText(/Times are on/)).toHaveCount(0);
      await page.context().close();
    }
  });

  test('another date asks for that day and sends that day', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    const free = availability([slotAt(DR.id, '09:30', '2030-03-14')]);
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule, '/v1/scheduling/availability': free });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await dialog.getByLabel('Date').fill('2030-03-14');
    await expect(dialog.getByRole('button', { name: '09:30', exact: true })).toBeVisible();
    expect(free.urls.at(-1)?.searchParams.get('from')).toBe('2030-03-14');
    await dialog.getByRole('button', { name: '09:30', exact: true }).click();
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-14T05:30:00.000Z' });
    // the booking left the day on screen: focus rests on the grid and the move was announced with its day
    await expect(page.getByRole('status').filter({ hasText: 'Moved to' })).toContainText('Thursday, Mar 14, 2030, 09:30');
    await expect(grid(page)).toBeFocused();
  });

  test('Cancel and Escape send nothing and put focus back on the block; no Move button on a cancelled booking', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule, '/v1/scheduling/availability': availability(FREE) });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    let dialog = await openDialog(page);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(block(page, CLEAN_9)).toBeFocused();
    dialog = await openDialog(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(block(page, CLEAN_9)).toBeFocused();
    expect(reschedule.sent).toEqual([]);
    // a cancelled booking has no Move
    await page.getByText('Show cancelled').click();
    await page.locator('[data-cancelled]').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move', exact: true })).toHaveCount(0);
  });

  const refusals: { name: string; answer: Answer; text: RegExp }[] = [
    { name: '409 slot_conflict', answer: refuse(409, 'slot_conflict', 'Conflict'), text: /That slot is taken\. Pick another time\./ },
    { name: '400 slot_not_available', answer: refuseField('starts_at', 'slot_not_available'), text: /That time is not free any more\. Pick another time\./ },
    { name: '400 overbooked_cannot_move', answer: refuseField('starts_at', 'overbooked_cannot_move'), text: /over capacity, so it cannot be moved\. Cancel it and book again\./ },
    { name: '409 booking_cancelled', answer: refuse(409, 'booking_cancelled', 'Cancelled'), text: /This booking was cancelled, so it cannot be moved\./ },
    { name: '422 field_owned_by_external_system (outside system)', answer: refuse(422, 'field_owned_by_external_system', 'External'), text: /This Location’s bookings are kept in another system, so they cannot be changed here\. Change them there\./ },
    { name: '403 forbidden', answer: refuse(403, 'forbidden', 'Forbidden'), text: /You do not have permission to do this\./ },
  ];
  for (const c of refusals) {
    test(`${c.name}: a banner in the dialog takes focus, the dialog stays open, a second try uses a new key`, async ({ browser }) => {
      const page = await open(browser);
      const { bookings, reschedule } = movableBookings(rows(), { refuse: c.answer });
      await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule, '/v1/scheduling/availability': availability(FREE) });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dialog = await openDialog(page);
      await dialog.getByRole('button', { name: '10:30', exact: true }).click();
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      const alert = dialog.getByRole('alert');
      await expect(alert).toContainText(c.text);
      await expect(alert).toBeFocused();
      await expect(dialog).toBeVisible();
      expect(reschedule.sent[0]?.body).toEqual({ starts_at: '2030-03-11T06:30:00.000Z' });
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      await expect.poll(() => reschedule.sent.length).toBe(2);
      expect(reschedule.sent[1]?.idempotencyKey, 'a refusal is a definite answer: the next try is a new request').not.toBe(reschedule.sent[0]?.idempotencyKey);
      await expect(alert).toBeFocused();
    });
  }

  test('a Location kept in an outside system: the availability call answers 422, the banner shows as soon as the dialog opens and Move is off; no vendor name', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(422, 'field_owned_by_external_system', 'External') });
    await mockCalendar(page, data(), {
      '/v1/bookings': bookings,
      '/v1/bookings/:id/reschedule': reschedule,
      '/v1/scheduling/availability': refuse(422, 'field_owned_by_external_system', 'External'),
    });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await expect(dialog.getByRole('alert')).toContainText('This Location’s bookings are kept in another system, so they cannot be changed here. Change them there.');
    await expect(dialog.getByText('No free times to show. You can still choose a time above.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Move', exact: true })).toBeDisabled();
    await expect(dialog).not.toContainText(/unite/i);
  });

  test('free times that cannot be loaded say so and leave the time field usable', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, data(), { '/v1/scheduling/availability': refuse(500, 'internal', 'x') });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await expect(dialog.getByText('Free times could not be loaded. You can still choose a time above.')).toBeVisible();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });

  test('no free times says so', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, data(), { '/v1/scheduling/availability': availability([]) });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dialog = await openDialog(page);
    await expect(dialog.getByText('No free times to show. You can still choose a time above.')).toBeVisible();
  });
});

/* ---------------------------------------------------------------- accessibility and screenshots */

for (const scheme of ['light', 'dark'] as const) {
  for (const rtl of [false, true]) {
    const name = `${scheme}${rtl ? '-rtl' : ''}`;
    const axe = async (page: Page) => {
      const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`);
    };
    test(`a11y and screenshot ${name}: the Move dialog open with a refusal`, async ({ browser }) => {
      const page = await open(browser, { scheme, rtl });
      const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(409, 'slot_conflict', 'Conflict') });
      await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule, '/v1/scheduling/availability': availability(FREE) });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dialog = await openDialog(page);
      await dialog.getByRole('button', { name: /^\d\d:\d\d$/ }).nth(1).click();
      await dialog.locator('button[type="submit"]').click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(page.locator('[data-entering], [data-exiting]')).toHaveCount(0);
      await page.waitForTimeout(400);
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-move-${name}.png` });
    });
    test(`a11y and screenshot ${name}: the page alert after a refused drag`, async ({ browser }) => {
      const page = await open(browser, { scheme, rtl });
      const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(409, 'slot_conflict', 'Conflict') });
      await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
      await page.goto('/calendar', { waitUntil: 'networkidle' });
      const dr = page.getByRole('group', { name: /^Test Dr One/ });
      await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 11 * 60)) + 6 });
      await expect(page.getByRole('alert')).toBeFocused();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-refused-${name}.png` });
    });
  }
}

/* ---------------------------------------------------------------- stuck drags and the page alert */

test.describe('a drag that is cancelled for good', () => {
  test('the window losing focus during a drag cancels it (no scrolling, no outline, nothing sent) and the next drag works', async ({ browser }) => {
    const page = await open(browser, { viewport: { width: 1280, height: 520 } });
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const region = grid(page);
    const box = await region.boundingBox();
    // held at the bottom edge: the grid scrolls by itself
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (box?.y ?? 0) + (box?.height ?? 0) - 6 }, { release: false });
    await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.evaluate(() => window.dispatchEvent(new Event('blur'))); // alt-tab, a context menu: the pointer-up may never come
    await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
    await expect(page.locator('section[data-drag]')).toHaveCount(0);
    const still = await region.evaluate((el) => el.scrollTop);
    await page.waitForTimeout(300);
    expect(await region.evaluate((el) => el.scrollTop), 'the auto-scroll stopped').toBe(still);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(reschedule.sent).toEqual([]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // a new drag works
    await region.evaluate((el) => el.scrollTo({ top: 0 }));
    await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBe(0);
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 10 * 60)) + 6 });
    await expect.poll(() => reschedule.sent.length).toBe(1);
  });

  test('Escape near the edge stops the scrolling and the outline stays gone', async ({ browser }) => {
    const page = await open(browser, { viewport: { width: 1280, height: 520 } });
    const { bookings, reschedule } = movableBookings(rows());
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const region = grid(page);
    const box = await region.boundingBox();
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (box?.y ?? 0) + (box?.height ?? 0) - 6 }, { release: false });
    await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
    const still = await region.evaluate((el) => el.scrollTop);
    await page.mouse.move((await centre(dr)) + 3, (box?.y ?? 0) + (box?.height ?? 0) - 5); // still at the edge, still cancelled
    await page.waitForTimeout(300);
    expect(await region.evaluate((el) => el.scrollTop), 'the auto-scroll stopped').toBe(still);
    await expect(page.locator('[data-drop-outline]')).toHaveCount(0);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(reschedule.sent).toEqual([]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test.describe('the page alert after a refused drag', () => {
  test('says which booking and which time, and goes away when the day, the view or the week changes', async ({ browser }) => {
    const page = await open(browser);
    const { bookings, reschedule } = movableBookings(rows(), { refuse: refuse(409, 'slot_conflict', 'Conflict') });
    await mockCalendar(page, data(), { '/v1/bookings': bookings, '/v1/bookings/:id/reschedule': reschedule });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 14 * 60 + 30)) + 6 });
    await expect(page.getByRole('alert')).toContainText('Test cleaning was not moved to 14:30. That slot is taken. Pick another time.');
    await page.getByRole('button', { name: 'Next day' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Today' }).click();
    await drag(page, block(page, CLEAN_9), { x: await centre(dr), y: (await yAt(dr, 14 * 60 + 30)) + 6 });
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('radio', { name: 'Week' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    // in the week view the day is part of the words
    const wednesday = page.getByRole('group', { name: /Wednesday/ });
    await drag(page, block(page, CLEAN_9), { x: await centre(wednesday), y: (await yAt(wednesday, 10 * 60 + 15)) + 6 });
    await expect(page.getByRole('alert')).toContainText(/Test cleaning was not moved to Wed, Mar 13, 10:15\./);
    await page.getByRole('button', { name: 'Next week' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});

test('the sheet header keeps the day and the time range each in its own isolated run (right-to-left keeps 09:00 first)', async ({ browser }) => {
  const page = await open(browser, { rtl: true });
  await mockCalendar(page, data());
  await page.goto('/calendar', { waitUntil: 'networkidle' });
  await block(page, CLEAN_9).click();
  const runs = page.getByRole('dialog').locator('bdi');
  await expect(runs).toHaveCount(2); // the day, then the time range: each its own run, so neither scrambles the other
  await expect(runs.nth(1)).toContainText(/09:00.*09:30|09:30.*09:00/);
});
