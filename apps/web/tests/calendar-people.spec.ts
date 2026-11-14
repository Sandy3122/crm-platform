// M2-12: the people on a group booking, in the booking sheet, in a real browser. API mocked with synthetic data
// (tests/support/people.ts keeps the attendees and applies the API's rules). The clock is pinned to Monday 11 March
// 2030, 12:00 in Dubai. The sheet itself is calendar.spec.ts; moving a booking is calendar-move.spec.ts.
import AxeBuilder from '@axe-core/playwright';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import { type Call, contactsServer, peopleServer, type PeopleOptions } from './support/people';
import { attendee, booking, bookingDetail, mockCalendar, resource, service } from './support/scheduling';
import { type Answer, refuse } from './support/synthetic';

const NOW = new Date('2030-03-11T08:00:00.000Z'); // Monday, 12:00 in Dubai
const SHOTS = 'screenshots';

const CHAIR = resource(2, { name: 'Test Chair Two' });
const CLASS = service(2, { name: 'Test group class', group_capacity: 4 });
const contacts = contactsServer(60);
const cid = (n: number) => contacts.idOf(n);

type Status = Parameters<typeof attendee>[2];
/** A person on the booking: `person(1, 'booked')` is Test Contact 1. */
const person = (n: number, status: Status = 'booked', over: { overbooked?: boolean } = {}) => ({
  ...attendee(n, cid(n), status),
  ...over,
});

const groupDetail = (people: ReturnType<typeof person>[], over: Parameters<typeof bookingDetail>[1] = {}) =>
  bookingDetail(2, {
    service_id: CLASS.id,
    starts_at: '2030-03-11T06:00:00.000Z',
    ends_at: '2030-03-11T07:00:00.000Z', // Mon 10:00-11:00 Chair
    resource_ids: [CHAIR.id],
    capacity: 4,
    attendees: people,
    attendee_count: people.filter((p) => p.status !== 'cancelled').length,
    ...over,
  });

async function open(
  browser: Browser,
  opts: {
    scheme?: 'light' | 'dark';
    rtl?: boolean;
    viewport?: { width: number; height: number };
    motion?: 'reduce' | 'no-preference';
  } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    reducedMotion: opts.motion ?? 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  return page;
}

