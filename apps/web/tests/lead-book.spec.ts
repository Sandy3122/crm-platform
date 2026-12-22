// M2-11 part B: "Book appointment" from a Lead, in a real browser against a mocked API (synthetic data only). The
// flow is three calls, one Idempotency-Key each: POST /v1/bookings, GET /v1/bookings/{id}, POST
// /v1/inquiries/{id}/attendee-links. Every test asserts what the browser actually sent. No slot hold is ever used.
// The clock is pinned to Monday 11 March 2030, 12:00 in Dubai, the browser zone to Asia/Dubai.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../src/api/schema.gen';
import { byMethod, etagged, expect, mockSignedIn, recordWrites, test } from './fixtures';
import { chooseOption, expectNoSeriousViolations, mergedRefusal, storageText } from './support/forms';
import {
  attendee,
  bookingDetail,
  booking,
  bookingsAnswer,
  mockCalendar,
  resource,
  seen,
  service,
  sid,
} from './support/scheduling';
import { type Answer, contact, id, inquiry, json, refuse, slow } from './support/synthetic';

type S = components['schemas'];

const NOW = new Date('2030-03-11T08:00:00.000Z'); // Monday, 12:00 in Dubai
const SHOTS = 'screenshots';
const CONTACT = contact(1);
const DR = resource(1, { name: 'Test Dr One' });
const CHAIR = resource(2, { name: 'Test Chair Two' });
const CLEAN = service(1, { name: 'Test cleaning' });
const FILLING = service(2, { name: 'Test filling' });
const BOOKING_ID = sid('booking', 50);
const ATTENDEE_ID = sid('booking', 950);
const LEAD_PATH = `/leads/${id('inquiry', 1)}`;
const CREATED = booking(50, { starts_at: '2030-03-11T10:00:00.000Z', ends_at: '2030-03-11T10:30:00.000Z' });
const DETAIL = bookingDetail(50, {
  starts_at: '2030-03-11T10:00:00.000Z',
  ends_at: '2030-03-11T10:30:00.000Z',
  attendees: [attendee(50, CONTACT.id, 'booked')],
});
const LINKED: S['InquiryAttendeeLink'] = {
  inquiry_id: id('inquiry', 1),
  booking_attendee_id: ATTENDEE_ID,
  method: 'exact',
  changed: true,
};
/** 14:00 and 14:30 in Dubai, for Dr One */
const SLOTS = {
  data: [
    { resource_id: DR.id, starts_at: '2030-03-11T10:00:00.000Z', ends_at: '2030-03-11T10:30:00.000Z' },
    { resource_id: DR.id, starts_at: '2030-03-11T10:30:00.000Z', ends_at: '2030-03-11T11:00:00.000Z' },
  ],
  truncated: false,
};
const CREATE_BODY = {
  location_id: id('location', 1),
  service_id: CLEAN.id,
  starts_at: '2030-03-11T10:00:00.000Z',
  resource_ids: [DR.id],
  contact_ids: [CONTACT.id],
};

interface Scene {
  create?: Answer[];
  link?: Answer[];
  detail?: Answer;
  availability?: Answer;
  lead?: Partial<S['Inquiry']>;
}

/** Every call the Lead page and the sheet make, answered; the writes are recorded in order. */
function scene(over: Scene = {}) {
  const create = recordWrites(byMethod({ GET: bookingsAnswer([]), POST: json(CREATED, 201) }), over.create);
  const link = recordWrites(json(LINKED, 201), over.link);
  const detail = seen(over.detail ?? json(DETAIL));
  const availability = seen(over.availability ?? json(SLOTS));
  let leadReads = 0;
  const leadAnswer: Answer = (route: Route) => {
    leadReads += 1;
    return etagged(inquiry(1, over.lead), '"1"')(route);
  };
  return {
    create,
    link,
    detail,
    availability,
    leadReads: () => leadReads,
    handlers: {
      '/v1/scheduling/services': json({ data: [CLEAN, FILLING], next_cursor: null }),
      '/v1/scheduling/resources': json({ data: [DR, CHAIR], next_cursor: null }),
      '/v1/scheduling/availability': availability,
      '/v1/bookings': create,
      '/v1/bookings/:id': detail,
      '/v1/inquiries/:id': leadAnswer,
      '/v1/inquiries/:id/attendee-links': link,
      '/v1/contacts/:id': json(CONTACT),
    } as Record<string, Answer>,
  };
}

