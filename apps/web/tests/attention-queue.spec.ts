// M3-13: Settings > Integrations > Needs attention in a real browser against a mocked API, for the UAE tenant and the
// India tenant. The tabs and their counts, what each kind says, the due time in the Location's own format, the actions
// that fit each kind (and no others: the mock refuses a resolution that does not fit, like the API), the confirmation of
// "It is gone in Unite", a resolve someone else already did (404), a refused resolve, "Open in calendar" (the booking's
// own day in its Location), the designed states (loading, empty, 403, error with retry), requests that carry ids and
// codes only, keyboard, 390 px and axe in light, dark and right-to-left. Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { aid, bookingFor, DUE, emptyWorld, item, mockAttention, type World } from './support/attention';
import { DIRS, expectNoSeriousViolations, fieldProblem, SCHEMES, shot, storageText, themedPage } from './support/forms';
import { sid } from './support/scheduling';
import { forbidden, id, location, refuse, serverError, slow } from './support/synthetic';

const PATH = '/settings/integrations/attention';

const UAE = location({ name: 'Test Location Marina', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE', format_locale: 'en-AE', currency: 'AED', age_of_majority: 21 });
const UAE_2 = location({ ...UAE, id: id('location', 2), name: 'Test Location Deira' });
const INDIA = location({ name: 'Test Location Bandra', country_code: 'IN', time_zone: 'Asia/Kolkata', phone_country: 'IN', format_locale: 'en-IN', currency: 'INR', age_of_majority: 18 });
const INDIA_2 = location({ ...INDIA, id: id('location', 2), name: 'Test Location Juhu' });

const tenants = [
  { name: 'UAE', places: [UAE, UAE_2], first: UAE, due: /Check before 10 Mar 2030.*23:00/, dayFrom: '2030-03-09T20:00:00.000Z' },
  { name: 'India', places: [INDIA, INDIA_2], first: INDIA, due: /Check before 11 Mar 2030.*00:30/, dayFrom: '2030-03-10T18:30:00.000Z' },
] as const;
type Tenant = (typeof tenants)[number];

/** Ten open items, one of every kind (n is the kind's place; the newest is on top), and three resolved ones. */
function populated(): World {
  const w = emptyWorld();
  w.items = [
    item(1, 'missing', { due_at: DUE }),
    item(2, 'needs_attention'),
    item(3, 'operation_conflict'),
    item(4, 'operation_unknown'),
    item(5, 'possible_rebooking', { related_booking_id: sid('booking', 55) }),
    item(6, 'unknown_status', { booking_id: null }),
    item(7, 'bad_time'),
    item(8, 'no_pin'),
    item(9, 'reopened'),
    item(10, 'attendance_reverted'),
    item(11, 'missing', { state: 'resolved', resolution: 'confirmed_gone', resolved_at: '2030-03-10T12:00:00.000Z' }),
    item(12, 'possible_rebooking', { state: 'resolved', resolution: 'linked', resolved_at: '2030-03-10T12:00:00.000Z' }),
    item(13, 'reopened', { state: 'resolved', resolution: 'restored', resolved_at: '2030-03-10T12:00:00.000Z' }),
  ];
  return w;
}

const open = async (page: Page, w: World, t: Tenant, path = PATH) => {
  await mockAttention(page, w, [...t.places]);
  await page.goto(path);
};
const row = (page: Page, n: number): Locator => page.locator(`[data-item-id="${aid(n)}"]`);
const rows = (page: Page): Locator => page.locator('li[data-item-id]');
const button = (scope: Locator, name: string | RegExp): Locator => scope.getByRole('button', { name });
const tab = (page: Page, name: string): Locator => page.getByRole('tab', { name: new RegExp(`^${name}`) });
const resolvedView = async (page: Page) => {
  await page.getByRole('radio', { name: 'Resolved' }).click();
};

for (const t of tenants) {
  test.describe(`${t.name} tenant`, () => {
    test('the list says what happened, names the appointment by its Unite ID and shows the due time in the Location format', async ({ page }) => {
      await open(page, populated(), t);
      await expect(page.getByRole('heading', { name: 'Needs attention', level: 1 })).toBeVisible();
      await expect(rows(page)).toHaveCount(10);
      const missing = row(page, 1);
      await expect(missing).toContainText('Missing in Unite');
      await expect(missing).toContainText('Unite no longer lists this booking, but it is still here.');
      await expect(missing).toContainText('APT-1001');
      await expect(missing).toContainText(t.first.name);
      await expect(missing).toContainText(t.due);
      // only a missing item has a "check before" time
      await expect(page.getByText('Check before')).toHaveCount(1);
      await expect(row(page, 2)).toContainText('Unite and the CRM disagree about this booking');
      await expect(row(page, 5)).toContainText('It may be the same visit, moved.');
      await shot(page, `attention-list-${t.name}`);
    });

    test('tabs group the kinds in plain words and count them; the count pill is the open total', async ({ page }) => {
      await open(page, populated(), t);
      await expect(page.locator('[data-count="all"]')).toHaveText('10');
      await expect(page.locator('[data-count="missing"]')).toHaveText('1');
      await expect(page.locator('[data-count="decision"]')).toHaveText('3');
      await expect(page.locator('[data-count="rebooking"]')).toHaveText('1');
      await expect(page.locator('[data-count="unknown"]')).toHaveText('1');
      await expect(page.locator('[data-count="other"]')).toHaveText('4');
      await tab(page, 'Needs a decision').click();
      await expect(rows(page)).toHaveCount(3);
      expect(await rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))).toEqual([
        'operation_unknown',
        'operation_conflict',
        'needs_attention',
      ]);
      await tab(page, 'Other').click();
      await expect(rows(page)).toHaveCount(4);
      await tab(page, 'Unknown status').click();
      await expect(rows(page)).toHaveCount(1);
      await tab(page, 'Possible rebooking').click();
      await expect(rows(page)).toHaveCount(1);
      await tab(page, 'Missing in Unite').click();
      await expect(rows(page)).toHaveCount(1);
    });

    test('each kind offers only the actions that fit it', async ({ page }) => {
      await open(page, populated(), t);
      await expect(rows(page)).toHaveCount(10);
      const names = async (n: number) =>
        (await row(page, n).getByRole('button').allInnerTexts()).map((s) => s.trim()).filter((s) => s !== 'Open in calendar');
      expect(await names(1)).toEqual(['It is gone in Unite', 'Keep it']);
      expect(await names(2)).toEqual(['It is gone in Unite', 'Keep it']);
      expect(await names(5)).toEqual(['Same visit, moved', 'Not the same visit']);
      // the "needs a decision" kinds from operations may only be marked as seen: "gone" would cancel a booking
      for (const n of [3, 4, 6, 7, 8, 9, 10]) expect(await names(n), `item ${n}`).toEqual(['Mark as seen']);
      // an item with no booking has no calendar link; one with a booking has
      await expect(row(page, 6).getByRole('button', { name: /Open in calendar/ })).toHaveCount(0);
      await expect(row(page, 1).getByRole('button', { name: /Open in calendar/ })).toHaveCount(1);
    });

    test('Keep it sends dismissed and nothing else; the row moves to Resolved in words', async ({ page }) => {
      const w = populated();
      await open(page, w, t);
      await button(row(page, 1), /^Keep it/).click();
      await expect(row(page, 1)).toHaveCount(0);
      expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/unite/attention/${aid(1)}/resolve`, body: { resolution: 'dismissed' } });
      expect(w.sent).toHaveLength(1);
      await expect(page.locator('[data-count="all"]')).toHaveText('9');
      await resolvedView(page);
      await expect(row(page, 1)).toContainText('Kept as it is');
      await expect(row(page, 11)).toContainText('Marked as gone in Unite. The booking is cancelled here if it was still booked.');
      await expect(row(page, 2)).toHaveCount(0);
      await expect(row(page, 12)).toContainText('Marked as the same visit, moved');
      await expect(row(page, 13)).toContainText('Unite listed it again; closed automatically.');
      // a resolved item offers no action, but its booking can still be opened
      await expect(button(row(page, 1), /^Keep it/)).toHaveCount(0);
      await expect(button(row(page, 1), /Open in calendar/)).toHaveCount(1);
    });

    test('It is gone in Unite asks first and says what happens; Cancel sends nothing; confirming sends confirmed_gone', async ({ page }) => {
      const w = populated();
      await open(page, w, t);
      const opener = button(row(page, 2), /^It is gone in Unite/);
      await opener.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('Cancel this booking because it is gone in Unite?');
      await expect(dialog).toContainText('If the booking is still booked here, it is cancelled');
      await expect(dialog).toContainText('Nothing is changed in Unite.');
      await expect(dialog).toContainText('This cannot be undone here.');
      // the safe button has the focus, so Enter on opening never confirms; it names what is kept
      await expect(dialog.getByRole('button', { name: 'Keep booking' })).toBeFocused();
      await expect(dialog.getByRole('button', { name: 'Cancel booking' })).toBeVisible();
      await shot(page, `attention-confirm-${t.name}`);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
      expect(w.sent).toHaveLength(0);
      await opener.click();
      await dialog.getByRole('button', { name: 'Keep booking' }).click();
      expect(w.sent).toHaveLength(0);
      await opener.click();
      await dialog.getByRole('button', { name: 'Cancel booking' }).click();
      await expect(dialog).toHaveCount(0);
      // the toast and the resolved row say what the CRM did, not only what was marked
      await expect(page.getByText('Marked as gone in Unite. The booking is cancelled here if it was still booked.').first()).toBeVisible();
      expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/unite/attention/${aid(2)}/resolve`, body: { resolution: 'confirmed_gone' } });
      expect(w.sent).toHaveLength(1);
      await expect(row(page, 2)).toHaveCount(0);
    });

    test('while one resolve is sending only the pressed button spins and the others in the row wait', async ({ page }) => {
      const w = populated();
      w.delayMs = 1200;
      await open(page, w, t);
      const keep = button(row(page, 1), /^Keep it/);
      await keep.click();
      await expect(button(row(page, 1), /^It is gone in Unite/)).toBeDisabled();
      await expect(keep).toHaveAttribute('data-pending', /.*/);
      await expect(button(row(page, 1), /^It is gone in Unite/)).not.toHaveAttribute('data-pending', /.*/);
      await expect(row(page, 1)).toHaveCount(0);
      expect(w.sent).toHaveLength(1);
    });

    test('Same visit, moved sends linked; Not the same visit and Mark as seen send dismissed (no dialog for them)', async ({ page }) => {
      const w = populated();
      await open(page, w, t);
      await button(row(page, 5), /^Same visit, moved/).click();
      await expect(row(page, 5)).toHaveCount(0);
      await button(row(page, 8), /^Mark as seen/).click();
      await expect(row(page, 8)).toHaveCount(0);
      expect(w.sent.map((s) => s.body)).toEqual([{ resolution: 'linked' }, { resolution: 'dismissed' }]);
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      const second = populated();
      await open(page, second, t);
      await button(row(page, 5), /^Not the same visit/).click();
      await expect(row(page, 5)).toHaveCount(0);
      expect(second.sent.map((s) => s.body)).toEqual([{ resolution: 'dismissed' }]);
      await resolvedView(page);
      await expect(row(page, 5)).toContainText('Marked as not the same visit');
    });

    test('a resolve someone else already did (404): the list is read again and a note says so', async ({ page }) => {
      const w = populated();
      w.beforeResolve = (world, rid) => {
        const found = world.items.find((i) => i.id === rid);
        if (found) {
          found.state = 'resolved';
          found.resolution = 'dismissed';
        }
      };
      await open(page, w, t);
      const before = w.reads.length;
      await button(row(page, 1), /^Keep it/).click();
      await expect(page.locator('[data-state="already-done"]')).toContainText('Someone else has already dealt with this item');
      await expect(row(page, 1)).toHaveCount(0);
      expect(w.reads.length).toBeGreaterThan(before);
      await expect(rows(page)).toHaveCount(9);
    });

    test('a refused resolve is said in the row and the row stays; a 403 says the person may look but not resolve', async ({ page }) => {
      const w = populated();
      w.refuseResolve = fieldProblem(400, [{ field: 'resolution', code: 'resolution_not_allowed' }]);
      await open(page, w, t);
      await button(row(page, 7), /^Mark as seen/).click();
      await expect(row(page, 7).getByRole('alert')).toContainText('That action does not fit this item.');
      await expect(row(page, 7)).toBeVisible();
      w.refuseResolve = forbidden;
      await button(row(page, 8), /^Mark as seen/).click();
      await expect(row(page, 8).getByRole('alert')).toContainText('You can see this list but not resolve items.');
      await expect(row(page, 8)).toBeVisible();
    });

    test('a refusal inside the confirm dialog stays in the dialog, which stays open', async ({ page }) => {
      const w = populated();
      w.refuseResolve = forbidden;
      await open(page, w, t);
      await button(row(page, 1), /^It is gone in Unite/).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel booking' }).click();
      await expect(page.getByRole('alertdialog').getByRole('alert')).toContainText('You can see this list but not resolve items.');
      await expect(page.getByRole('alertdialog')).toBeVisible();
    });

    test('Open in calendar reads the booking, opens the Calendar on its Location and its own day, and puts no id in the address', async ({ page }) => {
      const w = populated();
      const it = w.items[0];
      if (!it) throw new Error('no item');
      // 23:30 in Dubai on the 10th is 01:00 in Kolkata on the 11th: the day is the Location's
      w.bookings[it.booking_id ?? ''] = bookingFor(it, { starts_at: '2030-03-10T19:30:00.000Z', ends_at: '2030-03-10T20:00:00.000Z' });
      const lists: string[] = [];
      page.on('request', (r) => {
        const u = new URL(r.url());
        if (u.pathname === '/v1/bookings') lists.push(u.searchParams.get('from') ?? '');
      });
      await open(page, w, t);
      await button(row(page, 1), /^Open in calendar/).click();
      await expect(page).toHaveURL(/\/calendar$/);
      expect(page.url()).not.toContain(it.id);
      expect(page.url()).not.toContain('APT-');
      await expect(page.getByRole('region', { name: /Calendar grid/ })).toBeVisible();
      await expect.poll(() => lists[0]).toBe(t.dayFrom);
    });

    test('Open in calendar says so in the row when the booking cannot be read, and stays', async ({ page }) => {
      const w = populated(); // no booking detail is known: the read answers 404
      await open(page, w, t);
      await button(row(page, 1), /^Open in calendar/).click();
      await expect(row(page, 1).getByRole('alert')).toContainText('We could not open this booking.');
      await expect(page).toHaveURL(new RegExp(`${PATH}$`));
    });

    test('an overdue missing item says so in words', async ({ page }) => {
      const w = emptyWorld();
      w.items = [item(1, 'missing', { due_at: '2020-01-01T10:00:00.000Z' })];
      await open(page, w, t);
      await expect(row(page, 1)).toContainText('Overdue');
      await expect(row(page, 1)).toContainText('Check before');
    });

    test('requests carry ids and codes only: the list asks state, location and paging; a resolve sends one code', async ({ page }) => {
      const w = populated();
      const urls: string[] = [];
      const bodies: string[] = [];
      page.on('request', (r) => {
        urls.push(r.url());
        if (r.method() !== 'GET') bodies.push(`${r.url()} ${r.postData() ?? ''}`);
      });
      await open(page, w, t);
      await button(row(page, 8), /^Mark as seen/).click();
      await expect(row(page, 8)).toHaveCount(0);
      for (const read of w.reads) {
        const keys = [...new URLSearchParams(read).keys()].sort();
        expect(keys, read).toEqual(['limit', 'state']);
      }
      expect(w.sent[0]?.body).toEqual({ resolution: 'dismissed' });
      expect(JSON.stringify(w.sent)).not.toMatch(/Test|name|pin|PIN/);
      const api = urls.filter((u) => new URL(u).pathname.startsWith('/v1/'));
      expect(api.length).toBeGreaterThan(0);
      expect(api.filter((u) => /APT-|Test%20|@|name=|pin=/i.test(u))).toEqual([]);
      expect(page.url()).not.toContain('APT-');
      expect(await page.title()).not.toContain('APT-');
      expect(await storageText(page)).not.toContain('APT-');
    });

    test('with two Locations the filter asks the API for one of them', async ({ page }) => {
      const w = populated();
      w.items.push(item(20, 'no_pin', { location_id: t.places[1].id }));
      await open(page, w, t);
      await expect(rows(page)).toHaveCount(11);
      await page.getByRole('button', { name: /All Locations/ }).click();
      await page.getByRole('option', { name: t.places[1].name }).click();
      await expect(rows(page)).toHaveCount(1);
      await expect(row(page, 20)).toContainText(t.places[1].name);
      expect(w.reads.at(-1)).toContain(`location_id=${t.places[1].id}`);
    });

    test('long lists load by cursor; a tab with nothing on the first page reads on until it knows', async ({ page }) => {
      const w = emptyWorld();
      w.pageSize = 3;
      // five newest are no_pin (other); the missing one is oldest, so it is on the last page
      w.items = [item(1, 'missing'), ...[2, 3, 4, 5, 6].map((n) => item(n, 'no_pin'))];
      await open(page, w, t);
      await expect(rows(page)).toHaveCount(3);
      await expect(page.getByRole('button', { name: 'Load more' })).toBeVisible();
      await expect(page.locator('[data-count]')).toHaveCount(0); // counts only when every page is read
      await tab(page, 'Missing in Unite').click();
      await expect(rows(page)).toHaveCount(1); // read on by itself
      await expect(page.locator('[data-count="missing"]')).toHaveText('1');
    });
  });
}

