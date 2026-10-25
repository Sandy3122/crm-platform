import { test, expect } from '@playwright/test';

test('keyboard: today screen is keyboard navigable', async ({ page }) => {
  await page.goto('/_mock/today', { waitUntil: 'networkidle' });

  await page.keyboard.press('Tab');
  const firstTag = await page.evaluate(() => document.activeElement?.tagName);
  expect(firstTag).not.toBe('BODY');

  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab');
  }
  const hasFocusRing = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return false;
    const styles = getComputedStyle(el);
    const hasOutline = styles.outlineStyle !== 'none' && styles.outlineWidth !== '0px';
    const hasBoxShadow = styles.boxShadow !== 'none' && styles.boxShadow !== '';
    return hasOutline || hasBoxShadow;
  });
  expect(hasFocusRing, 'Focused element should have a visible focus indicator (outline or box-shadow)').toBe(true);
});

test('keyboard: inbox screen conversation list is navigable', async ({ page }) => {
  await page.goto('/_mock/inbox', { waitUntil: 'networkidle' });

  await page.keyboard.press('Tab');
  const firstTag = await page.evaluate(() => document.activeElement?.tagName);
  expect(firstTag).not.toBe('BODY');

  const focusableCount = await page.evaluate(() => {
    const focusable = document.querySelectorAll('a, button, [tabindex="0"], input, select, textarea');
    return focusable.length;
  });
  expect(focusableCount, 'Page should have focusable interactive elements').toBeGreaterThan(0);
});

test('keyboard: patient screen tabs work', async ({ page }) => {
  await page.goto('/_mock/patient', { waitUntil: 'networkidle' });

  const tabs = page.getByRole('tab');
  const count = await tabs.count();
  expect(count).toBeGreaterThanOrEqual(2);

  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
});