/** The calls that matter, in the order the browser made them (ids replaced), to prove the order and the absence of a hold. */
function track(page: Page): string[] {
  const calls: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (!/^\/v1\/(bookings|inquiries\/[^/]+\/attendee-links|slot-reservations)/.test(path)) return;
    calls.push(`${r.method()} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`);
  });
  return calls;
}

async function openContext(
  browser: Browser,
  opts: { scheme?: 'light' | 'dark'; rtl?: boolean; viewport?: { width: number; height: number }; timezone?: string } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: opts.timezone ?? 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  return page;
}

async function openSheet(page: Page, s: ReturnType<typeof scene>) {
  await mockCalendar(page, { services: [CLEAN, FILLING], resources: [DR, CHAIR] }, s.handlers);
  await page.goto(LEAD_PATH);
  await page.getByRole('main').getByRole('button', { name: 'Book appointment' }).click();
  const sheet = page.getByRole('dialog', { name: 'Book appointment' });
  await expect(sheet.getByRole('button', { name: /Service$/ })).toBeVisible();
  await expect(sheet.getByText('Loading free times…')).toHaveCount(0);
  return sheet;
}

/** The warning after the booking exists (it is the box that takes focus). */
const notice = (sheet: ReturnType<Page['locator']>) =>
  sheet.locator('div[tabindex="-1"]:has([data-state="booked-not-linked"])');
const chip = (sheet: ReturnType<Page['locator']>, time = '14:00') => sheet.getByRole('button', { name: time, exact: true });
const book = (sheet: ReturnType<Page['locator']>, name = 'Book appointment') => sheet.getByRole('button', { name });

