// M16-11a (part 2): the "Sharing with ad platforms" section of the Contact screen and the choice of the same name in the
// field map of a website form. What can hurt: a "yes" shown when the answer is "no" (or the reverse), a stale page that puts a
// "yes" over a colleague's "no", a wrong or doubled write, a refused person left with buttons that fail, and a tick box that
// means the wrong thing in the map. The API is answered with synthetic data only.
import type { Page } from '@playwright/test';
import type { components } from '../src/api/schema.gen';
import { expect, expectWrite, recordWrites, test } from './fixtures';
import { expectNoSeriousViolations, shot, themedPage, SCHEMES, DIRS } from './support/forms';
import { busy, formId, map, visit } from './support/lead-forms';
import { type Answer, contact, forbidden, json, mockApi, serverError } from './support/synthetic';

type S = components['schemas'];
type Sharing = S['ContactAdSharing'] & { can_record?: boolean };
type Entry = Sharing['history'][number];

const CONTACT = contact(1);
const PATH = `/v1/contacts/${CONTACT.id}/ad-sharing`;
let n = 0;
const rec = (choice: Entry['choice'], at: string, over: Partial<Entry> = {}): Entry => ({
  id: `01900000-0000-7000-8000-ad${String(++n).padStart(10, '0')}`,
  choice,
  source: 'staff',
  recorded_at: at,
  confirmed: true,
  ...over,
});
const said = (state: Sharing['state'], reason: Sharing['reason'], history: Entry[] = [], can = true): Sharing => ({
  contact_id: CONTACT.id,
  state,
  reason,
  history,
  can_record: can,
});

/** the answer's body: whether the caller may record is in the `Allow` header of the GET, never in the body */
const body = ({ can_record: _header, ...answer }: Sharing) => answer;

/** The sharing API: the answer now, every write kept, a write adds a record of the caller (staff) and answers the new state. */
function server(initial: Sharing, opts: { delayMs?: number } = {}) {
  const w = { current: initial, reads: 0, refuseRead: undefined as Answer | undefined, refuseWrite: undefined as Answer | undefined };
  const answer: Answer = async (route) => {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (route.request().method() === 'GET') {
      w.reads += 1;
      return w.refuseRead ? w.refuseRead(route) : route.fulfill({ json: body(w.current), headers: { allow: w.current.can_record ? 'GET, POST' : 'GET' } });
    }
    if (w.refuseWrite) return w.refuseWrite(route);
    const choice = (route.request().postDataJSON() as { choice: Entry['choice'] }).choice;
    const at = new Date(Date.UTC(2030, 2, 20, 8, w.current.history.length)).toISOString();
    w.current = said(choice, 'own_choice', [rec(choice, at), ...w.current.history], w.current.can_record);
    return route.fulfill({ status: 201, json: body(w.current) });
  };
  const handler = recordWrites(answer);
  return Object.assign(w, { handler, sent: handler.sent });
}

async function open(page: Page, w: ReturnType<typeof server>): Promise<void> {
  await mockApi(page, { '/v1/contacts/:id': json(CONTACT), '/v1/contacts/:id/ad-sharing': w.handler });
  await page.goto(`/contacts/${CONTACT.id}`);
}
const panel = (page: Page) => page.locator('[data-section="ad-sharing"]');

