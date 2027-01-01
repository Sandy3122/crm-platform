// M4-09: the shared inbox screen at /inbox, in a real browser against a mocked API (synthetic data only), written from
// the task's criteria and design decisions before the screen exists. Every write asserts what the browser sent.
// The clock is pinned to Monday 11 March 2030, 12:00 in Dubai; the browser zone is Asia/Dubai.
//
// THE CONTRACT THIS FILE STATES (the builder implements to these names; strings are English; ids are fixed here)
//
//  Page      route /inbox; main has a level-1 heading "Inbox". Two panes, marked with the hooks `data-pane="list"` (region
//            "Conversation list") and `data-pane="thread"` (region "Conversation"). The list stays on the inline-start
//            side in both directions (so it is on the right in Arabic). At 375 px one pane shows at a time.
//  Filters   ONE set (M15-IX review): the folder column, a listbox "Folders" with options All chats, Unassigned, Assigned
//            to me, Needs reply, Held, Mentions, Pinned, Open, Resolved, then the live chat tags (All chats is selected on
//            load and sends no filter; Held and Needs reply send ?held=true and ?needs_reply=true, the other folders
//            ?folder=<code>, a tag ?tag_id=). While a thread is open on a narrower screen the column folds into a menu
//            "Folders" behind the button [data-action="folder-menu"] at the top of the list pane (chooseFolder).
//  List      list "Conversations"; a row is ONE button whose name starts with the person ("Test Contact One", or "Unknown
//            sender" when the API omits the name); the selected row has aria-current="true". A row shows a <time
//            datetime=last_message_at> and the badges "Window open" | "Window closed", "Opted out of marketing", "Held",
//            "Needs reply". A row NEVER shows message text and the list never reads messages. Button "Load more" while
//            next_cursor is given (the same filter is sent with the cursor).
//  States    [data-state="loading"] (skeleton), [data-state="empty"] with the text of the folder: Assigned to me "No
//            conversations assigned to you.", Unassigned "No unassigned conversations.", Held "No held conversations.",
//            Needs reply "Nothing needs a reply.", All chats "No conversations yet."; [data-state="error"] "Conversations could not be
//            loaded." with a button "Try again"; [data-state="not-permitted"] "You do not have access to the inbox."
//            (for 403 AND 404); [data-state="offline"] "You are offline. The inbox needs a connection." when the browser
//            is offline.
//  Thread    heading level 2 with the person's name ("Unknown sender" when held). Messages in list "Messages", OLDEST at
//            the top (the API is asked order=newest and the page reversed); each item has the label "From the patient" or
//            "From us", a <time datetime=sent_at> and the body ONLY when the API returned it (an omitted body shows
//            nothing, no placeholder). When `delivery_status` is present on an outbound message the item says
//            "Delivery: Queued|Accepted|Sent|Delivered|Read|Failed". Button "Load earlier messages" while next_cursor.
//  Window    [data-state="window-open"] "Reply window open, 5 h 20 min left" (hours and minutes from the platform clock),
//            or [data-state="window-closed"] "Reply window closed. Only a template can be sent."
//  Composer  textbox "Message" and button "Send" (disabled while empty and while a send runs; disabled with the window
//            closed), button "Send a template" (always enabled) opening dialog "WhatsApp templates" with a list
//            "Templates" (one button per template: its name, "CATEGORY | LANGUAGE" and its body) and "Close"; picking one
//            opens "Send template message" (a Preview region and one required input per named variable, "Send" and
//            "Cancel"; M15-TPL-SEND). The templates are read when the dialog opens.
//            outside_window on a text reply opens this dialog with "The 24-hour window has closed, so only a template can
//            be sent." and keeps the typed text. Refusals stay in the dialog as an alert: consent_missing "has not agreed
//            to marketing messages", opted_out "opted out of marketing messages", template_not_sendable "cannot be sent
//            right now", no_connection "WhatsApp is not connected". A template's named variables each need a value
//            (M15-TPL-SEND); one the sync has not read yet is sent with body_values: {} as before.
//  Assign    buttons "Assign to me" (an unassigned thread), "Unassign" (an assigned one), "Assign to…" (a menu of the
//            people from GET /v1/conversations/{id}/assignable, items named by their display_name: no members.manage needed). If-Match is the thread's ETag. 412 and 428 say
//            "Someone else changed this conversation" and read the thread again.
//  Status    buttons "Resolve" (an open thread) and "Reopen" (a closed one), If-Match, no body.
//  Badges    "Opted out of marketing" in the thread when opted_out. Region "First contact" with the referral headline
//            only when the API returns referral_headline.
//  Held      [data-state="held"] "This number is shared, or the sender has no phone number. Pick the customer to continue."
//            with button "Pick the customer" (hook data-action="pick-patient") opening dialog "Pick the customer": textbox
//            "Search patients" (POST /v1/search {entity_type:'contact', name}), listbox "Patients found" (nothing before
//            something is typed: never a candidate list), button "Use this patient" (disabled until one is chosen),
//            "Cancel". Resolve-hold body {contact_id}; 409 "already has a patient"; 400 contact_does_not_use_number
//            "does not use this phone number".
//  Booking   button "Book appointment" (hook data-action="book-visit"), disabled on a held thread with the visible reason "Pick
//            the patient first" as its accessible description. It opens dialog "Book appointment" (the M2-11 sheet: Service
//            and Resource selects, Date, time buttons, button "Book appointment") for the thread's Contact (their name is
//            in the sheet) and Location. It posts /v1/bookings with contact_ids [contact] and never links an attendee.
//  Hooks     data-action="send-template" (the "Send a template" button), data-action="pick-patient", data-action="book-visit";
//            used by the right-to-left specs, which must not depend on English words.
import type { Page } from '@playwright/test';
import { byMethod, expect, expectWrite, recordWrites, SESSION, test } from './fixtures';
import { storageText } from './support/forms';
import {
  badRequest,
  chooseFolder,
  COLLEAGUE,
  expectInboxWrite,
  folderColumn,
  folderOption,
  indexedDbText,
  inboxScene,
  listPane,
  ME,
  newestFirst,
  openInbox,
  threadPane,
  type SceneOpts,
  TAG_FOLLOW_UP,
} from './support/inbox';
import { scenarioWindowText } from './support/inbox-text';
import { conversation, heldConversation, id, inboxId, INBOX_NOW, json, message, mockApi, page1, paged, refuse, slow, template } from './support/synthetic';

const C1 = inboxId('conversation', 1);
const THREAD = `/v1/conversations/${C1}`;
const minutes = (n: number) => new Date(Date.parse(INBOX_NOW) + n * 60_000).toISOString();

async function load(browser: Parameters<typeof openInbox>[0], o: SceneOpts = {}, over: Parameters<ReturnType<typeof inboxScene>['install']>[1] = {}) {
  const page = await openInbox(browser);
  const s = inboxScene(o);
  await s.install(page, over);
  await page.goto('/inbox');
  await expect(page.getByRole('main').getByRole('heading', { name: 'Inbox', level: 1 })).toBeVisible();
  return { page, s };
}
const row = (page: Page, name: string) => listPane(page).getByRole('button', { name: new RegExp(`^${name}`) });
async function openThread(page: Page, name = 'Test Contact One') {
  await row(page, name).click();
  await expect(threadPane(page).getByRole('heading', { name, level: 2 })).toBeVisible();
}
const composer = (page: Page) => threadPane(page).getByRole('textbox', { name: 'Message' });
const send = (page: Page) => threadPane(page).getByRole('button', { name: 'Send', exact: true });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name });