/** The calendar with the group booking's sheet open. */
async function openSheet(
  browser: Browser,
  people: ReturnType<typeof person>[],
  opts: PeopleOptions & {
    scheme?: 'light' | 'dark';
    rtl?: boolean;
    viewport?: { width: number; height: number };
    motion?: 'reduce' | 'no-preference';
    contacts?: ReturnType<typeof contactsServer>;
    detail?: Parameters<typeof bookingDetail>[1];
    over?: Record<string, Answer>;
  } = {},
) {
  const page = await open(browser, opts);
  const server = peopleServer(groupDetail(people, opts.detail), opts);
  const list = opts.contacts ?? contactsServer(60);
  await mockCalendar(page, server.data({ services: [service(1), CLASS], resources: [resource(1), CHAIR] }), {
    ...server.routes,
    ...list.routes,
    ...opts.over,
  });
  await page.goto('/calendar', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Test group class, 10:00/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Test group class' });
  await expect(sheet).toBeVisible();
  return { page, server, list, sheet };
}

const row = (sheet: Locator, n: number) => sheet.getByRole('listitem').filter({ hasText: `Test Contact ${n}` });
const live = (sheet: Locator) => sheet.getByRole('status').filter({ hasText: /\S/ });
/** React Aria announces a pressed pending button in a live log and removes it a moment later; when that button has left the page by then (Remove on the person who is now the last one) the leftover has no name, so axe waits for it to go. */
const announcerGone = (page: Page) => expect(page.locator('[role="log"] [role="img"]')).toHaveCount(0, { timeout: 10000 });
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const only = (calls: Call[]) => {
  expect(calls).toHaveLength(1);
  return calls[0] as Call;
};

/**
 * The last-person refusal: the screen shows two people, but the other one was already removed on the server (so Remove
 * is still on the row when it is pressed, and the API refuses). The sheet is then open with the alert showing.
 */
async function lastPersonRefused(browser: Browser, opts: PeopleOptions & { scheme?: 'light' | 'dark'; rtl?: boolean } = {}) {
  const set = await openSheet(browser, [person(1, 'confirmed'), person(2, 'booked')], opts);
  const other = set.server.detail.attendees[1];
  if (other) other.status = 'cancelled'; // removed elsewhere
  await set.sheet.getByRole('button', { name: 'Remove, Test Contact 1' }).click();
  await expect(set.sheet.getByRole('alert')).toBeFocused();
  return set;
}

/* ---------------------------------------------------------------- what each status offers */

test.describe('the buttons of a row follow the person\'s status', () => {
  test('booked: Confirm, Mark attended, Mark no-show, Remove; confirmed: no Confirm; attended, no-show and removed: none', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [
      person(1, 'booked'),
      person(2, 'confirmed'),
      person(3, 'attended'),
      person(4, 'no_show'),
      person(5, 'cancelled'),
    ]);
    const names = async (n: number) =>
      (await row(sheet, n).getByRole('button').evaluateAll((els) => els.map((e) => e.textContent?.trim()))) as string[];
    await expect(row(sheet, 1)).toBeVisible();
    expect(await names(1)).toEqual(['Confirm', 'Mark attended', 'Mark no-show', 'Remove']);
    expect(await names(2)).toEqual(['Mark attended', 'Mark no-show', 'Remove']);
    expect(await names(3)).toEqual([]);
    expect(await names(4)).toEqual([]);
    expect(await names(5)).toEqual([]);
    // each button says who it is for, starting with its visible words
    await expect(sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Remove, Test Contact 2' })).toBeVisible();
    // the statuses are in words, and a removed person is muted
    await expect(row(sheet, 3)).toContainText('Attended');
    await expect(row(sheet, 4)).toContainText('No-show');
    await expect(row(sheet, 5)).toContainText('Removed');
    await expect(sheet.getByText('Booked 1 · Confirmed 1 · Attended 1 · No-show 1 · Removed 1')).toBeVisible();
  });

  test('everyone marked attended: the Attendance line says so plainly while the status stays Booked', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [person(1, 'attended'), person(2, 'attended'), person(3, 'attended')]);
    await expect(sheet.getByText('Attended 3 of 3')).toBeVisible();
    await expect(sheet.getByText('Booked', { exact: true }).first()).toBeVisible(); // the booking's own status is unchanged
  });

  test('a person the caller cannot see still has the actions, named without a name', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [{ ...attendee(1, null, 'booked') }]);
    await expect(sheet.getByRole('button', { name: "Mark attended, Person you can't see" })).toBeVisible();
  });

  test('a cancelled booking is read only: no actions, no Add person, no Move; people are muted', async ({ browser }) => {
    const page = await open(browser);
    const server = peopleServer(groupDetail([person(1, 'cancelled'), person(2, 'attended')], { status: 'cancelled' }));
    await mockCalendar(page, { ...server.data({ services: [service(1), CLASS], resources: [resource(1), CHAIR] }), bookings: [{ ...booking(2, { status: 'cancelled', service_id: CLASS.id, starts_at: '2030-03-11T06:00:00.000Z', ends_at: '2030-03-11T07:00:00.000Z', resource_ids: [CHAIR.id], capacity: 4 }) }] }, { ...server.routes, ...contacts.routes });
    await page.goto('/calendar', { waitUntil: 'networkidle' });
    await page.getByText('Show cancelled').click();
    await page.getByRole('button', { name: /Test group class, 10:00/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Test group class' });
    await expect(row(sheet, 1)).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Confirm|Mark|Remove|Add person|Move|Cancel booking/ })).toHaveCount(0);
    await expect(sheet.getByText('Cancelled').first()).toBeVisible();
    await expect(sheet.getByText('Attended 1 · Cancelled 1')).toBeVisible(); // "Cancelled" once the booking itself is
  });

  test('a booking for one person has no Add person', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [person(1, 'booked')], { detail: { capacity: 1 } });
    await expect(row(sheet, 1)).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Add person' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' })).toBeVisible();
  });

  test('the over capacity tag shows on an overbooked person, in words', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked', { overbooked: true })]);
    await expect(row(sheet, 2).getByText('Over capacity')).toBeVisible();
    await expect(row(sheet, 1).getByText('Over capacity')).toHaveCount(0);
  });
});

/* ---------------------------------------------------------------- the four actions on a person */

