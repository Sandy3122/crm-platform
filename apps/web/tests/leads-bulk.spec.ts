// UI1-10: change the stage of the Leads selected in the list, in a real browser against a mocked API. Row checkboxes and the
// "N selected" bar, the two steps (Preview, then Apply), the exact requests (ids, stage, lost reason, Idempotency-Key, CSRF),
// the background job followed to its end with the Leads that were left as they were, the 200 limit, refusals in words and
// axe in light, dark and right-to-left. Synthetic data only.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { chooseOption, DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, inquiry, json, list, mockApi, page1, stage } from './support/synthetic';

const ONE = inquiry(1);
const TWO = inquiry(2);
const THREE = inquiry(3);
const JOB = id('stage', 90);
const STAGES = [stage(1, 'open', 'Test new'), stage(2, 'won', 'Test booked'), stage(3, 'lost', 'Test lost')];
const REASON = id('stage', 91);
const REASONS = list([{ id: REASON, key: 'price', label: 'Test price', retired_at: null, version: 1 }]);

const previewBody = { would_change: 2, would_skip: 1, reasons: { skipped_already: 1, not_found: 0, not_permitted: 0, invalid: 0 } };

const bulkApi = (reply = json({ id: JOB }, 202)) => recordWrites(byMethod({ POST: reply }));
const previewApi = (reply = json(previewBody, 201)) => recordWrites(byMethod({ POST: reply }));

async function selectRows(page: import('@playwright/test').Page, n: number) {
  const boxes = page.getByRole('checkbox', { name: 'Select row' });
  for (let i = 0; i < n; i += 1) await boxes.nth(i).check({ force: true });
}

async function openSheet(page: import('@playwright/test').Page, n = 3) {
  await page.goto('/leads');
  await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
  await selectRows(page, n);
  await page.getByRole('button', { name: 'Change stage' }).click();
}

const base = (over: Record<string, unknown> = {}) => ({
  '/v1/inquiries': page1([ONE, TWO, THREE]),
  '/v1/inquiry-stages': list(STAGES),
  '/v1/inquiry-lost-reasons': REASONS,
  ...over,
});

