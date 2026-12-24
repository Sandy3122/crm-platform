// M2-10: the Calendar (day and week per Location and resource) in a real browser. API mocked with synthetic data
// (tests/support/scheduling.ts). The clock is pinned to Monday 11 March 2030, 12:00 in Dubai, and the browser zone
// to Asia/Dubai, so "today" and the screenshots do not depend on the machine.
import AxeBuilder from '@axe-core/playwright';
import type { Browser, Page } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import {
  booking,
  bookingDetail,
  attendee,
  bookingsAnswer,
  type CalendarData,
  closure,
  mockCalendar,
  resource,
  seen,
  service,
} from './support/scheduling';
import { type Answer, location as location1, page1 as page1c, contact, forbidden, id, json, refuse, slow } from './support/synthetic';

const NOW = new Date('2030-03-11T08:00:00.000Z'); // Monday, 12:00 in Dubai
const SHOTS = 'screenshots';

const DR = resource(1, { name: 'Test Dr One' });
const CHAIR = resource(2, { name: 'Test Chair Two' });
const CLEANING = service(1, { name: 'Test cleaning' });
const CLASS = service(2, { name: 'Test group class', group_capacity: 4 });

const DATA: CalendarData = {
  services: [CLEANING, CLASS],
  resources: [DR, CHAIR],
  bookings: [
    booking(1, { starts_at: '2030-03-11T05:00:00.000Z', ends_at: '2030-03-11T05:30:00.000Z' }), // 09:00 Dr
    booking(2, {
      service_id: CLASS.id,
      starts_at: '2030-03-11T06:00:00.000Z',
      ends_at: '2030-03-11T07:00:00.000Z', // 10:00-11:00 Chair, group
      resource_ids: [CHAIR.id],
      capacity: 4,
      attendee_count: 2,
    }),
    booking(3, { starts_at: '2030-03-11T06:15:00.000Z', ends_at: '2030-03-11T06:45:00.000Z' }), // 10:15 Dr
    booking(4, { starts_at: '2030-03-11T06:30:00.000Z', ends_at: '2030-03-11T07:00:00.000Z' }), // 10:30 Dr, overlaps 3
    booking(5, { status: 'cancelled', starts_at: '2030-03-11T08:00:00.000Z', ends_at: '2030-03-11T08:30:00.000Z' }),
    booking(6, { starts_at: '2030-03-12T05:00:00.000Z', ends_at: '2030-03-12T05:30:00.000Z' }), // Tuesday, Dr
  ],
  detail: bookingDetail(1),
};

async function open(
  browser: Browser,
  opts: { scheme?: 'light' | 'dark'; rtl?: boolean; viewport?: { width: number; height: number }; timezoneId?: string } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: opts.timezoneId ?? 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    // no transitions: screenshots and contrast are taken at rest, never mid-slide
    reducedMotion: 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  return page;
}

const goto = async (page: Page) => {
  await page.goto('/calendar', { waitUntil: 'networkidle' });
};

const grid = (page: Page) => page.getByRole('region', { name: /Calendar grid/ });

