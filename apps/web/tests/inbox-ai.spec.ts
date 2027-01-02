// M15-IX group C: the AI screens in a real browser against a mocked API (synthetic data only). Three tests (the owner's budget), written
// with the task and run at the milestone close (AGENTS.md "Browser tests run only at a milestone close").
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { storageText } from './support/forms';
import { badRequest, inboxScene, indexedDbText, listPane, newestFirst, openInbox, threadPane } from './support/inbox';
import { inboxId, json, mockApi, refuse } from './support/synthetic';

const KEY = 'sk-test-0000-not-a-real-key-1234';
const C1 = inboxId('conversation', 1);

const SETTINGS = {
  ai_enabled: true,
  disclosure: true,
  disclosure_text: null,
  auto_reply_enabled: false,
  auto_reply_when: 'unassigned',
  hours_mode: 'always',
  hours_start: 540,
  hours_end: 1080,
  hours_days: [1, 2, 3, 4, 5, 6, 7],
  reply_cap_per_hour: 3,
  reply_cap_per_day: 20,
  reply_max_length: 1000,
  instructions: '',
  knowledge: '',
  link_hosts: [],
  allowed_emails: [],
  urgent_words: [],
  urgent_include_defaults: true,
  handoff_words: [],
  handoff_include_defaults: true,
  forbidden_words: [],
  version: 0,
  changed_at: null,
};
const job = (name: string) => ({ job: name, provider: null, model: null, enabled: false, model_listed: null, warnings: [] });
const setup = (withKey: boolean) => ({
  platform_enabled: true,
  providers: [
    { provider: 'anthropic', allowed: true, key: null },
    {
      provider: 'openai',
      allowed: true,
      key: withKey
        ? { last4: '1234', status: 'ok', check_code: null, checked_at: '2030-03-11T07:00:00.000Z', saved_at: '2030-03-11T07:00:00.000Z' }
        : null,
    },
    { provider: 'gemini', allowed: false, key: null },
    { provider: 'openrouter', allowed: true, key: null },
  ],
  jobs: ['summary', 'reply_draft', 'assist', 'auto_reply'].map(job),
  settings: SETTINGS,
  warnings: ['no_instructions'],
});

