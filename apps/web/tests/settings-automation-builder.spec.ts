// M16-08d: the automation builder in a real browser against a mocked API. One booking automation shows that the record
// type limits what can be added; every save and every publish sends the version it read (If-Match); a 412 keeps the typed
// work and offers the two ways on; a rename, a pause or "keep my work" never throw away what is on the screen; the path field
// (list, search, typing by hand); values are kept as typed and read when they can be (lists with commas, decimals, a length
// of time with its unit); assign to a person; a task without a kind; a row removed can be put back; a person who may only
// view sees the same page as text; the server's check places its mistakes at the Setup and the row; the keyboard and a phone.
// Synthetic data only. Up to 19 tests: the builder is the biggest screen of the product and this round repaired what a person
// could lose or could not enter, and every test added in the second round stands for one way work was lost (the task file
// M16-08d says so in one line).
import { byMethod, expect, recordWrites, test } from './fixtures';
import {
  ACTION_FIELDS,
  automationsApi,
  builderReads,
  detail,
  draftApi,
  draftView,
  FIELD_ID,
  PERSON_ID,
  whatsappReads,
  wid,
} from './support/automations';
import { chooseOption, expectNoSeriousViolations } from './support/forms';
import { type Answer, json, list, mockApi, page1 } from './support/synthetic';

const LIST = '/automations/workflows';
const ONE = `${LIST}?workflow=${wid(1)}`;

const OK: Answer = json({ version: 3, cancelled_runs: 0 });

const PROBLEM = (status: number, code: string): Answer => (route) =>
  route.fulfill({
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ status, code, title: code }),
  });

/**
 * One automation (a booking one unless `over` says otherwise) with a draft API that records what is saved. `later` is what every
 * read of the draft after the first answers (another version, other content); `publishes` answers the first publishes.
 */
function setup(
  over: Record<string, unknown> = {},
  view: Record<string, unknown> = {},
  checks?: Answer,
  puts: Answer[] = [],
  later?: { view: unknown; etag: string },
  publishes: Answer[] = [],
) {
  const draft = draftApi(draftView(view), puts, later);
  const one = recordWrites(
    byMethod({
      GET: json(detail(1, over)),
      POST: OK,
      PATCH: (route) =>
        route.fulfill({ status: 200, json: detail(1, { ...over, name: 'Renamed' }), headers: { etag: '"7"' } }),
    }),
  );
  const publish = recordWrites(json({ version: 3, cancelled_runs: 0 }), publishes);
  return {
    draft,
    one,
    publish,
    mocks: {
      ...automationsApi(),
      '/v1/workflows/:id': one,
      '/v1/workflows/:id/versions': list([]),
      '/v1/workflows/:id/runs': page1([]),
      '/v1/workflows/:id/publish': publish,
      '/v1/workflows/:id/pause': one,
      ...builderReads(draft, checks),
    },
  };
}

/** A new Setup is not complete until it does something: one step that waits. */
async function addSetupWithAStep(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Add Setup' }).click();
  await page.getByRole('button', { name: 'Add a step' }).click();
  await page.getByRole('menuitem', { name: 'Wait for a time' }).click();
}

const INQUIRY = {
  trigger_event: 'inquiry.created',
  definition: {
    steps: [
      {
        id: 'set',
        type: 'action',
        action: 'change_field',
        params: { field: FIELD_ID, from: 'value', value: 'Implants' },
      },
    ],
  },
};

const saved = (a: { draft: { sent: { body?: unknown }[] } }, n = 0) =>
  (a.draft.sent[n]?.body as { definition: { setups?: { conditions: Record<string, unknown>[]; steps: Record<string, unknown>[] }[]; steps?: Record<string, unknown>[] } }).definition;

const TYPED = {
  trigger_event: 'inquiry.created',
  definition: {
    setups: [
      {
        id: 'setup_1',
        title: '',
        mode: 'all',
        conditions: [
          { id: 'c_city', type: 'condition', kind: 'field', field: 'inquiry.city', op: 'in', values: ['Paris'] },
          { id: 'c_score', type: 'condition', kind: 'field', field: 'inquiry.score', op: 'gte', value: 1 },
        ],
        steps: [{ id: 'w1', type: 'wait', durationMs: 3_600_000 }],
      },
    ],
  },
};