const ACTIONS = [
  { name: 'Confirm', path: 'confirm', done: 'Test Contact 1 confirmed', status: 'Confirmed', from: 'booked' as const },
  { name: 'Mark attended', path: 'attended', done: 'Test Contact 1 marked attended', status: 'Attended', from: 'booked' as const },
  { name: 'Mark no-show', path: 'no-show', done: 'Test Contact 1 marked no-show', status: 'No-show', from: 'confirmed' as const },
  { name: 'Remove', path: 'cancel', done: 'Test Contact 1 removed from the booking', status: 'Removed', from: 'booked' as const },
];

test.describe('an action on a person', () => {
  for (const a of ACTIONS) {
    test(`${a.name}: one POST to /attendees/{id}/${a.path} with no body and a key, the list and the block read again, announced`, async ({ browser }) => {
      const { page, server, sheet } = await openSheet(browser, [person(1, a.from), person(2, 'booked')]);
      const block = page.getByRole('button', { name: /Test group class, 10:00.*2 of 4/ });
      await expect(block).toBeVisible();
      await sheet.getByRole('button', { name: `${a.name}, Test Contact 1` }).click();
      await expect(live(sheet)).toHaveText(new RegExp(a.done));
      const call = only(server.calls);
      expect(call.action).toBe(a.path);
      expect(call.attendeeId).toBe(server.detail.attendees[0]?.id);
      expect(call.body, 'nothing is sent in the body').toBeUndefined();
      expect(call.key).toMatch(KEY);
      expect(call.ifMatch).toBeNull();
      await expect(row(sheet, 1)).toContainText(a.status);
      // the booking was read again: the block (list) and the sheet's count (detail) follow
      const expected = a.path === 'cancel' ? 1 : 2;
      await expect(sheet.getByText(`${expected} of 4`)).toBeVisible();
      if (a.path === 'cancel') await expect(page.getByRole('button', { name: /Test group class, 10:00.*1 of 4/ })).toHaveCount(1);
    });
  }

  test('a second press while it runs sends nothing more, and a press on another row does not send either', async ({ browser }) => {
    const { server, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { delayMs: 500 });
    const first = sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' });
    await first.click();
    await first.click({ force: true });
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 2' }).click({ force: true });
    await expect(row(sheet, 1)).toContainText('Attended');
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.attendeeId).toBe(server.detail.attendees[0]?.id);
  });

  test('focus: after Confirm it is on the same row\'s next action; after Mark attended, on the row, never on the page', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { detail: { capacity: 4 } });
    await sheet.getByRole('button', { name: 'Confirm, Test Contact 1' }).click();
    await expect(sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' })).toBeFocused();
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' }).click();
    await expect(row(sheet, 1)).toBeFocused();
    await expect(row(sheet, 1)).toContainText('Attended');
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('LI');
  });

  test('keyboard only: Tab to the button, Enter marks attended, focus lands on the row', async ({ browser }) => {
    const { server, sheet } = await openSheet(browser, [person(1, 'confirmed')]);
    const attended = sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' });
    await attended.focus();
    await expect(attended).toBeFocused();
    await attended.press('Enter');
    await expect.poll(() => server.calls.length).toBe(1);
    await expect(row(sheet, 1)).toBeFocused();
  });
});

/* ---------------------------------------------------------------- refusals */

