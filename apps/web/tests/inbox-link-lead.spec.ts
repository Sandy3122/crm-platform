// M16-06c: "Link to a lead" in a conversation, in a real browser against a mocked API (synthetic data only). Written from the
// task's criteria; it runs at the milestone close, not per task. The thread's More actions menu has the item for a conversation
// with a customer; the dialog lists the customer's OPEN leads; Link sends PATCH /v1/conversations/{id} {inquiry_id} with
// If-Match and an Idempotency-Key, then the thread is read again. The words say that only empty details are filled.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { inboxScene, listPane, openInbox, threadPane } from './support/inbox';
import { conversation, forbidden, heldConversation, id, inboxId, inquiry, json, refuse } from './support/synthetic';

const C1 = inboxId('conversation', 1);
const LEADS = '/v1/contacts/:id/inquiries';

async function load(
  browser: Parameters<typeof openInbox>[0],
  o: { leads?: ReturnType<typeof json>; patch?: ReturnType<typeof json>[]; rows?: ReturnType<typeof conversation>[] } = {},
) {
  const page = await openInbox(browser);
  const s = inboxScene(o.rows ? { rows: o.rows } : {});
  const patch = recordWrites(
    byMethod({ GET: s.handlers['/v1/conversations/:id'] as never, PATCH: json({ id: C1, version: 2 }) }),
    o.patch,
  );
  await s.install(page, {
    '/v1/conversations/:id': patch,
    [LEADS]:
      o.leads ??
      json({
        data: [
          inquiry(1, { stage_id: id('stage', 1) }),
          inquiry(2, { outcome: 'won', closed_at: '2030-03-02T08:00:00.000Z' }),
          inquiry(3, { first_touch: { ...inquiry(3).first_touch, source_category: 'whatsapp_ad' } }),
        ],
        next_cursor: null,
      }),
  });
  await page.goto('/inbox');
  await listPane(page).getByRole('button', { name: /^Test Contact One/ }).click();
  await expect(threadPane(page).getByRole('heading', { name: 'Test Contact One', level: 2 })).toBeVisible();
  return { page, s, patch };
}

const openDialog = async (page: import('@playwright/test').Page, item = 'Link to a lead') => {
  await threadPane(page).getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
  return page.getByRole('dialog', { name: 'Link to a lead' });
};

test.describe('Link to a lead', () => {
  test('lists the open leads, links the chosen one with If-Match, and reads the thread again', async ({ browser }) => {
    const { page, s, patch } = await load(browser);
    const dialog = await openDialog(page);
    await expect(dialog).toContainText('Nothing it has is overwritten');
    const options = dialog.getByRole('listbox', { name: 'Open leads' }).getByRole('option');
    await expect(options).toHaveCount(2); // the won lead is not offered
    await expect(dialog.getByRole('button', { name: 'Link', exact: true })).toBeDisabled();
    const reads = s.detailReads.length;
    await options.nth(1).click();
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    expect(patch.sent).toHaveLength(1);
    expectWrite(patch.sent[0], { method: 'PATCH', path: `/v1/conversations/${C1}`, ifMatch: '"1"', body: { inquiry_id: id('inquiry', 3) } });
    await expect(page.getByRole('dialog', { name: 'Link to a lead' })).toHaveCount(0);
    await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
  });

  test('the lead the conversation is linked to now is marked and cannot be chosen again', async ({ browser }) => {
    const { page } = await load(browser, { rows: [conversation(1, { inquiry_id: id('inquiry', 1) }), conversation(2)] });
    const dialog = await openDialog(page, 'Change the linked lead');
    await expect(dialog).toContainText('This conversation is linked to a lead now. Linking another moves it.');
    const current = dialog.getByRole('option').first();
    await expect(current).toContainText('Linked now');
    await expect(current).toHaveAttribute('aria-disabled', 'true');
  });

  test('when the only open lead is the linked one, the dialog says so and offers only Close', async ({ browser }) => {
    const { page } = await load(browser, {
      rows: [conversation(1, { inquiry_id: id('inquiry', 1) }), conversation(2)],
      leads: json({ data: [inquiry(1, { stage_id: id('stage', 1) })], next_cursor: null }),
    });
    const dialog = await openDialog(page, 'Change the linked lead');
    await expect(dialog.getByRole('status')).toContainText('The only open lead');
    await expect(dialog.getByRole('option')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Link', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });

  test('a stale version is said in words, the thread is read again and the next try sends the new version', async ({ browser }) => {
    const { page, s, patch } = await load(browser, { patch: [refuse(412, 'precondition_failed', 'x')] });
    const dialog = await openDialog(page);
    s.setVersion(C1, 2); // someone else changed the conversation after this page read it
    const reads = s.detailReads.length;
    await dialog.getByRole('option').first().click();
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Someone else changed this conversation');
    await expect.poll(() => s.detailReads.length).toBeGreaterThan(reads);
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Link to a lead' })).toHaveCount(0);
    expect(patch.sent).toHaveLength(2);
    expectWrite(patch.sent[1], { method: 'PATCH', path: `/v1/conversations/${C1}`, ifMatch: '"2"', body: { inquiry_id: id('inquiry', 1) } });
  });

  test('says so when the customer has no open lead, and when the leads cannot be read', async ({ browser }) => {
    const empty = await load(browser, { leads: json({ data: [], next_cursor: null }) });
    await expect((await openDialog(empty.page)).getByRole('status')).toContainText('no open leads to link');
    const refused = await load(browser, { leads: forbidden });
    await expect((await openDialog(refused.page)).locator('[data-state="not-permitted"]')).toBeVisible();
    const broken = await load(browser, { leads: refuse(500, 'internal', 'x') });
    await expect((await openDialog(broken.page)).locator('[data-state="error"]')).toBeVisible();
  });

  test('a lead that belongs to someone else is refused in words and the dialog stays open', async ({ browser }) => {
    const { page } = await load(browser, { patch: [refuse(422, 'conversation_subject_mismatch', 'x')] });
    const dialog = await openDialog(page);
    await dialog.getByRole('option').first().click();
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('belongs to another');
    await expect(dialog).toBeVisible();
  });

  test('is not offered on a held conversation, which has no customer yet', async ({ browser }) => {
    const page = await openInbox(browser);
    const s = inboxScene({ rows: [heldConversation(9)] });
    await s.install(page);
    await page.goto('/inbox');
    await listPane(page).getByRole('button').first().click();
    await threadPane(page).getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByRole('menuitem', { name: 'Link to a lead' })).toHaveCount(0);
  });
});
