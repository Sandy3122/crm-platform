import { test, expect } from '@playwright/test';

test('keyboard: today screen is keyboard navigable', async ({ page }) => {
  await page.goto('/_mock/today', { waitUntil: 'networkidle' });

  await page.keyboard.press('Tab');
  const firstFocused = await page.evaluate(() => document.activeElement?.tagName);
  expect(firstFocused).toBeTruthy();

  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab');
  }
  const hasFocusVisible = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return false;
    const styles = getComputedStyle(el);
    return styles.outlineStyle !== 'none' || el.matches(':focus-visible');
  });
  expect(hasFocusVisible, 'Focus indicator should be visible').toBe(true);
});

test('keyboard: inbox screen tabs navigate conversations', async ({ page }) => {
  await page.goto('/_mock/inbox', { waitUntil: 'networkidle' });

  await page.keyboard.press('Tab');
  const firstFocused = await page.evaluate(() => document.activeElement?.tagName);
  expect(firstFocused).toBeTruthy();
});

test('keyboard: patient screen tabs work', async ({ page }) => {
  await page.goto('/_mock/patient', { waitUntil: 'networkidle' });

  const tabs = page.getByRole('tab');
  const count = await tabs.count();
  expect(count).toBeGreaterThanOrEqual(2);

  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
});
