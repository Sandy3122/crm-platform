// UI0-09: the service worker caches static files only (PADR-070 §7). Runs against the production build
// (vite preview on :4175): it must be controlling the page, must have cached the app's own files (so the test
// is not empty), and after API calls and navigations no /v1 answer may be in any cache.
import { expect, test } from './fixtures';

const PREVIEW = 'http://localhost:4175';

test('API answers are never cached by the service worker', async ({ page, context }) => {
  await context.route('**/v1/locations**', (r) => r.fulfill({ json: { data: [], next_cursor: null } }));
  await page.goto(`${PREVIEW}/today`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // the next load is controlled by the active worker
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  await page.evaluate(async () => {
    await fetch('/v1/auth/session', { credentials: 'same-origin' });
    await fetch('/v1/locations?limit=5', { credentials: 'same-origin' });
  });
  await page.goto(`${PREVIEW}/inbox`);
  await page.goto(`${PREVIEW}/today`);

  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) urls.push(new URL(req.url).pathname);
    }
    return urls;
  });
  expect(cached.some((p) => p.endsWith('/index.html'))).toBe(true);
  expect(cached.some((p) => p.startsWith('/assets/'))).toBe(true);
  expect(cached.filter((p) => p.startsWith('/v1') || p.includes('livez') || p.includes('readyz'))).toEqual([]);
});

test('a navigation to /v1 is never answered from the cache', async ({ page }) => {
  await page.goto(`${PREVIEW}/today`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  let reachedNetwork = false;
  await page.route('**/v1/auth/session', (r) => {
    reachedNetwork = true;
    return r.fulfill({ status: 401, json: {} });
  });
  await page.goto(`${PREVIEW}/v1/auth/session`);
  expect(reachedNetwork).toBe(true);
});