test.describe('the list: filters and rows', () => {
  test('the folders exist, All chats is selected on load and asks for no filter; there are no filter tabs', async ({ browser }) => {
    const { page, s } = await load(browser);
    await expect(folderColumn(page).locator('[data-folder]')).toHaveText([
      /^All chats/, /^Unassigned/, /^Assigned to me/, /^Needs reply/, /^Held/, /^Mentions/, /^Pinned/, /^Open/, /^Resolved/,
    ]);
    await expect(folderOption(page, 'All chats')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab')).toHaveCount(0); // one set of filters, not two
    await expect(listPane(page).getByRole('list', { name: 'Conversations' }).getByRole('listitem')).toHaveCount(2);
    const first = s.list.urls[0];
    for (const k of ['mine', 'unassigned', 'held', 'needs_reply', 'folder']) expect(first?.searchParams.has(k), `no ${k} on All chats`).toBe(false);
  });

  for (const [name, param, value] of [
    ['Assigned to me', 'folder', 'mine'],
    ['Unassigned', 'folder', 'unassigned'],
    ['Held', 'held', 'true'],
    ['Needs reply', 'needs_reply', 'true'],
  ] as const) {
    test(`the ${name} folder asks for ?${param}=${value} and for no other filter`, async ({ browser }) => {
      const { page, s } = await load(browser);
      await folderOption(page, name).click();
      await expect(folderOption(page, name)).toHaveAttribute('aria-selected', 'true');
      await expect.poll(() => s.list.urls.at(-1)?.searchParams.get(param)).toBe(value);
      const last = s.list.urls.at(-1);
      for (const other of ['mine', 'unassigned', 'held', 'needs_reply', 'folder'].filter((k) => k !== param)) {
        expect(last?.searchParams.has(other), `${other} is not sent on ${name}`).toBe(false);
      }
      await folderOption(page, 'All chats').click();
      await expect.poll(() => s.list.urls.at(-1)?.searchParams.has(param)).toBe(false);
    });
  }

  test('a row shows who, when, the window and the badges, and never message text; the list reads no messages', async ({ browser }) => {
    const rows = [
      conversation(1, { last_message_at: minutes(-40) }),
      conversation(2, { window_open: false, window_expires_at: minutes(-60), opted_out: true, needs_reply: false, last_message_direction: 'outbound', assignee_membership_id: ME }),
      heldConversation(9),
    ];
    const { page, s } = await load(browser, { rows });
    const one = row(page, 'Test Contact One');
    await expect(one).toContainText('Window open');
    await expect(one).toContainText('Needs reply');
    await expect(one).not.toContainText('Opted out');
    await expect(one).not.toContainText('Held');
    await expect(one.locator('time')).toHaveAttribute('datetime', minutes(-40));
    const two = row(page, 'Test Contact Two');
    await expect(two).toContainText('Window closed');
    await expect(two).toContainText('Opted out of marketing');
    await expect(two).not.toContainText('Needs reply');
    const held = row(page, 'Unknown sender'); // the API omits the name of a thread nobody is known for
    await expect(held).toContainText('Held');
    await expect(listPane(page)).not.toContainText('Test message');
    expect(s.messages.urls, 'the list never reads messages').toHaveLength(0);
  });

  test('an empty state per folder says what is empty, the list pane names the folder, and the rows are there on All chats', async ({ browser }) => {
    const rows = [conversation(1, { assignee_membership_id: COLLEAGUE, needs_reply: false })];
    const { page } = await load(browser, { rows });
    for (const [name, text] of [
      ['Assigned to me', 'No conversations assigned to you.'],
      ['Unassigned', 'No unassigned conversations.'],
      ['Held', 'No held conversations.'],
      ['Needs reply', 'Nothing needs a reply.'],
    ] as const) {
      await folderOption(page, name).click();
      await expect(page.locator('[data-state="empty"]')).toContainText(text);
      await expect(listPane(page).getByRole('heading', { name, level: 2 })).toBeVisible();
      await expect(listPane(page).getByRole('button')).toHaveCount(0);
    }
    await folderOption(page, 'All chats').click();
    await expect(row(page, 'Test Contact One')).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toHaveCount(0);
  });

  test('no conversations at all: All chats says "No conversations yet."', async ({ browser }) => {
    const { page } = await load(browser, { rows: [] });
    await expect(page.locator('[data-state="empty"]')).toContainText('No conversations yet.');
  });

  test('loading shows a skeleton, then the rows', async ({ browser }) => {
    const page = await openInbox(browser);
    const s = inboxScene();
    await s.install(page, { '/v1/conversations': slow(600, s.list) });
    await page.goto('/inbox');
    await expect(page.locator('[data-state="loading"]')).toBeVisible();
    await expect(row(page, 'Test Contact One')).toBeVisible();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
  });

  test('an error says so, keeps nothing stale, and Try again reads the list again', async ({ browser }) => {
    const page = await openInbox(browser);
    const s = inboxScene();
    let broken = true; // the client retries a read that fails with 5xx, so the server stays down until told
    await s.install(page, { '/v1/conversations': (route) => (broken ? refuse(500, 'internal', 'Internal error')(route) : s.list(route)) });
    await page.goto('/inbox');
    const state = page.locator('[data-state="error"]');
    await expect(state).toContainText('Conversations could not be loaded.');
    await expect(listPane(page).getByRole('listitem')).toHaveCount(0);
    broken = false;
    await state.getByRole('button', { name: 'Try again' }).click();
    await expect(row(page, 'Test Contact One')).toBeVisible();
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  for (const status of [403, 404] as const) {
    test(`${status} on the list is the not-permitted state and shows no rows`, async ({ browser }) => {
      const page = await openInbox(browser);
      const s = inboxScene();
      await s.install(page, { '/v1/conversations': refuse(status, status === 403 ? 'forbidden' : 'not_found', 'x') });
      await page.goto('/inbox');
      await expect(page.locator('[data-state="not-permitted"]')).toContainText('You do not have access to the inbox.');
      await expect(folderColumn(page)).toHaveCount(0);
    });
  }

  test('offline says so, and the banner goes when the connection returns', async ({ browser }) => {
    const { page } = await load(browser);
    await page.context().setOffline(true);
    await expect(page.locator('[data-state="offline"]')).toContainText('You are offline. The inbox needs a connection.');
    await page.context().setOffline(false);
    await expect(page.locator('[data-state="offline"]')).toHaveCount(0);
  });

  test('Load more asks for the next page with the same filter and adds the rows below', async ({ browser }) => {
    const pages = paged([[conversation(1)], [conversation(2)]]);
    const urls: URL[] = [];
    const page = await openInbox(browser);
    const s = inboxScene();
    await s.install(page, {
      '/v1/conversations': (route) => {
        urls.push(new URL(route.request().url()));
        return pages(route);
      },
    });
    await page.goto('/inbox');
    await folderOption(page, 'Needs reply').click();
    await expect(row(page, 'Test Contact One')).toBeVisible();
    await expect(row(page, 'Test Contact Two')).toHaveCount(0);
    await listPane(page).getByRole('button', { name: 'Load more' }).click();
    await expect(row(page, 'Test Contact Two')).toBeVisible();
    await expect(row(page, 'Test Contact One')).toBeVisible();
    expect(urls.at(-1)?.searchParams.get('cursor')).toBe('cursor-1');
    expect(urls.at(-1)?.searchParams.get('needs_reply')).toBe('true');
    await expect(listPane(page).getByRole('button', { name: 'Load more' })).toHaveCount(0); // no next page
  });
});

test.describe('the thread: reading, the window, the composer', () => {
  test('messages are asked newest first and shown oldest at the top, with direction and time', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    const items = threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem');
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText('Test message 1');
    await expect(items.nth(1)).toContainText('Test message 2');
    await expect(items.nth(2)).toContainText('Test message 3');
    await expect(items.nth(0)).toContainText('From the customer');
    await expect(items.nth(1)).toContainText('From us');
    await expect(items.nth(2)).toContainText('From the customer');
    await expect(items.nth(0).locator('time')).toHaveAttribute('datetime', newestFirst()[2]?.sent_at ?? '');
    expect(s.messages.urls.at(-1)?.searchParams.get('order')).toBe('newest');
    expect(s.messages.urls.at(-1)?.pathname).toBe(`${THREAD}/messages`);
  });

  test('"Load earlier messages" adds the older page above, in order', async ({ browser }) => {
    const older = [message(8, { body: 'Test older B', sent_at: minutes(-300) }), message(7, { body: 'Test older A', sent_at: minutes(-400) })];
    const { page } = await load(browser, { messages: paged([newestFirst(), older]) });
    await openThread(page);
    await threadPane(page).getByRole('button', { name: 'Load earlier messages' }).click();
    const items = threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem');
    await expect(items).toHaveCount(5);
    await expect(items.nth(0)).toContainText('Test older A');
    await expect(items.nth(1)).toContainText('Test older B');
    await expect(items.nth(4)).toContainText('Test message 3');
    await expect(threadPane(page).getByRole('button', { name: 'Load earlier messages' })).toHaveCount(0);
  });

  test('a body the API omitted shows nothing: no placeholder, no claim that it is empty; bodies it gave are shown', async ({ browser }) => {
    const hidden = message(2, { direction: 'outbound', has_body: true });
    delete hidden.body;
    const { page } = await load(browser, { messages: json({ data: [message(3), hidden, message(1)], next_cursor: null }) });
    await openThread(page);
    const items = threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem');
    await expect(items).toHaveCount(3);
    await expect(items.nth(1)).toContainText('From us');
    await expect(items.nth(1)).not.toContainText(/empty|no text|no message|hidden|not shown|null|undefined|\.\.\./i);
    await expect(items.nth(0)).toContainText('Test message 1');
    await expect(items.nth(2)).toContainText('Test message 3');
  });

  test('delivery status is shown on an outbound message when the API gives it, and nowhere else', async ({ browser }) => {
    const out = { ...message(2, { direction: 'outbound' }), delivery_status: 'delivered' };
    const { page } = await load(browser, { messages: json({ data: [message(3), out, message(1)], next_cursor: null }) });
    await openThread(page);
    const items = threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem');
    await expect(items.nth(1)).toContainText('Delivery: Delivered');
    await expect(items.nth(0)).not.toContainText('Delivery');
    await expect(items.nth(2)).not.toContainText('Delivery');
  });

  test('window open: says so with the time left, and the composer is usable', async ({ browser }) => {
    const { page } = await load(browser);
    await openThread(page);
    const banner = threadPane(page).locator('[data-state="window-open"]');
    await expect(banner).toContainText('Reply window open');
    await expect(banner).toContainText(scenarioWindowText(320)); // 5 h 20 min left
    await expect(threadPane(page).locator('[data-state="window-closed"]')).toHaveCount(0);
    await expect(composer(page)).toBeEnabled();
  });

  test('window closed: says why and the way out; text cannot be typed or sent, a template can', async ({ browser }) => {
    const rows = [conversation(1, { window_open: false, window_expires_at: minutes(-60) })];
    const { page } = await load(browser, { rows });
    await openThread(page);
    const banner = threadPane(page).locator('[data-state="window-closed"]');
    await expect(banner).toContainText('Reply window closed. Only a template can be sent.');
    await expect(threadPane(page).locator('[data-state="window-open"]')).toHaveCount(0);
    await expect(composer(page)).toBeDisabled();
    await expect(send(page)).toBeDisabled();
    await expect(threadPane(page).getByRole('button', { name: 'Send a template' })).toBeEnabled();
  });

  test('a text reply sends exactly {text} with a key and the CSRF token, clears the box and reads the thread again', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    await expect(send(page)).toBeDisabled(); // nothing typed: nothing to send
    await composer(page).fill('Test reply: see you at 14:00.');
    const before = s.messages.urls.length;
    await send(page).click();
    await expect(composer(page)).toHaveValue('');
    expect(s.reply.sent).toHaveLength(1);
    expectInboxWrite(s.reply.sent[0], { path: `${THREAD}/reply`, ifMatch: null, body: { text: 'Test reply: see you at 14:00.' } });
    await expect.poll(() => s.messages.urls.length).toBeGreaterThan(before);
  });

  test('a blank or spaces-only text is never sent', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    await composer(page).fill('   ');
    await expect(send(page)).toBeDisabled();
    expect(s.reply.sent).toHaveLength(0);
  });

  test('a double click on Send sends one reply', async ({ browser }) => {
    const { page, s } = await load(browser, { reply: [slow(400, json({ id: inboxId('message', 998) }, 202))] });
    await openThread(page);
    await composer(page).fill('Test reply once');
    await send(page).dblclick({ force: true });
    await expect(composer(page)).toHaveValue('');
    expect(s.reply.sent).toHaveLength(1);
  });

  test('outside the window (the server says so): the template dialog opens with the reason and the typed text is kept', async ({ browser }) => {
    const { page, s } = await load(browser, { reply: [badRequest('outside_window')] });
    await openThread(page);
    await composer(page).fill('Test reply too late');
    await send(page).click();
    const dlg = dialog(page, 'WhatsApp templates');
    await expect(dlg).toContainText('The 24-hour window has closed, so only a template can be sent.');
    await expect(dlg.getByRole('list', { name: 'Templates' }).getByRole('button')).toHaveCount(2);
    expect(s.reply.sent).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(composer(page)).toHaveValue('Test reply too late'); // not lost
  });

  // M15-TPL-SEND: the template's variable is NAMED ({{variable_1}}) and must be filled before it is sent
  test('a template is read when the dialog opens, shows its category and body, refuses an empty variable, and is sent as exactly {template_name, language, body_values} keyed by name', async ({ browser }) => {
    const { page, s } = await load(browser, {
      templates: [
        template('test_visit_reminder', {
          meta_category: 'UTILITY',
          body: 'Your visit is at {{variable_1}}.',
          variables: ['variable_1'],
          header: 'none',
        }),
        template('test_offer', { category: 'marketing' }),
      ],
    });
    await openThread(page);
    expect(s.templates.urls, 'templates are read on demand').toHaveLength(0);
    await threadPane(page).getByRole('button', { name: 'Send a template' }).click();
    const dlg = dialog(page, 'WhatsApp templates');
    const cards = dlg.getByRole('list', { name: 'Templates' }).getByRole('button');
    await expect(cards).toHaveCount(2);
    expect(s.templates.urls[0]?.pathname).toBe(`${THREAD}/templates`);
    await expect(cards.filter({ hasText: 'Test visit reminder' })).toContainText('Utility · English');
    await expect(cards.filter({ hasText: 'Test visit reminder' })).toContainText('Your visit is at {{variable_1}}.');
    await cards.filter({ hasText: 'Test visit reminder' }).click();
    const form = dialog(page, 'Send template message');
    await form.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(form).toContainText('Enter a value for Variable 1.');
    expect(s.reply.sent).toHaveLength(0); // refused here, before any request
    const before = s.messages.urls.length;
    await form.getByRole('textbox', { name: /Variable 1/ }).fill('10:30');
    await expect(form.getByRole('region', { name: 'Preview' })).toContainText('Your visit is at 10:30.');
    await form.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.reply.sent).toHaveLength(1);
    expectInboxWrite(s.reply.sent[0], {
      path: `${THREAD}/reply`,
      ifMatch: null,
      body: { template_name: 'test_visit_reminder', language: 'en', body_values: { variable_1: '10:30' } },
    });
    await expect.poll(() => s.messages.urls.length).toBeGreaterThan(before);
  });

  test('Escape closes the template dialog, nothing is sent, and focus returns to the button that opened it', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    const trigger = threadPane(page).getByRole('button', { name: 'Send a template' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page, 'WhatsApp templates')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(s.reply.sent).toHaveLength(0);
  });

  test('a conversation with no sendable template says so and offers nothing to send', async ({ browser }) => {
    const { page } = await load(browser, { templates: [] });
    await openThread(page);
    await threadPane(page).getByRole('button', { name: 'Send a template' }).click();
    const dlg = dialog(page, 'WhatsApp templates');
    await expect(dlg).toContainText('No templates can be sent on this conversation.');
    await expect(dlg.getByRole('list', { name: 'Templates' })).toHaveCount(0);
    await expect(dlg.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
  });

  for (const [code, words] of [
    ['consent_missing', 'has not agreed to marketing messages'],
    ['opted_out', 'opted out of marketing messages'],
    ['template_not_sendable', 'cannot be sent right now'],
    ['no_connection', 'has no WhatsApp number chosen for sending'],
  ] as const) {
    test(`template refusal ${code} is said in words in the dialog, the raw code is never shown, nothing else changes`, async ({ browser }) => {
      const { page, s } = await load(browser, { reply: [badRequest(code, 'template_name')] });
      await openThread(page);
      await threadPane(page).getByRole('button', { name: 'Send a template' }).click();
      await dialog(page, 'WhatsApp templates').getByRole('button', { name: /Test offer/ }).click();
      const dlg = dialog(page, 'Send template message');
      await dlg.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(dlg.getByRole('alert')).toContainText(words);
      await expect(dlg.getByRole('alert')).not.toContainText(code);
      await expect(dlg).toBeVisible(); // stays open so another template can be picked
      expect(s.reply.sent).toHaveLength(1);
    });
  }

  test('the opt-out badge is in the thread when the person opted out, and not when they did not', async ({ browser }) => {
    const { page } = await load(browser, { rows: [conversation(1, { opted_out: true }), conversation(2)] });
    await openThread(page);
    await expect(threadPane(page).getByText('Opted out of marketing')).toBeVisible();
    await row(page, 'Test Contact Two').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact Two', level: 2 })).toBeVisible();
    await expect(threadPane(page).getByText('Opted out of marketing')).toHaveCount(0);
  });

  test('First contact shows the referral headline when the API returns it, and is absent when it does not', async ({ browser }) => {
    const { page } = await load(browser, { detail: { [C1]: { referral_headline: 'Test: free check-up this month' } } });
    await openThread(page);
    const block = threadPane(page).getByRole('region', { name: 'First contact' });
    await expect(block).toContainText('Test: free check-up this month');
    await row(page, 'Test Contact Two').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact Two', level: 2 })).toBeVisible();
    await expect(threadPane(page).getByRole('region', { name: 'First contact' })).toHaveCount(0);
  });
});