test.describe('calendar day view', () => {
  test('one column per resource, blocks with service name and time, on the Location clock', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    await expect(page.getByRole('heading', { name: 'Calendar', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2 })).toContainText('Mar 11, 2030');
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const chair = page.getByRole('group', { name: /^Test Chair Two/ });
    await expect(dr).toBeVisible();
    await expect(chair).toBeVisible();
    await expect(dr.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ })).toBeVisible();
    await expect(chair.getByRole('button', { name: /Test group class, 10:00\s*–\s*11:00.*2 of 4/ })).toBeVisible();
    // the time zone is the viewer's own here, so no zone note
    await expect(page.getByText(/Times are on/)).toHaveCount(0);
  });

  test('overlapping bookings share the column side by side', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    const dr = page.getByRole('group', { name: /^Test Dr One/ });
    const a = await dr.locator('[data-booking-id]', { hasText: '10:15' }).boundingBox();
    const b = await dr.locator('[data-booking-id]', { hasText: '10:30' }).boundingBox();
    expect(a && b).toBeTruthy();
    if (!a || !b) return;
    expect(Math.abs(a.width - b.width)).toBeLessThan(2);
    expect(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1, 'side by side, not on top of each other').toBe(true);
  });

  test('colour is by service and the legend names every service in view (text, not colour alone)', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    const legend = page.getByRole('list', { name: 'Services shown' });
    await expect(legend.getByText('Test cleaning')).toBeVisible();
    await expect(legend.getByText('Test group class')).toBeVisible();
    // every block carries its service name as text
    for (const b of await page.locator('[data-booking-id]').all()) {
      await expect(b).toContainText(/Test (cleaning|group class)/);
    }
  });

  test('cancelled bookings are hidden by default (status=booked) and shown muted with the word on request', async ({ browser }) => {
    const page = await open(browser);
    const answer = seen(bookingsAnswer(DATA.bookings ?? []));
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await goto(page);
    expect(answer.urls.at(-1)?.searchParams.get('status')).toBe('booked');
    await expect(page.locator('[data-cancelled]')).toHaveCount(0);
    await page.getByText('Show cancelled').click();
    const cancelled = page.locator('[data-cancelled]');
    await expect(cancelled).toHaveCount(1);
    await expect(cancelled).toContainText('Cancelled');
    expect(answer.urls.at(-1)?.searchParams.get('status')).toBeNull();
  });

  test('asks for the Location and the day on the Location clock, with offsets, limit 200', async ({ browser }) => {
    const page = await open(browser);
    const answer = seen(bookingsAnswer([]));
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await goto(page);
    const q = answer.urls.at(-1)?.searchParams;
    expect(q?.get('location_id')).toBe(id('location', 1));
    expect(q?.get('from')).toBe('2030-03-10T20:00:00.000Z'); // Monday 00:00 in Dubai
    expect(q?.get('to')).toBe('2030-03-11T20:00:00.000Z');
    expect(q?.get('limit')).toBe('200');
  });

  test('empty day says so and keeps the grid', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, { ...DATA, bookings: [] });
    await goto(page);
    await expect(page.getByText('No bookings on this day')).toBeVisible();
    await expect(grid(page)).toBeVisible();
  });

  test('a closure makes a labelled closed day; a Sunday with no hours says "Not open"', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, { ...DATA, closures: [closure('2030-03-11', '2030-03-12', 'holiday')] });
    await goto(page);
    await expect(page.getByRole('group', { name: /^Test Dr One/ }).getByText('Closed: Holiday')).toBeVisible();
    await page.getByRole('button', { name: 'Previous day' }).click();
    await expect(page.getByRole('heading', { level: 2 })).toContainText('Sunday');
    await expect(page.getByRole('group', { name: /^Test Dr One/ }).getByText('Not open')).toBeVisible();
  });

  test('the date field moves the calendar to that day, asking for that day on the Location clock', async ({ browser }) => {
    const page = await open(browser);
    const answer = seen(bookingsAnswer([]));
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await goto(page);
    await page.getByLabel('Go to date').fill('2030-03-14');
    await expect(page.getByRole('heading', { level: 2 })).toContainText('Mar 14, 2030');
    await expect.poll(() => answer.urls.at(-1)?.searchParams.get('from')).toBe('2030-03-13T20:00:00.000Z');
  });

  test('an empty day uses the booking word of the catalogue and no filler', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, { ...DATA, bookings: [] });
    await goto(page);
    await expect(page.getByText('No bookings on this day')).toBeVisible();
    await expect(page.getByText('Anything scheduled here')).toHaveCount(0);
  });

  // staff could offer a time that is taken in Unite: the line is there on a full and on an empty day, and only when the API says so
  test('new bookings may be missing: the line stands above the calendar, on an empty day too, and only then', async ({ browser }) => {
    const LINE = 'New bookings may be missing here. Check Unite before you say that a time is free.';
    const held =
      (rows: NonNullable<CalendarData['bookings']>): Answer =>
      (route) =>
        json({ data: rows, next_cursor: null, new_bookings_held: true })(route);
    const line = (page: Page) => page.locator('[data-state="new-held"]');
    const rows = (DATA.bookings ?? []).slice(0, 4);
    for (const [name, opts] of [
      ['light', {}],
      ['dark', { scheme: 'dark' }],
      ['light-rtl', { rtl: true }],
    ] as const) {
      const page = await open(browser, opts);
      await mockCalendar(page, DATA, { '/v1/bookings': held(rows) });
      await goto(page);
      await expect(line(page)).toHaveText(LINE);
      await expect(page.locator('[data-booking-id]')).toHaveCount(4);
      await page.screenshot({ path: `${SHOTS}/calendar-new-held-${name}.png` });
      if (name === 'light') {
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        expect(results.violations).toEqual([]);
      }
      await page.context().close();
    }
    const empty = await open(browser);
    await mockCalendar(empty, DATA, { '/v1/bookings': held([]) });
    await goto(empty);
    await expect(line(empty)).toHaveText(LINE);
    await expect(empty.locator('[data-state="empty"]')).toBeVisible();
    await empty.context().close();

    const usual = await open(browser);
    await mockCalendar(usual, DATA);
    await goto(usual);
    await expect(usual.locator('[data-booking-id]')).toHaveCount(4);
    await expect(line(usual)).toHaveCount(0);
    await usual.context().close();

    // on one page it goes away again: at a Location without the field, and when the API stops sending it
    const page = await open(browser);
    let on = true;
    const second = { ...location1(), id: id('location', 2), name: 'Test Location Bandra' };
    await mockCalendar(page, DATA, {
      '/v1/locations': page1c([location1(), second]),
      '/v1/bookings': (route) => {
        const here = new URL(route.request().url()).searchParams.get('location_id') === id('location', 1);
        return (on && here ? held(rows) : bookingsAnswer(rows))(route);
      },
    });
    await goto(page);
    const said = page.locator('p.sr-only[role="status"]').filter({ hasText: LINE });
    const choose = async (from: string, to: string) => {
      await page.getByRole('button', { name: /Location/ }).filter({ hasText: from }).last().click();
      await page.getByRole('option', { name: to }).click();
      await expect(page.locator('[data-booking-id]')).toHaveCount(4);
    };
    await expect(line(page)).toHaveText(LINE);
    await expect(said).toHaveCount(1);
    await choose('Test Location Marina', 'Test Location Bandra');
    await expect(line(page)).toHaveCount(0);
    await expect(said).toHaveCount(0);
    await choose('Test Location Bandra', 'Test Location Marina');
    await expect(line(page)).toHaveText(LINE);
    on = false;
    await page.getByRole('button', { name: 'Next day' }).click();
    await expect(line(page)).toHaveCount(0);
    await expect(said).toHaveCount(0);
    await page.context().close();
  });

  test('Previous, Next and Today move the day', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    const title = page.getByRole('heading', { level: 2 });
    await page.getByRole('button', { name: 'Next day' }).click();
    await expect(title).toContainText('Mar 12, 2030');
    await page.getByRole('button', { name: 'Today' }).click();
    await expect(title).toContainText('Mar 11, 2030');
  });
});