test.describe('bulk change of stage', () => {
  test('selecting rows shows "N selected" and a Change stage button; opening a row is unchanged', async ({ page }) => {
    await mockApi(page, base());
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Change stage' })).toHaveCount(0);
    await selectRows(page, 2);
    await expect(page.getByText('2 selected')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Change stage' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.getByText('2 selected')).toHaveCount(0);
  });

  test('Preview sends the ids and the stage, shows the counts and the reasons; Apply sends the same with an Idempotency-Key', async ({ page }) => {
    const preview = previewApi();
    const apply = bulkApi();
    await mockApi(page, base({ '/v1/inquiries/bulk/preview': preview, '/v1/inquiries/bulk': apply }));
    await openSheet(page, 3);
    const sheet = page.getByRole('dialog', { name: /Change stage of 3 leads/ });
    await expect(sheet.getByRole('button', { name: /^Change \d/ })).toBeDisabled(); // nothing to apply before a preview
    await chooseOption(page, sheet, 'New stage', 'Test booked');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    await expect(sheet.getByText('2 would change.')).toBeVisible();
    await expect(sheet.getByText('1 would be left as they are:')).toBeVisible();
    await expect(sheet.getByText(/1 · Already in this stage/)).toBeVisible();
    const sent = preview.sent[0]?.body as { action: string; ids: string[]; stage_id: string };
    expect(sent).toEqual({ action: 'change_stage', ids: [ONE.id, TWO.id, THREE.id], stage_id: id('stage', 2) });
    expect(apply.sent).toHaveLength(0); // a preview applies nothing
    await sheet.getByRole('button', { name: 'Change 2' }).click();
    await expect.poll(() => apply.sent.length).toBe(1);
    expectWrite(apply.sent[0], {
      method: 'POST',
      path: '/v1/inquiries/bulk',
      body: { action: 'change_stage', ids: [ONE.id, TWO.id, THREE.id], stage_id: id('stage', 2) },
    });
  });

  test('a changed stage hides the old preview, so a count is never applied to another stage', async ({ page }) => {
    await mockApi(page, base({ '/v1/inquiries/bulk/preview': previewApi(), '/v1/inquiries/bulk': bulkApi() }));
    await openSheet(page, 3);
    const sheet = page.getByRole('dialog', { name: /Change stage of 3 leads/ });
    await chooseOption(page, sheet, 'New stage', 'Test booked');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    await expect(sheet.getByText('2 would change.')).toBeVisible();
    await chooseOption(page, sheet, 'New stage', 'Test new');
    await expect(sheet.getByText('2 would change.')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: /^Change \d/ })).toBeDisabled();
  });

  test('a lost stage asks for one reason and sends it', async ({ page }) => {
    const preview = previewApi();
    await mockApi(page, base({ '/v1/inquiries/bulk/preview': preview, '/v1/inquiries/bulk': bulkApi() }));
    await openSheet(page, 2);
    const sheet = page.getByRole('dialog', { name: /Change stage of 2 leads/ });
    await chooseOption(page, sheet, 'New stage', 'Test lost');
    await expect(sheet.getByRole('button', { name: 'Preview' })).toBeDisabled(); // the reason is missing
    await chooseOption(page, sheet, 'Reason it was lost', 'Test price');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    await expect.poll(() => preview.sent.length).toBe(1);
    expect((preview.sent[0]?.body as { lost_reason_id: string }).lost_reason_id).toBe(REASON);
  });

  test('the job is followed to its end; the Leads left as they were are listed with their reason and a link; Close clears the selection', async ({ page }) => {
    let reads = 0;
    await mockApi(
      page,
      base({
        '/v1/inquiries/bulk/preview': previewApi(),
        '/v1/inquiries/bulk': bulkApi(),
        '/v1/inquiries/bulk-jobs/:id': (route) => {
          reads += 1;
          return json(
            reads === 1
              ? { id: JOB, state: 'running', planned: 3, changed: 1, skipped: 0, failed: 0, started_at: '2030-01-01T00:00:00.000Z', finished_at: null }
              : { id: JOB, state: 'done', planned: 3, changed: 2, skipped: 1, failed: 0, started_at: '2030-01-01T00:00:00.000Z', finished_at: '2030-01-01T00:00:05.000Z' },
          )(route);
        },
        '/v1/inquiries/bulk-jobs/:id/items': page1([
          { inquiry_id: ONE.id, outcome: 'changed', code: null },
          { inquiry_id: TWO.id, outcome: 'changed', code: null },
          { inquiry_id: THREE.id, outcome: 'skipped_already', code: null },
        ]),
      }),
    );
    await openSheet(page, 3);
    const sheet = page.getByRole('dialog', { name: /Change stage of 3 leads/ });
    await chooseOption(page, sheet, 'New stage', 'Test booked');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    await sheet.getByRole('button', { name: 'Change 2' }).click();
    await expect(sheet.getByText('Working: 1 of 3 done.')).toBeVisible();
    await expect(sheet.getByText('Done: 2 changed, 1 left as they were, 0 failed.')).toBeVisible({ timeout: 10_000 });
    const notChanged = sheet.getByRole('region', { name: 'Not changed' });
    await expect(notChanged).toContainText('Already in this stage');
    await expect(notChanged.getByRole('link', { name: 'Open lead' })).toHaveAttribute('href', `/leads/${THREE.id}`);
    await expect(notChanged).not.toContainText('Changed'); // only what was not changed
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('3 selected')).toHaveCount(0); // the selection is cleared once the sheet is closed
  });

  test('more than 200 selected: the button is disabled and says why; nothing is sent', async ({ page }) => {
    const many = Array.from({ length: 201 }, (_, n) => inquiry(n + 1));
    const preview = previewApi();
    await mockApi(page, { ...base({ '/v1/inquiries/bulk/preview': preview }), '/v1/inquiries': page1(many) });
    await page.goto('/leads');
    await expect(page.getByRole('checkbox', { name: 'Select all rows on this page' })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select all rows on this page' }).check({ force: true });
    await expect(page.getByText('201 selected')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Change stage' })).toBeDisabled();
    await expect(page.getByText('Select at most 200 leads at a time.')).toBeVisible();
    expect(preview.sent).toHaveLength(0);
  });

  test('a refusal is said in words under the button and nothing starts', async ({ page }) => {
    const apply = bulkApi();
    await mockApi(page, base({ '/v1/inquiries/bulk/preview': previewApi(forbidden), '/v1/inquiries/bulk': apply }));
    await openSheet(page, 2);
    const sheet = page.getByRole('dialog', { name: /Change stage of 2 leads/ });
    await chooseOption(page, sheet, 'New stage', 'Test booked');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    await expect(sheet.getByRole('alert')).toBeVisible();
    expect(apply.sent).toHaveLength(0);
  });

  test('keeps nothing in browser storage or the address', async ({ page }) => {
    await mockApi(page, base({ '/v1/inquiries/bulk/preview': previewApi() }));
    await openSheet(page, 2);
    const sheet = page.getByRole('dialog', { name: /Change stage of 2 leads/ });
    await chooseOption(page, sheet, 'New stage', 'Test booked');
    await sheet.getByRole('button', { name: 'Preview' }).click();
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`leads with rows selected and the bulk sheet open: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, base({ '/v1/inquiries/bulk/preview': previewApi() }));
      await page.goto('/leads');
      await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
      await selectRows(page, 2);
      await expectNoSeriousViolations(page);
      await page.getByRole('button', { name: 'Change stage' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