test.describe('assignment, resolve and reopen', () => {
  test('Assign to… lists the people of the thread\'s assignable read (GET /v1/members is refused for this caller) and assigns with If-Match and the exact body, then reads the thread again', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    const reads = s.detailReads.length;
    await threadPane(page).getByRole('button', { name: 'Assign to…' }).click();
    // the menu came from the thread's own assignable route, for this thread, and the member list was never needed
    await expect.poll(() => s.assignable.urls.map((u) => u.pathname)).toContain(`${THREAD}/assignable`);
    await page.getByRole('menuitem', { name: 'test.colleague@example.invalid' }).click();
    expect(s.assign.sent).toHaveLength(1);
    expectInboxWrite(s.assign.sent[0], { path: `${THREAD}/assign`, ifMatch: '"1"', body: { membership_id: COLLEAGUE } });
    await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
  });

  test('Assign to me sends the caller’s own membership id', async ({ browser }) => {
    // The session response now carries the caller's own Membership id (an additive field, M4-09 follow-up).
    const page = await openInbox(browser);
    await page.context().route('**/v1/auth/session', (route) => route.fulfill({ json: { ...SESSION, membership_id: ME } }));
    const s = inboxScene();
    await s.install(page);
    await page.goto('/inbox');
    await openThread(page);
    await threadPane(page).getByRole('button', { name: 'Assign to me' }).click();
    expectInboxWrite(s.assign.sent[0], { path: `${THREAD}/assign`, ifMatch: '"1"', body: { membership_id: ME } });
  });

  test('Unassign shows only on an assigned thread, and posts with If-Match and no fields', async ({ browser }) => {
    const rows = [conversation(1, { assignee_membership_id: COLLEAGUE }), conversation(2)];
    const { page, s } = await load(browser, { rows });
    await row(page, 'Test Contact Two').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact Two', level: 2 })).toBeVisible();
    await expect(threadPane(page).getByRole('button', { name: 'Unassign' })).toHaveCount(0); // negative: nobody to remove
    await row(page, 'Test Contact One').click();
    await threadPane(page).getByRole('button', { name: 'Unassign' }).click();
    expect(s.unassign.sent).toHaveLength(1);
    expectInboxWrite(s.unassign.sent[0], { path: `${THREAD}/unassign`, ifMatch: '"1"' });
  });

  for (const [status, code] of [
    [412, 'precondition_failed'],
    [428, 'precondition_required'],
  ] as const) {
    test(`${status} on assign says someone else changed it, reads the thread again and the next try sends the new ETag`, async ({ browser }) => {
      const { page, s } = await load(browser, { assign: [refuse(status, code, 'x')] });
      await openThread(page);
      const reads = s.detailReads.length;
      s.setVersion(C1, 2); // someone else saved first: the server now holds version 2, the page still holds "1"
      const assignTo = async () => {
        await threadPane(page).getByRole('button', { name: 'Assign to…' }).click();
        await page.getByRole('menuitem', { name: 'test.colleague@example.invalid' }).click();
      };
      await assignTo();
      await expect(threadPane(page).getByRole('alert')).toContainText('Someone else changed this conversation');
      await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
      expect(s.assign.sent[0]?.headers['if-match']).toBe('"1"');
      await assignTo();
      expect(s.assign.sent).toHaveLength(2);
      expect(s.assign.sent[1]?.headers['if-match']).toBe('"2"');
    });
  }

  test('Resolve posts with If-Match and no body, once even on a double click; an open thread has no Reopen', async ({ browser }) => {
    const { page, s } = await load(browser, { resolve: [slow(300, json({ id: C1, version: 2 }))] });
    await openThread(page);
    await expect(threadPane(page).getByRole('button', { name: 'Reopen' })).toHaveCount(0);
    await threadPane(page).getByRole('button', { name: 'Resolve' }).dblclick({ force: true });
    await expect.poll(() => s.resolve.sent.length).toBe(1);
    await page.waitForTimeout(500);
    expect(s.resolve.sent).toHaveLength(1);
    expectInboxWrite(s.resolve.sent[0], { path: `${THREAD}/resolve`, ifMatch: '"1"' });
  });

  test('a closed thread offers Reopen (not Resolve), which posts with If-Match', async ({ browser }) => {
    const { page, s } = await load(browser, { rows: [conversation(1, { status: 'closed', needs_reply: false })] });
    await openThread(page);
    await expect(threadPane(page).getByRole('button', { name: 'Resolve' })).toHaveCount(0);
    await threadPane(page).getByRole('button', { name: 'Reopen' }).click();
    expectInboxWrite(s.reopen.sent[0], { path: `${THREAD}/reopen`, ifMatch: '"1"' });
  });
});