test.describe('the happy path', () => {
  test('three calls in order, one key each, the exact bodies, no hold; the sheet closes, the toast announces, the Lead is read again', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    const calls = track(page);
    const sheet = await openSheet(page, s);
    // the free times are shown only after the availability call was made: wait for them, then read the call
    await expect(chip(sheet, '14:00')).toBeVisible();
    await expect(chip(sheet, '14:30')).toBeVisible();
    // the Lead's Location is the Location: its zone decides the day and the times
    expect(s.availability.urls.at(-1)?.searchParams.get('location_id')).toBe(id('location', 1));
    expect(s.availability.urls.at(-1)?.searchParams.get('service_id')).toBe(CLEAN.id);
    expect(s.availability.urls.at(-1)?.searchParams.get('resource_id')).toBe(DR.id);
    expect(s.availability.urls.at(-1)?.searchParams.get('from')).toBe('2030-03-11');
    expect(s.availability.urls.at(-1)?.searchParams.get('to')).toBe('2030-03-11');
    const readsBefore = s.leadReads();
    await chip(sheet, '14:00').click();
    await expect(chip(sheet, '14:00')).toHaveAttribute('aria-pressed', 'true');
    await book(sheet).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    expect(s.create.sent).toHaveLength(1);
    expect(s.create.sent[0]?.path).toBe('/v1/bookings');
    expect(s.create.sent[0]?.body).toEqual(CREATE_BODY);
    expect(s.detail.urls).toHaveLength(1);
    expect(s.link.sent).toHaveLength(1);
    expect(s.link.sent[0]?.path).toBe(`/v1/inquiries/${id('inquiry', 1)}/attendee-links`);
    expect(s.link.sent[0]?.body).toEqual({ booking_attendee_id: ATTENDEE_ID, method: 'exact' });
    const keyOf = (i: number, list = s.create.sent) => list[i]?.headers['idempotency-key'] ?? '';
    expect(keyOf(0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(keyOf(0, s.link.sent)).toMatch(/^[0-9a-f-]{36}$/);
    expect(keyOf(0)).not.toBe(keyOf(0, s.link.sent));
    expect(s.create.sent[0]?.headers['x-csrf-token']).toBeTruthy();
    expect(s.create.sent[0]?.headers['if-match']).toBeUndefined();
    // order: create, then the detail, then the link; a hold is never asked for
    expect(calls.filter((c) => !c.startsWith('GET /v1/bookings?'))).toEqual([
      'POST /v1/bookings',
      'GET /v1/bookings/:id',
      'POST /v1/inquiries/:id/attendee-links',
    ]);
    expect(calls.some((c) => c.includes('slot-reservations'))).toBe(false);

    // the same words as the button, said in a live region
    await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('Appointment booked');
    await expect.poll(() => s.leadReads()).toBeGreaterThan(readsBefore);
    // nothing personal in the address or the browser's storage
    expect(page.url()).not.toContain('Test');
    expect(await storageText(page)).not.toContain('Test Contact');
  });

  test('"Open in calendar" on the confirmation opens the Calendar on the booking’s Location', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await page.getByRole('button', { name: 'Open in calendar' }).click();
    await expect(page).toHaveURL(/\/calendar$/);
    await expect(page.getByRole('region', { name: /Calendar grid/ })).toBeVisible();
  });

  test('another service, resource and day ask for their own free times; the chosen time is sent on that day', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({
      availability: (route) => {
        const q = new URL(route.request().url()).searchParams;
        const day = q.get('from') ?? '';
        const resourceId = q.get('resource_id') ?? '';
        return json({
          data: [{ resource_id: resourceId, starts_at: `${day}T09:00:00.000Z`, ends_at: `${day}T09:30:00.000Z` }],
          truncated: false,
        })(route);
      },
    });
    const sheet = await openSheet(page, s);
    await chooseOption(page, sheet, 'Service', 'Test filling');
    await chooseOption(page, sheet, 'Resource', 'Test Chair Two');
    await sheet.getByLabel('Date').fill('2030-03-12');
    await expect(chip(sheet, '13:00')).toBeVisible(); // 09:00 UTC is 13:00 in Dubai
    await chip(sheet, '13:00').click();
    await book(sheet).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent[0]?.body).toEqual({
      ...CREATE_BODY,
      service_id: FILLING.id,
      resource_ids: [CHAIR.id],
      starts_at: '2030-03-12T09:00:00.000Z',
    });
  });

  test('a second press while the booking is being made sends one create', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [slow(400, json(CREATED, 201))] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await book(sheet, 'Saving…').click({ force: true }).catch(() => undefined);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1);
    expect(s.link.sent).toHaveLength(1);
  });

  test('nothing is sent without a free time, and the error names it and takes focus', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    const sheet = await openSheet(page, s);
    await book(sheet).click();
    await expect(sheet.getByText('Pick a free time.')).toBeVisible();
    await expect(sheet.locator('[data-invalid="true"]')).toBeFocused();
    expect(s.create.sent).toHaveLength(0);
  });

  test('no free times and a failed list of free times say so', async ({ browser }) => {
    const page = await openContext(browser);
    const none = scene({ availability: json({ data: [], truncated: false }) });
    const sheet = await openSheet(page, none);
    await expect(sheet.getByText('No free times on this day. Try another date or resource.')).toBeVisible();
    const page2 = await openContext(browser);
    const failed = scene({ availability: refuse(500, 'internal', 'Internal error') });
    const sheet2 = await openSheet(page2, failed);
    await expect(sheet2.getByText(/Free times could not be loaded/)).toBeVisible();
  });
});