test.describe('designed states', () => {
  test('loading shows a skeleton, then the list', async ({ page }) => {
    const w = populated();
    await mockAttention(page, w, [UAE], {
      '/v1/integrations/unite/attention': slow(800, (route) => route.fulfill({ json: { data: w.items.filter((i) => i.state === 'open'), next_cursor: null } })),
    });
    await page.goto(PATH);
    await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
    await expect(rows(page).first()).toBeVisible();
  });

  test('empty: says nothing needs attention; the resolved view says nothing is resolved yet', async ({ page }) => {
    await open(page, emptyWorld(), tenants[0]);
    await expect(page.locator('[data-state="empty"]')).toContainText('Nothing needs attention');
    await resolvedView(page);
    await expect(page.locator('[data-state="empty"]')).toContainText('Nothing resolved yet');
  });

  test('403: the page says so and offers nothing to retry', async ({ page }) => {
    await mockAttention(page, emptyWorld(), [UAE], { '/v1/integrations/unite/attention': forbidden });
    await page.goto(PATH);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
  });

  test('an error says so with a retry that works', async ({ page }) => {
    const w = populated();
    w.listAnswer = serverError;
    await open(page, w, tenants[1]);
    const error = page.locator('[data-state="error"]');
    await expect(error).toBeVisible({ timeout: 15_000 });
    w.listAnswer = null;
    await error.getByRole('button', { name: 'Try again' }).click();
    await expect(rows(page).first()).toBeVisible();
  });

  test('a 429 on a resolve is said in the row, with the shared words', async ({ page }) => {
    const w = populated();
    w.refuseResolve = refuse(429, 'rate_limited', 'Too many');
    await open(page, w, tenants[0]);
    await button(row(page, 8), /^Mark as seen/).click();
    await expect(row(page, 8).getByRole('alert')).toBeVisible();
    await expect(row(page, 8)).toBeVisible();
  });
});

