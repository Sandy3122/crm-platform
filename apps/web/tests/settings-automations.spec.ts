// M6-16 and M6-17: Settings > Automations in a real browser against a mocked API. The list (what starts each
// automation, its state in words, the version, the safety-limit banner), one automation (facts, the steps in plain
// words, the published versions, the run history with its step outcomes), pause and archive and the publish dialog with
// the permissions, the checks and the real limits. The builder (Setups, conditions, steps, paths) has its own spec:
// settings-automation-builder.spec.ts.
// Synthetic data only; no patient name, number or message text anywhere, and the specs assert that too.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import {
  automationsApi,
  builderReads,
  CATALOGUE,
  detail,
  draftApi,
  draftView,
  run,
  VERSIONS,
  wid,
  workflow,
} from './support/automations';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, themedPage } from './support/forms';
import { type Answer, forbidden, json, list, mockApi, page1, refuse } from './support/synthetic';

const LIST = '/automations/workflows';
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
  '/v1/workflows/:id/publish': api,
  ...builderReads(draftApi(draftView())),
});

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
  test('shows the builder, the versions and the run history', async ({ page }) => {
    await mockApi(page, detailMocks(oneApi()));
    await page.goto(ONE);
    await expect(page.getByRole('tab', { name: /Setup 1/ })).toBeVisible();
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

  test('turning back on names the version that will run, read fresh, and sends one POST', async ({ page }) => {
    const api = oneApi({ status: 'paused', pause_reason: 'manual', version: 4 });
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Turn back on' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Version 4 runs again.');
    await dialog.getByRole('button', { name: 'Turn back on' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    expectWrite(api.sent[0], { method: 'POST', path: `/v1/workflows/${wid(1)}/resume` });
  });

  test('archive asks first and says there is no way back', async ({ page }) => {
    const api = oneApi();
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    // Archive is not a button of its own: it stands in the menu of more actions
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Archive' }).click();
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
    await expect(page.getByRole('tab')).toHaveCount(0);
  });
});

test.describe('publishing', () => {
  test('the dialog names the permissions, the checks and the real limits', async ({ page }) => {
    const api = oneApi({ status: 'draft', version: 0, has_draft: true });
    await mockApi(page, detailMocks(api));
    await page.goto(ONE);
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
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
      // the version of the draft on the screen goes with the publish: somebody saving in between makes it a 412
      ifMatch: '"3"',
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
    await page.getByRole('button', { name: 'Publish and turn on' }).click();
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
      await expect(page.getByRole('tab', { name: /Setup 1/ })).toBeVisible();
      await shot(page, `automations-builder-${scheme}-${dir}`);
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