test.describe('the booking exists, the link does not', () => {
  test('a failed link keeps the sheet open with the line, takes focus, and Retry repeats ONLY the link', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(502, 'bad_gateway', 'Bad gateway')] });
    const calls = track(page);
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    const alert = notice(sheet);
    await expect(alert).toContainText('Booked, but not linked to this lead yet.');
    await expect(alert).toContainText('Something went wrong on our side');
    await expect(alert).toBeFocused();
    // the booking is not cancelled and cannot be made twice: the form is gone, a Retry takes the primary place
    await expect(sheet.getByRole('button', { name: 'Book appointment' })).toHaveCount(0);
    await expect(chip(sheet)).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1);

    await sheet.getByRole('button', { name: 'Retry linking' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1); // still one booking
    expect(s.detail.urls).toHaveLength(1); // the attendee is already known: not read again
    expect(s.link.sent).toHaveLength(2);
    expect(s.link.sent[1]?.body).toEqual({ booking_attendee_id: ATTENDEE_ID, method: 'exact' });
    expect(calls.filter((c) => !c.startsWith('GET /v1/bookings?'))).toEqual([
      'POST /v1/bookings',
      'GET /v1/bookings/:id',
      'POST /v1/inquiries/:id/attendee-links',
      'POST /v1/inquiries/:id/attendee-links',
    ]);
    await expect(page.getByText('Appointment booked')).toBeVisible();
  });

  test('a link that could not be sent at all (server error) is retried with the same key: the server runs it once', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(500, 'internal', 'Internal error')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('Booked, but not linked to this lead yet.');
    await sheet.getByRole('button', { name: 'Retry linking' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.link.sent[1]?.headers['idempotency-key']).toBe(s.link.sent[0]?.headers['idempotency-key']);
    expect(s.create.sent).toHaveLength(1);
  });

  test('when the booking cannot be read, Retry reads it again and then links; the booking is still made once', async ({ browser }) => {
    const page = await openContext(browser);
    let broken = true; // the client itself retries a read that fails with 5xx, so the server stays down until told
    const s = scene({
      detail: (route) => (broken ? refuse(500, 'internal', 'Internal error')(route) : json(DETAIL)(route)),
    });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('Booked, but not linked to this lead yet.');
    await expect(notice(sheet)).toContainText('Something went wrong on our side');
    expect(s.link.sent).toHaveLength(0);
    broken = false;
    await sheet.getByRole('button', { name: 'Retry linking' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1);
    expect(s.link.sent).toHaveLength(1);
  });

  test('the person is not on the booking (or may not be seen there): not linked, retry offered, nothing guessed', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ detail: json({ ...DETAIL, attendees: [attendee(50, null, 'booked')] }) });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('This person is not listed on the appointment yet.');
    expect(s.link.sent).toHaveLength(0);
  });

  test('422 attendee_contact_mismatch: the booking stands, the Lead is read again, nothing to repeat, Open in calendar is offered', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(422, 'attendee_contact_mismatch', 'Unprocessable')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    const before = s.leadReads();
    await book(sheet).click();
    const alert = notice(sheet);
    await expect(alert).toContainText('Booked, but not linked: this is not the person on this lead.');
    await expect(alert).toBeFocused();
    await expect(sheet.getByRole('button', { name: 'Retry linking' })).toHaveCount(0);
    await expect.poll(() => s.leadReads()).toBeGreaterThan(before);
    expect(s.create.sent).toHaveLength(1);
    expect(s.link.sent).toHaveLength(1);
    await sheet.getByRole('button', { name: 'Open in calendar' }).click();
    await expect(page).toHaveURL(/\/calendar$/);
  });

  test('403 on the link is its own outcome: the booking was made, the words say so, no Retry; Open in calendar and Close', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(403, 'forbidden', 'Forbidden')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('You are not allowed to link bookings to this lead. The booking was made.');
    await expect(notice(sheet)).toBeFocused();
    await expect(sheet.getByRole('button', { name: 'Retry linking' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Open in calendar' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
    expect(s.link.sent).toHaveLength(1);
  });

  test('409 attendee_already_linked: the booking stands and says so', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(409, 'attendee_already_linked', 'Conflict')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('Booked, but not linked: already linked to another lead.');
    await expect(sheet.getByRole('button', { name: 'Open in calendar' }).first()).toBeVisible();
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1);
  });
});

