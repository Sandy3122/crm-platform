// M6-16 and M6-17: Settings > Automations in a real browser against a mocked API. The list (what starts each
// automation, its state in words, the version, the safety-limit banner), one automation (facts, the steps in plain
// words, the published versions, the run history with its step outcomes), pause and archive, the step editor (add,
// reorder with the keyboard, remove) and the publish dialog with the permissions, the checks and the real limits.
// Synthetic data only; no patient name, number or message text anywhere, and the specs assert that too.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import {
  automationsApi,
  CATALOGUE,
  detail,
  run,
  VERSIONS,
  whatsappReads,
  wid,
  workflow,
} from './support/automations';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, themedPage } from './support/forms';
import { type Answer, forbidden, json, list, mockApi, page1, refuse } from './support/synthetic';

const LIST = '/settings/automations/workflows';
const ONE = `${LIST}?workflow=${wid(1)}`;

const OK: Answer = json({ version: 3, cancelled_runs: 0 });

/** The automation's own path: GET answers the detail, every write answers `writes`, and all of them are recorded. */
const oneApi = (over: Record<string, unknown> = {}, writes: Answer = OK) =>
  recordWrites(byMethod({ GET: json(detail(1, over)), POST: writes, PUT: writes }));

/** Every read and write path of the detail view, all of them sharing one recorder. */
const detailMocks = (api: ReturnType<typeof oneApi>) => ({
  ...automationsApi(),
  '/v1/workflows/:id': api,
  '/v1/workflows/:id/versions': list(VERSIONS),
  '/v1/workflows/:id/runs': page1([
    run(1),
    run(2, { state: 'exited', reason: 'condition_false' }),
    run(3, { state: 'blocked', reason: 'blocked_no_contact' }),
  ]),
  '/v1/workflows/:id/runs/:id': json({
    ...run(1),
    steps: [
      { step_id: 'wait', outcome_code: 'wait_over', created_at: '2026-12-01T09:01:00.000Z' },
      { step_id: 'tell', outcome_code: 'done', created_at: '2026-12-01T09:02:00.000Z' },
    ],
  }),
  '/v1/workflows/:id/pause': api,
  '/v1/workflows/:id/resume': api,
  '/v1/workflows/:id/archive': api,
  '/v1/workflows/:id/draft': api,
  '/v1/workflows/:id/publish': api,
});

/** The one line the editor says out loud after a reorder or a removal. */
// (the search box in the top bar has a status line of its own, which appears when it has loaded: only the editor's is meant)
const said = (page: import('@playwright/test').Page) => page.locator('p[role="status"][aria-live="polite"]');

