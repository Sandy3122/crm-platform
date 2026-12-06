// M2-12: the people on a group booking, in the booking sheet, in a real browser. API mocked with synthetic data
// (tests/support/people.ts keeps the attendees and applies the API's rules). The clock is pinned to Monday 11 March
// 2030, 12:00 in Dubai. The sheet itself is calendar.spec.ts; moving a booking is calendar-move.spec.ts.
import AxeBuilder from '@axe-core/playwright';
import type { Browser, Locator, Page, Route } from '@playwright/test';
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
/** Two people with one name that differ only by the hints under it (the last four digits, the date of birth). */
const twins = contactsServer(60, (n, c) => {
  const twin = (last4: string, born: string) => ({
    ...c,
    name: 'Test Same Name',
    date_of_birth: born,
    contact_points: (c.contact_points ?? []).map((p) => (p.kind === 'phone' ? { ...p, display: `050 000 ${last4}` } : p)),
  });
  if (n === 30) return twin('4567', '1985-01-02');
  if (n === 31) return twin('8910', '1991-07-23');
  return c;
});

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

/** Chooses a radio by pressing its label (the round mark sits over the hidden input, so the input itself is not clickable). */
const pick = (scope: Locator, name: string) => scope.locator('label').filter({ hasText: new RegExp(`^${name}$`) }).click();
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
  // M6-04a: Remove asks who cancelled first; the API then refuses the last person and the banner takes over
  const ask = set.page.getByRole('alertdialog');
  await pick(ask, 'Patient');
  await ask.getByRole('button', { name: 'Remove', exact: true }).click();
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

/** The actions that ask first: attended and no-show move the funnel and cannot be undone here; Remove asks who cancelled (M6-04a). */
const ASKS = ['Mark attended', 'Mark no-show', 'Remove'];
const ask = (page: Page) => page.getByRole('alertdialog');