test.describe('a taken slot: overbook', () => {
  test('slot_conflict offers a reason; the same create is sent again with overbook:{reason} under a NEW key', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(409, 'slot_conflict', 'Conflict')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('That time is taken. Pick another time, or book over it and say why.');
    await expect(alert).toBeFocused();
    await expect(sheet.getByLabel('Reason for overbooking')).toBeVisible();
    // the label of the main button names the action now
    // an empty reason is refused on the page, nothing is sent
    await book(sheet, 'Overbook appointment').click();
    await expect(sheet.getByText('Say why this is being overbooked.')).toBeVisible();
    expect(s.create.sent).toHaveLength(1);
    await sheet.getByLabel('Reason for overbooking').fill('Test: the patient asked for this time');
    await book(sheet, 'Overbook appointment').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(2);
    expect(s.create.sent[0]?.body).toEqual(CREATE_BODY);
    expect(s.create.sent[1]?.body).toEqual({ ...CREATE_BODY, overbook: { reason: 'Test: the patient asked for this time' } });
    expect(s.create.sent[1]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.create.sent[1]?.headers['idempotency-key']).not.toBe(s.create.sent[0]?.headers['idempotency-key']);
    expect(s.link.sent).toHaveLength(1);
    // the reason is page content only
    expect(await storageText(page)).not.toContain('the patient asked');
  });

  test('capacity_full says the session is full', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(409, 'capacity_full', 'Conflict')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('That time is full.');
  });

  test('a 403 on the overbook says the person is not allowed to overbook; the sheet stays and nothing is booked', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(409, 'slot_conflict', 'Conflict'), refuse(403, 'forbidden', 'Forbidden')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await sheet.getByLabel('Reason for overbooking').fill('Test reason');
    await book(sheet, 'Overbook appointment').click();
    await expect(sheet.getByRole('alert')).toContainText('You are not allowed to overbook.');
    await expect(sheet.getByRole('alert')).toBeFocused();
    expect(s.link.sent).toHaveLength(0);
    expect(s.detail.urls).toHaveLength(0);
  });

  test('changing the time takes the overbook offer away', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(409, 'slot_conflict', 'Conflict')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByLabel('Reason for overbooking')).toBeVisible();
    await chip(sheet, '14:30').click();
    await expect(sheet.getByLabel('Reason for overbooking')).toHaveCount(0);
    await expect(sheet.getByRole('alert')).toHaveCount(0);
    await book(sheet).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent[1]?.body).toEqual({ ...CREATE_BODY, starts_at: '2030-03-11T10:30:00.000Z' });
  });
});

test.describe('the person cannot be booked', () => {
  test('an erased contact: clear words, nothing booked, only Close is offered', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(410, 'record_erased', 'Gone')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing was booked. This contact was erased.');
    await expect(sheet.getByRole('button', { name: 'Book appointment' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
    expect(s.link.sent).toHaveLength(0);
  });

  test('a merged contact says so, and an invisible one (404) says nothing was booked', async ({ browser }) => {
    const page = await openContext(browser);
    const merged = scene({ create: [mergedRefusal(id('contact', 2))] });
    const sheet = await openSheet(page, merged);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing was booked. This contact was merged into another one.');
    const page2 = await openContext(browser);
    const hidden = scene({ create: [refuse(404, 'not_found', 'Not found')] });
    const sheet2 = await openSheet(page2, hidden);
    await chip(sheet2).click();
    await book(sheet2).click();
    await expect(sheet2.getByRole('alert')).toContainText('Nothing was booked.');
    await expect(sheet2.getByRole('alert')).toContainText('Something here could not be found');
  });

  test('a time that is not free any more (400) is cleared and the free times are read again', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({
      create: [
        (route) =>
          route.fulfill({
            status: 400,
            contentType: 'application/problem+json',
            body: JSON.stringify({ status: 400, code: 'bad_request', title: 'Bad', errors: [{ field: 'starts_at', code: 'slot_not_available' }] }),
          }),
      ],
    });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    const asked = s.availability.urls.length;
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('That time is not free any more.');
    await expect.poll(() => s.availability.urls.length).toBeGreaterThan(asked);
    await expect(chip(sheet)).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('a Location kept in Unite', () => {
  test('the 422 of the availability call shows the words as soon as the sheet opens; no times, nothing can be sent', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ availability: refuse(422, 'field_owned_by_external_system', 'Unprocessable') });
    const sheet = await openSheet(page, s);
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Bookings for this Location are made in another system. Book there.');
    await expect(alert).toBeFocused();
    await expect(sheet.getByRole('button', { name: 'Book appointment' })).toHaveCount(0);
    await expect(sheet.locator('[aria-pressed]')).toHaveCount(0);
    await expect(sheet.getByRole('heading', { name: 'Free times' })).toHaveCount(0); // nothing to show, so no empty heading
    await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
    expect(s.create.sent).toHaveLength(0);
  });

  test('a create refused with the same 422 shows the same words in the sheet', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(422, 'field_owned_by_external_system', 'Unprocessable')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('Bookings for this Location are made in another system. Book there.');
    expect(s.link.sent).toHaveLength(0);
  });
});

test.describe('what the sheet depends on', () => {
  test('services that cannot be read say so and offer nothing to send', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    s.handlers['/v1/scheduling/services'] = refuse(403, 'forbidden', 'Forbidden');
    const sheet = await openSheet(page, s).catch(() => null);
    expect(sheet).not.toBeNull();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Services or resources could not be loaded');
    expect(s.create.sent).toHaveLength(0);
  });

  test('a Lead with no Location and no remembered one says so', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ lead: { location_id: null as unknown as string } });
    await mockCalendar(page, {}, s.handlers);
    await page.goto(LEAD_PATH);
    await page.getByRole('main').getByRole('button', { name: 'Book appointment' }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('has no Location');
  });
});