test.describe('refusals of an action', () => {
  test('the person was already marked elsewhere: plain words in an alert that takes focus, and the row shows the real state', async ({ browser }) => {
    const { server, sheet } = await openSheet(browser, [person(1, 'booked')]);
    const confirm = sheet.getByRole('button', { name: 'Confirm, Test Contact 1' });
    await expect(confirm).toBeVisible();
    const who = server.detail.attendees[0];
    if (who) who.status = 'attended'; // someone else marked them: this screen is out of date
    await confirm.click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('That cannot be done now. The list shows the latest state.');
    await expect(alert).toBeFocused();
    await expect(row(sheet, 1)).toContainText('Attended');
    await expect(row(sheet, 1).getByRole('button')).toHaveCount(0);
  });

  test('a Location kept in another system answers 422: the words are the generic ones, in an alert that takes focus', async ({ browser }) => {
    const { server, sheet } = await openSheet(browser, [person(1, 'booked')], {
      refuse: () => refuse(422, 'field_owned_by_external_system', 'Owned elsewhere'),
    });
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('This Location’s bookings are kept in another system, so they cannot be changed here. Change them there.');
    await expect(alert).toBeFocused();
    expect(alert).not.toContainText(/unite/i);
    await expect(row(sheet, 1)).toContainText('Booked');
    expect(server.calls).toHaveLength(1);
  });

  test('removing the last person: plain words, an inline "Cancel the booking instead", a form with a reason, one POST to /cancel, then read only', async ({ browser }) => {
    const { page, server, sheet } = await lastPersonRefused(browser);
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('This is the last person on the booking, so they cannot be removed.');
    await expect(alert).toBeFocused();
    expect(only(server.calls).action).toBe('cancel');
    await expect(row(sheet, 1)).toContainText('Confirmed'); // nothing changed
    await expect(row(sheet, 1).getByRole('button', { name: /Remove/ }), 'the booking was read again: the last person has no Remove').toHaveCount(0);
    await alert.getByRole('button', { name: 'Cancel the booking instead' }).click();

    const form = page.getByRole('dialog', { name: 'Cancel booking' });
    await expect(form.getByLabel('Reason')).toBeFocused();
    await form.getByRole('button', { name: 'Cancel booking' }).click(); // no reason yet
    await expect(form.getByText('Give a reason.', { exact: true })).toBeVisible();
    await expect(form.getByLabel('Reason')).toBeFocused();
    expect(server.calls, 'nothing sent without a reason').toHaveLength(1);
    await form.getByLabel('Reason').fill('The family cannot come');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect.poll(() => server.calls.length).toBe(2);
    const call = server.calls[1] as Call;
    expect(call.action).toBe('cancel-booking');
    expect(call.body).toEqual({ reason: 'The family cannot come' });
    expect(call.key).toMatch(KEY);
    expect(call.key).not.toBe(server.calls[0]?.key);
    await expect(form).toHaveCount(0);
    // read only now: the status says cancelled, no actions, no Move, and the old refusal is gone
    await expect(sheet.getByRole('alert')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: /Remove|Mark|Confirm|Add person|Move/ })).toHaveCount(0);
    await expect(sheet.getByText('Cancelled').first()).toBeVisible();
    await expect(live(sheet)).toHaveText(/Booking cancelled/);
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeFocused();
  });

  test('the cancel form: "Keep booking" closes it and sends nothing; Escape too; a refusal shows in the form', async ({ browser }) => {
    const { page, server, sheet } = await lastPersonRefused(browser, {
      refuse: (call) => (call.action === 'cancel-booking' ? refuse(422, 'field_owned_by_external_system', 'x') : undefined),
    });
    await sheet.getByRole('alert').getByRole('button', { name: 'Cancel the booking instead' }).click();
    const form = page.getByRole('dialog', { name: 'Cancel booking' });
    await form.getByRole('button', { name: 'Keep booking' }).click();
    await expect(form).toHaveCount(0);
    expect(server.calls).toHaveLength(1); // only the refused Remove
    await sheet.getByRole('alert').getByRole('button', { name: 'Cancel the booking instead' }).click();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await sheet.getByRole('alert').getByRole('button', { name: 'Cancel the booking instead' }).click();
    await form.getByLabel('Reason').fill('Test reason');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect(form.getByRole('alert')).toContainText('kept in another system');
    await expect(form.getByRole('alert')).toBeFocused();
  });
});

/* ---------------------------------------------------------------- adding a person */

const picker = (page: Page) => page.getByRole('dialog', { name: 'Add person' });

