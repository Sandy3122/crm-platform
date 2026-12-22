// The sign-in and signup pages say a refused or incomplete code through one polite live region (`[data-announcer]`).
// A screen reader cannot be driven here, so these helpers record what the region is given: the texts, in order. The
// region is emptied before each message, so the same message twice shows as two entries.
import type { Locator, Page } from '@playwright/test';

export const announcer = (page: Page): Locator => page.locator('[data-announcer]');

/** Start recording every non-empty text the live region receives. */
export async function recordAnnouncements(page: Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.querySelector('[data-announcer]');
    if (!el) throw new Error('no live region on the page');
    const heard: string[] = [];
    (window as unknown as { __heard: string[] }).__heard = heard;
    new MutationObserver(() => {
      if (el.textContent) heard.push(el.textContent);
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });
}

export const heard = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