test.describe('the list', () => {
  test('says what starts each automation, its state and its version', async ({ page }) => {
    await mockApi(page, automationsApi());
    await page.goto(LIST);
    await expect(page.getByRole('heading', { name: 'Automations', level: 1 })).toBeVisible();
    const items = page.getByRole('list', { name: 'Automations' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText('When a booking is made');
    await expect(items.nth(0)).toContainText('Running on version 2');
    await expect(items.nth(1)).toContainText('Never published, so it cannot run yet');
    // a draft that was never published has no version and no "waiting" line: the line above already says it
    await expect(items.nth(1)).not.toContainText('Unpublished changes are waiting');
    await expect(items.nth(1)).not.toContainText('Version');
  });

  test('the safety limit that paused an automation is said at the top', async ({ page }) => {
    await mockApi(page, {
      ...automationsApi(),
      '/v1/workflows': page1([workflow(1, { status: 'paused', pause_reason: 'circuit_breaker' })]),
    });
    await page.goto(LIST);
    await expect(page.getByText('The safety limit paused')).toBeVisible();
  });

  test('empty has its designed state', async ({ page }) => {
    await mockApi(page, { ...automationsApi(), '/v1/workflows': page1([]) });
    await page.goto(LIST);
    await expect(page.locator('[data-state="empty"]')).toContainText('No automations yet');
  });

  test('not permitted has its designed state', async ({ page }) => {
    await mockApi(page, { ...automationsApi(), '/v1/workflows': forbidden });
    await page.goto(LIST);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });

  test('Manage opens the automation in the same page, with an id only in the address', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(LIST);
    await page.getByRole('link', { name: 'Manage Test automation 1' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?workflow=${wid(1)}$`));
    await expect(page.getByRole('heading', { name: 'Test automation 1', level: 1 })).toBeVisible();
    expect(await page.title()).not.toContain('Test automation 1');
  });
});

test.describe('one automation', () => {
  test('shows the steps in plain words, the versions and the run history', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await expect(page.getByText('Wait until 1 day before the booking starts')).toBeVisible();
    await expect(page.getByText('Open a "Follow up" activity, due in 24 hours')).toBeVisible();
    await expect(page.getByText('Stopped early: a condition was not true')).toBeVisible();
    await expect(
      page.getByText('Stuck: the person this is about could not be worked out'),
    ).toBeVisible();
    // a run is about a booking: it says so in the catalogue's word and offers the way in, not an id
    await expect(page.getByText('About one booking').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Open in calendar/ }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Show versions' }).click();
    await expect(page.getByText('Version 1')).toBeVisible();
    // every version has the trigger the automation has now: it is said once, in the facts, not on every row
    await expect(page.getByText('When a booking is made')).toHaveCount(1);
    await page.getByRole('button', { name: 'Show what happened in this run' }).first().click();
    await expect(page.getByText('The wait ended')).toBeVisible();
  });

  test('pause sends one POST with an Idempotency-Key and no body', async ({ page }) => {
    const api = oneApi();
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    expectWrite(api.sent[0], { method: 'POST', path: `/v1/workflows/${wid(1)}/pause` });
  });

  test('archive asks first and says there is no way back', async ({ page }) => {
    const api = oneApi();
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Archive', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('there is no way back');
    await dialog.getByRole('button', { name: 'Archive automation' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    expectWrite(api.sent[0], { method: 'POST', path: `/v1/workflows/${wid(1)}/archive` });
  });

  test('a refusal is said in words and nothing is lost', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi({}, refuse(403, 'forbidden', 'Forbidden'))));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect(page.getByRole('alert')).toContainText('do not have permission');
    await expect(page.getByRole('heading', { name: 'Test automation 1', level: 1 })).toBeVisible();
  });

  test('a standard message is read-only here and says where to change it', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi({ system_type: 'reminder' })));
    await page.goto(ONE);
    await expect(page.getByText('Standard messages page').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Change what it does' })).toHaveCount(0);
  });
});

test.describe('the step editor', () => {
  test('a step is added and saved as a draft of codes only', async ({ page }) => {
    const api = oneApi();
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page.getByRole('button', { name: 'Add step' }).click();
    await expect(page.getByText('Step 3 of 3')).toBeVisible();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    const sent = api.sent[0];
    expect(`${sent?.method} ${sent?.path}`).toBe(`PUT /v1/workflows/${wid(1)}/draft`);
    const body = sent?.body as { definition: { steps: { type: string }[] } };
    expect(body.definition.steps).toHaveLength(3);
    expect(body.definition.steps[2]?.type).toBe('action');
    expect(JSON.stringify(body)).not.toMatch(/Test automation/);
  });

  test('the order is changed from the keyboard, announced, and focus stays on the step', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page.getByRole('button', { name: 'Move step 1 down' }).focus();
    await page.keyboard.press('Enter');
    await expect(said(page)).toContainText('Step moved to 2 of 2');
    // the task step is now first, and focus is still on a button of the step that moved
    await expect(page.locator('[data-step]').first()).toContainText('Open a "Follow up" activity');
    await expect(page.getByRole('button', { name: 'Move step 2 up' })).toBeFocused();
  });

  test('a step is removed and a refused draft is said in words', async ({ page }) => {
    const refusal: Answer = (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          status: 400,
          code: 'bad_request',
          title: 'Invalid definition',
          errors: [{ field: 'steps.params', code: 'template_required' }],
        }),
      });
    await mockApi(page, detailMocks(oneApi({}, refusal)));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page.getByRole('button', { name: 'Remove step 2' }).click();
    await expect(said(page)).toContainText('Step removed');
    // the last step is gone: focus goes to the remove button of the one before it, never to the page
    await expect(page.getByRole('button', { name: 'Remove step 1' })).toBeFocused();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByRole('alert')).toContainText('A message step needs a template');
    // the draft is still in the editor: nothing was thrown away by the refusal
    await expect(page.getByRole('button', { name: 'Save draft' })).toBeVisible();
  });
});

test.describe('what the editor shows people', () => {
  test('a new activity step says the kind is not chosen, and the kind is picked from words', async ({
    page,
  }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page.getByRole('button', { name: 'Add step' }).click();
    await expect(page.locator('[data-step]').last()).toContainText(
      'Open a staff activity (kind not chosen yet)',
    );
    await expect(page.getByText('Activity type code')).toHaveCount(0);
    await page
      .locator('[data-step]')
      .last()
      .getByRole('button', { name: /Kind of activity/ })
      .click();
    await page.getByRole('option', { name: 'Call to rebook' }).click();
    await expect(page.locator('[data-step]').last()).toContainText('Open a "Call to rebook" activity');
  });

  test('removing a middle step moves focus to the next step, and the last one to Add step', async ({
    page,
  }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page.getByRole('button', { name: 'Remove step 1' }).focus();
    await page.keyboard.press('Enter');
    // the task step is first now and holds the focus
    await expect(page.getByRole('button', { name: 'Remove step 1' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Add step' })).toBeFocused();
  });

  test('stopping with unsaved changes says the changes are discarded', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await expect(page.getByRole('button', { name: 'Stop editing' })).toBeVisible();
    await page.getByRole('button', { name: 'Add step' }).click();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByText('Changes discarded')).toBeVisible();
  });

  test('a message step picks its template from the approved ones', async ({ page }) => {
    const api = oneApi({
      definition: {
        steps: [
          {
            id: 'send',
            type: 'action',
            action: 'send_message',
            params: { template: 'test_visit_reminder', language: 'en', category: 'transactional' },
          },
        ],
      },
    });
    await mockApi(page, { ...detailMocks(api), ...whatsappReads() });
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Change what it does' }).click();
    await page
      .locator('[data-step]')
      .first()
      .getByRole('button', { name: /Template/ })
      .click();
    await expect(page.getByRole('option', { name: 'test_visit_reminder (Arabic)' })).toBeVisible();
    await expect(page.getByRole('option', { name: /test_offer_news/ })).toHaveCount(0);
  });
});

test.describe('publishing', () => {
  test('the dialog names the permissions, the checks and the real limits', async ({ page }) => {
    const api = oneApi({ status: 'draft', version: 0, has_draft: true });
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Publishing needs permission to manage activities.');
    await expect(dialog).not.toContainText('tasks.manage');
    await expect(dialog).toContainText('No condition reads a field of a record');
    await expect(dialog).toContainText('Every tag a step names must still be in your list');
    await expect(dialog).toContainText(
      `For its first ${CATALOGUE.caps.new_workflow_days} days it may act at most ${CATALOGUE.caps.breaker_fixed_cap_per_hour} times an hour`,
    );
    await expect(dialog).toContainText(
      `at most ${CATALOGUE.caps.per_conversation_per_day} automated messages a day`,
    );
    await dialog.getByRole('button', { name: 'Publish and turn on' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    expectWrite(api.sent[0], {
      method: 'POST',
      path: `/v1/workflows/${wid(1)}/publish`,
      body: { cancel_in_flight: false },
    });
  });

  test('a refused publish keeps the draft and says why', async ({ page }) => {
    await mockApi(
      page,
      detailMocks(
        oneApi({ status: 'draft', version: 0, has_draft: true }, refuse(403, 'forbidden', 'Forbidden')),
      ),
    );
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Publish and turn on' }).click();
    await expect(dialog).toContainText('do not have permission');
    await expect(page.getByRole('heading', { name: 'Test automation 1', level: 1 })).toBeVisible();
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`automations: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, detailMocks(oneApi()));
      await page.goto(LIST);
      await expect(page.getByRole('list', { name: 'Automations' })).toBeVisible();
      await shot(page, `automations-list-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await page.goto(ONE);
      await expect(page.getByRole('heading', { name: 'Test automation 1', level: 1 })).toBeVisible();
      await shot(page, `automations-detail-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await page.getByRole('button', { name: 'Change what it does' }).click();
      await expect(page.locator('[data-step]').first()).toBeVisible();
      await shot(page, `automations-editor-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