test.describe('the sharing section of a Contact', () => {
  test('no record: says results may be shared, offers both choices, each with its sentence', async ({ page }) => {
    const w = server(said('none', null), { delayMs: 600 });
    await open(page, w);
    await expect(panel(page).locator('[data-state="loading"]')).toBeVisible();
    await expect(panel(page).getByRole('heading', { name: 'Sharing with ad platforms', level: 2 })).toBeVisible();
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No choice recorded');
    await expect(panel(page).locator('[data-part="why"]')).toHaveText('No choice is recorded, so ad platforms may be told.');
    const no = panel(page).getByRole('button', { name: 'Record a no' });
    const yes = panel(page).getByRole('button', { name: 'Record a yes' });
    await expect(no).toHaveAccessibleDescription(
      'Nothing more about this contact goes to ad platforms, including anything still waiting to go.',
    );
    await expect(yes).toHaveAccessibleDescription(
      'Ad platforms may be told what came of this contact. It does not undo an opt-out from marketing messages.',
    );
    await expect(panel(page)).toContainText(
      'Whether ad platforms such as Meta and Google may be told what came of this contact’s lead, for example that they booked. No messages or notes are sent.',
    );
    expect(w.sent).toHaveLength(0);
  });

  test('says since when and from where, a yes that waits, a yes behind an opt-out; no code is ever shown', async ({ page, browser }) => {
    const w = server(said('yes', 'own_choice', [rec('yes', '2030-03-05T09:30:00.000Z', { source: 'website_form' })]));
    await open(page, w);
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('Yes');
    await expect(panel(page).locator('[data-part="why"]')).toHaveText(/Yes, recorded in a website form on .*Mar 5, 2030/);
    await expect(panel(page).getByRole('button', { name: 'Record a yes' })).toHaveCount(0);
    await expect(panel(page).getByRole('button', { name: 'Record a no' })).toBeVisible();

    // a "no" on record, and a form's "yes" that waits because of it
    w.current = said('no', 'own_choice', [
      rec('yes', '2030-03-07T11:00:00.000Z', { source: 'meta_lead_form', confirmed: false }),
      rec('no', '2030-03-05T09:30:00.000Z'),
    ]);
    await page.reload();
    await expect(panel(page).locator('[data-part="why"]')).toHaveText(/No, recorded by staff on .*Mar 5, 2030/);
    await expect(panel(page).locator('[data-part="waiting"]')).toContainText('A yes sent in a Meta form on');
    await expect(panel(page).locator('[data-part="waiting"]')).toContainText('staff confirm it by recording a yes');
    await expect(panel(page).getByRole('button', { name: 'Record a no' })).toHaveCount(0);
    await expect(panel(page).getByRole('button', { name: 'Record a yes' })).toHaveAccessibleDescription(/Confirms the yes that is waiting/);
    await panel(page).getByText('All records (2)').click();
    await expect(panel(page).locator('li[data-confirmed="false"]')).toContainText('Waiting, not counted');
    await expectNoSeriousViolations(page);
    await shot(page, 'sharing-waiting-light-ltr');

    // an opt-out from marketing messages comes first, and a yes on record is said not to count
    w.current = said('no', 'marketing_opt_out', [rec('yes', '2030-03-06T10:00:00.000Z')]);
    await page.reload();
    await expect(panel(page).locator('[data-part="why"]')).toHaveText(
      'A phone or e-mail of this contact is opted out of marketing messages, so nothing is shared.',
    );
    await expect(panel(page).locator('[data-part="kept"]')).toContainText('does not count while');
    await expect(panel(page).getByRole('button', { name: 'Record a no' })).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Record a yes' })).toHaveAccessibleDescription(
      'Records the contact’s yes. It counts once the opt-out from marketing messages ends.',
    );
    const text = await panel(page).innerText();
    expect(text).not.toMatch(/own_choice|marketing_opt_out|meta_lead_form|website_form|confirmed/);

    // a hold (only people who may see holds ever read this)
    w.current = said('no', 'held', [rec('no', '2030-03-06T10:00:00.000Z')]);
    await page.reload();
    await expect(panel(page).locator('[data-part="why"]')).toHaveText(
      'This record is under a hold. Nothing is shared while the hold lasts.',
    );
    await expect(panel(page).getByRole('button', { name: 'Record a yes' })).toHaveAccessibleDescription(
      'Records the contact’s yes. It counts once the hold ends.',
    );

    if (process.env.SHOTS_DIR) {
      w.current = said('no', 'own_choice', [
        rec('yes', '2030-03-07T11:00:00.000Z', { source: 'meta_lead_form', confirmed: false }),
        rec('no', '2030-03-05T09:30:00.000Z'),
      ]);
      for (const scheme of SCHEMES)
        for (const dir of DIRS) {
          const { context, page: shotPage } = await themedPage(browser, scheme, dir);
          await open(shotPage, w);
          await expect(panel(shotPage).locator('[data-part="waiting"]')).toBeVisible();
          await panel(shotPage).scrollIntoViewIfNeeded();
          await shot(shotPage, `sharing-${scheme}-${dir}`);
          await context.close();
        }
    }
  });

  test('staff record a no, then a yes: one write each, with its own key, and the section follows', async ({ page }) => {
    const w = server(said('none', null));
    await open(page, w);
    await panel(page).getByRole('button', { name: 'Record a no' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    const first = expectWrite(w.sent[0], { method: 'POST', path: PATH, body: { choice: 'no' } });
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No');
    await expect(panel(page).locator('[data-part="why"]')).toHaveText(/No, recorded by staff on /);
    await expect(page.getByText('Recorded: no')).toBeVisible();
    // the button that was pressed is gone, so focus goes to the answer
    await expect(panel(page).getByRole('group', { name: 'May ad platforms be told?' })).toBeFocused();
    await expect(panel(page).getByRole('button', { name: 'Record a no' })).toHaveCount(0);
    await panel(page).getByRole('button', { name: 'Record a yes' }).click();
    await expect.poll(() => w.sent.length).toBe(2);
    const second = expectWrite(w.sent[1], { method: 'POST', path: PATH, body: { choice: 'yes' } });
    expect(second).not.toBe(first);
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('Yes');
    expect(w.sent).toHaveLength(2);
  });

  test('somebody changed it first: nothing is sent, the latest answer is shown, and the next press goes through', async ({ page }) => {
    const w = server(said('none', null));
    await open(page, w);
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No choice recorded');
    // a colleague records a no while this page still shows "no choice"
    w.current = said('no', 'own_choice', [rec('no', '2030-03-08T08:00:00.000Z')]);
    await panel(page).getByRole('button', { name: 'Record a yes' }).click();
    await expect(panel(page).locator('[data-state="conflict"]')).toContainText('Someone changed this first.');
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No');
    expect(w.sent, 'the yes was not put over the no').toHaveLength(0);
    await panel(page).getByRole('button', { name: 'Record a yes' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    expectWrite(w.sent[0], { method: 'POST', path: PATH, body: { choice: 'yes' } });
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('Yes');
    await expect(panel(page).locator('[data-state="conflict"]')).toHaveCount(0);
  });

  test('a failed read says so and reads again; nothing is sent when the check before a save fails; a refused person sees no buttons', async ({ page }) => {
    const w = server(said('none', null));
    w.refuseRead = serverError;
    await open(page, w);
    await expect(panel(page).locator('[data-state="error"]')).toContainText('The sharing choice could not be loaded.');
    w.refuseRead = undefined;
    await panel(page).getByRole('button', { name: 'Try again' }).click();
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No choice recorded');

    // the read before a save fails: nothing is sent, and the load error is shown
    w.refuseRead = serverError;
    await panel(page).getByRole('button', { name: 'Record a no' }).click();
    await expect(panel(page).locator('[data-state="error"]')).toContainText('The sharing choice could not be loaded.');
    expect(w.sent).toHaveLength(0);
    w.refuseRead = undefined;
    await panel(page).getByRole('button', { name: 'Try again' }).click();
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('No choice recorded');

    // a write the server refuses after all (rights changed since the page was read): said in words, the buttons go
    w.refuseWrite = forbidden;
    await panel(page).getByRole('button', { name: 'Record a no' }).click();
    await expect(panel(page).locator('[data-state="refused"]')).toHaveText(
      'You can see this, but only staff who may change contacts can record a choice.',
    );
    await expect(panel(page).getByRole('button', { name: /Record a/ })).toHaveCount(0);

    // the server says this person may only look: no buttons from the start, and one sentence about it
    w.refuseWrite = undefined;
    w.current = said('yes', 'own_choice', [rec('yes', '2030-03-05T09:30:00.000Z')], false);
    await page.reload();
    await expect(panel(page).locator('[data-part="answer"]')).toHaveText('Yes');
    await expect(panel(page).getByRole('button', { name: /Record a/ })).toHaveCount(0);
    await expect(panel(page).locator('[data-hint="read-only"]')).toHaveText(
      'You can see this, but only staff who may change contacts can record a choice.',
    );

    // a person who may not even look: no section at all, no blank place, no error
    w.refuseRead = forbidden;
    await page.reload();
    await expect(page.getByRole('heading', { name: CONTACT.name, level: 1 })).toBeVisible();
    await expect(page.locator('[data-section="contact-time"]')).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
  });
});

test.describe('the choice in a form map', () => {
  test('"Sharing with ad platforms" must say what a tick means, and is saved as a consent with that purpose', async ({ browser }) => {
    const w = busy();
    w.maps[formId(1)]?.push(map('ads_ok', 'consent', { purpose: 'ad_sharing', choice: 'no' }));
    const page = await visit(browser, w);
    await page.locator(`li[data-form-id="${formId(1)}"]`).getByRole('link', { name: /Field mapping/ }).click();
    await expect(page.locator('[data-mapped="ads_ok"]')).toContainText('Sharing with ad platforms: a tick stops sharing');
    // a message consent is still told as one
    await expect(page.locator('[data-mapped="offers_ok"]')).toContainText('Consent to be contacted by WhatsApp');

    await page.getByRole('button', { name: 'Map a question' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Question key').fill('share_ok');
    await dialog.getByRole('button', { name: /Where the answer goes/ }).click();
    await page.getByRole('option', { name: 'Sharing with ad platforms' }).click();
    await expect(dialog).toContainText('an unticked box records nothing');
    await expect(dialog).toContainText('it waits for staff');
    await expect(dialog).toContainText('“You may tell ad platforms what came of my enquiry”');
    await expect(dialog).toContainText('“Do not use my details for ads”');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toContainText('Choose what a ticked box means.');
    expect(w.sent, 'nothing is chosen for the person').toHaveLength(0);
    await dialog.getByRole('button', { name: /What a ticked box means/ }).click();
    await expect(page.getByRole('option', { name: 'A tick allows sharing' })).toBeVisible();
    await page.getByRole('option', { name: 'A tick stops sharing' }).click();
    await expect(dialog).not.toContainText('Choose what a ticked box means.');
    await expect(dialog.locator('[data-invalid]')).toHaveCount(0);
    await shot(page, 'sharing-map-sheet');
    await dialog.getByRole('button', { name: 'Map this question' }).click();
    await expect(dialog).toHaveCount(0);
    expectWrite(w.sent[0], {
      method: 'PUT',
      path: `/v1/integrations/hosted-forms/${formId(1)}/field-maps/share_ok`,
      body: { kind: 'consent', target: { purpose: 'ad_sharing', choice: 'no' } },
    });
    await expect(page.locator('[data-mapped="share_ok"]')).toContainText('Sharing with ad platforms: a tick stops sharing');

    // a saved one opens as itself, with its choice filled in
    await page.getByRole('button', { name: /Change the mapping of .*ads_ok/ }).click();
    const change = page.getByRole('dialog', { name: 'Change the mapping' });
    await expect(change.getByRole('button', { name: /Where the answer goes/ })).toContainText('Sharing with ad platforms');
    await expect(change.getByRole('button', { name: /What a ticked box means/ })).toContainText('A tick stops sharing');
  });
});
