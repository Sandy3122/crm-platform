// M15-IX group B: internal notes with "@" mentions, quick replies with "/", and sending a photo or file, in a real browser against
// a mocked API (synthetic data only). Three tests (the owner's budget), written with the task and run at the milestone close
// (AGENTS.md "Browser tests run only at a milestone close").
import type { Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { storageText } from './support/forms';
import { COLLEAGUE, inboxScene, indexedDbText, listPane, ME, openInbox, threadPane } from './support/inbox';
import { inboxId } from './support/synthetic';

const C1 = inboxId('conversation', 1);
const NOTE_WORDS = 'Quillfeather: ask about the deposit';
const note = (n: number, author: string, body: string) => ({
  id: inboxId('message', 600 + n),
  conversation_id: C1,
  author_membership_id: author,
  body,
  created_at: '2030-03-11T07:30:00.000Z',
  edited_at: null,
  mention_ids: [],
});

async function openThread(page: Page) {
  await listPane(page).getByRole('button', { name: /^Test Contact One/ }).click();
  await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeVisible();
}

test('a note is internal: it shows apart in the thread, names a colleague with @, and only its author can change it', async ({
  browser,
}) => {
  const page = await openInbox(browser);
  const s = inboxScene({ notes: [note(1, ME, 'Mine, to check'), note(2, COLLEAGUE, 'From a colleague')] });
  await s.install(page);
  await page.goto('/inbox');
  await openThread(page);
  const thread = threadPane(page);
  // both notes are marked "Internal note"; Edit and Delete only on the one written by the signed-in person
  await expect(thread.locator('[data-note]')).toHaveCount(2);
  await expect(thread.locator('[data-note]').first().getByText('Internal note')).toBeVisible();
  await expect(thread.locator('[data-note]').first().getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(thread.locator('[data-note]').last().getByRole('button', { name: 'Edit' })).toHaveCount(0);
  // write a note: "@" opens the people who can see the chat, Enter picks, Add note sends body and mention ids
  await thread.getByRole('radio', { name: 'Note', exact: true }).click();
  const box = thread.getByRole('textbox', { name: 'Internal note' });
  await box.fill('@');
  const list = thread.getByRole('listbox', { name: 'People to mention' });
  await expect(list.getByRole('option')).toHaveCount(2);
  await box.pressSequentially('test.col');
  await expect(list.getByRole('option')).toHaveCount(1);
  await box.press('Enter');
  await box.pressSequentially(NOTE_WORDS);
  await thread.getByRole('button', { name: 'Add note' }).click();
  await expect.poll(() => s.notes.sent.length).toBe(1);
  expectWrite(s.notes.sent[0], {
    method: 'POST',
    path: `/v1/conversations/${C1}/notes`,
    body: { body: `@test.colleague@example.invalid ${NOTE_WORDS}`, mention_ids: [COLLEAGUE] },
  });
  // the words of a note are never in the address, the title or browser storage
  expect(page.url()).not.toContain('Quillfeather');
  expect(await page.title()).not.toContain('Quillfeather');
  expect(`${await storageText(page)}${await indexedDbText(page)}`).not.toContain('Quillfeather');
});

test('"/" opens the quick replies of the chat; picking one puts its text in the box to change before sending', async ({
  browser,
}) => {
  const page = await openInbox(browser);
  const reply = (n: number, shortcut: string, body: string) => ({
    id: inboxId('message', 650 + n),
    location_id: null,
    shortcut,
    body,
    version: 1,
    created_at: '2030-03-01T00:00:00.000Z',
    updated_at: '2030-03-01T00:00:00.000Z',
  });
  const s = inboxScene({ quickReplies: [reply(1, 'hours', 'We open at nine.'), reply(2, 'hello', 'Hello, how can we help?')] });
  await s.install(page);
  await page.goto('/inbox');
  await openThread(page);
  const thread = threadPane(page);
  const box = thread.getByRole('textbox', { name: 'Message' });
  await box.pressSequentially('/ho');
  const list = thread.getByRole('listbox', { name: 'Quick replies' });
  await expect(list.getByRole('option')).toHaveText([/\/hours/]);
  await box.press('Enter');
  await expect(box).toHaveValue('We open at nine.');
  await box.pressSequentially(' See you.');
  await thread.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => s.reply.sent.length).toBe(1);
  expectWrite(s.reply.sent[0], {
    method: 'POST',
    path: `/v1/conversations/${C1}/reply`,
    body: { text: 'We open at nine. See you.' },
  });
});

test('a photo is chosen, shown as a chip with a caption, uploaded with its own type, then sent by its id', async ({ browser }) => {
  const page = await openInbox(browser);
  const s = inboxScene();
  await s.install(page);
  await page.goto('/inbox');
  await openThread(page);
  const thread = threadPane(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await thread.locator('input[type="file"]').setInputFiles({ name: 'test-photo.png', mimeType: 'image/png', buffer: png });
  await expect(thread.getByText('test-photo.png')).toBeVisible();
  await thread.getByRole('textbox', { name: 'Caption (optional)' }).fill('Here is the form');
  await thread.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => s.reply.sent.length).toBe(1);
  expect(s.upload.sent[0]?.path).toBe(`/v1/conversations/${C1}/attachments`);
  expect(s.upload.sent[0]?.headers['content-type']).toBe('image/png');
  expectWrite(s.reply.sent[0], {
    method: 'POST',
    path: `/v1/conversations/${C1}/reply`,
    body: { attachment_id: inboxId('message', 801), text: 'Here is the form' },
  });
  await expect(thread.getByText('test-photo.png')).toHaveCount(0);
});

// M15-TPL-SEND follow-up: a template with a photo header and a link button gets a Media tab and an Advanced tab; Send is
// refused on the tab that lacks something, then the photo is uploaded first and the reply carries its id and the link text.
test('a template with a photo header and a link button: Media and Link buttons tabs, refused until both are filled, then uploaded and sent', async ({ browser }) => {
  const page = await openInbox(browser);
  const s = inboxScene({
    templates: [
      {
        name: 'test_visit_card',
        language: 'en',
        category: 'transactional',
        meta_category: 'UTILITY',
        body: 'Hi {{variable_1}}, your card is attached.',
        variables: ['variable_1'],
        header: 'image',
        url_buttons: [{ index: 1, url: 'https://example.invalid/visit/{{1}}', text: 'Track visit' }],
      },
    ],
  });
  await s.install(page);
  await page.goto('/inbox');
  await openThread(page);
  await threadPane(page).getByRole('button', { name: 'Send a template' }).click();
  await page.getByRole('dialog', { name: 'WhatsApp templates' }).getByRole('button', { name: /Test visit card/ }).click();
  const form = page.getByRole('dialog', { name: 'Send template message' });
  await expect(form.getByRole('tab')).toHaveText(['Body', 'Media', 'Link buttons']);
  await form.getByRole('textbox', { name: /Variable 1/ }).fill('Asha');
  await form.getByRole('button', { name: 'Send', exact: true }).click();
  // the photo is missing: the Media tab opens and says so; nothing was uploaded or sent
  await expect(form.getByRole('tab', { name: /Media/ })).toHaveAttribute('aria-selected', 'true');
  await expect(form.getByText('Choose the file for the header.')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Choose a photo' })).toBeFocused();
  expect(s.upload.sent).toHaveLength(0);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await form.locator('input[type="file"]').setInputFiles({ name: 'test-card.pdf', mimeType: 'application/pdf', buffer: png });
  await expect(form.getByRole('alert')).toContainText('needs a photo');
  await form.locator('input[type="file"]').setInputFiles({ name: 'test-card.png', mimeType: 'image/png', buffer: png });
  await expect(form.getByText('test-card.png')).toBeVisible();
  await form.getByRole('button', { name: 'Send', exact: true }).click();
  // the link text is missing: the Link buttons tab opens with its field focused
  await expect(form.getByRole('tab', { name: /Link buttons/ })).toHaveAttribute('aria-selected', 'true');
  const link = form.getByRole('textbox', { name: /Track visit/ });
  await expect(link).toBeFocused();
  await link.fill('abc-123');
  await expect(form.getByText('Opens: https://example.invalid/visit/abc-123')).toBeVisible();
  await form.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => s.reply.sent.length).toBe(1);
  expect(s.upload.sent[0]?.headers['content-type']).toBe('image/png');
  expectWrite(s.reply.sent[0], {
    method: 'POST',
    path: `/v1/conversations/${C1}/reply`,
    body: {
      template_name: 'test_visit_card',
      language: 'en',
      body_values: { variable_1: 'Asha' },
      attachment_id: inboxId('message', 801),
      button_values: [{ index: 1, text: 'abc-123' }],
    },
  });
});