test.describe('Add person', () => {
  test('lists the Contacts 25 at a time with Load more, without the people already on the booking', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    const options = dialog.getByRole('option');
    await expect(options).toHaveCount(23); // 25 loaded, minus Test Contact 1 and 2
    await expect(dialog.getByText('25 people loaded')).toBeVisible();
    await expect(dialog.getByRole('option', { name: 'Test Contact 1', exact: true })).toHaveCount(0);
    expect(list.urls.map((u) => [u.searchParams.get('limit'), u.searchParams.get('cursor')])).toEqual([['25', null]]);
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await expect(options).toHaveCount(48);
    await expect(dialog.getByText('50 people loaded')).toBeVisible();
    expect(list.urls.map((u) => u.searchParams.get('cursor')).at(-1)).toBe('cursor-25');
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await expect(dialog.getByText('60 people loaded')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  });

  test('the filter narrows the loaded rows in the browser: no request is sent and the text is in no address', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await expect(dialog.getByRole('option').first()).toBeVisible();
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    const before = list.urls.length;
    await dialog.getByLabel('Filter by name').fill('Contact 17');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await expect(dialog.getByRole('option', { name: 'Test Contact 17' })).toBeVisible();
    await dialog.getByLabel('Filter by name').fill('nobody here');
    await expect(dialog.getByText('Nobody loaded matches that name.')).toBeVisible();
    await dialog.getByLabel('Filter by name').fill('Contact 17');
    await page.waitForTimeout(300);
    expect(list.urls.length).toBe(before);
    expect(requests.filter((u) => /\/v1\//.test(u))).toEqual([]);
    // the address without its host and port (the test server's port can hold any digits)
    const where = new URL(page.url());
    expect(where.pathname + where.search + where.hash).toBe('/calendar');
    expect(await page.title()).not.toContain('Contact');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain('Contact');
  });

  test('choosing a person sends one POST {contact_id} with a key; the dialog closes, the list and block follow, it is announced, focus returns to Add person', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByRole('option', { name: 'Test Contact 7' }).click();
    await expect(dialog).toHaveCount(0);
    const call = only(server.calls);
    expect(call.action).toBe('add');
    expect(call.body).toEqual({ contact_id: cid(7) });
    expect(call.key).toMatch(KEY);
    expect(call.ifMatch).toBeNull();
    await expect(row(sheet, 7)).toBeVisible();
    await expect(sheet.getByText('3 of 4')).toBeVisible();
    await expect(page.getByRole('button', { name: /Test group class, 10:00.*3 of 4/ })).toBeVisible();
    await expect(live(sheet)).toHaveText(/Test Contact 7 added/);
    await expect(sheet.getByRole('button', { name: 'Add person' })).toBeFocused();
  });

  test('keyboard only: open with Enter, type in the filter, arrow down into the list, Enter chooses; Escape closes only the picker', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')]);
    const add = sheet.getByRole('button', { name: 'Add person' });
    await add.focus();
    await add.press('Enter');
    const dialog = picker(page);
    await expect(dialog.getByLabel('Filter by name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(sheet).toBeVisible(); // the sheet stayed
    await expect(add).toBeFocused();
    await add.press('Enter');
    await expect(dialog.getByLabel('Filter by name')).toBeFocused();
    await page.keyboard.type('Contact 21');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('option')).toBeFocused(); // one tab stop for the list, on its first row
    await page.keyboard.press('Enter');
    await expect.poll(() => server.calls.length).toBe(1);
    expect(server.calls[0]?.body).toEqual({ contact_id: cid(21) });
    await expect(dialog).toHaveCount(0);
    await expect(row(sheet, 21)).toBeVisible();
  });

  test('a person added by someone else meanwhile: the API says duplicate and the words say so, in an alert that takes focus', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')]);
    server.detail.attendees.push(person(9, 'booked')); // this screen does not know yet
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    const o9 = dialog.getByRole('option', { name: 'Test Contact 9' });
    await o9.scrollIntoViewIfNeeded(); // it sits below the fold of the list: a click on its clipped part would miss
    await o9.click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText('This person is already on the booking.');
    await expect(alert).toBeFocused();
    await expect(dialog).toBeVisible();
    expect(only(server.calls).action).toBe('add');
    // the booking was read again: the sheet behind the dialog now lists the person who was there already
    await expect(page.locator('li[data-attendee-id]').filter({ hasText: 'Test Contact 9' })).toHaveCount(1);
  });

  test('a person who was removed can be chosen again', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(3, 'cancelled')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await expect(dialog.getByRole('option', { name: 'Test Contact 3', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option', { name: 'Test Contact 1', exact: true })).toHaveCount(0);
  });

  test('a refusal other than full (403 on a plain add) shows the generic words, with no overbook offered', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], {
      refuse: () => refuse(403, 'forbidden', 'Forbidden'),
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByRole('option', { name: 'Test Contact 5' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('You do not have permission to do this.');
    await expect(dialog.getByText('Add anyway')).toHaveCount(0);
  });

  test('the Contact list failing, and being empty, each say so', async ({ browser }) => {
    const failed = await openSheet(browser, [person(1, 'booked')], { over: { '/v1/contacts': refuse(500, 'internal', 'x') } });
    await failed.sheet.getByRole('button', { name: 'Add person' }).click();
    await expect(picker(failed.page).getByText(/went wrong|Try again/).first()).toBeVisible();
    const empty = await openSheet(browser, [person(1, 'booked')], {
      over: { '/v1/contacts': (route) => route.fulfill({ json: { data: [], next_cursor: null } }) },
    });
    await empty.sheet.getByRole('button', { name: 'Add person' }).click();
    await expect(picker(empty.page).getByText('There is nobody to add yet.')).toBeVisible();
  });
});

/* ---------------------------------------------------------------- a full session */

const FULL = () => [person(1, 'booked'), person(2, 'booked'), person(3, 'confirmed'), person(4, 'booked')];
const overbookDialog = (page: Page) => page.getByRole('dialog', { name: 'Over capacity' });

test.describe('a full session', () => {
  test('Add person is offered, and only after the API refuses with capacity_full does it ask "Add anyway?" and a reason', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, FULL());
    await sheet.getByRole('button', { name: 'Add person' }).click();
    await picker(page).getByRole('option', { name: 'Test Contact 9' }).click();
    const call = server.calls[0] as Call;
    expect(call.body, 'the first try carries no overbook').toEqual({ contact_id: cid(9) });
    const prompt = overbookDialog(page);
    await expect(prompt.getByText('This booking is full. Add Test Contact 9 anyway?')).toBeVisible();
    await expect(prompt.getByLabel('Reason for going over capacity')).toBeFocused();
    await prompt.getByRole('button', { name: 'Add anyway' }).click(); // no reason
    await expect(prompt.getByText('Give a reason.')).toBeVisible();
    expect(server.calls).toHaveLength(1);
    await prompt.getByLabel('Reason for going over capacity').fill('A walk-in with pain');
    await prompt.getByRole('button', { name: 'Add anyway' }).click();
    await expect.poll(() => server.calls.length).toBe(2);
    const second = server.calls[1] as Call;
    expect(second.body).toEqual({ contact_id: cid(9), overbook: { reason: 'A walk-in with pain' } });
    expect(second.key).toMatch(KEY);
    expect(second.key, 'the body changed, so the key is new').not.toBe(call.key);
    await expect(prompt).toHaveCount(0);
    await expect(row(sheet, 9).getByText('Over capacity')).toBeVisible();
    await expect(sheet.getByText('5 of 4')).toBeVisible();
    await expect(page.getByRole('button', { name: /Test group class, 10:00.*5 of 4/ })).toBeVisible();
    await expect(live(sheet)).toHaveText(/Test Contact 9 added/);
  });

  test('without the permission the overbook answers 403: "You are not allowed to overbook." and nothing is added', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, FULL(), { canOverbook: false });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    await picker(page).getByRole('option', { name: 'Test Contact 9' }).click();
    const prompt = overbookDialog(page);
    await prompt.getByLabel('Reason for going over capacity').fill('A walk-in');
    await prompt.getByRole('button', { name: 'Add anyway' }).click();
    const alert = prompt.getByRole('alert');
    await expect(alert).toHaveText('You are not allowed to overbook.');
    await expect(alert).toBeFocused();
    expect(server.calls).toHaveLength(2);
    await expect(row(sheet, 9)).toHaveCount(0);
    // Back returns to the list, cancelling nothing
    await prompt.getByRole('button', { name: 'Back' }).click();
    await expect(picker(page)).toBeVisible();
  });

  test('a second press on Add anyway while it runs sends once', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, FULL(), { delayMs: 1500 });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    await picker(page).getByRole('option', { name: 'Test Contact 9' }).click();
    const prompt = overbookDialog(page);
    await expect(prompt).toBeVisible();
    await prompt.getByLabel('Reason for going over capacity').fill('A walk-in');
    const go = prompt.getByRole('button', { name: /Add anyway|Adding/ }); // its name changes while it runs
    await go.click();
    await go.click({ force: true });
    await expect(prompt).toHaveCount(0);
    expect(server.calls).toHaveLength(2); // the refused first try, then one overbook
  });
});


