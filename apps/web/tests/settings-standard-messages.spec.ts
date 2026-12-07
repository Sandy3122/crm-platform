// M6-18: Settings > Automations > Standard messages in a real browser against a mocked API. The five messages the
// platform owns, and the whole careful switch-on in the order the screen puts it: the wording and the timing inside
// the bounds, the old sender confirmed off, what switching on would mean, switching on from a time, covering the
// visits already booked, the first two weeks, and switching off with the call list that follows.
// Also the staff side of a duplicate: "Sent twice" on the thread in the Inbox.
// Synthetic data only; the specs assert that no name, number or message text leaves the browser.
import { expect, expectWrite, test } from './fixtures';
import {
  BOOKING,
  notificationsApi,
  ROLLBACK_LIST,
  SEND_REPORT,
  whatsappReads,
} from './support/automations';
import {
  chooseOption,
  DIRS,
  expectNoSeriousViolations,
  pickRadio,
  SCHEMES,
  shot,
  themedPage,
} from './support/forms';
import { inboxScene, openInbox } from './support/inbox';
import { conversation, forbidden, inboxId, json, mockApi, refuse } from './support/synthetic';

const LIST = '/settings/automations/standard-messages';
const ONE = `${LIST}?message=reminder`;

/** A section of the page, found by its own heading (a `<section>` carries no landmark name here). */
const section = (page: import('@playwright/test').Page, title: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name: title, level: 2 }) });

/** A reminder with everything the screen needs before it can be switched on. */
const READY = {
  template_name: 'test_visit_reminder',
  template_language: 'en',
  old_sender_off_at: '2026-12-01T06:00:00.000Z',
};

test.describe('the five messages', () => {
  test('each one is a row with its state, when it goes out and what is still missing', async ({ page }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(LIST);
    await expect(page.getByRole('heading', { name: 'Standard messages', level: 1 })).toBeVisible();
    await expect(page.locator('[data-message]')).toHaveCount(5);
    const reminder = page.locator('[data-message="reminder"]');
    await expect(reminder).toContainText('Reminder before the booking');
    await expect(reminder).toContainText('1 day before the booking starts');
    await expect(reminder).toContainText('Template missing');
    await expect(reminder).toContainText('Old sender not confirmed');
    await expect(reminder).toHaveAttribute('data-state', 'off');
    // a message that goes out at once says so once, in what it is for: no second "as soon as it happens" line
    const confirmation = page.locator('[data-message="booking_confirmation"]');
    await expect(confirmation).toContainText('Sent as soon as a booking is made.');
    await expect(confirmation).not.toContainText('As soon as it happens');
  });

  test('the old-sender rule is explained once, at the top, and not in every row', async ({ page }) => {
    await mockApi(page, notificationsApi('reminder').handlers);
    await page.goto(LIST);
    await expect(page.getByText('One sender for each message.')).toHaveCount(1);
    await expect(page.locator('[data-message]').first()).not.toContainText('whatever sent');
    await expect(page.locator('[data-message="reminder"]')).not.toContainText('Confirm that');
  });

  test('a count of people is in the right plural', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY, enabled: true, duplicate_flags: 1 } },
    });
    await mockApi(page, api.handlers);
    await page.goto(LIST);
    await expect(page.locator('[data-message="reminder"]')).toContainText(
      'Staff reported 1 person who got this message twice.',
    );
  });

  test('a message that is ready says so, and one that is on is marked on', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY }, booking_confirmation: { ...READY, enabled: true } },
    });
    await mockApi(page, api.handlers);
    await page.goto(LIST);
    await expect(page.locator('[data-message="reminder"]')).toContainText('Ready to switch on.');
    await expect(page.locator('[data-message="booking_confirmation"]')).toHaveAttribute('data-state', 'on');
  });

  test('not permitted has its designed state', async ({ page }) => {
    await mockApi(page, { ...notificationsApi('reminder').handlers, '/v1/notification-types': forbidden });
    await page.goto(LIST);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });

  test('Set up opens one message, with a platform code in the address and no name', async ({ page }) => {
    await mockApi(page, notificationsApi('reminder').handlers);
    await page.goto(LIST);
    await page.getByRole('link', { name: 'Set up Reminder before the booking' }).click();
    await expect(page).toHaveURL(new RegExp('\\?message=reminder$'));
    await expect(page.getByRole('heading', { name: 'Reminder before the booking', level: 1 })).toBeVisible();
  });
});