const DAY_SLOTS: Answer = (route) => {
  const q = new URL(route.request().url()).searchParams;
  const day = q.get('from') ?? '';
  return json({
    data: [{ resource_id: q.get('resource_id') ?? '', starts_at: `${day}T09:00:00.000Z`, ends_at: `${day}T09:30:00.000Z` }],
    truncated: false,
  })(route);
};
const opener = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Book appointment' });

test.describe('a booking is not forgotten, and not made twice', () => {
  test('Close after "not linked" and open again: the sheet opens on the same notice, a fresh form is never offered, and Retry links the same booking', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(502, 'bad_gateway', 'Bad gateway')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toContainText('Booked, but not linked to this lead yet.');
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await opener(page).click();
    const again = page.getByRole('dialog', { name: 'Book appointment' });
    await expect(notice(again)).toContainText('Booked, but not linked to this lead yet.');
    await expect(notice(again)).toBeFocused();
    await expect(again.getByRole('button', { name: 'Book appointment' })).toHaveCount(0);
    await expect(again.getByRole('heading', { name: 'Free times' })).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1);
    await again.getByRole('button', { name: 'Retry linking' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(1); // the same booking was linked
    expect(s.link.sent).toHaveLength(2);
    expect(s.link.sent[1]?.body).toEqual({ booking_attendee_id: ATTENDEE_ID, method: 'exact' });
    // linked: the next one is a deliberate new booking, on a fresh form
    await opener(page).click();
    await expect(chip(page.getByRole('dialog'), '14:00')).toBeVisible();
  });

  test('a booking that stands (not allowed to link) is not offered again either way: the next press is a fresh form', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ link: [refuse(403, 'forbidden', 'Forbidden')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(notice(sheet)).toBeVisible();
    await sheet.getByRole('button', { name: 'Close' }).click();
    await opener(page).click();
    await expect(chip(page.getByRole('dialog'), '14:00')).toBeVisible();
  });

  test('after an outcome nobody knows the choices are read-only; Book again sends the SAME create under the SAME key', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(500, 'internal', 'Internal error')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('It may have been booked. Press Book again, or check the calendar first.');
    await expect(sheet.getByRole('alert')).toBeFocused();
    await expect(chip(sheet, '14:30')).toBeDisabled();
    await expect(sheet.getByRole('button', { name: /Service$/ })).toBeDisabled();
    await expect(sheet.getByRole('button', { name: /Resource$/ })).toBeDisabled();
    await expect(sheet.getByLabel('Date')).toBeDisabled();
    await expect(sheet.getByRole('button', { name: 'Open in calendar' })).toBeVisible();
    await book(sheet).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(2);
    expect(s.create.sent[1]?.body).toEqual(s.create.sent[0]?.body);
    expect(s.create.sent[1]?.headers['idempotency-key']).toBe(s.create.sent[0]?.headers['idempotency-key']);
    expect(s.link.sent).toHaveLength(1);
  });

  test('after a refusal that is known (an erased contact) the fields stay read-only and a time cannot be pressed', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [refuse(410, 'record_erased', 'Gone')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await expect(sheet.getByRole('alert')).toContainText('was erased');
    await expect(chip(sheet, '14:30')).toBeDisabled();
    await chip(sheet, '14:30').click({ force: true }).catch(() => undefined);
    await expect(sheet.getByRole('alert')).toContainText('was erased');
    await expect(sheet.getByRole('button', { name: 'Book appointment' })).toHaveCount(0);
  });
});