test.describe('a held thread: pick the patient', () => {
  const HELD = inboxId('conversation', 9);
  const heldScene = (o: SceneOpts = {}) => ({ rows: [conversation(1), heldConversation(9)], ...o });
  async function openHeld(page: Page) {
    await row(page, 'Unknown sender').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Unknown sender', level: 2 })).toBeVisible();
  }

  test('the banner says why and what to do; the picker lists nobody until something is typed (no candidates, no search sent)', async ({ browser }) => {
    const { page, s } = await load(browser, heldScene());
    await openHeld(page);
    await expect(threadPane(page).locator('[data-state="held"]')).toContainText(
      'This number is shared, or the sender has no phone number. Pick the customer to link this conversation.',
    );
    await expect(threadPane(page)).not.toContainText('Test Contact One'); // never a candidate in the banner
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await expect(dlg.getByLabel('Search customers')).toBeVisible();
    await expect(dlg.getByRole('option')).toHaveCount(0);
    await expect(dlg.getByRole('button', { name: 'Use this customer' })).toBeDisabled();
    await page.waitForTimeout(500); // longer than any debounce
    expect(s.search.sent, 'no search before something is typed').toHaveLength(0);
  });

  test('typed text goes in a POST body only; a chosen patient is sent as {contact_id} with a key and no If-Match; the thread is read again', async ({ browser }) => {
    const { page, s } = await load(browser, heldScene());
    await openHeld(page);
    const reads = s.detailReads.length;
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await dlg.getByLabel('Search customers').fill('Test Con');
    await expect(dlg.getByRole('listbox', { name: 'Customers found' }).getByRole('option')).toHaveCount(2);
    expect(s.search.sent).toHaveLength(1);
    expect(s.search.sent[0]?.method).toBe('POST');
    expect(s.search.sent[0]?.path).toBe('/v1/search');
    expect(s.search.sent[0]?.body).toMatchObject({ entity_type: 'contact', name: 'Test Con' });
    await dlg.getByRole('option', { name: /Test Contact One/ }).click();
    await dlg.getByRole('button', { name: 'Use this customer' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.resolveHold.sent).toHaveLength(1);
    expectInboxWrite(s.resolveHold.sent[0], { path: `/v1/conversations/${HELD}/resolve-hold`, ifMatch: null, body: { contact_id: id('contact', 1) } });
    await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
    expect(page.url()).not.toContain('Test');
  });

  test('409 says the conversation already has a patient and reads the thread again; the dialog does not claim success', async ({ browser }) => {
    const { page, s } = await load(browser, heldScene({ resolveHold: [refuse(409, 'conversation_already_linked', 'Conflict')] }));
    await openHeld(page);
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await dlg.getByLabel('Search customers').fill('Test Con');
    await dlg.getByRole('option', { name: /Test Contact One/ }).click();
    const reads = s.detailReads.length;
    await dlg.getByRole('button', { name: 'Use this customer' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'already has a customer' })).toBeVisible();
    await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
  });

  test('a patient who does not use the number is refused in words, and the dialog stays open to pick another', async ({ browser }) => {
    const { page } = await load(browser, heldScene({ resolveHold: [badRequest('contact_does_not_use_number', 'contact_id')] }));
    await openHeld(page);
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await dlg.getByLabel('Search customers').fill('Test Con');
    await dlg.getByRole('option', { name: /Test Contact Two/ }).click();
    await dlg.getByRole('button', { name: 'Use this customer' }).click();
    await expect(dlg.getByRole('alert')).toContainText('does not use this phone number');
    await expect(dlg.getByRole('alert')).not.toContainText('contact_does_not_use_number');
    await expect(dlg).toBeVisible();
  });

  test('Escape closes the picker with nothing sent and focus back on the button that opened it', async ({ browser }) => {
    const { page, s } = await load(browser, heldScene());
    await openHeld(page);
    const trigger = threadPane(page).getByRole('button', { name: 'Pick the customer' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page, 'Pick the customer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(s.resolveHold.sent).toHaveLength(0);
  });

  test('a resolved thread shows no held banner and no Pick the customer', async ({ browser }) => {
    const { page } = await load(browser, heldScene());
    await openThread(page);
    await expect(threadPane(page).locator('[data-state="held"]')).toHaveCount(0);
    await expect(threadPane(page).getByRole('button', { name: 'Pick the customer' })).toHaveCount(0);
  });
});

test.describe('quick booking from a conversation (PADR-078)', () => {
  const sheetOf = (page: Page) => dialog(page, 'Book appointment');
  const chip = (page: Page, time = '14:00') => sheetOf(page).getByRole('button', { name: time, exact: true });
  const BODY = {
    location_id: id('location', 1),
    service_id: '01900000-0000-7000-8000-a10000000001',
    starts_at: '2030-03-11T10:00:00.000Z',
    resource_ids: ['01900000-0000-7000-8000-a20000000001'],
    contact_ids: [id('contact', 1)],
  };
  async function openSheet(page: Page) {
    await openThread(page);
    await threadPane(page).getByRole('button', { name: 'Book appointment' }).click();
    await expect(sheetOf(page).getByRole('button', { name: /Service$/ })).toBeVisible();
    await expect(sheetOf(page).getByText('Loading free times…')).toHaveCount(0);
  }
  const calls = (page: Page) => {
    const seenCalls: string[] = [];
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname;
      if (/^\/v1\/(bookings|inquiries|slot-reservations)/.test(path)) seenCalls.push(`${r.method()} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`);
    });
    return seenCalls;
  };

  test('the sheet opens for the thread’s Contact and Location; the booking posts exactly as the Lead flow does, with no attendee link and no hold', async ({ browser }) => {
    const { page, s } = await load(browser);
    const made = calls(page);
    await openSheet(page);
    await expect(sheetOf(page)).toContainText('Test Contact One');
    await chip(page).click();
    await expect(chip(page)).toHaveAttribute('aria-pressed', 'true');
    await sheetOf(page).getByRole('button', { name: 'Book appointment' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.bookings.sent).toHaveLength(1);
    expectWrite(s.bookings.sent[0], { method: 'POST', path: '/v1/bookings', body: BODY });
    expect(made.filter((c) => c.startsWith('POST')), 'one POST: the booking').toEqual(['POST /v1/bookings']);
    expect(made.some((c) => c.includes('attendee-links') || c.includes('slot-reservations'))).toBe(false);
    await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('Appointment booked');
  });

  test('a second press while the booking is being made sends one create', async ({ browser }) => {
    const { page, s } = await load(browser, { create: [slow(400, json({ id: '01900000-0000-7000-8000-a30000000050' }, 201))] });
    await openSheet(page);
    await chip(page).click();
    await sheetOf(page).getByRole('button', { name: 'Book appointment' }).click();
    await sheetOf(page).getByRole('button', { name: 'Saving…' }).click({ force: true }).catch(() => undefined);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.bookings.sent).toHaveLength(1);
  });

  test('a taken time (slot_conflict) offers an overbook reason; the same booking is sent again with it under a new key', async ({ browser }) => {
    const { page, s } = await load(browser, { create: [refuse(409, 'slot_conflict', 'Conflict')] });
    await openSheet(page);
    await chip(page).click();
    await sheetOf(page).getByRole('button', { name: 'Book appointment' }).click();
    await expect(sheetOf(page).getByRole('alert')).toContainText('That time is taken. Pick another time, or book over it and say why.');
    await sheetOf(page).getByLabel('Reason for overbooking').fill('Test: the patient asked for this time');
    await sheetOf(page).getByRole('button', { name: 'Overbook appointment' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.bookings.sent).toHaveLength(2);
    expect(s.bookings.sent[1]?.body).toEqual({ ...BODY, overbook: { reason: 'Test: the patient asked for this time' } });
    expect(s.bookings.sent[1]?.headers['idempotency-key']).not.toBe(s.bookings.sent[0]?.headers['idempotency-key']);
  });

  test('nothing is sent without a free time', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openSheet(page);
    await sheetOf(page).getByRole('button', { name: 'Book appointment' }).click();
    await expect(sheetOf(page).getByText('Pick a free time.')).toBeVisible();
    expect(s.bookings.sent).toHaveLength(0);
  });

  test('on a held thread the button is disabled and says why; pressing it opens nothing', async ({ browser }) => {
    const { page, s } = await load(browser, { rows: [heldConversation(9), conversation(1)] });
    await row(page, 'Unknown sender').click();
    const button = threadPane(page).getByRole('button', { name: 'Book appointment' });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAccessibleDescription(/Pick the customer first/);
    await expect(threadPane(page).getByText('Pick the customer first')).toBeVisible();
    await button.click({ force: true }).catch(() => undefined);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(s.bookings.sent).toHaveLength(0);
    // negative: the same button on a resolved thread is enabled
    await row(page, 'Test Contact One').click();
    await expect(threadPane(page).getByRole('button', { name: 'Book appointment' })).toBeEnabled();
  });
});