test('Settings > AI assistant: a key needs the tick, goes once without an Idempotency-Key, and only its last 4 characters come back', async ({ page }) => {
  let saved = false;
  const put = recordWrites(
    (route) => {
      saved = true;
      return json({ provider: 'openai', last4: '1234', status: 'ok', check_code: null, checked_at: '2030-03-11T07:00:00.000Z', saved_at: '2030-03-11T07:00:00.000Z', models: 3 })(route);
    },
  );
  await mockApi(page, {
    '/v1/ai/settings': (route) => json(setup(saved))(route),
    '/v1/ai/keys/openai': put,
  });
  await page.goto('/settings/ai/assistant');
  await expect(page.getByRole('heading', { name: 'AI assistant', level: 1 })).toBeVisible();
  const card = page.locator('[data-provider="openai"]');
  await expect(page.locator('[data-provider="gemini"]')).toContainText('Switched off on this platform');
  await card.getByRole('button', { name: 'Add key for OpenAI' }).click();
  const field = card.getByLabel('Key', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill(KEY);
  const save = card.getByRole('button', { name: 'Save key' });
  await expect(save).toBeDisabled(); // the disclosure must be ticked first
  await card.getByText('I understand that the chat texts').click(); // the label of the tick box
  await save.click();
  await expect(card.getByText('Key ending in')).toBeVisible();
  await expect(card.getByText('1234')).toBeVisible();
  expect(put.sent).toHaveLength(1);
  const sent = put.sent[0];
  expect(sent?.path).toBe('/v1/ai/keys/openai');
  expect(sent?.body).toEqual({ key: KEY, accept_disclosure: true });
  expect(sent?.headers['idempotency-key']).toBeUndefined();
  // the key is not on the page, in the address, the title or browser storage any more
  expect(await page.content()).not.toContain(KEY);
  expect(page.url()).not.toContain('sk-test');
  expect(await page.title()).not.toContain('sk-test');
  expect(`${await storageText(page)}${await indexedDbText(page)}`).not.toContain(KEY);
  // removing it asks first through the confirm dialog
  await card.getByRole('button', { name: 'Remove the OpenAI key' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('Remove the OpenAI key?');
});

test('the AI menu puts a suggested reply in the box without sending, Undo gives the typed text back, and a missing key is said calmly and switches the AI controls off', async ({ browser }) => {
  const page = await openInbox(browser);
  const draft = recordWrites(json({ text: 'We open at nine. Can we help with anything else?', provider: 'openai', model: 'test-model' }));
  const assist = recordWrites(byMethod({ POST: json({ text: 'Hello! We open at nine.', provider: 'openai', model: 'test-model' }) }));
  let unkeyed = false;
  const s = inboxScene();
  await s.install(page, {
    '/v1/conversations/:id/ai/reply-draft': (route) => (unkeyed ? badRequest('no_key', 'ai')(route) : draft(route)),
    '/v1/conversations/:id/ai/assist': assist,
  });
  await page.goto('/inbox');
  await listPane(page).getByRole('button', { name: /^Test Contact One/ }).click();
  const thread = threadPane(page);
  const box = thread.getByRole('textbox', { name: 'Message' });
  await box.fill('hi, we open 9');
  await thread.getByRole('button', { name: 'AI help' }).click();
  await page.getByRole('menuitem', { name: 'Try AI reply' }).click();
  await expect(box).toHaveValue('We open at nine. Can we help with anything else?');
  expect(s.reply.sent).toHaveLength(0); // nothing is sent by itself
  expectWrite(draft.sent[0], { method: 'POST', path: `/v1/conversations/${C1}/ai/reply-draft`, body: {} });
  expect(draft.sent[0]?.headers['idempotency-key']).toBeUndefined();
  await thread.getByRole('button', { name: 'Undo AI text' }).click();
  await expect(box).toHaveValue('hi, we open 9');
  // help with the typed text
  await thread.getByRole('button', { name: 'AI help' }).click();
  await page.getByRole('menuitem', { name: 'Make friendlier' }).click();
  await expect(box).toHaveValue('Hello! We open at nine.');
  expect(assist.sent[0]?.body).toEqual({ instruction: 'friendlier', text: 'hi, we open 9' });
  // no key saved: the words name the place where an admin fixes it
  unkeyed = true;
  await thread.getByRole('button', { name: 'AI help' }).click();
  await page.getByRole('menuitem', { name: 'Try AI reply' }).click();
  // said once in a calm line (not a red banner), and the AI controls are quietly off
  await expect(thread.locator('[data-part="ai-line"]')).toContainText('Settings > AI assistant');
  await expect(thread.getByRole('button', { name: 'AI help' })).toBeDisabled();
});

test('Summarise shows the summary in a panel that can be closed, a message sent by the AI is labelled, and a server that is not ready says so calmly', async ({ browser }) => {
  const page = await openInbox(browser);
  let ready = true;
  const messages = [...newestFirst()];
  messages[1] = { ...messages[1], sent_by_ai: true } as (typeof messages)[number];
  const s = inboxScene({ messages: json({ data: messages, next_cursor: null }) });
  await s.install(page, {
    '/v1/conversations/:id/ai/summary': (route) =>
      ready
        ? json({ text: 'They ask about opening hours.', provider: 'openai', model: 'test-model' })(route)
        : refuse(503, 'schema_out_of_range', 'Service unavailable')(route),
  });
  await page.goto('/inbox');
  await listPane(page).getByRole('button', { name: /^Test Contact One/ }).click();
  const thread = threadPane(page);
  await expect(thread.locator('[data-part="sent-by-ai"]')).toHaveText('Sent by AI');
  await thread.getByRole('button', { name: 'Summarise' }).click();
  const panel = thread.getByRole('region', { name: 'AI summary' });
  await expect(panel).toContainText('They ask about opening hours.');
  await panel.getByRole('button', { name: 'Close the summary' }).click();
  await expect(panel).toHaveCount(0);
  await expect(thread.getByRole('button', { name: 'Summarise' })).toBeFocused();
  ready = false;
  await thread.getByRole('button', { name: 'Summarise' }).click();
  await expect(panel).toContainText('not available yet');
  // the chat's words are not kept in the address, the title or browser storage
  expect(page.url()).not.toContain('opening');
  expect(`${await storageText(page)}${await indexedDbText(page)}`).not.toContain('opening hours');
});