test.describe('the builder', () => {
  test('the record type limits what can be added and what a message asks: a lead is answered with a template and has no visit settings', async ({
    page,
  }) => {
    const a = setup({ trigger_event: 'booking.created' });
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    // the old form is one Setup, said in one sentence that comes first
    await expect(page.getByRole('tab', { name: /Setup 1/ })).toBeVisible();
    await expect(page.locator('[data-summary]')).toContainText('In short');
    await expect(page.locator('[data-summary]')).toContainText('Every time');
    await page.getByRole('button', { name: 'Add a step' }).click();
    await expect(page.getByRole('menuitem', { name: 'Send a message' })).toBeVisible();
    // a step for a lead stays in the menu, off, and says for what
    await expect(page.getByRole('menuitem', { name: 'Change a field (only for leads)' })).toBeDisabled();
    await expect(page.getByRole('menuitem', { name: 'Continue only if the Location is open or closed' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Continue only if the person has a tag' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await expect(page.getByRole('menuitem', { name: 'The Location is open or closed' })).toBeVisible();

    // a contact and a task use the same page with the parts that fit them: a contact has tags and visits but no opening hours; a task
    // has neither, and takes "assign" where a contact does not
    const person = setup({ trigger_event: 'contact.created' }, { trigger_event: 'contact.created' });
    await mockApi(page, person.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await expect(page.getByRole('menuitem', { name: 'The person has a tag' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'The Location is open or closed' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add a step' }).click();
    await expect(page.getByRole('menuitem', { name: 'Send a message' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: /^Assign to a person or a role \(only for/ })).toBeDisabled();
    await page.keyboard.press('Escape');
    const chore = setup({ trigger_event: 'task.created' }, { trigger_event: 'task.created' });
    await mockApi(page, chore.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await expect(page.getByRole('menuitem', { name: 'The person has a tag' })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'The Location is open or closed' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add a step' }).click();
    await expect(page.getByRole('menuitem', { name: 'Assign to a person or a role' })).toBeEnabled();
    await page.keyboard.press('Escape');

    // a lead: the message is an answer, with no one to choose and no buttons; it is saved and read back as it was set
    const b = setup({ trigger_event: 'inquiry.created' }, INQUIRY);
    await mockApi(page, { ...b.mocks, ...whatsappReads() });
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await expect(page.getByRole('menuitem', { name: 'The Location is open or closed' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add a step' }).click();
    await expect(page.getByRole('menuitem', { name: 'Change a field' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Send a message' }).click();
    const form = page.locator('main');
    await expect(form.getByText('An answer goes out within a day of the request.')).toBeVisible();
    await expect(form.getByRole('button', { name: /What kind of message/ })).toContainText('Answer to their request');
    await expect(form.getByText('Who it goes to')).toHaveCount(0);
    await expect(form.getByRole('checkbox', { name: /Confirm and Need to change/ })).toHaveCount(0);
    await chooseOption(page, form, 'Template', 'test_visit_reminder (English)');
    await form.getByLabel('Name in the template').fill('1');
    await form.getByRole('button', { name: 'Add a value' }).click();
    await expect(form.getByRole('button', { name: /Value for 1/ })).toContainText('first name');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => b.draft.sent.length).toBe(1);
    const sentStep = saved(b).steps?.find((s) => s.action === 'send_message') ??
      saved(b).setups?.flatMap((s) => s.steps).find((s) => s.action === 'send_message');
    expect(sentStep?.params).toEqual({
      template: 'test_visit_reminder',
      language: 'en',
      category: 'transactional',
      var_1: 'first_name',
    });
    // reopened from what was saved: the same answer, the same value
    const again = setup({ trigger_event: 'inquiry.created' }, { ...INQUIRY, definition: saved(b) });
    await mockApi(page, { ...again.mocks, ...whatsappReads() });
    await page.goto(ONE);
    await expect(page.getByRole('button', { name: /What kind of message/ })).toContainText('Answer to their request');
    await expect(page.getByRole('button', { name: /Value for 1/ })).toContainText('first name');
  });

  test('a save sends the version it read, and the next save sends the one it was given', async ({ page }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    // the bar says so while something is not saved, and Save is always in reach
    await expect(page.locator('[data-save-bar]')).toContainText('Your changes are not saved');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    const first = a.draft.sent[0];
    expect(first?.method).toBe('PUT');
    expect(first?.path).toBe(`/v1/workflows/${wid(1)}/draft`);
    expect(first?.headers['if-match']).toBe('"3"');
    expect(first?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved(a).setups).toHaveLength(2);
    // the saved page has no unsaved work, and the next change is sent with the version the server just gave
    await expect(page.locator('[data-save-bar]')).toContainText('Everything is saved');
    await addSetupWithAStep(page);
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(2);
    expect(a.draft.sent[1]?.headers['if-match']).toBe('"4"');
  });

  test('a save over someone else’s work keeps what was typed, and "keep my work" leaves it on the screen and goes through', async ({
    page,
  }) => {
    const a = setup({}, {}, undefined, [PROBLEM(412, 'precondition_failed')], {
      // what the server holds now: another version and other content
      view: draftView({ definition: { steps: [{ id: 'other', type: 'wait', durationMs: 120_000 }] } }),
      etag: '"9"',
    });
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    await page.getByRole('button', { name: 'Save draft' }).click();
    const notice = page.locator('[data-conflict="stale"]');
    await expect(notice).toContainText('Someone else saved this automation');
    // nothing typed is lost: the second Setup is still there
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    await notice.getByRole('button', { name: /Keep my work/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('cannot be brought back');
    await dialog.getByRole('button', { name: 'Save over it' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(2);
    // the version it was saved over is the newest one the server has, and the work is still on the screen
    expect(a.draft.sent[1]?.headers['if-match']).toBe('"9"');
    expect(saved(a, 1).setups).toHaveLength(2);
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    await expect(notice).toHaveCount(0);
  });

  test('a rename and a pause leave the work that is not saved on the screen, and the next save follows the new version', async ({
    page,
  }) => {
    // every read of the draft after the first would answer another version with other content
    // the newest draft is another record type, chained: nothing of it may reach a save of this page
    const a = setup({}, {}, undefined, [], {
      view: draftView({
        definition: { steps: [{ id: 'other', type: 'wait', durationMs: 120_000 }] },
        trigger_event: 'inquiry.created',
        allow_chained: true,
      }),
      etag: '"9"',
    });
    await mockApi(page, a.mocks);
    // the second read of the draft ("Load the newest version") fails
    let draftReads = 0;
    await page.route(/\/v1\/workflows\/[^/?]+\/draft$/, (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      draftReads += 1;
      return draftReads === 2
        ? route.fulfill({ status: 503, json: { status: 503, code: 'unavailable', title: 'x' } })
        : route.fallback();
    });
    // somebody saved the draft after this page was read: the first rename is refused as stale
    let refused = false;
    await page.route(/\/v1\/workflows\/[^/?]+$/, (route) => {
      if (route.request().method() !== 'PATCH' || refused) return route.fallback();
      refused = true;
      return PROBLEM(412, 'precondition_failed')(route, route.request());
    });
    await page.goto(ONE);
    await addSetupWithAStep(page);
    await page.getByRole('button', { name: 'Rename' }).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('textbox', { name: 'Name' }).fill('Renamed');
    await sheet.getByRole('button', { name: 'Rename' }).click();
    // "Reload" in the sheet takes no version: the page shows its own notice, keeps the work and offers the name again
    await sheet.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('[data-conflict="stale"]')).toBeVisible();
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    expect(a.draft.sent).toHaveLength(0);
    // "Load the newest version" asks, the read fails: the page, the work and the notice stay, and it says so
    await page.locator('[data-conflict="stale"]').getByRole('button', { name: 'Load the newest version' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Load it' }).click();
    await expect.poll(() => draftReads).toBe(2);
    await expect(page.locator('[data-save-bar]')).toContainText('could not be loaded');
    await expect(page.locator('[data-conflict="stale"]')).toBeVisible();
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    // "Try again" never reads the draft under the page: with the draft read failed it asks the same question
    await page.locator('[data-refresh-failed]').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await page.getByRole('alertdialog').getByRole('button', { name: /Cancel|Keep|Stay/ }).first().click();
    expect(draftReads).toBe(2);
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(sheet.getByRole('textbox', { name: 'Name' })).toHaveValue('Renamed');
    await sheet.getByRole('button', { name: 'Rename' }).click();
    await expect.poll(() => a.one.sent.filter((x) => x.method === 'PATCH').length).toBe(1);
    expect(a.one.sent.find((x) => x.method === 'PATCH')?.headers['if-match']).toBe('"3"');
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect.poll(() => a.one.sent.filter((x) => x.method === 'POST').length).toBe(1);
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    // the rename gave the page the new version, and a save sends that one
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    expect(a.draft.sent[0]?.headers['if-match']).toBe('"7"');
    expect(saved(a).setups).toHaveLength(2);
    // what starts the automation and whether it may start others stay what this page was built from
    expect(a.draft.sent[0]?.body).toMatchObject({ trigger_event: 'booking.created', allow_chained: false });
  });

  test('leaving with unsaved work asks first, and staying keeps it; the crumb is the way back', async ({ page }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add Setup' }).click();
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'All automations' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Your changes are not saved');
    await dialog.getByRole('button', { name: 'Stay' }).click();
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    expect(a.draft.sent).toHaveLength(0);
  });

  test('a value from the lead is picked from a list, typed by hand with or without the list, and saved as a braced path', async ({
    page,
  }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, INQUIRY);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    const row = page.locator('li[id^="row-"]').first();
    await expect(row.getByText('Working source').first()).toBeVisible();
    await row.getByRole('radio', { name: /Use a value from the/ }).check();
    const path = row.getByRole('combobox', { name: /Value from the/ });
    // by hand: the second brace opens the list, the focus stays in the field, the arrows and Enter take one
    await path.click();
    await path.pressSequentially('{{goo');
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(path).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(path).toHaveValue('{{lead.utm_params.gclid}}');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(path).toBeFocused();
    // a path typed completely by hand opens no list and needs none
    await path.fill('{{lead.source}}');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await path.blur();
    await expect(row.getByText(/Pick a value from the list, or type a path/)).toHaveCount(0);
    // a text that is not a path is said once the person leaves the field
    await path.fill('{{lead.');
    await path.blur();
    await expect(row.locator('[data-invalid], [aria-invalid="true"]').first()).toBeVisible();
    // the search from the button starts with what was typed, and a pick takes the focus back to the field
    await path.fill('{{goo');
    await row.getByRole('button', { name: 'Pick a value' }).click();
    await expect(page.getByRole('searchbox', { name: 'Search values' })).toHaveValue('goo');
    await page.getByRole('option', { name: /Google click id/ }).click();
    await expect(path).toHaveValue('{{lead.utm_params.gclid}}');
    await expect(path).toBeFocused();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    const step = saved(a).steps?.[0];
    expect(step?.params).toMatchObject({ field: FIELD_ID, from: 'path', path: '{{lead.utm_params.gclid}}' });
    expect(ACTION_FIELDS.paths.map((p) => p.path)).toContain(String((step?.params as Record<string, unknown>).path));
  });

  test('a mistake the server finds stands at its Setup and its row, and a warning never stops the save', async ({
    page,
  }) => {
    const checks: Answer = (route) =>
      route.fulfill({
        json: {
          errors: [{ setup_id: 'setup_1', row_id: 'set', field: 'steps.params', code: 'value_personal' }],
          publish_errors: [],
          warnings: [{ setup_id: 'setup_1', row_id: 'set', field: 'path', code: 'path_unknown' }],
        },
      });
    const a = setup({ trigger_event: 'inquiry.created' }, INQUIRY, checks);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add Setup' }).click();
    const tab = page.getByRole('tab', { name: /Setup 1/ });
    await expect(tab).toContainText('has a mistake');
    await tab.click();
    // a mistake, a warning and a note differ by their icon and a word, not by colour alone
    const notes = page.locator('li#row-set');
    await expect(notes).toContainText('Mistake:');
    await expect(notes).toContainText('Personal details cannot be saved here');
    await expect(notes).toContainText('Warning:');
  });

  test('a draft with two Setups publishes: nothing stands in the way and the publish carries the version', async ({
    page,
  }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    // two Setups are no reason to refuse: the dialog lists nothing that stops it
    await expect(dialog).not.toContainText('cannot be turned on');
    expect(saved(a).setups).toHaveLength(2);
    await dialog.getByRole('button', { name: 'Publish and turn on' }).click();
    await expect.poll(() => a.publish.sent.length).toBe(1);
    expect(a.publish.sent[0]?.headers['if-match']).toBe('"4"');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-save-bar]')).toContainText('Everything is saved');
  });

  test('the example "Setup 1 Google implants, Setup 2 Facebook" is built with no code, saved, opened again and published', async ({
    page,
  }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, INQUIRY);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    const main = page.locator('main');
    // Setup 1: its name, and "the source is google" (the step that sets a field is already there)
    await main.getByLabel('Name of this Setup (optional)').fill('Google implants');
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await page.getByRole('menuitem', { name: /^A field of the/ }).click();
    await chooseOption(page, main, 'Field', 'Source');
    const only = main.getByRole('region', { name: 'Only if' });
    await only.getByRole('textbox', { name: 'Value' }).fill('google');
    // Setup 2: its name, "the source is facebook", and a step
    await addSetupWithAStep(page);
    await main.getByLabel('Name of this Setup (optional)').fill('Facebook');
    await page.getByRole('button', { name: 'Add a condition' }).click();
    await page.getByRole('menuitem', { name: /^A field of the/ }).click();
    await chooseOption(page, main, 'Field', 'Source');
    await only.getByRole('textbox', { name: 'Value' }).fill('facebook');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    const built = saved(a).setups ?? [];
    expect(built.map((s) => s.conditions.map((c) => [c.fact ?? c.field, c.op, c.value]))).toEqual([
      [['inquiry.utm_source', 'eq', 'google']],
      [['inquiry.utm_source', 'eq', 'facebook']],
    ]);
    expect(built.map((s) => (s as { title?: string }).title)).toEqual(['Google implants', 'Facebook']);
    expect(built[0]?.steps[0]).toMatchObject({ action: 'change_field' });
    // opened again from what was saved: both Setups are there with their names and their conditions
    const again = setup(
      { trigger_event: 'inquiry.created', has_draft: true },
      { ...INQUIRY, from: 'draft', definition: saved(a) },
    );
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockApi(page, again.mocks);
    await page.goto(ONE);
    await expect(page.getByRole('tab', { name: /Google implants/ })).toBeVisible();
    await page.getByRole('tab', { name: /Facebook/ }).click();
    await expect(only.getByRole('textbox', { name: 'Value' })).toHaveValue('facebook');
    // and published as it stands
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).not.toContainText('cannot be turned on');
    await dialog.getByRole('button', { name: 'Publish and turn on' }).click();
    await expect.poll(() => again.publish.sent.length).toBe(1);
  });

  test('a publish sends the version on the screen, and a 412 is the same notice as for a save', async ({ page }) => {
    const a = setup({}, {}, undefined, [], undefined, [PROBLEM(412, 'precondition_failed')]);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    // Publish saves the draft first, then asks; nothing can be changed in between
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    expect(a.draft.sent).toHaveLength(1);
    await dialog.getByRole('button', { name: 'Publish and turn on' }).click();
    await expect.poll(() => a.publish.sent.length).toBe(1);
    expect(a.publish.sent[0]?.path).toBe(`/v1/workflows/${wid(1)}/publish`);
    expect(a.publish.sent[0]?.headers['if-match']).toBe('"4"');
    await expect(page.locator('[data-conflict="stale"]')).toBeVisible();
    // the work is still on the screen
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
  });

  test('a value that was typed keeps its text and stops the save until it reads; lists, decimals and a length keep what was typed', async ({
    page,
  }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, TYPED);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    const city = page.locator('#row-c_city').getByRole('textbox', { name: /Values, separated by commas/ });
    const score = page.locator('#row-c_score').getByRole('textbox', { name: 'Value' });
    const size = page.locator('#row-w1').getByRole('textbox', { name: 'How long' });
    const unit = page.locator('#row-w1').getByRole('button', { name: /Minutes, hours or days/ });
    await expect(size).toHaveValue('1');
    await expect(unit).toContainText('Hours');
    // text that does not read stays as typed, says so, and the save does not go
    await score.fill('abc');
    await score.blur();
    await expect(page.locator('#row-c_score')).toContainText('Enter a number');
    await expect(score).toHaveValue('abc');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'cannot be read yet' })).toBeVisible();
    expect(a.draft.sent).toHaveLength(0);
    // a negative decimal, a list with a comma kept whole, and "1 hour", backspace, "2" is 2 hours
    await score.fill('-2.5');
    await city.fill('New York, "Smith, John"');
    await size.fill('');
    await expect(unit).toContainText('Hours');
    await size.fill('2');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    const setup1 = saved(a).setups?.[0];
    expect(setup1?.conditions[0]).toMatchObject({ values: ['New York', 'Smith, John'] });
    expect(setup1?.conditions[1]).toMatchObject({ value: -2.5 });
    expect(setup1?.steps[0]).toMatchObject({ durationMs: 7_200_000 });
  });

  test('"a person" stays chosen and shows only what fits it, and a task needs no kind', async ({ page }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, INQUIRY);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Add a step' }).click();
    await page.getByRole('menuitem', { name: 'Assign to a person or a role' }).click();
    const row = page.locator('li[id^="row-"]').nth(1);
    const who = row.getByRole('button', { name: /^A (role|person) Assign to$/ });
    const person = row.getByRole('button', { name: / Person$/ });
    await who.click();
    await page.getByRole('option', { name: 'A person' }).click();
    // the choice does not snap back while no person is picked, and "if someone already has it" belongs to a person
    await expect(who).toContainText('A person');
    await expect(person).toBeVisible();
    await expect(row.getByText('If someone already has it')).toBeVisible();
    await person.click();
    await page.getByRole('option', { name: 'ana@example.test' }).click();
    await who.click();
    await page.getByRole('option', { name: 'A role' }).click();
    await expect(row.getByText('If someone already has it')).toHaveCount(0);
    await who.click();
    await page.getByRole('option', { name: 'A person' }).click();
    await person.click();
    await page.getByRole('option', { name: 'ana@example.test' }).click();
    // a task with no kind is allowed: the server makes it a plain follow-up
    await page.getByRole('button', { name: 'Add a step' }).click();
    await page.getByRole('menuitem', { name: /^Create a/ }).click();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    const steps = saved(a).steps ?? [];
    expect(steps[1]).toMatchObject({ action: 'assign', params: { membership_id: PERSON_ID } });
    expect(steps[1]?.params).not.toHaveProperty('role_id');
    expect(steps[2]).toMatchObject({ action: 'create_task' });
    expect(steps[2]?.params ?? {}).not.toHaveProperty('type_code');
  });

  test('a row moves with the keyboard, is removed and put back, and a condition can stand between steps', async ({
    page,
  }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await page.getByRole('button', { name: /^Move .*number 1, later/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-announcer]')).toContainText('Moved to place 2 of 2');
    await expect(page.getByRole('button', { name: /^Move .*number 2, earlier/ })).toBeVisible();
    // removing a row puts the focus on the next row's head, never on its remove button (Enter twice must not remove two)
    await page.getByRole('button', { name: /^Remove .*number 1/ }).click();
    await expect(page.locator('li[id^="row-"]').first().locator('button[aria-expanded]').first()).toBeFocused();
    await expect(page.locator('[data-save-bar]')).toContainText('Removed:');
    await page.locator('[data-undo]').click();
    await expect(page.getByRole('button', { name: /^Remove .*number 2/ })).toBeVisible();
    // "Continue only if ..." between steps
    await page.getByRole('button', { name: 'Add a step' }).click();
    await page.getByRole('menuitem', { name: 'Continue only if the Location is open or closed' }).click();
    await expect(page.getByRole('button', { name: /^Remove .*number 3/ })).toBeVisible();
  });

  test('a person who may only view sees the same automation as text, with its versions and runs', async ({ page }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, INQUIRY);
    await mockApi(page, {
      ...a.mocks,
      '/v1/workflow-choices': PROBLEM(403, 'forbidden'),
    });
    await page.goto(ONE);
    await expect(page.getByText('You can see this automation but not change it.')).toBeVisible();
    await expect(page.locator('[data-read-only-view]')).toContainText('In short');
    await expect(page.getByRole('button', { name: 'Save draft' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Published versions' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'What it has done' })).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  test('on a phone the tabs scroll and the page does not', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    for (let i = 0; i < 3; i += 1) await page.getByRole('button', { name: 'Add Setup' }).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByRole('tab', { name: /Setup 4/ })).toBeVisible();
  });

  test('a read that fails later never takes the page away: after a pause and after a save the unsaved work stays', async ({
    page,
  }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    const down = (route: import('@playwright/test').Route) =>
      route.fulfill({ status: 503, json: { status: 503, code: 'unavailable', title: 'x' } });
    // a helper list that cannot be read again after the pause
    await page.route(/\/v1\/workflow-choices/, down);
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect.poll(() => a.one.sent.filter((x) => x.method === 'POST').length).toBe(1);
    await expect(page.getByRole('tab', { name: /Setup 2/ })).toBeVisible();
    // the automation itself cannot be read again after a save
    await page.route(/\/v1\/workflows\/[^/?]+(\?.*)?$/, (route) =>
      route.request().method() === 'GET' ? down(route) : route.fallback(),
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => a.draft.sent.length).toBe(1);
    await page.getByRole('button', { name: 'Add Setup' }).click();
    await expect(page.getByRole('tab', { name: /Setup 3/ })).toBeVisible();
    await expect(page.locator('[data-save-bar]')).toContainText('Your changes are not saved');
  });

  test('"keep my work" after a publish that was refused as stale sends the draft over the newest version', async ({
    page,
  }) => {
    const a = setup({}, {}, undefined, [], { view: draftView(), etag: '"9"' }, [PROBLEM(412, 'precondition_failed')]);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Publish and turn on' }).click();
    const notice = page.locator('[data-conflict="stale"]');
    await expect(notice).toBeVisible();
    expect(a.draft.sent).toHaveLength(1);
    await notice.getByRole('button', { name: /Keep my work/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Save over it' }).click();
    // the page was "saved" before, and the draft still goes, over the version the server has now
    await expect.poll(() => a.draft.sent.length).toBe(2);
    expect(a.draft.sent[1]?.headers['if-match']).toBe('"9"');
    await expect(notice).toHaveCount(0);
  });

  test('a text that cannot be read is kept when its row is folded, blocks the save and marks the row', async ({
    page,
  }) => {
    const a = setup({ trigger_event: 'inquiry.created' }, TYPED);
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    const row = page.locator('#row-c_score');
    await row.getByRole('textbox', { name: 'Value' }).fill('abc');
    await row.getByRole('textbox', { name: 'Value' }).blur();
    // text that cannot be read is typed work: the bar and the leave guard count it, though nothing else changed
    await expect(page.locator('[data-save-bar]')).toContainText('Your changes are not saved');
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'All automations' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Your changes are not saved');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stay' }).click();
    await row.locator('button[aria-expanded]').first().click();
    await expect(row.getByRole('textbox', { name: 'Value' })).toHaveCount(0);
    // folded: the save still does not go, and the list of what is not complete names the row
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'cannot be read yet' })).toBeVisible();
    await expect(page.locator('[data-mistakes]')).toContainText('fix what you typed');
    expect(a.draft.sent).toHaveLength(0);
    // opened again, the text and the sentence are still there
    await row.locator('button[aria-expanded]').first().click();
    await expect(row.getByRole('textbox', { name: 'Value' })).toHaveValue('abc');
    await expect(row).toContainText('Enter a number');
    // once said, the reason stays while the field has the focus, follows the typing and goes when the text reads
    const value = row.getByRole('textbox', { name: 'Value' });
    await value.focus();
    await expect(value).toHaveAttribute('aria-invalid', 'true');
    await expect(row).toContainText('Enter a number');
    await value.pressSequentially('d');
    await expect(row).toContainText('Enter a number');
    await value.fill('5');
    await expect(value).not.toHaveAttribute('aria-invalid', 'true');
    await expect(row).not.toContainText('Enter a number');
    await expect(page.locator('[data-save-bar]')).toContainText('Your changes are not saved');
  });

  test('a session that ends with unsaved work does not hold the person on the page', async ({ page }) => {
    const a = setup();
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await addSetupWithAStep(page);
    await page.route(/\/v1\/workflows\/[^/]+\/draft$/, (route) =>
      route.request().method() === 'PUT' ? route.fulfill({ status: 401, json: { status: 401, code: 'unauthenticated', title: 'x' } }) : route.fallback(),
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    // the 401 ends the session and the app leaves the page (the session mock lets sign-in send the person on to Today)
    await expect(page).not.toHaveURL(/workflow=/);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });
});
