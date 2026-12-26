// M16-08e: "Try it" in the automation builder, in a real browser against a mocked API. A person finds a lead, tries the work that is
// on the page (saved or not), and reads at each Setup and each condition how it went; the page says nothing is sent or changed and
// lists what a try cannot tell. A start that is not a lead gets a sentence instead of the button; 404, 429, 403, unsaved mistakes
// and the wait each have their words. The lead's name is in the page only, never in an address or storage.
// Synthetic data only. Up to 4 tests (the owner's budget for one screen).
import { byMethod, expect, recordWrites, test } from './fixtures';
import { automationsApi, builderReads, detail, draftApi, draftView, wid } from './support/automations';
import { expectNoSeriousViolations, fieldProblem, shot, storageText, themedPage, tooMany } from './support/forms';
import { type Answer, id, json, list, mockApi, page1, refuse, slow, stage } from './support/synthetic';

const LIST = '/automations/workflows';
const ONE = `${LIST}?workflow=${wid(1)}`;
const LEAD = id('inquiry', 1);
const NAME = 'Zed Testperson';

const fact = (cid: string, city: string) => ({
  id: cid,
  type: 'condition',
  kind: 'field',
  field: 'inquiry.city',
  op: 'in',
  values: [city],
});
const DEFINITION = {
  setups: [
    {
      id: 'setup_1',
      title: 'Paris leads',
      mode: 'all',
      conditions: [fact('c_a', 'Paris'), fact('c_b', 'Lyon')],
      steps: [{ id: 'w1', type: 'wait', durationMs: 3_600_000 }],
    },
    {
      id: 'setup_2',
      title: 'Other',
      mode: 'any',
      conditions: [fact('c_c', 'Nice')],
      steps: [{ id: 'w2', type: 'wait', durationMs: 3_600_000 }],
    },
  ],
};

const ANSWER = {
  version: 'draft',
  trigger_event: 'inquiry.created',
  judged_at: '2030-03-11T08:00:00.000Z',
  blocked: null,
  start_filter: null,
  setups: [
    {
      setup_id: 'setup_1',
      position: 1,
      result: 'no_match',
      reason: 'setup_not_matched',
      conditions: [
        { condition_id: 'c_a', position: 1, result: 'true', reason: 'condition_true' },
        { condition_id: 'c_b', position: 2, result: 'false', reason: 'setup_condition_false' },
      ],
      steps: [],
    },
    {
      setup_id: 'setup_2',
      position: 2,
      result: 'not_shown',
      reason: null,
      conditions: [{ condition_id: 'c_c', position: 1, result: 'not_shown', reason: null }],
      steps: [],
    },
  ],
  not_checked: ['messages_checked_when_it_runs', 'changes_by_earlier_setups', 'already_running', 'step_guards'],
};

const FOUND = {
  data: [
    {
      id: LEAD,
      name: NAME,
      location_id: null,
      date_of_birth: null,
      phone_last4: null,
      entity_type: 'inquiry',
      stage_id: stage(1, 'open').id,
      outcome: 'open',
    },
  ],
  next_cursor: null,
};

function setup(over: Record<string, unknown>, tries: Answer[] = [json(ANSWER)], checks?: Answer) {
  const draft = draftApi(draftView({ trigger_event: 'inquiry.created', definition: DEFINITION }));
  const one = recordWrites(byMethod({ GET: json(detail(1, { trigger_event: 'inquiry.created', ...over })) }));
  const attempt = recordWrites(json(ANSWER), tries);
  const search = recordWrites(json(FOUND));
  return {
    draft,
    attempt,
    search,
    mocks: {
      ...automationsApi(),
      '/v1/workflows/:id': one,
      '/v1/workflows/:id/versions': list([]),
      '/v1/workflows/:id/runs': page1([]),
      '/v1/workflows/:id/try': attempt,
      '/v1/search': search,
      ...builderReads(draft, checks),
    },
  };
}

const TRY = { name: 'Try it', exact: true } as const;

