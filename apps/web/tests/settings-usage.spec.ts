// M11-05: Settings > Workspace > Usage and plan in a real browser against a mocked API. Plan and month, each allowance
// as a meter with its numbers and a state in words, the over-the-limit emphasis and what happens next, a cap that is not
// counted, WhatsApp volume by kind and the actions block; the error with a retry; one accessibility pass.
// Browser specs run at the milestone close, not per task. Synthetic numbers only; nothing here is a person.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { json, mockApi, serverError } from './support/synthetic';

const PAGE = '/settings/workspace/usage';
const KEY = '/v1/usage';

const limit = (over: Record<string, unknown>) => ({ plan_value: 0, override: null, effective: 0, ...over });

/** The grace ends far in the future, so the "over" state is the one running (not the "paused" one). */
const USAGE = {
  plan: 'plan1',
  period: '2030-03-01',
  limits: [
    limit({
      name: 'automation_actions_month',
      kind: 'allowance',
      plan_value: 2000,
      effective: 2000,
      used: 2100,
      period: '2030-03-01',
      warned: 100,
      over_since: '2030-03-10T08:00:00.000Z',
      grace_ends_at: '2099-03-17T08:00:00.000Z',
    }),
    limit({
      name: 'ai_requests_month',
      kind: 'allowance',
      plan_value: 2000,
      effective: 2000,
      used: 1240,
      period: '2030-03-01',
      warned: 0,
      over_since: null,
      grace_ends_at: null,
    }),
    limit({ name: 'locations', kind: 'cap', plan_value: 3, effective: 3, current: 3 }),
    limit({ name: 'staff', kind: 'cap', plan_value: 50, effective: 50, current: 12 }),
    limit({ name: 'webhook_endpoints', kind: 'cap', plan_value: 3, effective: 3, current: null }),
    limit({ name: 'ui_per_minute', kind: 'rate', plan_value: 600, effective: 600 }),
  ],
  whatsapp: { period: '2030-03-01', by_category: { transactional: 412, marketing: 0, service: 37 } },
};

test.describe('usage and plan', () => {
  test('shows the plan, a meter with numbers and a state word for each limit, and says what an over limit means', async ({ page }) => {
    await mockApi(page, { [KEY]: json(USAGE) });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Usage and plan', level: 1 })).toBeVisible();
    await expect(page.locator('[data-plan="plan1"]')).toHaveText('Plan 1');

    const over = page.locator('[data-limit="automation_actions_month"]');
    await expect(over).toHaveAttribute('data-state', 'over');
    await expect(over).toContainText('Over the limit');
    await expect(over).toContainText('2,100 of 2,000');
    await expect(over).toContainText('Messages about a booking still go out');
    await expect(page.locator('[data-over="1"]')).toBeVisible(); // only the allowance: a cap that is exactly full is not over

    const ok = page.locator('[data-limit="ai_requests_month"]');
    await expect(ok).toHaveAttribute('data-state', 'ok');
    await expect(ok.getByRole('meter', { name: 'AI requests' })).toBeVisible();
    await expect(ok).toContainText('1,240 of 2,000');

    await expect(page.locator('[data-limit="locations"]')).toContainText('At the limit');
    await expect(page.locator('[data-limit="locations"]')).toHaveAttribute('data-state', 'at95');
    // a cap the platform does not count has its limit but no meter; a rate is not on this screen at all
    const notCounted = page.locator('[data-limit="webhook_endpoints"]');
    await expect(notCounted).toContainText('Up to 3');
    await expect(notCounted.getByRole('meter')).toHaveCount(0);
    await expect(page.locator('[data-limit="ui_per_minute"]')).toHaveCount(0);

    await expect(page.locator('[data-category="transactional"]')).toContainText('412');
    await expect(page.getByRole('link', { name: 'Open automations' })).toHaveAttribute('href', '/settings/automations/workflows');
  });

  test('a failed read says so and offers a retry that loads the page', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      [KEY]: (route) => {
        calls += 1;
        // the query client retries a 5xx twice, so the first three calls fail before the error shows
        return calls <= 3 ? serverError(route) : json(USAGE)(route);
      },
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('[data-limit="ai_requests_month"]')).toBeVisible();
    expect(calls).toBe(4);
  });

  test('has no serious accessibility violation, light and left-to-right', async ({ page }) => {
    await mockApi(page, { [KEY]: json(USAGE) });
    await page.goto(PAGE);
    await expect(page.locator('[data-limit="locations"]')).toBeVisible();
    await expectNoSeriousViolations(page);
  });
});