test.describe('the date and the calendar', () => {
  test('the date is also written in words in the Location’s format, and follows the field', async ({ browser }) => {
    const page = await openContext(browser);
    const sheet = await openSheet(page, scene());
    await expect(sheet.getByText('Monday, Mar 11, 2030')).toBeVisible();
    await sheet.getByLabel('Date').fill('2030-03-12');
    await expect(sheet.getByText('Tuesday, Mar 12, 2030')).toBeVisible();
  });

  test('"Open in calendar" opens the Calendar on the booked day, with no date in the address (from the confirmation)', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ availability: DAY_SLOTS });
    const sheet = await openSheet(page, s);
    await sheet.getByLabel('Date').fill('2030-03-12');
    await chip(sheet, '13:00').click();
    await book(sheet).click();
    await page.getByRole('button', { name: 'Open in calendar' }).click();
    await expect(page).toHaveURL(/\/calendar$/);
    expect(page.url()).not.toContain('2030');
    await expect(page.getByRole('region', { name: /Calendar grid, Tuesday, Mar 12, 2030/ })).toBeVisible();
  });

  test('and from the notice in the sheet', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ availability: DAY_SLOTS, link: [refuse(502, 'bad_gateway', 'Bad gateway')] });
    const sheet = await openSheet(page, s);
    await sheet.getByLabel('Date').fill('2030-03-12');
    await chip(sheet, '13:00').click();
    await book(sheet).click();
    await sheet.getByRole('button', { name: 'Open in calendar' }).click();
    await expect(page.getByRole('region', { name: /Calendar grid, Tuesday, Mar 12, 2030/ })).toBeVisible();
  });

  test('the Calendar opened from the side bar still opens on today', async ({ browser }) => {
    const page = await openContext(browser);
    await mockCalendar(page, { services: [CLEAN], resources: [DR] });
    await page.goto('/calendar');
    await expect(page.getByRole('region', { name: /Calendar grid, Monday, Mar 11, 2030/ })).toBeVisible();
  });
});

test.describe('keyboard only', () => {
  test('open, pick a time and book without the mouse; focus returns to the page', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    await mockCalendar(page, { services: [CLEAN, FILLING], resources: [DR, CHAIR] }, s.handlers);
    await page.goto(LEAD_PATH);
    const opener = page.getByRole('main').getByRole('button', { name: 'Book appointment' });
    await opener.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'Book appointment' });
    await expect(chip(sheet, '14:30')).toBeVisible();
    // Tab to the time, press it with the space bar, Tab on to the main button, press it with Enter
    for (let i = 0; i < 12; i++) {
      if ((await chip(sheet, '14:30').evaluate((el) => el === document.activeElement)) === true) break;
      await page.keyboard.press('Tab');
    }
    await expect(chip(sheet, '14:30')).toBeFocused();
    await page.keyboard.press('Space');
    await expect(chip(sheet, '14:30')).toHaveAttribute('aria-pressed', 'true');
    for (let i = 0; i < 12; i++) {
      if ((await book(sheet).evaluate((el) => el === document.activeElement)) === true) break;
      await page.keyboard.press('Tab');
    }
    await expect(book(sheet)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent[0]?.body).toEqual({ ...CREATE_BODY, starts_at: '2030-03-11T10:30:00.000Z' });
    await expect(page.getByText('Appointment booked')).toBeVisible();
    await expect(opener).toBeFocused(); // focus is back where it was, not on the page behind
  });

  test('Escape closes the sheet and sends nothing', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene();
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent).toHaveLength(0);
  });
});