test.describe('calendar week view', () => {
  test('seven days for one resource, asked for with its id', async ({ browser }) => {
    const page = await open(browser);
    const answer = seen(bookingsAnswer(DATA.bookings ?? []));
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await goto(page);
    await page.getByRole('radio', { name: 'Week' }).click();
    await expect(page.getByRole('combobox', { name: /Resource/ }).or(page.getByRole('button', { name: /Resource/ }))).toBeVisible();
    await expect(page.getByRole('group', { name: /Monday/ })).toBeVisible();
    await expect(page.getByRole('group', { name: /Sunday/ })).toBeVisible();
    await expect(page.getByRole('group', { name: /Tuesday/ }).getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ })).toBeVisible();
    const q = answer.urls.at(-1)?.searchParams;
    expect(q?.get('resource_id')).toBe(DR.id);
    expect(q?.get('from')).toBe('2030-03-10T20:00:00.000Z'); // Monday 11 March 00:00 Dubai
    expect(q?.get('to')).toBe('2030-03-17T20:00:00.000Z'); // Monday 18 March 00:00 Dubai
  });
});

test.describe('calendar states', () => {
  test('loading shows a skeleton in the final layout', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA, { '/v1/bookings': slow(1500, bookingsAnswer([])) });
    await page.goto('/calendar');
    await expect(page.locator('[data-state="loading"][data-variant="calendar"]')).toBeVisible();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0, { timeout: 8000 });
  });

  test('a failed call says what happened, gives the reference, and retries', async ({ browser }) => {
    const page = await open(browser);
    let fail = true;
    const answer: Answer = (route) => (fail ? refuse(500, 'internal', 'Internal error')(route) : bookingsAnswer([])(route));
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await page.goto('/calendar');
    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible({ timeout: 10000 });
    await expect(alert).toContainText('corr-0001');
    fail = false;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(grid(page)).toBeVisible();
  });

  test('403 omits the calendar and shows the standard no-access state', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA, { '/v1/bookings': forbidden });
    await goto(page);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('region', { name: /Calendar grid/ })).toHaveCount(0);
  });

  test('no resources at the Location', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, { ...DATA, resources: [] });
    await goto(page);
    await expect(page.getByText('No resources at this Location')).toBeVisible();
  });

  test('a Location in another time zone says whose clock the times are on', async ({ browser }) => {
    const page = await open(browser, { timezoneId: 'Asia/Kolkata' });
    await mockCalendar(page, { ...DATA, bookings: [] });
    await goto(page);
    await expect(page.getByText(/Times are on .*\(Asia\/Dubai\)/)).toBeVisible();
  });

  test('a booking outside the opening hours still shows (the axis grows)', async ({ browser }) => {
    const page = await open(browser);
    // 07:00 Dubai = 03:00 UTC, before the 09:00 opening
    await mockCalendar(page, {
      ...DATA,
      bookings: [booking(7, { starts_at: '2030-03-11T03:00:00.000Z', ends_at: '2030-03-11T03:30:00.000Z' })],
    });
    await goto(page);
    await expect(page.getByRole('button', { name: /Test cleaning, 07:00\s*–\s*07:30/ })).toBeVisible();
  });
});