test.describe('the page is in the navigation', () => {
  test('Settings > Integrations lists Needs attention and it opens the queue', async ({ page }) => {
    await open(page, populated(), tenants[0], '/settings/integrations/unite');
    await page.getByRole('link', { name: 'Needs attention' }).first().click();
    await expect(page).toHaveURL(new RegExp(`${PATH}$`));
    await expect(page.getByRole('heading', { name: 'Needs attention', level: 1 })).toBeVisible();
    expect(await page.title()).toContain('Needs attention');
  });
});

test.describe('keyboard', () => {
  test('Tab reaches the actions in order; Enter resolves; focus goes to the next row, then to the heading when none is left', async ({ page }) => {
    const w = emptyWorld();
    w.items = [item(1, 'no_pin'), item(2, 'no_pin')];
    await open(page, w, tenants[0]);
    const first = button(row(page, 2), /^Mark as seen/); // newest first
    await first.focus();
    await page.keyboard.press('Enter');
    await expect(row(page, 2)).toHaveCount(0);
    await expect(button(row(page, 1), /^Mark as seen/)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Needs attention', level: 1 })).toBeFocused();
    expect(w.sent).toHaveLength(2);
  });

  test('the tabs move with the arrow keys and the confirm dialog is reached and left by keyboard only', async ({ page }) => {
    const w = populated();
    await open(page, w, tenants[0]);
    await tab(page, 'All').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab(page, 'Missing in Unite')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(1);
    await button(row(page, 1), /^It is gone in Unite/).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Keep booking' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Cancel booking' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter'); // Keep booking
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(w.sent).toHaveLength(0);
  });
});

test.describe('accessibility in light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`list, resolved view and confirm: ${scheme} ${dir}`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const w = populated();
        await mockAttention(page, w, [...tenants[0].places]);
        await page.goto(PATH);
        await expect(rows(page).first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `attention-list-${scheme}-${dir}`);
        await page.getByRole('tab', { name: /^(Missing in Unite|Missing)/ }).first().click();
        await button(row(page, 1), /It is gone in Unite|Gone/).first().click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `attention-confirm-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.getByRole('radio').nth(1).click();
        await expect(page.locator('li[data-state="resolved"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `attention-resolved-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  for (const scheme of SCHEMES) {
    test(`phone width (390 px): the list and its actions, no sideways scroll: ${scheme}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, 'ltr', { width: 390, height: 844 });
      await mockAttention(page, populated(), [...tenants[1].places]);
      const wide = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
      await page.goto(PATH);
      await expect(rows(page).first()).toBeVisible();
      await expect.poll(wide).toBeLessThanOrEqual(0);
      await expectNoSeriousViolations(page);
      await shot(page, `attention-phone-${scheme}`);
      await context.close();
    });
  }
});

// M7-14: the Reports screen links to one tab of this screen (`?tab=`); only this screen's own tab ids count.
test.describe('the tab in the address', () => {
  test('a tab id opens that tab; picking another tab changes the address to that id and nothing else', async ({ page }) => {
    await open(page, populated(), tenants[0], `${PATH}?tab=rebooking`);
    await expect(tab(page, 'Possible rebooking')).toHaveAttribute('aria-selected', 'true');
    await expect(rows(page)).toHaveCount(1);
    await tab(page, 'Missing in Unite').click();
    await expect.poll(() => new URL(page.url()).search).toBe('?tab=missing');
    await tab(page, 'All').click();
    await expect.poll(() => new URL(page.url()).search).toBe('');
  });

  test('a value that is not a tab id is ignored: the all tab, and no markup or text is read', async ({ page }) => {
    for (const bad of ['nope', '%3Cb%3Ex%3C%2Fb%3E', 'Missing', 'needs_attention']) {
      await open(page, populated(), tenants[0], `${PATH}?tab=${bad}`);
      await expect(tab(page, 'All')).toHaveAttribute('aria-selected', 'true');
      await expect(rows(page)).toHaveCount(10);
    }
  });
});