test.describe('privacy: nothing about a person is in the address, the title or the browser', () => {
  const MARK = 'zebra-marker';
  const DRAFT = 'quokka-draft';
  const bodies = () => [message(3, { body: `${MARK} three` }), message(2, { direction: 'outbound', body: `${MARK} two` }), message(1, { body: `${MARK} one` })];
  const older = [message(9, { body: `${MARK} older`, sent_at: minutes(-500) })];
  const ALLOWED_KEYS = new Set(['limit', 'cursor', 'mine', 'unassigned', 'held', 'needs_reply', 'folder', 'tag_id', 'order', 'status', 'channel', 'identity_state', 'contact_id', 'location_id']);

  async function assertClean(page: Page, requested: string[]) {
    expect(page.url()).not.toMatch(/Test|zebra|quokka|9715000|Contact/i);
    expect(await page.title()).not.toMatch(/Test|zebra|quokka|Contact/i);
    const stored = (await storageText(page)) + (await indexedDbText(page));
    expect(stored).not.toMatch(/Test Contact|zebra|quokka|9715000|example\.invalid/);
    for (const u of requested) {
      expect(u, 'a request address').not.toMatch(/Test|zebra|quokka|9715000|Contact|example\.invalid/i);
      for (const key of new URL(u).searchParams.keys()) expect(ALLOWED_KEYS.has(key), `query key ${key} is an id or a filter`).toBe(true);
    }
  }

  test('after choosing a thread, paging and typing: address, title, storage, IndexedDB and every request address are clean', async ({ browser }) => {
    const page = await openInbox(browser);
    const requested: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/v1/') && !r.url().includes('/v1/search')) requested.push(r.url());
    });
    const s = inboxScene({ rows: [conversation(1), conversation(2)], messages: paged([bodies(), older]) });
    await s.install(page);
    await page.goto('/inbox');
    await openThread(page);
    await expect(threadPane(page)).toContainText(`${MARK} three`);
    await threadPane(page).getByRole('button', { name: 'Load earlier messages' }).click();
    await expect(threadPane(page)).toContainText(`${MARK} older`);
    await composer(page).fill(DRAFT);
    await chooseFolder(page, 'Assigned to me'); // a thread is open at 1280 px: the compact folder menu
    await chooseFolder(page, 'All chats');
    await assertClean(page, requested);
    expect(requested.length).toBeGreaterThan(3); // the check saw real traffic
  });

  test('the list never carries message text: it is not read until a thread is chosen', async ({ browser }) => {
    const { page, s } = await load(browser, { messages: json({ data: bodies(), next_cursor: null }) });
    await expect(listPane(page)).not.toContainText(MARK);
    expect(s.messages.urls).toHaveLength(0);
    await openThread(page);
    await expect(listPane(page)).not.toContainText(MARK); // and still not after
  });

  test('after the session ends (clearClientState) the draft, the messages and the names are gone from the page and the browser', async ({ browser }) => {
    const { page } = await load(browser, { messages: json({ data: bodies(), next_cursor: null }), reply: [refuse(401, 'unauthenticated', 'Authentication required')] });
    await openThread(page);
    await composer(page).fill(DRAFT);
    await send(page).click();
    // the 401 ends the session: clearClientState runs and the app leaves the screen
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCount(0);
    expect(await page.content()).not.toMatch(/zebra|quokka|Test Contact/);
    expect(await storageText(page)).not.toMatch(/zebra|quokka|Test Contact/);
    expect(await indexedDbText(page)).not.toMatch(/zebra|quokka|Test Contact/);
    await page.goto('/inbox');
    await openThread(page);
    await expect(composer(page)).toHaveValue(''); // the draft did not survive
    expect(await page.content()).not.toContain(DRAFT);
  });
});