test.describe('calendar keyboard and sheet', () => {
  test('Enter on a block opens the sheet with the detail, Escape closes it and focus returns', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    const block = page.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ });
    await block.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('heading', { name: 'Test cleaning' })).toBeVisible();
    await expect(sheet.getByText('Test Dr One')).toBeVisible();
    await expect(sheet.getByText('Confirmed 1')).toBeVisible();
    // contact names are never asked for or shown
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(block).toBeFocused();
  });

  test('a refused detail shows the no-access state inside the sheet', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA, { '/v1/bookings/:id': forbidden });
    await goto(page);
    await page.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ }).click();
    await expect(page.getByRole('dialog').locator('[data-state="not-permitted"]')).toBeVisible();
  });

  test('Space opens too', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    await page.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ }).focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});

test.describe('calendar privacy and network', () => {
  test('nothing about the view reaches the address or storage, and only our own origin is called', async ({ browser }) => {
    const page = await open(browser);
    const foreign: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (!['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http')) foreign.push(r.url());
    });
    await mockCalendar(page, DATA);
    await goto(page);
    await page.getByRole('radio', { name: 'Week' }).click();
    await page.getByRole('button', { name: 'Next week' }).click();
    expect(new URL(page.url()).search).toBe('');
    expect(new URL(page.url()).pathname).toBe('/calendar');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain(id('location', 1));
    await expect(page).toHaveTitle(/Calendar/);
    expect(foreign).toEqual([]);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  for (const rtl of [false, true]) {
    const name = `${scheme}${rtl ? '-rtl' : ''}`;
    test(`a11y and screenshot ${name}: day view`, async ({ browser }) => {
      const page = await open(browser, { scheme, rtl });
      await mockCalendar(page, { ...DATA, closures: [] });
      await goto(page);
      await expect(page.locator('html')).toHaveAttribute('dir', rtl ? 'rtl' : 'ltr');
      await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-day-${name}.png` });
    });
    test(`a11y and screenshot ${name}: week view with a closed day and the sheet open`, async ({ browser }) => {
      const page = await open(browser, { scheme, rtl });
      await mockCalendar(page, { ...DATA, closures: [closure('2030-03-13', '2030-03-13', 'holiday')] });
      await goto(page);
      await page.getByRole('radio', { name: 'Week' }).click();
      await expect(grid(page)).toBeVisible();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-week-${name}.png` });
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`)).toEqual([]);
      await page.locator('[data-booking-id]').first().click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.locator('[data-entering]')).toHaveCount(0); // the slide-in has finished: contrast is measured at rest
      await page.waitForTimeout(400);
      const sheet = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      expect(sheet.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`)).toEqual([]);
      await page.mouse.move(700, 450);
      await page.screenshot({ path: `${SHOTS}/calendar-sheet-${name}.png` });
    });
  }
}

