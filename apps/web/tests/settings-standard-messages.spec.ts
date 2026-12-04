// M6-18: Settings > Automations > Standard messages in a real browser against a mocked API. The five messages the
// platform owns, and the whole careful switch-on in the order the screen puts it: the wording and the timing inside
// the bounds, the old sender confirmed off, what switching on would mean, switching on from a time, covering the
// visits already booked, the first two weeks, and switching off with the call list that follows.
// Also the staff side of a duplicate: "Sent twice" on the thread in the Inbox.
// Synthetic data only; the specs assert that no name, number or message text leaves the browser.
import { expect, expectWrite, test } from './fixtures';
import { notificationsApi, ROLLBACK_LIST, SEND_REPORT } from './support/automations';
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
import { conversation, forbidden, inboxId, mockApi, refuse } from './support/synthetic';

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
  test('each one says what it is for, when it goes out and what is still missing', async ({ page }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(LIST);
    await expect(page.getByRole('heading', { name: 'Standard messages', level: 1 })).toBeVisible();
    await expect(page.locator('[data-message]')).toHaveCount(5);
    const reminder = page.locator('[data-message="reminder"]');
    await expect(reminder).toContainText('Reminder before the visit');
    await expect(reminder).toContainText('1 day before the visit starts');
    await expect(reminder).toContainText('Pick the approved template this message uses.');
    await expect(reminder).toContainText('Confirm that whatever sent this message before');
    await expect(page.locator('[data-message="booking_confirmation"]')).toContainText(
      'As soon as it happens',
    );
    await expect(reminder).toHaveAttribute('data-state', 'off');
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
    await page.getByRole('link', { name: 'Set up Reminder before the visit' }).click();
    await expect(page).toHaveURL(new RegExp('\\?message=reminder$'));
    await expect(page.getByRole('heading', { name: 'Reminder before the visit', level: 1 })).toBeVisible();
  });
});

test.describe('the wording and the timing', () => {
  test('the bounds are said, and the saved change carries only the three things it lets you set', async ({
    page,
  }) => {
    const api = notificationsApi('reminder');
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    await expect(page.getByText('Choose between 7 days and 1 hour before the visit starts')).toBeVisible();
    await page.getByRole('textbox', { name: 'Template name' }).fill('test_visit_reminder');
    await page.getByRole('textbox', { name: 'Template language' }).fill('en');
    await page.getByRole('textbox', { name: 'How long before the visit' }).fill('2');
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
    await page.getByRole('textbox', { name: 'How long before the visit' }).fill('30');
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

test.describe('switching on', () => {
  test('it cannot be switched on while something is missing, and says what', async ({ page }) => {
    await mockApi(page, notificationsApi('reminder').handlers);
    await page.goto(ONE);
    const panel = section(page, 'What switching it on would mean');
    await expect(panel).toContainText('Pick the approved template this message uses.');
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
    await expect.poll(() => api.on.sent.length).toBe(1);
    const sent = api.on.sent[0];
    expect(`${sent?.method} ${sent?.path}`).toBe('POST /v1/notification-types/reminder/switch-on');
    expect(typeof (sent?.body as { start_at?: unknown })?.start_at).toBe('string');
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
    await expect(page.getByRole('alert')).toContainText('the template must be set, approved');
  });

  test('the visits already in the diary are covered with one write', async ({ page }) => {
    // the backfill only exists once the message is on: it covers what switching on does not
    const api = notificationsApi('reminder', { over: { reminder: { ...READY, enabled: true } } });
    await mockApi(page, api.handlers);
    await page.goto(ONE);
    const panel = section(page, 'The visits already in the diary');
    await expect(panel).toContainText('It would cover 17 visits and reach 16 people.');
    await panel.getByRole('button', { name: 'Cover these visits too' }).click();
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
    const panel = section(page, 'Stopping it again');
    await expect(panel).toContainText('Call them, or send a message by hand.');
    await expect(panel).toContainText(String(ROLLBACK_LIST[0]?.booking_id).slice(0, 8));
  });
});

test('the thread reports a message that was sent twice, with the thread id only', async ({ browser }) => {
  const page = await openInbox(browser);
  const flag = notificationsApi('reminder');
  await inboxScene({ rows: [conversation(1)] }).install(page, flag.handlers);
  await page.goto('/inbox');
  await page.getByRole('button', { name: /Test Contact One/ }).first().click();
  await page.locator('[data-action="sent-twice"]').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Which message was sent twice?');
  await pickRadio(dialog, 'Reminder before the visit');
  await dialog.getByRole('button', { name: 'Report it' }).click();
  await expect.poll(() => flag.flag.sent.length).toBe(1);
  expectWrite(flag.flag.sent[0], {
    method: 'POST',
    path: '/v1/notification-types/reminder/duplicate-flags',
    body: { conversation_id: inboxId('conversation', 1) },
  });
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
      await expect(page.getByRole('heading', { name: 'Reminder before the visit', level: 1 })).toBeVisible();
      await shot(page, `standard-messages-detail-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