test.describe('the wording and the timing', () => {
  test('the bounds are said, and the saved change carries only the three things it lets you set', async ({
    page,
  }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await expect(page.getByText('Choose between 7 days and 1 hour before the booking starts')).toBeVisible();
    await page.getByRole('textbox', { name: 'Template name' }).fill('test_visit_reminder');
    await page.getByRole('textbox', { name: 'Template language' }).fill('en');
    await page.getByRole('textbox', { name: 'How long before the booking' }).fill('2');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => api.typeWrites.sent.length).toBe(1);
    expectWrite(api.typeWrites.sent[0], {
      method: 'PUT',
      path: '/v1/notification-types/reminder',
      body: {
        template_name: 'test_visit_reminder',
        template_language: 'en',
        offset_minutes: -2880,
        location_ids: [],
      },
    });
  });

  test('a time outside the bounds is refused before anything is sent', async ({ page }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await page.getByRole('textbox', { name: 'How long before the booking' }).fill('30');
    await chooseOption(page, page.locator('main'), 'Minutes, hours or days', 'Minutes');
    await expect(page.getByText('That is outside the range above.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(api.typeWrites.sent).toHaveLength(0);
  });

  test('the old sender is confirmed off with one write', async ({ page }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Confirm the old sender is off' }).click();
    await expect.poll(() => api.oldSender.sent.length).toBe(1);
    expectWrite(api.oldSender.sent[0], {
      method: 'POST',
      path: '/v1/notification-types/reminder/old-sender-off',
    });
  });
});

test.describe('the template is picked, not typed', () => {
  test('only approved templates for a booking are offered, and the name and language are sent together', async ({
    page,
  }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, { ...api.handlers, ...whatsappReads() });
    await page.goto(ONE);
    await expect(page.getByRole('textbox', { name: 'Template name' })).toHaveCount(0);
    await page.getByRole('button', { name: /Template/ }).first().click();
    await expect(page.getByRole('option', { name: 'test_visit_reminder (English)' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'test_visit_reminder (Arabic)' })).toBeVisible();
    // a marketing template and one that is not approved are not on the list
    await expect(page.getByRole('option', { name: /test_offer_news/ })).toHaveCount(0);
    await expect(page.getByRole('option', { name: /test_draft_template/ })).toHaveCount(0);
    await page.getByRole('option', { name: 'test_visit_reminder (Arabic)' }).click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => api.typeWrites.sent.length).toBe(1);
    expectWrite(api.typeWrites.sent[0], {
      method: 'PUT',
      path: '/v1/notification-types/reminder',
      body: {
        template_name: 'test_visit_reminder',
        template_language: 'ar',
        offset_minutes: -1440,
        location_ids: [],
      },
    });
  });

  test('the timing group carries its own help, and the name and the language are not two fields', async ({
    page,
  }) => {
    await mockApi(page, { ...notificationsApi('reminder').handlers, ...whatsappReads() });
    await page.goto(ONE);
    const timing = page.getByRole('group', { name: 'When it goes out' });
    await expect(timing).toContainText('Choose between 7 days and 1 hour before the booking starts');
    await expect(page.getByRole('textbox', { name: 'Template language' })).toHaveCount(0);
  });
});

