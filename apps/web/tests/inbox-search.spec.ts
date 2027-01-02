// M15-IX-5 and IX-6: the inbox search box and the saved views of the folder column, in a real browser against a mocked API
// (synthetic data only). Two tests (the owner's budget): the search sends its words in the POST body only and keeps them out
// of the address, the title and browser storage; a saved view stores the filters applied now and applying one narrows the list.
// Written with the task; run at the milestone close (AGENTS.md "Browser tests run only at a milestone close").
import { expect, test } from './fixtures';
import { storageText } from './support/forms';
import { folderColumn, inboxScene, indexedDbText, listPane, openInbox, TAG_FOLLOW_UP } from './support/inbox';
import { conversation, inboxId, json } from './support/synthetic';

const WORDS = 'Quillfeather invoice';
const VIEW = '01900000-0000-7000-8000-e50000000001';
const VIEW2 = '01900000-0000-7000-8000-e50000000002';

test('the search box sends the words in the body only, shows the snippet, and says when the text is too short', async ({
  browser,
}) => {
  const page = await openInbox(browser);
  const s = inboxScene();
  const sent: { url: string; body: unknown }[] = [];
  await s.install(page, {
    '/v1/conversations/search': (route) => {
      sent.push({ url: route.request().url(), body: route.request().postDataJSON() });
      return json({
        data: [
          {
            conversation: conversation(1),
            matched_on: ['message'],
            snippet: '…about the Quillfeather invoice from last week',
          },
        ],
        next_cursor: null,
      })(route);
    },
  });
  await page.goto('/inbox');
  const box = listPane(page).getByRole('search').getByRole('searchbox', { name: 'Search chats' });
  await box.fill('ab');
  await expect(listPane(page).locator('[data-state="too-short"]')).toHaveText('Type at least 3 characters to search.');
  expect(sent).toEqual([]);
  await box.fill(WORDS);
  const results = listPane(page).getByRole('list', { name: 'Search results' });
  await expect(results.getByText('…about the Quillfeather invoice from last week')).toBeVisible();
  expect(sent).toHaveLength(1); // debounced: one request for the whole text
  expect(sent[0]?.body).toEqual({ text: WORDS, limit: 50 });
  expect(sent[0]?.url).not.toContain('Quillfeather');
  // the words are never in the address, the title or browser storage
  expect(page.url()).not.toContain('Quillfeather');
  expect(await page.title()).not.toContain('Quillfeather');
  expect(`${await storageText(page)}${await indexedDbText(page)}`).not.toContain('Quillfeather');
  // clearing the box brings the list back
  await box.press('Escape');
  await expect(listPane(page).getByRole('list', { name: 'Conversations' })).toBeVisible();
});

test('a saved view keeps the filters applied now, and applying one narrows the list to them', async ({ browser }) => {
  const page = await openInbox(browser);
  const s = inboxScene();
  const posted: unknown[] = [];
  const stored = {
    id: VIEW,
    entity_type: 'conversation',
    name: 'Follow-ups',
    filters: { folder: 'open', tag_id: TAG_FOLLOW_UP },
    shared: true,
    owner_member_id: inboxId('membership', 2),
    version: 1,
    created_at: '2030-03-10T08:00:00.000Z',
    updated_at: '2030-03-10T08:00:00.000Z',
  };
  await s.install(page, {
    '/v1/saved-views': (route) => {
      if (route.request().method() === 'POST') {
        posted.push(route.request().postDataJSON());
        return json({ ...stored, id: VIEW2, name: 'Unassigned' }, 201)(route);
      }
      return json({ data: [stored], next_cursor: null })(route);
    },
  });
  await page.goto('/inbox');
  const folders = folderColumn(page);
  // a view made by a colleague is listed in the folder list; this person has no change menu for it
  const view = folders.getByRole('option', { name: 'Follow-ups' });
  await expect(view).toBeVisible();
  await expect(listPane(page).getByRole('button', { name: 'Saved views' })).toHaveCount(0);
  await view.click();
  await expect(view).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => {
      const u = s.list.urls.at(-1);
      return u ? `${u.searchParams.get('folder')} ${u.searchParams.get('tag_id')}` : '';
    })
    .toBe(`open ${TAG_FOLLOW_UP}`);
  // another folder: "Save view" names it
  await folders.locator('[data-folder="unassigned"]').click();
  await listPane(page).getByRole('button', { name: 'Saved views' }).click();
  await page.getByRole('menuitem', { name: 'Save view' }).click();
  const sheet = page.getByRole('dialog', { name: 'Save this view' });
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Unassigned');
  await sheet.getByRole('button', { name: 'Save view' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toEqual({
    entity_type: 'conversation',
    name: 'Unassigned',
    filters: { folder: 'unassigned' },
    shared: false,
  });
});