test.describe('the Location’s time zone', () => {
  test('a person in another zone is told whose clock the times are on; the time sent is still the Location’s 14:00', async ({ browser }) => {
    const page = await openContext(browser, { timezone: 'Asia/Kolkata' });
    const s = scene();
    const sheet = await openSheet(page, s);
    const note = 'Times are on Gulf Standard Time (Asia/Dubai).';
    await expect(sheet.getByText(note)).toBeVisible();
    await chip(sheet, '14:00').click();
    await book(sheet).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.create.sent[0]?.body).toEqual(CREATE_BODY); // 14:00 in Dubai is 10:00 UTC, whoever is looking
  });

  test('the booked summary repeats the note when the link failed', async ({ browser }) => {
    const page = await openContext(browser, { timezone: 'Asia/Kolkata' });
    const s = scene({ link: [refuse(502, 'bad_gateway', 'Bad gateway')] });
    const sheet = await openSheet(page, s);
    await chip(sheet, '14:00').click();
    await book(sheet).click();
    await expect(sheet.getByText(/14:00 · Times are on Gulf Standard Time/)).toBeVisible();
  });

  test('no note when the person is on the Location’s own clock', async ({ browser }) => {
    const page = await openContext(browser);
    const sheet = await openSheet(page, scene());
    await expect(sheet.getByText(/Times are on/)).toHaveCount(0);
  });
});

test.describe('closing while sending', () => {
  test('Escape and Cancel do nothing while the booking and its link are being sent; a failed link still shows the line', async ({ browser }) => {
    const page = await openContext(browser);
    const s = scene({ create: [slow(800, json(CREATED, 201))], link: [refuse(502, 'bad_gateway', 'Bad gateway')] });
    const sheet = await openSheet(page, s);
    await chip(sheet).click();
    await book(sheet).click();
    await page.keyboard.press('Escape');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(notice(sheet)).toContainText('Booked, but not linked to this lead yet.');
    expect(s.create.sent).toHaveLength(1);
    // after that it can be closed again
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

/* ---- every state, light, dark and right-to-left: axe and a look ---- */

type StateName = 'form' | 'unlinked' | 'stands' | 'forbidden' | 'maybe' | 'overbook' | 'unite' | 'error';

async function reach(page: Page, state: StateName) {
  const over: Record<StateName, Scene> = {
    form: {},
    unlinked: { link: [refuse(502, 'bad_gateway', 'Bad gateway')] },
    forbidden: { link: [refuse(403, 'forbidden', 'Forbidden')] },
    maybe: { create: [refuse(500, 'internal', 'Internal error')] },
    stands: { link: [refuse(409, 'attendee_already_linked', 'Conflict')] },
    overbook: { create: [refuse(409, 'slot_conflict', 'Conflict')] },
    unite: { availability: refuse(422, 'field_owned_by_external_system', 'Unprocessable') },
    error: { create: [refuse(410, 'record_erased', 'Gone')] },
  };
  const s = scene(over[state]);
  const sheet = await openSheet(page, s);
  if (state === 'form' || state === 'unite') return sheet;
  await chip(sheet).click();
  await book(sheet).click();
  await expect(sheet.locator('[role="alert"], [data-state="booked-not-linked"]')).toBeVisible();
  if (state === 'overbook') await expect(sheet.getByLabel('Reason for overbooking')).toBeVisible();
  return sheet;
}

const THEMES = [
  { name: 'light', opts: {} },
  { name: 'dark', opts: { scheme: 'dark' as const } },
  { name: 'light-rtl', opts: { rtl: true } },
  { name: 'dark-rtl', opts: { scheme: 'dark' as const, rtl: true } },
];
const STATES: StateName[] = ['form', 'unlinked', 'stands', 'forbidden', 'maybe', 'overbook', 'unite', 'error'];

for (const theme of THEMES) {
  test.describe(`accessibility and look: ${theme.name}`, () => {
    for (const state of STATES) {
      test(`${state}: no serious axe violation (wcag2a, wcag2aa, wcag22aa)`, async ({ browser }) => {
        const page = await openContext(browser, theme.opts);
        await reach(page, state);
        await expectNoSeriousViolations(page);
        // the screenshots to look at: the form in every theme, each banner in the two extremes
        if (state === 'form' || theme.name === 'light' || theme.name === 'dark-rtl') {
          await page.screenshot({ path: `${SHOTS}/lead-book-${state}-${theme.name}.png` });
        }
      });
    }
  });
}

test('right-to-left: the sheet’s own layout is mirrored and the times stay readable', async ({ browser }) => {
  const page = await openContext(browser, { rtl: true });
  const sheet = await reach(page, 'form');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(chip(sheet, '14:00')).toBeVisible();
});
