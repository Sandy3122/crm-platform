// Shared helpers of the form specs (M1-18c1): axe in light, dark and right-to-left, and optional screenshots.
// Synthetic data only. Add exports; do not change existing ones (the other form specs use them).
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, expect, type Page } from '@playwright/test';
import { mockSignedIn } from '../fixtures';

export const SCHEMES = ['light', 'dark'] as const;
export const DIRS = ['ltr', 'rtl'] as const;

/** A fresh browser context in a colour scheme and reading direction (right-to-left is the Arabic catalogue). */
export async function themedPage(
  browser: Browser,
  scheme: (typeof SCHEMES)[number],
  dir: (typeof DIRS)[number],
  viewport?: { width: number; height: number },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ colorScheme: scheme, ...(viewport ? { viewport } : {}) });
  if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  return { context, page };
}

/** No serious or critical WCAG 2.2 AA violation on the page as it is now (a sheet open counts: it is the page). */
export async function expectNoSeriousViolations(page: Page, opts: { exclude?: string[] } = {}): Promise<void> {
  // a sheet that is still sliding or fading in blends its colours with the page behind: wait until it has settled
  await expect(page.locator('[data-entering], [data-exiting]')).toHaveCount(0);
  // (a skeleton pulses for ever: only animations and transitions that have an end are waited for)
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']);
  // react-aria's announcer image: a pending button makes a live region (role="log") holding a role="img" child, which
  // has a name only while that button exists and loses it once the button is gone. It is the library's element, so
  // that one image is left out; the rest of the page, and the live region itself, are still checked.
  for (const selector of ['[role="log"] > [role="img"]', ...(opts.exclude ?? [])]) builder = builder.exclude(selector);
  const results = await builder.analyze();
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
}

/** With SHOTS_DIR set, saves a screenshot there (for looking at; never compared, never committed). */
export async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.SHOTS_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

/** Everything the browser keeps (storage) as one string, to prove a typed value is not in it. */
export async function storageText(page: Page): Promise<string> {
  return page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
}

/** A 400 or 422 problem with field errors (field and code only, as the real API sends them). */
export const fieldProblem =
  (status: number, errors: { field: string; code: string }[], code = status === 400 ? 'bad_request' : 'parameter_out_of_bounds') =>
  (route: import('@playwright/test').Route) =>
    route.fulfill({
      status,
      contentType: 'application/problem+json',
      headers: { 'x-correlation-id': 'corr-0001' },
      body: JSON.stringify({ type: 'about:blank', title: 'x', status, code, errors }),
    });

/** 429 with Retry-After: 1, the way the real API refuses. */
export const tooMany = (route: import('@playwright/test').Route) =>
  route.fulfill({
    status: 429,
    contentType: 'application/problem+json',
    headers: { 'retry-after': '1' },
    body: JSON.stringify({ title: 'Too many requests', status: 429, code: 'rate_limited' }),
  });

/** A radio or a select option is chosen by pressing its label (the input itself is visually hidden). */
export const pickRadio = (scope: import('@playwright/test').Locator, name: string) =>
  scope.locator('label').filter({ hasText: name }).first().click();

/** Chooses an option of a react-aria select by its visible label. */
export async function chooseOption(
  page: import('@playwright/test').Page,
  scope: import('@playwright/test').Locator,
  label: string,
  option: string,
) {
  await scope.getByRole('button', { name: new RegExp(`${label}$`) }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

/** 409 record_merged with the survivor's id, the way the real API names where a Contact went. */
export const mergedRefusal = (survivorId: string) => (route: import('@playwright/test').Route) =>
  route.fulfill({
    status: 409,
    contentType: 'application/problem+json',
    headers: { 'x-correlation-id': 'corr-0001' },
    body: JSON.stringify({ title: 'Merged', status: 409, code: 'record_merged', merged_into: survivorId }),
  });