/* ---------------------------------------------------------------- review fixes */

test.describe('Remove is not offered when it can only fail; Cancel booking is in the sheet', () => {
  test('the only person not removed has no Remove, and the footer\'s Cancel booking opens the form without any refusal', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'confirmed'), person(2, 'cancelled')]);
    await expect(row(sheet, 1)).toBeVisible();
    await expect(sheet.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' })).toBeVisible();
    await sheet.getByRole('button', { name: 'Cancel booking', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Cancel booking' });
    await expect(form.getByLabel('Reason')).toBeFocused();
    await form.getByLabel('Reason').fill('Test reason');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect.poll(() => server.calls.length).toBe(1);
    expect(server.calls[0]?.action).toBe('cancel-booking');
    await expect(form).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Cancel booking', exact: true })).toHaveCount(0); // read only now
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeFocused();
  });

  test('with two people not removed, both have Remove; the footer button is there on a booked booking only', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await expect(sheet.getByRole('button', { name: 'Remove, Test Contact 1' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Remove, Test Contact 2' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Cancel booking', exact: true })).toBeVisible();
  });

  test('the last-person alert goes away when a person is added', async ({ browser }) => {
    const { page, sheet } = await lastPersonRefused(browser);
    await expect(sheet.getByRole('alert')).toContainText('last person');
    await sheet.getByRole('button', { name: 'Add person' }).click();
    await picker(page).getByRole('option', { name: 'Test Contact 3' }).click();
    await expect(picker(page)).toHaveCount(0);
    await expect(row(sheet, 3)).toBeVisible();
    await expect(sheet.getByRole('alert')).toHaveCount(0);
  });
});