/** The panel is closed at first (it would push the Setups down): open it, find the lead and choose it. */
async function pickLead(page: import('@playwright/test').Page) {
  const toggle = page.locator('[data-try-toggle]');
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await page.getByLabel('Find a lead').fill('Zed');
  await page.getByRole('option', { name: new RegExp(NAME) }).click();
  await expect(page.locator('[data-try-chosen]')).toContainText(NAME);
}

test.describe('Try it', () => {
  test('a lead is found, the work on the page is tried, and each Setup and condition says how it went', async ({ page }) => {
    const a = setup({});
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    // closed at first: one line, the Setups stay where they were
    await expect(page.locator('[data-try-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-try-toggle]')).toContainText('Nothing is sent or changed');
    await expect(page.getByRole('button', TRY)).toBeHidden();
    await page.locator('[data-try-toggle]').click();
    await expect(page.locator('[data-try-panel]')).toContainText('Nothing is sent and nothing is changed');
    // no lead chosen yet: the button waits
    await expect(page.getByRole('button', TRY)).toBeDisabled();
    await pickLead(page);
    // the work is unsaved: change a name, then try
    await page.getByLabel('Name of this Setup (optional)').first().fill('Paris and Lyon leads');
    await expect(page.locator('[data-save-bar]')).toContainText('Your changes are not saved');
    await page.getByRole('button', TRY).click();
    await expect(page.locator('[data-try-result]')).toContainText('Result from');
    expect(a.attempt.sent).toHaveLength(1);
    const sent = a.attempt.sent[0];
    expect(sent?.path).toBe(`/v1/workflows/${wid(1)}/try`);
    expect(sent?.headers['idempotency-key']).toBeUndefined();
    const body = sent?.body as { entity_id: string; version: string; definition: { setups: { title: string }[] } };
    expect({ id: body.entity_id, version: body.version }).toEqual({ id: LEAD, version: 'draft' });
    // what was typed and not saved is what was tried; nothing was saved by the try
    expect(body.definition.setups[0]?.title).toBe('Paris and Lyon leads');
    expect(a.draft.sent).toHaveLength(0);
    // at its place: the Setup, and the condition that stopped it
    await expect(page.locator('[data-try-setup="setup_1"]')).toContainText('Does not fit');
    // the condition that stopped it is named, by its row
    await expect(page.locator('[data-try-setup="setup_1"]')).toContainText('is not true for this lead');
    await expect(page.locator('[data-try-setup="setup_1"]')).toContainText('Lyon');
    // spoken, since a line that appears is not always read
    await expect(page.locator('[data-announcer]').first()).toContainText('Tried: 0 of 2 Setups fit Zed Testperson');
    await expect(page.locator('[data-try-setup="setup_2"]')).toContainText('Not shown to you');
    await expect(page.locator('#row-c_b')).toContainText('It stopped this Setup');
    await expect(page.locator('#row-c_a')).toContainText('is true for this lead');
    await page.getByRole('tab', { name: /Other/ }).click();
    await expect(page.locator('#row-c_c')).toContainText('may not see');
    // what a try cannot tell: the four codes, in words
    await expect(page.locator('[data-try-not-checked] li')).toHaveCount(4);
    await expect(page.locator('[data-try-not-checked]')).toContainText('only when the automation really runs');
    // a change after the try makes the result old, and the notes at the rows go
    await page.getByLabel('Name of this Setup (optional)').first().fill('Changed again');
    await expect(page.locator('[data-try-old]')).toBeVisible();
    await expect(page.locator('[data-try-result]')).toHaveCount(0);
    // the lead's name is in the page only
    expect(page.url()).not.toContain('Zed');
    await expect(page).not.toHaveTitle(/Zed/);
    expect(await storageText(page)).not.toContain('Zed');
    expect(JSON.stringify(a.search.sent[0]?.body)).toContain('inquiry');
  });

  test('another start gets a sentence instead of the button', async ({ page }) => {
    const a = setup({ trigger_event: 'booking.created' });
    // the booking start: the draft read says so too
    const draft = draftApi(draftView({ trigger_event: 'booking.created' }));
    await mockApi(page, { ...a.mocks, '/v1/workflows/:id/draft': draft });
    await page.goto(ONE);
    await expect(page.locator('[data-try-unsupported]')).toContainText('Try it works for leads for now');
    await expect(page.getByRole('button', TRY)).toHaveCount(0);
    expect(a.attempt.sent).toHaveLength(0);
  });

  test('a lead that is gone, too many tries, unsaved mistakes and no right each say it in words, and keep the work', async ({ page }) => {
    // the check marks a row, so "fix the marked rows" is true
    const marked = json({
      errors: [{ field: 'setups.0.mode', code: 'invalid' }],
      publish_errors: [],
      warnings: [],
    });
    const a = setup(
      {},
      [
        refuse(404, 'not_found', 'Not found'),
        tooMany,
        fieldProblem(400, [{ field: 'setups.0.mode', code: 'invalid' }]),
        refuse(403, 'forbidden', 'Forbidden'),
      ],
      marked,
    );
    await mockApi(page, a.mocks);
    await page.goto(ONE);
    await pickLead(page);
    const run = page.getByRole('button', TRY);
    await run.click();
    await expect(page.locator('[data-try-problem]')).toContainText('We could not find this lead');
    await shot(page, 'try-not-found');
    // the lead stays chosen: it can be tried again, or another can be chosen
    await expect(page.locator('[data-try-chosen]')).toContainText(NAME);
    await run.click();
    await expect(page.locator('[data-try-problem]')).toContainText('many times in a minute');
    await run.click();
    await expect(page.locator('[data-try-problem]')).toContainText('Fix the marked rows first');
    await run.click();
    await expect(page.locator('[data-try-problem]')).toContainText('not allowed');
    expect(a.attempt.sent).toHaveLength(4);
    expect(a.draft.sent).toHaveLength(0);
    // a lead can be changed
    await page.getByRole('button', { name: 'Choose another' }).click();
    await expect(page.getByLabel('Find a lead')).toBeFocused();
  });

  test('the panel in light, dark and right to left, waiting and answered, and on a phone', async ({ browser }) => {
    // four pages are opened one after the other
    test.setTimeout(60_000);
    for (const [scheme, dir] of [
      ['light', 'ltr'],
      ['dark', 'ltr'],
      ['light', 'rtl'],
    ] as const) {
      const { context, page } = await themedPage(browser, scheme, dir, { width: 1100, height: 1500 });
      const a = setup({}, [slow(900, json(ANSWER))]);
      await mockApi(page, a.mocks);
      await page.goto(ONE);
      if (dir === 'ltr' && scheme === 'light') {
        await page.locator('[data-try-toggle]').click();
        await page.getByLabel('Find a lead').fill('Zed');
        await expect(page.getByRole('option', { name: new RegExp(NAME) })).toBeVisible();
        await shot(page, 'try-search-light');
      }
      await pickLead(page);
      await page.locator('[data-try-run]').click();
      if (dir === 'ltr' && scheme === 'light') {
        await expect(page.getByRole('button', { name: 'Trying…' })).toBeVisible();
        await shot(page, 'try-waiting-light');
      }
      await expect(page.locator('[data-try-result]')).toBeVisible();
      await shot(page, `try-${scheme}-${dir}`);
      if (scheme === 'light' && dir === 'ltr') await expectNoSeriousViolations(page);
      await context.close();
    }
    // a phone, with a result
    {
      const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 844 });
      const a = setup({});
      await mockApi(page, a.mocks);
      await page.goto(ONE);
      await pickLead(page);
      await page.locator('[data-try-run]').click();
      await expect(page.locator('[data-try-result]')).toBeVisible();
      await page.locator('[data-try-result]').scrollIntoViewIfNeeded();
      await shot(page, 'try-phone');
      await context.close();
    }
  });
});