test.describe('switching on', () => {
  test('it cannot be switched on while something is missing, and says what', async ({ page }) => {
    await mockApi(page, notificationsApi('reminder').handlers);
    await page.goto(ONE);
    const panel = section(page, 'What switching it on would mean');
    await expect(panel).toContainText('Template missing');
    await expect(panel.getByRole('button', { name: 'Switch on from this time' })).toBeDisabled();
  });

  test('what it would mean is counted, the visits near the start are warned about, and it is switched on', async ({
    page,
  }) => {
    const api = notificationsApi('reminder', { over: { reminder: READY } });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const panel = section(page, 'What switching it on would mean');
    await expect(panel).toContainText('42');
    await expect(panel).toContainText('39');
    await expect(panel).toContainText('most likely to get the message twice');
    await panel.getByRole('button', { name: 'Switch on from this time' }).click();
    // it asks first, in words: real messages go to people; nothing is sent until it is confirmed
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('the CRM sends this message to');
    expect(api.on.sent).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Switch on', exact: true }).click();
    await expect.poll(() => api.on.sent.length).toBe(1);
    const sent = api.on.sent[0];
    expect(`${sent?.method} ${sent?.path}`).toBe('POST /v1/notification-types/reminder/switch-on');
    expect(typeof (sent?.body as { start_at?: unknown })?.start_at).toBe('string');
  });

  test('after switching on, focus moves on to the next step and not to the page', async ({ page }) => {
    const api = notificationsApi('reminder', { over: { reminder: READY } });
    const on = notificationsApi('reminder', { over: { reminder: { ...READY, enabled: true } } });
    // the list answers "off" until the switch-on is sent, then "on": the opener is replaced by the backfill
    await mockApi(page, {
      ...api.handlers,
      '/v1/notification-types': (route) =>
        (api.on.sent.length > 0 ? on.handlers['/v1/notification-types'] : api.handlers['/v1/notification-types'])?.(
          route,
        ),
    });
    await page.goto(ONE);
    await section(page, 'What switching it on would mean')
      .getByRole('button', { name: 'Switch on from this time' })
      .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Switch on', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Bookings already in the diary', level: 2 })).toBeFocused();
  });

  test('cancelling the switch-on question sends nothing', async ({ page }) => {
    const api = notificationsApi('reminder', { over: { reminder: READY } });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const opener = section(page, 'What switching it on would mean').getByRole('button', {
      name: 'Switch on from this time',
    });
    await opener.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(api.on.sent).toHaveLength(0);
  });

  test('the start time is said back in words, so 04/12 cannot be read as 12 April', async ({ page }) => {
    await mockApi(page, notificationsApi('reminder', { over: { reminder: READY } }).handlers);
    await page.goto(ONE);
    const panel = section(page, 'What switching it on would mean');
    await panel.getByLabel('Start sending from').fill('2026-12-04T14:25');
    await expect(panel).toContainText('Sending starts on Dec 4, 2026');
    await expect(panel).toContainText('Time zone:');
    await expect(panel).not.toContainText('In the time of');
  });

  test('a refusal is said in words and nothing is switched on', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: READY },
      writes: refuse(400, 'not_ready', 'Bad request'),
    });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await section(page, 'What switching it on would mean')
      .getByRole('button', { name: 'Switch on from this time' })
      .click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Switch on', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('the template must be set, approved');
  });

  test('the visits already in the diary are covered with one write, after asking', async ({ page }) => {
    // the backfill only exists once the message is on: it covers what switching on does not
    const api = notificationsApi('reminder', { over: { reminder: { ...READY, enabled: true } } });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const panel = section(page, 'Bookings already in the diary');
    await expect(panel).toContainText('It would cover 17 bookings and reach 16 people.');
    // cancelling the question sends nothing
    await panel.getByRole('button', { name: 'Cover these bookings too' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('sends messages to 16 contacts for 17 bookings');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(api.backfill.sent).toHaveLength(0);
    // confirming sends exactly one write
    await panel.getByRole('button', { name: 'Cover these bookings too' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cover 17 bookings' }).click();
    await expect.poll(() => api.backfill.sent.length).toBe(1);
    expectWrite(api.backfill.sent[0], {
      method: 'POST',
      path: '/v1/notification-types/reminder/backfill',
    });
  });
});

test.describe('watching it and stopping it', () => {
  test('the first two weeks show the sends a day and what staff reported', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY, enabled: true, duplicate_flags: 2 } },
    });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const panel = section(page, 'The first two weeks');
    await expect(panel).toContainText(`${SEND_REPORT[0]?.sends} sent`);
    await expect(panel).toContainText('Staff reported 2 people who got this message twice.');
    // the days are dates in the page's format, not "2026-12-03", and the page asks for nothing it cannot show
    await expect(panel).toContainText('Dec 3, 2026');
    await expect(panel).not.toContainText('2026-12-03');
    await expect(panel).not.toContainText('more sends than');
    await expect(panel).toContainText('Report a message sent twice');
  });

  test('a row of the call list opens its booking in the Calendar', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY, switched_off_at: '2026-12-03T10:00:00.000Z' } },
    });
    await mockApi(page, { ...api.handlers, '/v1/bookings/:id': json(BOOKING) });
    await page.goto(ONE);
    await section(page, 'People who were not told')
      .getByRole('button', { name: /^Open in calendar/ })
      .click();
    await expect(page).toHaveURL(/\/calendar$/);
  });

  test('switching off asks first, then the call list says who was missed', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY, enabled: true } },
    });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Switch off', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('waiting to go out stops now');
    await dialog.getByRole('button', { name: 'Switch off' }).click();
    await expect.poll(() => api.off.sent.length).toBe(1);
    expectWrite(api.off.sent[0], { method: 'POST', path: '/v1/notification-types/reminder/switch-off' });
  });

  test('a message that was switched off lists the visits whose message never went out', async ({ page }) => {
    const api = notificationsApi('reminder', {
      over: { reminder: { ...READY, switched_off_at: '2026-12-03T10:00:00.000Z' } },
    });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const panel = section(page, 'People who were not told');
    await expect(panel).toContainText('Call them, or send a message by hand.');
    // a name for the visit and its Location, and no id to read out: the row opens the booking instead
    await expect(panel).not.toContainText(String(ROLLBACK_LIST[0]?.booking_id).slice(0, 8));
    await expect(panel.getByRole('button', { name: /^Open in calendar, the booking on/ })).toBeVisible();
    // a message that is off has nothing left to stop: the section that offers it is not shown
    await expect(page.getByRole('heading', { name: 'Stopping it again' })).toHaveCount(0);
  });
});

