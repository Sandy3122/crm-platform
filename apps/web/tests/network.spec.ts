import { test, expect } from '@playwright/test';

const ROUTES = [
  { path: '/', name: 'home (today)' },
  { path: '/_mock/today', name: 'mock today' },
  { path: '/_mock/inbox', name: 'mock inbox' },
  { path: '/_mock/patient', name: 'mock patient' },
];

for (const route of ROUTES) {
  test(`network: ${route.name} makes no third-party requests`, async ({ page }) => {
    const thirdParty: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        thirdParty.push(req.url());
      }
    });
    await page.goto(route.path, { waitUntil: 'networkidle' });
    expect(thirdParty, `Third-party requests: ${thirdParty.join(', ')}`).toHaveLength(0);
  });
}