test.describe('an action on a person', () => {
  for (const a of ACTIONS) {
    test(`${a.name}: one POST to /attendees/{id}/${a.path} with ${a.path === 'cancel' ? 'who cancelled' : 'no body'} and a key, the list and the block read again, announced`, async ({ browser }) => {
      const { page, server, sheet } = await openSheet(browser, [person(1, a.from), person(2, 'booked')]);
      const block = page.getByRole('button', { name: /Test group class, 10:00.*2 of 4/ });
      await expect(block).toBeVisible();
      await sheet.getByRole('button', { name: `${a.name}, Test Contact 1` }).click();
      if (ASKS.includes(a.name)) {
        // these two ask first (DESIGN_SYSTEM.md): nothing is sent until the dialog's main button is pressed
        expect(server.calls, 'nothing is sent before the answer').toHaveLength(0);
        if (a.path === 'cancel') {
          // the choice is required: Remove with no answer sends nothing, then the answer is sent as a code
          await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
          expect(server.calls, 'nothing is sent without who cancelled').toHaveLength(0);
          await pick(page.getByRole('alertdialog'), 'Patient');
        }
        await page.getByRole('alertdialog').getByRole('button', { name: a.name, exact: true }).click();
      } else {
        await expect(page.getByRole('alertdialog'), 'Confirm runs at once').toHaveCount(0);
      }
      await expect(live(sheet)).toHaveText(new RegExp(a.done));
      const call = only(server.calls);
      expect(call.action).toBe(a.path);
      expect(call.attendeeId).toBe(server.detail.attendees[0]?.id);
      if (a.path === 'cancel') expect(call.body, 'who cancelled, as a code').toEqual({ reason_code: 'patient' });
      else expect(call.body, 'nothing is sent in the body').toBeUndefined();
      expect(call.key).toMatch(KEY);
      expect(call.ifMatch).toBeNull();
      await expect(row(sheet, 1)).toContainText(a.status);
      // the booking was read again: the block (list) and the sheet's count (detail) follow
      const expected = a.path === 'cancel' ? 1 : 2;
      await expect(sheet.getByText(`${expected} of 4`)).toBeVisible();
      if (a.path === 'cancel') await expect(page.getByRole('button', { name: /Test group class, 10:00.*1 of 4/ })).toHaveCount(1);
    });
  }

  test('a second press while it runs sends nothing more, and the rows behind the dialog cannot be pressed', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { delayMs: 500 });
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' }).click();
    const yes = ask(page).getByRole('button', { name: 'Mark attended', exact: true });
    await yes.click();
    // while it is sending, the main button reads "Saving…" and a second press does nothing
    await ask(page).getByRole('button', { name: 'Saving…' }).click({ force: true });
    await expect(row(sheet, 1)).toContainText('Attended');
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.attendeeId).toBe(server.detail.attendees[0]?.id);
  });

  test('Mark attended and Mark no-show ask first: the question names the person and the action, Cancel and Escape send nothing and return focus', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'confirmed'), person(2, 'booked')]);
    const attended = sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' });
    await attended.click();
    await expect(ask(page)).toContainText('Mark Test Contact 1 as attended?');
    await expect(ask(page)).toContainText('If the person has an open lead, it moves to the next stage. This cannot be undone here.');
    // the safe button has the focus, so Enter on opening never confirms
    await expect(ask(page).getByRole('button', { name: 'Not now' })).toBeFocused();
    await ask(page).getByRole('button', { name: 'Not now' }).click();
    await expect(ask(page)).toHaveCount(0);
    await expect(attended).toBeFocused();
    const noShow = sheet.getByRole('button', { name: 'Mark no-show, Test Contact 2' });
    await noShow.click();
    await expect(ask(page)).toContainText('Mark Test Contact 2 as no-show?');
    await expect(ask(page)).toContainText('This cannot be undone here.');
    await page.keyboard.press('Escape');
    await expect(ask(page)).toHaveCount(0);
    await expect(noShow).toBeFocused();
    expect(server.calls, 'nothing was sent').toHaveLength(0);
    await expect(row(sheet, 1)).toContainText('Confirmed');
    await expect(row(sheet, 2)).toContainText('Booked');
  });

  test('focus: after Confirm it is on the same row\'s next action; after Mark attended, on the row, never on the page', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { detail: { capacity: 4 } });
    await sheet.getByRole('button', { name: 'Confirm, Test Contact 1' }).click();
    await expect(sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' })).toBeFocused();
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' }).click();
    await ask(page).getByRole('button', { name: 'Mark attended', exact: true }).click();
    await expect(row(sheet, 1)).toBeFocused();
    await expect(row(sheet, 1)).toContainText('Attended');
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('LI');
  });

  test('keyboard only: Tab to the button, Enter marks attended, focus lands on the row', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'confirmed')]);
    const attended = sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' });
    await attended.focus();
    await expect(attended).toBeFocused();
    await attended.press('Enter');
    expect(server.calls, 'Enter on the row button only asks').toHaveLength(0);
    await expect(ask(page).getByRole('button', { name: 'Not now' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(ask(page).getByRole('button', { name: 'Mark attended', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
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
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')], {
      refuse: () => refuse(422, 'field_owned_by_external_system', 'Owned elsewhere'),
    });
    await sheet.getByRole('button', { name: 'Mark attended, Test Contact 1' }).click();
    await ask(page).getByRole('button', { name: 'Mark attended', exact: true }).click();
    // the refusal is shown in the dialog, which stays open and takes focus (not behind it, in the sheet's banner)
    const alert = ask(page).getByRole('alert');
    await expect(alert).toContainText('This Location’s bookings are kept in another system, so they cannot be changed here. Change them there.');
    await expect(alert).toBeFocused();
    await expect(alert).not.toContainText(/unite/i);
    await ask(page).getByRole('button', { name: 'Not now' }).click();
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
    await pick(form, 'Patient');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect.poll(() => server.calls.length).toBe(2);
    const call = server.calls[1] as Call;
    expect(call.action).toBe('cancel-booking');
    expect(call.body).toEqual({ reason: 'The family cannot come', reason_code: 'patient' });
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

  // M6-04a: who cancelled is a required choice (patient or clinic) and travels as a code, never as text. One test: the
  // choice is asked for, nothing is sent without it, and the POST carries the chosen code next to the reason.
  test('the cancel form asks who cancelled, sends nothing without an answer, and posts the chosen code', async ({ browser }) => {
    const { page, server, sheet } = await lastPersonRefused(browser);
    await sheet.getByRole('alert').getByRole('button', { name: 'Cancel the booking instead' }).click();
    const form = page.getByRole('dialog', { name: 'Cancel booking' });
    const who = form.getByRole('radiogroup', { name: 'Who cancelled' });
    await expect(who.getByRole('radio', { name: 'Patient' })).toBeVisible();
    await expect(who.getByRole('radio', { name: 'Clinic' })).toBeVisible();
    await form.getByLabel('Reason').fill('The family cannot come');
    await form.getByRole('button', { name: 'Cancel booking' }).click(); // a reason, but nobody chosen
    expect(server.calls, 'nothing is sent without the choice').toHaveLength(1);
    await pick(form, 'Clinic');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect.poll(() => server.calls.length).toBe(2);
    const call = server.calls[1] as Call;
    expect(call.action).toBe('cancel-booking');
    expect(call.body).toEqual({ reason: 'The family cannot come', reason_code: 'clinic' });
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
    await pick(form, 'Clinic');
    await form.getByRole('button', { name: 'Cancel booking' }).click();
    await expect(form.getByRole('alert')).toContainText('kept in another system');
    await expect(form.getByRole('alert')).toBeFocused();
  });
});

/* ---------------------------------------------------------------- adding a person */

const picker = (page: Page) => page.getByRole('dialog', { name: 'Add person' });
const SEARCH = 'Search by name or phone';
/** Types into the search box and waits for the one person asked for (a name that only one Contact has). */
async function choose(page: Page, text: string, name: string) {
  const dialog = picker(page);
  await dialog.getByLabel(SEARCH).fill(text);
  const option = dialog.getByRole('option', { name, exact: true });
  await expect(option).toBeVisible();
  return option;
}
/** The text is in no address, title or browser storage. */
async function noTraceOf(page: Page, text: string) {
  const where = new URL(page.url());
  expect(where.pathname + where.search + where.hash).toBe('/calendar'); // without host and port
  expect(await page.title()).not.toContain(text);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain(text);
}

test.describe('Add person', () => {
  test('opens with nothing listed and nothing sent: it asks for a name or a phone number', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await expect(dialog.getByLabel(SEARCH)).toBeFocused();
    await expect(dialog.getByText('Type a name or a phone number to search.')).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(0);
    await page.waitForTimeout(400);
    expect(list.searches).toEqual([]);
    expect(list.urls, 'the Contact list is no longer read for the picker').toEqual([]);
  });

  test('one character sends nothing and says how much is needed; a phone-looking text says digits', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('T');
    await expect(dialog.getByText('Type at least 2 characters of the name.')).toBeVisible();
    await dialog.getByLabel(SEARCH).fill('12345');
    await expect(dialog.getByText('Type at least 6 digits of the phone number.')).toBeVisible();
    await page.waitForTimeout(450);
    expect(list.searches).toEqual([]);
    await expect(dialog.getByRole('option')).toHaveCount(0);
  });

  test('two characters send ONE request after the typing stops: the text only in the body, no key, nothing in the address, title or storage', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    const requests: string[] = [];
    page.on('request', (r) => requests.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`));
    await dialog.getByLabel(SEARCH).focus();
    await page.keyboard.type('Contact 17', { delay: 40 }); // faster than the 250 ms pause between keys
    await expect(dialog.getByRole('option', { name: 'Test Contact 17', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await expect(dialog.getByText('1 found')).toBeVisible();
    expect(list.searches).toHaveLength(1);
    const sent = list.searches[0] as (typeof list.searches)[number];
    expect(sent.method).toBe('POST');
    expect(sent.url.pathname).toBe('/v1/search');
    expect(sent.url.search).toBe('');
    expect(sent.body).toEqual({ entity_type: 'contact', name: 'Contact 17', limit: 50 });
    expect(sent.headers['idempotency-key'], 'a read: no Idempotency-Key').toBeUndefined();
    expect(requests.filter((u) => /\/v1\//.test(u))).toEqual(['POST /v1/search']);
    expect(requests.join(' ')).not.toContain('Contact');
    await noTraceOf(page, 'Contact 17');
  });

  test('a text with a letter searches the name; digits search the phone: + and spaces allowed, 6 digits, sent as digits', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('+971 50 555 0107');
    await expect(dialog.getByRole('option', { name: 'Test Contact 7', exact: true })).toBeVisible();
    expect(list.searches.map((x) => x.body)).toEqual([{ entity_type: 'contact', phone: '+971505550107', limit: 50 }]);
    await dialog.getByLabel(SEARCH).fill('Contact 8');
    await expect(dialog.getByRole('option', { name: 'Test Contact 8', exact: true })).toBeVisible();
    expect(list.searches.at(-1)?.body).toEqual({ entity_type: 'contact', name: 'Contact 8', limit: 50 });
    await noTraceOf(page, '5550107');
  });

  test('a slow answer for older text is never shown: the newer text wins', async ({ browser }) => {
    const contacts = contactsServer(60);
    const base = contacts.routes['/v1/search'] as Answer;
    const slow: Answer = async (route) => {
      if ((route.request().postDataJSON() as { name?: string }).name !== 'Test Contact 1') return base(route);
      await new Promise((r) => setTimeout(r, 1500));
      try {
        await base(route); // the browser has cancelled it by now: there is nobody to answer
      } catch {
        /* expected */
      }
    };
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts, over: { '/v1/search': slow } });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Test Contact 1');
    await expect.poll(() => contacts.searches.length).toBe(1); // sent, still waiting
    await dialog.getByLabel(SEARCH).fill('Test Contact 2');
    await expect(dialog.getByRole('option', { name: 'Test Contact 21', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(11); // 2 and 20 to 29
    await page.waitForTimeout(1800);
    await expect(dialog.getByRole('option')).toHaveCount(11);
    await expect(dialog.getByRole('option', { name: 'Test Contact 10', exact: true })).toHaveCount(0);
  });

  test('while a search runs there is a loading state, the old rows are gone, and the list does not offer anyone already on the booking', async ({ browser }) => {
    const contacts = contactsServer(60);
    const base = contacts.routes['/v1/search'] as Answer;
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], {
      contacts,
      over: { '/v1/search': async (route) => { await new Promise((r) => setTimeout(r, 700)); await base(route); } },
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Test Contact 1');
    await expect(dialog.getByText('Searching…')).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(0);
    await expect(dialog.getByRole('option', { name: 'Test Contact 10', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option', { name: 'Test Contact 1', exact: true }), 'already on the booking').toHaveCount(0);
    await dialog.getByLabel(SEARCH).fill('Test Contact 2');
    await expect(dialog.getByRole('option', { name: 'Test Contact 20', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option', { name: 'Test Contact 2', exact: true }), 'already on the booking').toHaveCount(0);
  });

  test('typing again keeps the older rows, dimmed and not offered, with no skeleton, until the new answer arrives', async ({ browser }) => {
    const contacts = contactsServer(60);
    const base = contacts.routes['/v1/search'] as Answer;
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], {
      contacts,
      over: {
        '/v1/search': async (route) => {
          if ((route.request().postDataJSON() as { name?: string }).name === 'Test Contact 2') await new Promise((r) => setTimeout(r, 900));
          await base(route);
        },
      },
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Test Contact 3');
    await expect(dialog.getByRole('option', { name: 'Test Contact 30', exact: true })).toBeVisible();
    await dialog.getByLabel(SEARCH).fill('Test Contact 2');
    await expect(dialog.getByText('Searching…')).toBeVisible();
    const rows = dialog.locator('[role="option"]'); // inert rows are out of the accessibility tree, so by their markup
    await expect(rows).toHaveCount(11);
    await expect(dialog.locator('[inert]')).toHaveCount(1);
    await expect(dialog.locator('[data-slot="skeleton"], .animate-pulse')).toHaveCount(0);
    await expect(dialog.getByRole('option', { name: 'Test Contact 20', exact: true })).toBeVisible();
    await expect(dialog.locator('[inert]')).toHaveCount(0);
  });

  test('two people with one name are told apart by the last four digits and the date of birth', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts: twins });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Same Name');
    const options = dialog.getByRole('option', { name: 'Test Same Name', exact: true });
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toContainText('ending 4567 · Jan 2, 1985');
    await expect(options.nth(1)).toContainText('ending 8910 · Jul 23, 1991');
    await expect(options.nth(0)).not.toContainText('0000'); // the whole number is never shown
    await options.nth(1).click();
    await expect.poll(() => server.calls.length).toBe(1);
    expect(server.calls[0]?.body).toEqual({ contact_id: cid(31) });
    await noTraceOf(page, '4567');
  });

  test('nobody found says so; everybody found already on the booking says that', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Zzz Nobody');
    await expect(dialog.getByText('No matches.')).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(0);
    await dialog.getByLabel(SEARCH).fill('Test Contact 2');
    await dialog.getByLabel(SEARCH).fill('+971 50 555 0102'); // Test Contact 2, who is on the booking
    await expect(dialog.getByText('Everyone found is already on this booking.')).toBeVisible();
  });

  test('a failing search says so with Try again, which searches again for the same text', async ({ browser }) => {
    const contacts = contactsServer(60);
    const base = contacts.routes['/v1/search'] as Answer;
    let calls = 0;
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], {
      contacts,
      over: { '/v1/search': (route) => (++calls === 1 ? refuse(500, 'internal', 'x')(route) : base(route)) },
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Contact 17');
    await expect(dialog.getByText(/went wrong/).first()).toBeVisible();
    await expect(dialog.locator('p[role="status"]'), 'the status line stays on the page, empty').toHaveCount(1);
    await expect(dialog.locator('p[role="status"]')).toHaveText('');
    await expect(dialog.getByLabel(SEARCH), 'the text stays').toHaveValue('Contact 17');
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await expect(dialog.getByRole('option', { name: 'Test Contact 17', exact: true })).toBeVisible();
    expect(contacts.searches.map((x) => x.body.name)).toEqual(['Contact 17']); // the failed one never reached the recorder
    expect(calls).toBe(2);
  });

  test('without permission to see Contacts the search says so (403), and does not list anyone', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { over: { '/v1/search': refuse(403, 'forbidden', 'Forbidden') } });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Contact 17');
    await expect(dialog.getByText('You do not have access to this')).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(0);
  });

  test('Show more reads the next page with the cursor; the people found so far stay, and it goes when there are no more', async ({ browser }) => {
    const { page, list, sheet } = await openSheet(browser, [person(1, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Contact');
    const options = dialog.getByRole('option');
    await expect(options).toHaveCount(49); // 50 found, minus Test Contact 1 who is on the booking
    await expect(dialog.getByText('49 people found so far, more to show')).toBeVisible();
    expect(list.searches.map((x) => x.body.cursor ?? null)).toEqual([null]);
    await dialog.getByRole('button', { name: 'Show more' }).click();
    await expect(options).toHaveCount(59);
    await expect(dialog.getByText('59 found')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Show more' })).toHaveCount(0);
    expect(list.searches.map((x) => x.body.cursor ?? null)).toEqual([null, 'cursor-50']);
    expect(list.searches[1]?.body).toMatchObject({ entity_type: 'contact', name: 'Contact', limit: 50 });
    expect(list.searches[1]?.url.search).toBe('');
  });

  test('Show more failing keeps the people found and says so', async ({ browser }) => {
    const contacts = contactsServer(60);
    const base = contacts.routes['/v1/search'] as Answer;
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], {
      contacts,
      over: { '/v1/search': (route) => ((route.request().postDataJSON() as { cursor?: string }).cursor ? refuse(500, 'internal', 'x')(route) : base(route)) },
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Contact');
    await expect(dialog.getByRole('option')).toHaveCount(49);
    await dialog.getByRole('button', { name: 'Show more' }).click();
    await expect(dialog.getByText('More people could not be loaded. Try again.')).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(49);
    await expect(dialog.getByRole('button', { name: 'Show more' })).toBeVisible();
  });

  test('choosing a person sends one POST {contact_id} with a key; the dialog closes, the list and block follow, it is announced, focus returns to Add person', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await (await choose(page, 'Contact 7', 'Test Contact 7')).click();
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

  test('keyboard only: open with Enter, type in the search box, Tab into the list, Enter chooses; Escape closes only the picker', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')]);
    const add = sheet.getByRole('button', { name: 'Add person' });
    await add.focus();
    await add.press('Enter');
    const dialog = picker(page);
    await expect(dialog.getByLabel(SEARCH)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(sheet).toBeVisible(); // the sheet stayed
    await expect(add).toBeFocused();
    await add.press('Enter');
    await expect(dialog.getByLabel(SEARCH)).toBeFocused();
    await page.keyboard.type('Contact 21');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await expect(dialog.getByRole('option')).toContainText('Test Contact 21');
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
    await (await choose(page, 'Contact 9', 'Test Contact 9')).click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toHaveText('This person is already on the booking.');
    await expect(alert).toBeFocused();
    await expect(dialog).toBeVisible();
    expect(only(server.calls).action).toBe('add');
    // the booking was read again: the sheet behind the dialog now lists the person who was there already
    await expect(page.locator('li[data-attendee-id]').filter({ hasText: 'Test Contact 9' })).toHaveCount(1);
  });

  test('a person who was removed can be chosen again; one still on the booking is not offered', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(3, 'cancelled')]);
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Test Contact 3');
    await expect(dialog.getByRole('option', { name: 'Test Contact 3', exact: true })).toBeVisible();
    await dialog.getByLabel(SEARCH).fill('Test Contact 1');
    await expect(dialog.getByRole('option', { name: 'Test Contact 10', exact: true })).toBeVisible();
    await expect(dialog.getByRole('option', { name: 'Test Contact 1', exact: true })).toHaveCount(0);
  });

  test('a refusal other than full (403 on a plain add) shows the generic words, with no overbook offered', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], {
      refuse: () => refuse(403, 'forbidden', 'Forbidden'),
    });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await (await choose(page, 'Contact 5', 'Test Contact 5')).click();
    await expect(dialog.getByRole('alert')).toHaveText('You do not have permission to do this.');
    await expect(dialog.getByText('Add anyway')).toHaveCount(0);
  });
});

/* ---------------------------------------------------------------- a full session */

const FULL = () => [person(1, 'booked'), person(2, 'booked'), person(3, 'confirmed'), person(4, 'booked')];
const overbookDialog = (page: Page) => page.getByRole('dialog', { name: 'Over capacity' });

test.describe('a full session', () => {
  test('Add person is offered, and only after the API refuses with capacity_full does it ask "Add anyway?" and a reason', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, FULL());
    await sheet.getByRole('button', { name: 'Add person' }).click();
    await (await choose(page, 'Contact 9', 'Test Contact 9')).click();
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
    await (await choose(page, 'Contact 9', 'Test Contact 9')).click();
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
    await (await choose(page, 'Contact 9', 'Test Contact 9')).click();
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
    await pick(form, 'Patient');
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
    await (await choose(page, 'Contact 3', 'Test Contact 3')).click();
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

test.describe('the picker second line and what it cannot show', () => {
  const rich = contactsServer(60, (n, c) => {
    if (n === 5) return { ...c, contact_points: [], date_of_birth: null }; // sent nothing to show under the name
    if (n === 6) return { ...c, name: '' }; // no name: the second line is its name
    if (n === 7) return { ...c, name: '', contact_points: [], date_of_birth: null }; // nothing to call it by
    return c;
  });

  test('a second line from the search answer: ending digits and the date of birth; a missing hint leaves no blank', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts: rich });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('Contact 8');
    const eight = dialog.getByRole('option', { name: 'Test Contact 8', exact: true });
    await expect(eight).toContainText('ending 0008');
    await expect(eight).toContainText('Mar 10, 1990');
    await expect(eight).not.toContainText('0500');
    await dialog.getByLabel(SEARCH).fill('Contact 5');
    await expect(dialog.getByRole('option', { name: 'Test Contact 5', exact: true })).toHaveText('Test Contact 5');
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.title)).not.toContain('0008');
  });

  test('no name: the row is called by its second line and still chosen; nothing at all: not selectable, and does nothing when pressed', async ({ browser }) => {
    const { page, server, sheet } = await openSheet(browser, [person(1, 'booked')], { contacts: rich });
    await sheet.getByRole('button', { name: 'Add person' }).click();
    const dialog = picker(page);
    await dialog.getByLabel(SEARCH).fill('+971 50 555 0107');
    const nobody = dialog.getByRole('option', { name: "Person you can't see" });
    await expect(nobody).toHaveAttribute('aria-disabled', 'true');
    await nobody.click({ force: true });
    await page.waitForTimeout(300);
    expect(server.calls).toEqual([]);
    await dialog.getByLabel(SEARCH).fill('+971 50 555 0106');
    await dialog.getByRole('option', { name: 'ending 0006 · Mar 10, 1990', exact: true }).click();
    await expect.poll(() => server.calls.length).toBe(1);
    expect(server.calls[0]?.body).toEqual({ contact_id: cid(6) });
    await expect(live(sheet)).toHaveText(/ending 0006/);
  });
});

test.describe('with the real transition (motion not reduced)', () => {
  test('keyboard only: Add person and Cancel booking put focus in their field once they have appeared', async ({ browser }) => {
    const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { motion: 'no-preference' });
    const add = sheet.getByRole('button', { name: 'Add person' });
    await add.focus();
    await add.press('Enter');
    await expect(picker(page).getByLabel(SEARCH)).toBeFocused();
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
      await picker(page).getByLabel(SEARCH).fill('Contact 1');
      await expect(picker(page).getByRole('option').first()).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-picker-${name}.png` });
    });

    test('the picker with two people of one name', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, [person(1, 'booked')], { scheme, rtl, contacts: twins });
      await sheet.getByRole('button', { name: 'Add person' }).click();
      await picker(page).getByLabel(SEARCH).fill('Same Name');
      await expect(picker(page).getByRole('option')).toHaveCount(2);
      await expect(picker(page).getByText('ending 4567').first()).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-picker-twins-${name}.png` });
    });

    test('the picker states: prompt, too short, none found, everyone already added, error', async ({ browser }) => {
      const failing = { '/v1/search': (route: Route) => ((route.request().postDataJSON() as { name?: string }).name === 'Broken' ? refuse(500, 'internal', 'x')(route) : (contactsServer(60).routes['/v1/search'] as Answer)(route)) };
      const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { scheme, rtl, over: failing });
      await sheet.getByRole('button', { name: 'Add person' }).click();
      const dialog = picker(page);
      const search = dialog.getByLabel(SEARCH);
      const shot = async (state: string, text: RegExp | string) => {
        await expect(dialog.getByText(text).first()).toBeVisible();
        expect(await axe(page), state).toEqual([]);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${SHOTS}/calendar-people-picker-${state}-${name}.png` });
      };
      await shot('prompt', 'Type a name or a phone number to search.');
      await search.fill('T');
      await shot('short', 'Type at least 2 characters of the name.');
      await search.fill('Zzz Nobody');
      await shot('none', 'No matches.');
      await search.fill('+971 50 555 0102');
      await shot('allon', 'Everyone found is already on this booking.');
      await search.fill('Broken');
      await shot('error', /went wrong/);
    });

    test('the over capacity prompt open', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, FULL(), { scheme, rtl });
      await sheet.getByRole('button', { name: 'Add person' }).click();
      await (await choose(page, 'Contact 9', 'Test Contact 9')).click();
      const prompt = overbookDialog(page);
      await prompt.getByRole('button', { name: 'Add anyway' }).click();
      await expect(prompt.getByText('Give a reason.')).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-overbook-${name}.png` });
    });

    test('the Remove dialog with "Choose who cancelled."', async ({ browser }) => {
      const { page, sheet } = await openSheet(browser, [person(1, 'booked'), person(2, 'booked')], { scheme, rtl });
      await sheet.getByRole('button', { name: 'Remove, Test Contact 1' }).click();
      const ask = page.getByRole('alertdialog');
      await ask.getByRole('button', { name: 'Remove', exact: true }).click(); // nobody chosen
      await expect(ask.getByText('Choose who cancelled.', { exact: true })).toBeVisible();
      expect(await axe(page)).toEqual([]);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/calendar-people-remove-${name}.png` });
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