test('a phone shows one resource at a time with a resource select', async ({ browser }) => {
  const page = await open(browser, { viewport: { width: 390, height: 800 } });
  await mockCalendar(page, DATA);
  await goto(page);
  await expect(page.getByRole('group', { name: /^Test Dr One/ })).toBeVisible();
  await expect(page.getByRole('group', { name: /^Test Chair Two/ })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/calendar-day-phone.png` });
});

test.describe('calendar review fixes', () => {
  test('the week view fits seven days at 1280, 1366 and 1440 px: Sunday is inside the window', async ({ browser }) => {
    for (const width of [1280, 1366, 1440]) {
      const page = await open(browser, { viewport: { width, height: 900 } });
      await mockCalendar(page, DATA);
      await goto(page);
      await page.getByRole('radio', { name: 'Week' }).click();
      const sunday = page.getByRole('group', { name: /Sunday/ });
      await expect(sunday).toBeVisible();
      const box = await sunday.boundingBox();
      expect(box, `Sunday at ${width}`).not.toBeNull();
      expect((box?.x ?? 0) + (box?.width ?? 0), `Sunday's right edge at ${width}`).toBeLessThanOrEqual(width);
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      await page.context().close();
    }
  });

  test('a narrow lane keeps the start time whole and the full text in the hover text', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA);
    await goto(page);
    await page.getByRole('radio', { name: 'Week' }).click();
    const block = page.getByRole('group', { name: /Monday/ }).locator('[data-booking-id]', { hasText: '10:30' });
    await expect(block).toBeVisible();
    const start = block.locator('bdi').first();
    await expect(start.locator('span:visible')).toHaveText('10:30');
    const a = await block.boundingBox();
    const b = await start.boundingBox();
    expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual((a?.x ?? 0) + (a?.width ?? 0) + 1);
    await block.hover();
    await expect(page.getByRole('tooltip')).toContainText('Test cleaning');
    await expect(page.getByRole('tooltip')).toContainText('Test Dr One');
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`hovering a block, a selected segment or a cancelled block keeps text at 4.5:1 (${scheme})`, async ({ browser }) => {
      const page = await open(browser, { scheme });
      await mockCalendar(page, DATA);
      await goto(page);
      await page.getByText('Show cancelled').click();
      for (const target of ['[data-booking-id]:not([data-cancelled])', '[data-cancelled]']) {
        const block = page.locator(target).first();
        await block.hover();
        await page.waitForTimeout(100);
        const r = await new AxeBuilder({ page }).include(target).withRules(['color-contrast']).analyze();
        expect(r.violations.map((v) => v.id), `${target} hovered`).toEqual([]);
      }
      await page.getByRole('radio', { name: 'Day' }).hover(); // the selected segment, hovered
      await page.waitForTimeout(100);
      const seg = await new AxeBuilder({ page }).include('[role="radiogroup"]').withRules(['color-contrast']).analyze();
      expect(seg.violations.map((v) => v.id)).toEqual([]);
    });
  }

  test('tabbing to a block in a scrolled grid never leaves it under the sticky header or axis', async ({ browser }) => {
    const page = await open(browser, { viewport: { width: 1280, height: 600 } });
    const late = [10, 12, 14, 16].map((h, i) =>
      booking(20 + i, {
        starts_at: `2030-03-11T${String(h - 4).padStart(2, '0')}:00:00.000Z`,
        ends_at: `2030-03-11T${String(h - 4).padStart(2, '0')}:30:00.000Z`,
        resource_ids: [DR.id],
      }),
    );
    await mockCalendar(page, { ...DATA, bookings: late });
    await goto(page);
    const blocks = page.locator('[data-booking-id]');
    // scroll down to the last block, then come back up with Shift+Tab: the browser brings each earlier block to the
    // top edge of the grid, which is exactly where the sticky header sits
    await blocks.last().focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Tab');
    const focused = page.locator(':focus');
    await expect(focused).toHaveAttribute('data-booking-id', /.+/);
    const region = page.getByRole('region', { name: /Calendar grid/ });
    expect(await region.evaluate((el) => el.scrollTop), 'the grid really scrolled').toBeGreaterThan(0);
    const header = (await page.locator('[data-grid-header]').first().boundingBox()) ?? { y: 0, height: 0 };
    expect(header.height, 'the sticky header was found').toBeGreaterThan(0);
    const axis = await page.locator('[data-grid-axis]').boundingBox();
    const box = await focused.boundingBox();
    expect(box?.y ?? 0, 'below the sticky header').toBeGreaterThanOrEqual(header.y + header.height - 1);
    expect(box?.x ?? 0, 'beside the sticky axis').toBeGreaterThanOrEqual((axis?.x ?? 0) + (axis?.width ?? 0) - 1);
  });

  test('the sheet names the people on a booking through the Contact read, caps at ten, and never names the ones it cannot see', async ({ browser }) => {
    const page = await open(browser);
    const people = Array.from({ length: 12 }, (_, i) => attendee(i + 1, i === 0 ? null : id('contact', i + 1)));
    const reads: string[] = [];
    await mockCalendar(page, { ...DATA, detail: bookingDetail(1, { attendees: people, attendee_count: 12, capacity: 12 }) }, {
      '/v1/contacts/:id': (route) => {
        const cid = new URL(route.request().url()).pathname.split('/').pop() ?? '';
        reads.push(cid);
        const n = Number(cid.slice(-3).replace(/^0+/, '') || '0');
        return json(contact(n, { id: cid, name: `Test Contact ${n}` }))(route);
      },
    });
    await goto(page);
    await page.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByText("Person you can't see")).toHaveCount(1);
    await expect(sheet.getByRole('link', { name: 'Test Contact 2' })).toHaveAttribute('href', `/contacts/${id('contact', 2)}`);
    await expect(sheet.getByRole('listitem')).toHaveCount(10);
    await expect(sheet.getByText('and 2 more')).toBeVisible();
    expect(reads.length, 'one read per named person, none for the null one or the ones past ten').toBe(9);
    // the names are on the page only: not in the address, the title or storage
    expect(page.url()).not.toContain('Contact');
    expect(await page.title()).not.toContain('Contact');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain('Test Contact');
  });

  test('a person whose Contact read is refused reads "Person you can\'t see"', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, { ...DATA, detail: bookingDetail(1, { attendees: [attendee(1, id('contact', 1))] }) }, { '/v1/contacts/:id': forbidden });
    await goto(page);
    await page.getByRole('button', { name: /Test cleaning, 09:00\s*–\s*09:30/ }).click();
    await expect(page.getByRole('dialog').getByText("Person you can't see")).toBeVisible();
    await expect(page.getByRole('dialog').getByRole('link')).toHaveCount(0);
  });

  test('a failed services, hours or closures call degrades the grid with a notice; resources or bookings stop it', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, DATA, {
      '/v1/scheduling/services': refuse(500, 'internal', 'x'),
      '/v1/scheduling/locations/:id/opening-hours': refuse(403, 'forbidden', 'x'),
      '/v1/scheduling/locations/:id/closures': refuse(500, 'internal', 'x'),
    });
    await page.goto('/calendar');
    await expect(page.locator('[data-state="degraded"]')).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: /Unknown service, 09:00\s*–\s*09:30/ })).toBeVisible();
    await expect(page.getByText('Hatched hours')).toHaveCount(0);
    await expect(page.getByText(/No opening hours are set/)).toHaveCount(0);
    await expect(page.locator('[data-state="not-permitted"]')).toHaveCount(0);
  });

  test('up to eight services get eight different colours', async ({ browser }) => {
    const page = await open(browser);
    const services = Array.from({ length: 8 }, (_, i) => service(i + 1, { name: `Test service ${i + 1}` }));
    const bookings = services.map((svc, i) =>
      booking(30 + i, {
        service_id: svc.id,
        starts_at: `2030-03-11T0${5 + Math.floor(i / 2)}:${i % 2 ? '30' : '00'}:00.000Z`,
        ends_at: `2030-03-11T0${5 + Math.floor(i / 2)}:${i % 2 ? '59' : '29'}:00.000Z`,
        resource_ids: [i % 2 ? CHAIR.id : DR.id],
      }),
    );
    await mockCalendar(page, { ...DATA, services, bookings });
    await goto(page);
    const colours = await page
      .getByRole('list', { name: 'Services shown' })
      .locator('li > span')
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).style.backgroundColor));
    expect(colours).toHaveLength(8);
    expect(new Set(colours).size).toBe(8);
  });

  test('moving to the next day keeps the grid on screen (no skeleton) while the next day loads', async ({ browser }) => {
    const page = await open(browser);
    let calls = 0;
    const answer: Answer = (route) => {
      calls++;
      return calls === 1 ? bookingsAnswer(DATA.bookings ?? [])(route) : slow(1500, bookingsAnswer([]))(route);
    };
    await mockCalendar(page, DATA, { '/v1/bookings': answer });
    await goto(page);
    await page.getByRole('button', { name: 'Next day' }).click();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    await expect(grid(page)).toBeVisible();
    await expect(page.getByText('No bookings on this day')).toBeVisible({ timeout: 8000 });
  });

  test('the Location chosen is remembered in memory across screens and reset by nothing in the address', async ({ browser }) => {
    const page = await open(browser);
    const second = { ...location1(), id: id('location', 2), name: 'Test Location Bandra', time_zone: 'Asia/Kolkata' };
    await mockCalendar(page, DATA, { '/v1/locations': page1c([location1(), second]) });
    await goto(page);
    await page.getByRole('button', { name: /Location/ }).filter({ hasText: 'Test Location Marina' }).last().click();
    await page.getByRole('option', { name: 'Test Location Bandra' }).click();
    await expect(page.getByText(/Times are on .*Kolkata|Times are on India/)).toBeVisible();
    await page.getByRole('link', { name: 'Today', exact: true }).click();
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await expect(page.getByText(/Times are on .*(Kolkata|India)/)).toBeVisible();
    expect(new URL(page.url()).search).toBe('');
  });
});