test.describe('the row buttons', () => {
  test('Mark attended is the main button of the row, and the buttons are at least 8 px apart', async ({ browser }) => {
    const { sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    const attended = sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' });
    const noShow = sheet.getByRole('button', { name: 'Mark no-show, Test Contact 1' });
    const fill = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(await fill(attended), 'filled').not.toBe('none');
    expect(await fill(noShow), 'outline').toBe('none');
    expect(await fill(sheet.getByRole('button', { name: 'Confirm, Test Contact 1' }))).toBe('none');
    const a = await attended.boundingBox();
    const n = await noShow.boundingBox();
    expect(Math.abs((n?.x ?? 0) - ((a?.x ?? 0) + (a?.width ?? 0)))).toBeGreaterThanOrEqual(8);
  });
});

test.describe('more than ten people', () => {
  test('"Show all 12" names everyone, and every person has the same buttons', async ({ browser }) => {
    const people = Array.from({ length: 12 }, (_, i) => person(i + 1, 'booked'));
    const { sheet } = await openSheet(browser, people, { detail: { capacity: 12 } });
    await expect(sheet.getByRole('listitem')).toHaveCount(10);
    await expect(sheet.getByText('and 2 more')).toBeVisible();
    await sheet.getByRole('button', { name: 'Show all 12' }).click();
    await expect(sheet.getByRole('listitem')).toHaveCount(12);
    await expect(sheet.getByText('and 2 more')).toHaveCount(0);
    await expect(row(sheet, 12).getByRole('button', { name: 'Mark attended, Test Contact 12' })).toBeVisible();
    await expect(row(sheet, 11)).toBeFocused(); // the first person who was not there before
  });
});

test.describe('the picker tells people apart and says what it cannot do', () => {
  const rich = contactsServer(60, (n, c) => {
    if (n === 5) return { ...c, contact_points: [], date_of_birth: null }; // sent nothing to show under the name
    if (n === 6) return { ...c, name: '' }; // no name: the second line is its name
    if (n === 7) return { ...c, name: '', contact_points: [], date_of_birth: null }; // nothing to call it by
    return c;
  });

  test('a second line from the same list answer: the last four digits and the date of birth; omitted fields leave no blank', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts: rich });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    const eight = dialog.getByRole('option', { name: 'Test Contact 8' });
    await expect(eight).toContainText('•••• 0008');
    await expect(eight).toContainText('Mar 10, 1990');
    await expect(eight).not.toContainText('0500');
    await expect(dialog.getByRole('option', { name: 'Test Contact 5' })).toHaveText('Test Contact 5');
    // no name: called by its second line, and still chosen
    const six = dialog.getByRole('option', { name: /^•••• 0006/ });
    await expect(six).toBeVisible();
    // nothing at all: not selectable
    const nobody = dialog.getByRole('option', { name: "Person you can't see" });
    await expect(nobody).toHaveAttribute('aria-disabled', 'true');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.title)).not.toContain('0008');
  });

  test('an unnamed Contact that has a second line is chosen by it; one with nothing does nothing when pressed', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts: rich });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    const nobody = dialog.getByRole('option', { name: "Person you can't see" });
    await nobody.scrollIntoViewIfNeeded();
    await nobody.click({ force: true });
    await page.waitForTimeout(300);
    expect(server.calls).toEqual([]);
    await dialog.getByRole('option', { name: /^•••• 0006/ }).click();
    await expect.poll(() => server.calls.length).toBe(1);
    expect(server.calls[0]?.body).toEqual({ contact_id: cid(6) });
    await expect(live(sheet)).toHaveText(/•••• 0006/);
  });

  test('a filter that matches nothing while more pages exist says to load more, and the status line counts the matches', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await expect(dialog.getByText('25 people loaded')).toBeVisible();
    await dialog.getByLabel('Filter by name').fill('Contact 17');
    await expect(dialog.getByText('1 of 25 loaded match')).toBeVisible();
    await dialog.getByLabel('Filter by name').fill('Contact 33'); // on the second page
    await expect(dialog.getByText('Nobody loaded matches that name. Load more to look further.')).toBeVisible();
    await expect(dialog.getByText('0 of 25 loaded match')).toBeVisible();
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await expect(dialog.getByRole('option', { name: 'Test Contact 33' })).toBeVisible();
    await expect(dialog.getByText('1 of 50 loaded match')).toBeVisible();
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await dialog.getByLabel('Filter by name').fill('Contact 999');
    await expect(dialog.getByText('Nobody loaded matches that name.', { exact: true })).toBeVisible(); // all loaded: no hint to load more
  });
});