/** The thread's actions: "Report a message sent twice" is under More actions, beside Assign, Resolve and Book. */
async function openSentTwice(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: /Test Contact One/ }).first().click();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Report a message sent twice' }).click();
  return page.getByRole('dialog');
}

test('the thread reports a message that was sent twice, with the thread id only', async ({ browser }) => {
  const page = await openInbox(browser);
  const flag = notificationsApi('reminder', {
    over: { reminder: { ...READY, enabled: true }, booking_confirmation: { ...READY, enabled: true } },
  });
  await inboxScene({ rows: [conversation(1)] }).install(page, flag.handlers);
  await page.goto('/inbox');
  // the entry point names an action and does not take a place beside the everyday buttons
  await page.getByRole('button', { name: /Test Contact One/ }).first().click();
  await expect(page.getByRole('button', { name: 'Sent twice' })).toHaveCount(0);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Report a message sent twice' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Which message was sent twice?');
  // only the messages that are switched on are offered
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { name: /Reminder on the day/ })).toHaveCount(0);
  await pickRadio(dialog, 'Reminder before the booking');
  await dialog.getByRole('button', { name: 'Report it' }).click();
  await expect.poll(() => flag.flag.sent.length).toBe(1);
  expectWrite(flag.flag.sent[0], {
    method: 'POST',
    path: '/v1/notification-types/reminder/duplicate-flags',
    body: { conversation_id: inboxId('conversation', 1) },
  });
});

test('with no standard message switched on the thread says so and offers nothing to report', async ({
  browser,
}) => {
  const page = await openInbox(browser);
  await inboxScene({ rows: [conversation(1)] }).install(page, notificationsApi('reminder').handlers);
  await page.goto('/inbox');
  const dialog = await openSentTwice(page);
  await expect(dialog).toContainText('No standard message is switched on');
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Report it' })).toBeDisabled();
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`standard messages: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, notificationsApi('reminder', { over: { reminder: READY } }).handlers);
      await page.goto(LIST);
      await expect(page.getByRole('list', { name: 'Standard messages' })).toBeVisible();
      await shot(page, `standard-messages-list-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await page.goto(ONE);
      await expect(page.getByRole('heading', { name: 'Reminder before the booking', level: 1 })).toBeVisible();
      await shot(page, `standard-messages-detail-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}

/** A message that is switched on: the badge, the report, the stop section and the picker, in every theme and direction. */
for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`standard messages, switched on: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      const on = {
        reminder: { ...READY, enabled: true, start_at: '2026-12-01T06:00:00.000Z', duplicate_flags: 1 },
      };
      await mockApi(page, { ...notificationsApi('reminder', { over: on }).handlers, ...whatsappReads() });
      await page.goto(LIST);
      await expect(page.getByRole('list', { name: 'Standard messages' })).toBeVisible();
      await expect(page.locator('[data-message="reminder"]')).toHaveAttribute('data-state', 'on');
      await shot(page, `standard-messages-list-on-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await page.goto(ONE);
      await expect(page.getByRole('heading', { name: 'Reminder before the booking', level: 1 })).toBeVisible();
      // the state is said once, under "Where it stands", and not again beside the heading
      await expect(page.getByText('On', { exact: true })).toHaveCount(1);
      await expect(page.getByRole('heading', { name: 'The first two weeks', level: 2 })).toBeVisible();
      await shot(page, `standard-messages-detail-on-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}

/** A message that was switched off: the call list, in every theme and direction. */
for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`standard messages, switched off again: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      const off = { reminder: { ...READY, switched_off_at: '2026-12-03T10:00:00.000Z' } };
      await mockApi(page, notificationsApi('reminder', { over: off }).handlers);
      await page.goto(ONE);
      await expect(page.getByRole('heading', { name: 'People who were not told', level: 2 })).toBeVisible();
      await shot(page, `standard-messages-off-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