/* ---------------------------------------------------------------- the sync badge (M3-13) */

const SYNC_DATA: CalendarData = {
  ...DATA,
  bookings: [
    booking(1, { starts_at: '2030-03-11T05:00:00.000Z', ends_at: '2030-03-11T05:30:00.000Z', sync_state: 'waiting_for_unite' }), // 09:00 Dr
    booking(3, { starts_at: '2030-03-11T06:15:00.000Z', ends_at: '2030-03-11T06:45:00.000Z', sync_state: 'needs_attention' }), // 10:15 Dr
    booking(4, { starts_at: '2030-03-11T07:00:00.000Z', ends_at: '2030-03-11T07:30:00.000Z', sync_state: 'missing_in_external' }), // 11:00 Dr
    booking(7, { starts_at: '2030-03-11T08:00:00.000Z', ends_at: '2030-03-11T08:30:00.000Z', sync_state: 'in_sync' }), // 12:00 Dr
    booking(8, { starts_at: '2030-03-11T09:00:00.000Z', ends_at: '2030-03-11T09:30:00.000Z' }), // 13:00 Dr, no link (null)
  ],
};
const syncDetails = new Map(
  SYNC_DATA.bookings?.map((b) => [b.id, bookingDetail(0, { ...b, id: b.id })] as const),
);
const syncAnswers: Record<string, Answer> = {
  '/v1/bookings/:id': (route) => {
    const found = syncDetails.get(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    return found ? route.fulfill({ json: found }) : route.fulfill({ status: 404, json: {} });
  },
};
const sync = (page: Page, state: string) => page.locator(`[data-booking-id][data-sync="${state}"]`);

test.describe('the sync badge on bookings', () => {
  test('a block shows an icon, and its name and hover text carry the words, only when the booking is not in step with Unite', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, SYNC_DATA, syncAnswers);
    await goto(page);
    await expect(page.locator('[data-booking-id][data-sync]')).toHaveCount(3);
    await expect(sync(page, 'waiting_for_unite')).toHaveAccessibleName(/Test cleaning, 09:00\s*–\s*09:30, Test Dr One, Saved, waiting for Unite/);
    await expect(sync(page, 'needs_attention')).toHaveAccessibleName(/, Needs attention$/);
    await expect(sync(page, 'missing_in_external')).toHaveAccessibleName(/, Missing in Unite$/);
    // in step with Unite, and no link at all: nothing is said
    for (const hour of ['12:00', '13:00']) {
      const block = page.getByRole('button', { name: new RegExp(`Test cleaning, ${hour}`) });
      await expect(block).toBeVisible();
      await expect(block).not.toHaveAttribute('data-sync', /.+/);
      expect(await block.getAttribute('aria-label')).not.toMatch(/Unite|attention/i);
    }
    // an icon is drawn even where the words do not fit
    await expect(sync(page, 'waiting_for_unite').locator('svg')).toHaveCount(1);
    // the hover text is the full line, words included (it opens after the library's short delay)
    await page.getByRole('radio', { name: 'Day' }).hover(); // the pointer is in the page before it reaches a block
    await sync(page, 'missing_in_external').hover();
    await expect(page.getByRole('tooltip')).toContainText('Missing in Unite', { timeout: 8000 });
    await sync(page, 'needs_attention').hover();
    await expect(page.getByRole('tooltip')).toContainText('Needs attention', { timeout: 8000 });
  });

  for (const [state, words, help] of [
    ['waiting_for_unite', 'Saved, waiting for Unite', 'Tell the person only once Unite has confirmed it.'],
    ['needs_attention', 'Needs attention', 'Unite and the CRM disagree about this booking.'],
    ['missing_in_external', 'Missing in Unite', 'Unite did not list this booking the last time it was read.'],
  ] as const) {
    test(`the sheet shows "${words}" with help in plain words`, async ({ browser }) => {
      const page = await open(browser);
      await mockCalendar(page, SYNC_DATA, syncAnswers);
      await goto(page);
      await sync(page, state).click();
      const sheet = page.getByRole('dialog');
      await expect(sheet.locator(`[data-sync="${state}"]`)).toHaveText(words);
      await expect(sheet).toContainText(help);
      await expect(sheet.locator('[data-sync]')).toHaveCount(1);
    });
  }

  for (const state of ['needs_attention', 'missing_in_external'] as const) {
    test(`the sheet of a "${state}" booking links to the queue for a person who can open it`, async ({ browser }) => {
      const page = await open(browser);
      await mockCalendar(page, SYNC_DATA, {
        ...syncAnswers,
        '/v1/integrations/unite/attention': page1c([]),
      });
      await goto(page);
      await sync(page, state).click();
      const sheet = page.getByRole('dialog');
      const link = sheet.getByRole('link', { name: 'Open Needs attention' });
      await expect(link).toHaveAttribute('href', '/integrations/attention');
      await expect(sheet).not.toContainText('Ask a manager');
      await expect(sheet).not.toContainText('Settings, Integrations');
    });

    test(`the sheet of a "${state}" booking says to ask a manager when the person cannot open the queue (403)`, async ({ browser }) => {
      const page = await open(browser);
      await mockCalendar(page, SYNC_DATA, { ...syncAnswers, '/v1/integrations/unite/attention': forbidden });
      await goto(page);
      await sync(page, state).click();
      const sheet = page.getByRole('dialog');
      await expect(sheet).toContainText('Ask a manager to check it under Needs attention.');
      await expect(sheet.getByRole('link', { name: 'Open Needs attention' })).toHaveCount(0);
    });
  }

  test('a booking that is only waiting for Unite names no place to decide and asks nothing of the queue', async ({ browser }) => {
    const page = await open(browser);
    const asked: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.includes('/integrations/')) asked.push(r.url());
    });
    await mockCalendar(page, SYNC_DATA, syncAnswers);
    await goto(page);
    await sync(page, 'waiting_for_unite').click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.locator('[data-sync="waiting_for_unite"]')).toBeVisible();
    await expect(sheet).not.toContainText('Needs attention');
    expect(asked).toEqual([]);
  });

  test('the sheet of a booking in step with Unite, or with no link, has no sync line', async ({ browser }) => {
    const page = await open(browser);
    await mockCalendar(page, SYNC_DATA, syncAnswers);
    await goto(page);
    for (const hour of ['12:00', '13:00']) {
      await page.getByRole('button', { name: new RegExp(`Test cleaning, ${hour}`) }).click();
      const sheet = page.getByRole('dialog');
      await expect(sheet.getByText('Confirmed 1')).toBeVisible();
      await expect(sheet.locator('[data-sync]')).toHaveCount(0);
      await expect(sheet).not.toContainText('Unite');
      await page.keyboard.press('Escape');
    }
  });

  for (const scheme of ['light', 'dark'] as const) {
    for (const rtl of [false, true]) {
      test(`a11y and contrast with the badges: ${scheme}${rtl ? ' rtl' : ''}`, async ({ browser }) => {
        const page = await open(browser, { scheme, rtl });
        await mockCalendar(page, SYNC_DATA, syncAnswers);
        await goto(page);
        await expect(page.locator('[data-booking-id][data-sync]')).toHaveCount(3);
        const day = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        expect(day.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
        await page.screenshot({ path: `${SHOTS}/calendar-sync-${scheme}${rtl ? '-rtl' : ''}.png` }).catch(() => undefined);
        await sync(page, 'needs_attention').click();
        await expect(page.getByRole('dialog').locator('[data-sync]')).toBeVisible();
        await page.waitForTimeout(300);
        const sheet = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        expect(sheet.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
        await page.screenshot({ path: `${SHOTS}/calendar-sync-sheet-${scheme}${rtl ? '-rtl' : ''}.png` }).catch(() => undefined);
      });
    }
  }
});