test.describe('with the real transition (motion not reduced)', () => {
  test('keyboard only: Add person and Cancel booking put focus in their field once they have appeared', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { motion: 'no-preference' });
    const add = sheet.getByRole('button', { name: 'Add person' });
    await add.focus();
    await add.press('Enter');
    await expect(picker(page).getByLabel('Filter by name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(picker(page)).toHaveCount(0);
    await expect(add).toBeFocused();
    const cancel = sheet.getByRole('button', { name: 'Cancel booking', exact: true });
    await cancel.focus();
    await cancel.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Cancel booking' }).getByLabel('Reason')).toBeFocused();
  });
});

/* ---------------------------------------------------------------- a11y and screenshots */

for (const [name, scheme, rtl] of [
  ['light', 'light', false],
  ['dark', 'dark', false],
  ['light-rtl', 'light', true],
  ['dark-rtl', 'dark', true],
] as const) {
  const axe = async (page: Page) => {
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`);
  };
  test.describe(`a11y and screenshots ${name}`, () => {
    test('the sheet with its people and actions', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'confirmed'), person(3, 'attended'), person(4, 'cancelled')], { scheme, rtl });
      await expect(sheet.getByRole('button', { name: 'Confirm, Test Contact 1' })).toBeVisible();
      await expect(row(sheet, 4)).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-${name}.png` });
    });

    test('the sheet with a refusal (the last person) and an over capacity tag', async ({ browser }) => {
      const { page, sheet } = await lastPersonRefused(browser, { scheme, rtl });
      await expect(sheet.getByRole('alert')).toBeFocused();
      await announcerGone(page);
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-refused-${name}.png` });
    });

    test('the picker open', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { scheme, rtl });
      await sheet.getByRole('button', { name: 'Add person' }).click();
      await expect(picker(page).getByRole('option').first()).toBeVisible();
      await picker(page).getByLabel('Filter by name').fill('Contact 1');
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-picker-${name}.png` });
    });

    test('the over capacity prompt open', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, FULL(), { scheme, rtl });
      await sheet.getByRole('button', { name: 'Add person' }).click();
      await picker(page).getByRole('option', { name: 'Test Contact 9' }).click();
      const prompt = overbookDialog(page);
      await prompt.getByRole('button', { name: 'Add anyway' }).click();
      await expect(prompt.getByText('Give a reason.')).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-overbook-${name}.png` });
    });

    test('the cancel form open', async ({ browser }) => {
      const { page, sheet } = await lastPersonRefused(browser, { scheme, rtl });
      await sheet.getByRole('alert').getByRole('button', { name: 'Cancel the booking instead' }).click();
      const form = page.getByRole('dialog', { name: 'Cancel booking' });
      await form.getByRole('button', { name: 'Cancel booking' }).click();
      await expect(form.getByText('Give a reason.', { exact: true })).toBeVisible();
      await announcerGone(page);
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-cancel-${name}.png` });
    });
  });
}

test('on a phone the row buttons wrap inside the sheet and stay at least 24 px', async ({ browser }) => {
  const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { viewport: { width: 390, height: 800 }, detail: { resource_ids: [resource(1).id] } });
  const buttons = sheet.getByRole('listitem').first().getByRole('button');
  await expect(buttons).toHaveCount(4);
  const sheetBox = await sheet.boundingBox();
  for (const b of await buttons.all()) {
    const box = await b.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual((sheetBox?.x ?? 0) + (sheetBox?.width ?? 0) + 1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