// ---- review fixes (M4-09 design review) -----------------------------------------------------------------------------
const announce = (page: Page) => threadPane(page).locator('[data-announce]');

async function openClocked(browser: Parameters<typeof openInbox>[0], o: SceneOpts = {}) {
  const page = await openInbox(browser);
  await page.clock.install({ time: new Date(INBOX_NOW) });
  const s = inboxScene(o);
  await s.install(page);
  await page.goto('/inbox');
  await expect(page.getByRole('main').getByRole('heading', { name: 'Inbox', level: 1 })).toBeVisible();
  return { page, s };
}

test.describe('review fixes: the name, the refresh, the window, detached threads', () => {
  test('after the patient is picked the thread heading shows the name from the re-read list', async ({ browser }) => {
    const { page, s } = await load(browser, { rows: [heldConversation(9)] });
    await row(page, 'Unknown sender').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Unknown sender', level: 2 })).toBeVisible();
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await dlg.getByLabel('Search customers').fill('Test Con');
    await dlg.getByRole('option', { name: /Test Contact One/ }).click();
    s.rows[0] = conversation(9, { contact_id: id('contact', 1), contact_display_name: 'Test Contact One' }); // what the server answers next
    await dlg.getByRole('button', { name: 'Use this customer' }).click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeVisible();
    await expect(threadPane(page).getByRole('heading', { name: 'Unknown sender' })).toHaveCount(0);
  });

  test('picking the patient from the Held folder: the row leaves that folder, the heading still gets the name', async ({ browser }) => {
    const { page, s } = await load(browser, { rows: [heldConversation(9), conversation(2)] });
    // All chats is read on load, so its rows are in memory
    await folderOption(page, 'Held').click();
    await row(page, 'Unknown sender').click();
    await threadPane(page).getByRole('button', { name: 'Pick the customer' }).click();
    const dlg = dialog(page, 'Pick the customer');
    await dlg.getByLabel('Search customers').fill('Test Con');
    await dlg.getByRole('option', { name: /Test Contact One/ }).click();
    s.rows[0] = conversation(9, { contact_id: id('contact', 1), contact_display_name: 'Test Contact One' });
    await dlg.getByRole('button', { name: 'Use this customer' }).click();
    await expect(listPane(page).getByText('No held conversations.')).toBeVisible();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeVisible();
  });

  test('the last minute of the window reads "less than a minute left", never "0 min left"', async ({ browser }) => {
    const rows = [conversation(1, { window_expires_at: new Date(Date.parse(INBOX_NOW) + 30_000).toISOString() })];
    const { page } = await load(browser, { rows });
    await openThread(page);
    const banner = threadPane(page).locator('[data-state="window-open"]');
    await expect(banner).toContainText('less than a minute left');
    await expect(banner).not.toContainText('0 min');
  });

  test('the list and the open thread are read again every 20 seconds, and a new message is announced once', async ({ browser }) => {
    let calls = 0;
    const messages = (route: import('@playwright/test').Route) => {
      calls += 1;
      const data = calls === 1 ? newestFirst() : [message(4, { direction: 'inbound' }), ...newestFirst()];
      return json({ data, next_cursor: null })(route);
    };
    const { page, s } = await openClocked(browser, { messages });
    await row(page, 'Test Contact One').click();
    await expect(threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem')).toHaveCount(3);
    await expect(announce(page)).toHaveText('');
    const lists = s.list.urls.length;
    const reads = s.detailReads.length;
    await page.clock.runFor(21_000);
    await expect(threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem')).toHaveCount(4);
    expect(s.list.urls.length).toBeGreaterThan(lists);
    expect(s.detailReads.length).toBeGreaterThan(reads);
    await expect(announce(page)).toHaveText('1 new message');
    await expect(announce(page)).toHaveAttribute('aria-live', 'polite');
    await page.clock.runFor(21_000); // nothing new: the text is not announced again
    await expect(announce(page)).toHaveText('1 new message');
  });

  test('the window line is not a live region while it ticks; at expiry it closes by itself and the composer follows', async ({ browser }) => {
    const rows = [conversation(1, { window_expires_at: minutes(2) })];
    const { page } = await openClocked(browser, { rows });
    await row(page, 'Test Contact One').click();
    const open = threadPane(page).locator('[data-state="window-open"]');
    await expect(open).toBeVisible();
    await expect(open).not.toHaveAttribute('role', 'status');
    await expect(composer(page)).toBeEnabled();
    await page.clock.runFor(125_000);
    await expect(threadPane(page).locator('[data-state="window-closed"]')).toBeVisible();
    await expect(threadPane(page).locator('[data-state="window-open"]')).toHaveCount(0);
    await expect(composer(page)).toBeDisabled();
    await expect(announce(page)).toHaveText('The reply window has closed.');
  });

  test('a closed window says why next to the composer, and Send a template is the main button', async ({ browser }) => {
    const rows = [conversation(1, { window_open: false, window_expires_at: minutes(-60) })];
    const { page } = await load(browser, { rows });
    await openThread(page);
    await expect(composer(page)).toHaveAccessibleDescription(/reply window has closed/i);
    const tpl = threadPane(page).getByRole('button', { name: 'Send a template' });
    const sendBtn = send(page);
    const fill = (l: import('@playwright/test').Locator) => l.evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(await fill(tpl)).not.toBe('none'); // the template button is the filled one
    expect(await fill(sendBtn)).toBe('none'); // Send is the quiet one
  });

  test('a detached thread has its own words, nothing can be sent, and it does not ask to pick a patient', async ({ browser }) => {
    const rows = [conversation(1, { identity_state: 'detached', contact_id: null, contact_display_name: undefined })];
    const { page } = await load(browser, { rows });
    await row(page, 'Unknown sender').click();
    await expect(threadPane(page).getByRole('heading', { name: 'Unknown sender', level: 2 })).toBeVisible();
    await expect(composer(page)).toBeDisabled();
    await expect(send(page)).toBeDisabled();
    await expect(threadPane(page).getByRole('button', { name: 'Send a template' })).toBeDisabled();
    await expect(threadPane(page).locator('[data-state="detached"]')).toContainText('no longer linked');
    await expect(threadPane(page)).not.toContainText('Pick the customer first');
    await expect(threadPane(page)).not.toContainText('Reopen it first');
    await expect(threadPane(page).getByRole('button', { name: 'Book appointment' })).toBeDisabled();
  });

  test('the open folder is marked beyond its colour, and the list pane names it', async ({ browser }) => {
    const { page } = await load(browser);
    await expect(folderOption(page, 'All chats')).toHaveAttribute('aria-selected', 'true');
    await expect(folderOption(page, 'Assigned to me')).toHaveAttribute('aria-selected', 'false');
    const weight = (name: string) => folderOption(page, name).evaluate((el) => Number(getComputedStyle(el).fontWeight));
    expect(await weight('All chats')).toBeGreaterThan(await weight('Assigned to me')); // weight, not colour alone
    await expect(listPane(page).getByRole('heading', { name: 'All chats', level: 2 })).toBeVisible();
  });

  test('the folder column is one tab stop: the arrow keys move between folders, Enter opens one', async ({ browser }) => {
    const { page, s } = await load(browser);
    const reads = s.list.urls.length;
    await folderOption(page, 'All chats').focus();
    await page.keyboard.press('ArrowDown');
    await expect(folderOption(page, 'Unassigned')).toBeFocused();
    expect(s.list.urls.length, 'an arrow key alone reads nothing').toBe(reads);
    await page.keyboard.press('Enter');
    await expect(folderOption(page, 'Unassigned')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => s.list.urls.at(-1)?.searchParams.get('folder')).toBe('unassigned');
    await expect(folderColumn(page).locator('[tabindex="0"]')).toHaveCount(1);
  });

  test('with a thread open on a narrower screen the column folds into the folder menu, and the thread keeps its room', async ({ browser }) => {
    const { page, s } = await load(browser);
    await openThread(page);
    await expect(folderColumn(page)).toHaveCount(0);
    const width = await threadPane(page).evaluate((el) => el.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(480);
    await chooseFolder(page, 'Resolved');
    await expect.poll(() => s.list.urls.at(-1)?.searchParams.get('folder')).toBe('resolved');
    await expect(listPane(page).locator('[data-action="folder-menu"]')).toContainText('Resolved');
  });

  test('the book button and the sheet title are the same words', async ({ browser }) => {
    const { page } = await load(browser);
    await openThread(page);
    await expect(threadPane(page).getByRole('button', { name: 'Book appointment' })).toBeVisible();
    await expect(threadPane(page).getByRole('button', { name: 'Book a visit' })).toHaveCount(0);
  });

  test('a held banner does not promise that text is blocked: it says what picking the patient does', async ({ browser }) => {
    const { page } = await load(browser, { rows: [heldConversation(9)] });
    await row(page, 'Unknown sender').click();
    await expect(threadPane(page).locator('[data-state="held"]')).not.toContainText('to continue');
    await expect(composer(page)).toBeEnabled();
  });

  test('a failed delivery says why (WhatsApp\'s code in words) and what to do next', async ({ browser }) => {
    const out = {
      ...message(2, { direction: 'outbound' }),
      delivery_status: 'failed',
      delivery_error: 'delivery_failed',
      delivery_failure_code: 132000,
    };
    const { page } = await load(browser, { messages: json({ data: [message(3), out, message(1)], next_cursor: null }) });
    await openThread(page);
    const item = threadPane(page).getByRole('list', { name: 'Messages' }).getByRole('listitem').nth(1);
    await expect(item).toContainText('Delivery: Failed');
    await expect(item).toContainText('WhatsApp refused: the template variables do not match.');
    await expect(item).toContainText('Try again or send a template.');
  });

  test('templates are shown by a plain title, never the machine name, with the category and the language name (Utility · Arabic)', async ({ browser }) => {
    const { page } = await load(browser, { templates: [template('test_visit_reminder', { language: 'ar', meta_category: 'UTILITY' }), template('test_offer', { language: 'xx' })] });
    await openThread(page);
    await threadPane(page).getByRole('button', { name: 'Send a template' }).click();
    const group = dialog(page, 'WhatsApp templates').getByRole('list', { name: 'Templates' });
    await expect(group).toContainText('Test visit reminder');
    await expect(group).toContainText('Utility · Arabic');
    await expect(group).toContainText('Transactional · xx'); // no WhatsApp category yet: ours
    await expect(group).not.toContainText('test_visit_reminder');
  });
});

test.describe('review fixes: after an action focus stays and the change is announced', () => {
  const meScene = async (browser: Parameters<typeof openInbox>[0], o: SceneOpts = {}) => {
    const page = await openInbox(browser);
    await page.context().route('**/v1/auth/session', (route) => route.fulfill({ json: { ...SESSION, membership_id: ME } }));
    const s = inboxScene(o);
    await s.install(page);
    await page.goto('/inbox');
    await openThread(page);
    return { page, s };
  };

  test('Assign to me keeps focus on the Assigned to line and announces it', async ({ browser }) => {
    const { page, s } = await meScene(browser);
    s.rows[0] = conversation(1, { assignee_membership_id: ME });
    await threadPane(page).getByRole('button', { name: 'Assign to me' }).click();
    await expect(threadPane(page).getByText('Assigned to you', { exact: true })).toBeFocused();
    await expect(announce(page)).toHaveText('Conversation assigned to you');
  });

  test('Unassign keeps focus on the Assigned to line and announces it', async ({ browser }) => {
    const { page, s } = await meScene(browser, { rows: [conversation(1, { assignee_membership_id: COLLEAGUE })] });
    s.rows[0] = conversation(1);
    await threadPane(page).getByRole('button', { name: 'Unassign' }).click();
    await expect(threadPane(page).getByText('Not assigned', { exact: true })).toBeFocused();
    await expect(announce(page)).toHaveText('Conversation unassigned');
  });

  test('Resolve and Reopen keep focus on the heading and announce the new state', async ({ browser }) => {
    const { page, s } = await meScene(browser);
    s.rows[0] = conversation(1, { status: 'closed' });
    await threadPane(page).getByRole('button', { name: 'Resolve' }).click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeFocused();
    await expect(announce(page)).toHaveText('Conversation resolved');
    s.rows[0] = conversation(1);
    await threadPane(page).getByRole('button', { name: 'Reopen' }).click();
    await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeFocused();
    await expect(announce(page)).toHaveText('Conversation reopened');
  });
});

test.describe('the folder column and the inbox setup (M15-IX)', () => {
  test('the folders show their counts from GET /v1/conversations/counts, and a folder asks the list for it', async ({ browser }) => {
    const { page, s } = await load(browser);
    await expect(folderOption(page, 'Unassigned')).toContainText('197');
    await expect(folderOption(page, 'Assigned to me')).toContainText('3');
    await expect(folderOption(page, 'Resolved')).toContainText('12');
    expect(s.counts.urls.length).toBeGreaterThan(0);
    await folderOption(page, 'Unassigned').click();
    await expect(folderOption(page, 'Unassigned')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => s.list.urls.at(-1)?.searchParams.get('folder')).toBe('unassigned');
    // negative: the first read (All chats) sent no folder, and a count of 0 is still drawn (not hidden as "nothing")
    expect(s.list.urls[0]?.searchParams.has('folder')).toBe(false);
    await expect(folderOption(page, 'Mentions')).toContainText('0');
  });

  test('the chat tags are filters: a live tag asks the list for it, a retired tag is not offered', async ({ browser }) => {
    const { page, s } = await load(browser);
    await expect(folderColumn(page).getByText('Chat tags')).toBeVisible();
    await expect(folderOption(page, 'Old campaign')).toHaveCount(0);
    await folderOption(page, 'Follow up').click();
    await expect.poll(() => s.list.urls.at(-1)?.searchParams.get('tag_id')).toBe(TAG_FOLLOW_UP);
    // no chat carries it: the empty state names the tag
    await expect(page.locator('[data-state="empty"]')).toContainText('Follow up');
    // choosing it again clears the filter
    await folderOption(page, 'Follow up').click();
    await expect.poll(() => s.list.urls.at(-1)?.searchParams.has('tag_id')).toBe(false);
  });

  test('Settings > Inbox setup: the preview switch is on, and turning it off sends exactly one PUT with the flag', async ({ browser }) => {
    const page = await openInbox(browser);
    const put = recordWrites(json({ message_preview: false, auto_assign: [] }));
    await mockApi(page, {
      '/v1/inbox/settings': byMethod({ GET: json({ message_preview: true, auto_assign: [] }) }),
      '/v1/inbox/settings/message-preview': put,
      '/v1/inbox/availability': json({ data: [] }),
      '/v1/teams': json({ data: [] }),
      '/v1/conversation-tags': json({ data: [] }),
      '/v1/members': page1([]),
    });
    await page.goto('/settings/inbox/setup');
    await expect(page.getByRole('heading', { name: 'Inbox setup' }).first()).toBeVisible();
    const preview = page.getByRole('switch', { name: 'Show the last message in the chat list' });
    await expect(preview).toBeChecked();
    expect(put.sent).toHaveLength(0); // nothing is written by opening the page
    await preview.click();
    await expect.poll(() => put.sent.length).toBe(1);
    expectWrite(put.sent[0], { method: 'PUT', path: '/v1/inbox/settings/message-preview', body: { message_preview: false } });
  });
});
