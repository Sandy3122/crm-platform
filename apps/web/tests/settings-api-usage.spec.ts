// M12-15: Settings > Developers > API usage. The service clients, and one client's usage with the deprecation notice.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { refuse } from './support/synthetic';
import { clientId, USAGE_PAGE, usageDay, visit, world } from './support/webhooks';

test('lists the service clients, and a client with retiring calls shows the notice and its headers', async ({ browser }) => {
  const w = world();
  w.usage[clientId(1)] = [
    usageDay('2030-03-11', 320, { deprecated_calls: 12, errors: [{ code: 'rate_limited', count: 4 }] }),
    usageDay('2030-03-10', 280),
  ];
  const page = await visit(browser, w, { path: USAGE_PAGE });
  await page.getByRole('link', { name: 'Partner booking app' }).click();
  await expect(page.locator('[data-state="deprecated"]')).toContainText('12 calls on 1 day');
  await expect(page.getByText('Deprecation, Sunset and Link headers')).toBeVisible();
  await expect(page.getByText('Too many requests in a short time')).toBeVisible();
  expect(page.url()).toContain(`client=${clientId(1)}`);
  expect(await page.title()).not.toMatch(/Partner/);
  await expectNoSeriousViolations(page);
});

test('a client with no retiring calls says so, and a refused list says the person may not see it', async ({ browser }) => {
  const w = world();
  w.usage[clientId(1)] = [usageDay('2030-03-11', 5)];
  const page = await visit(browser, w, { path: `${USAGE_PAGE}?client=${clientId(1)}` });
  await expect(page.locator('[data-deprecation="none"]')).toBeVisible();
  const refused = await visit(browser, world({ readRefuse: { clients: refuse(403, 'forbidden', 'x') } }), { path: USAGE_PAGE });
  await expect(refused.locator('[data-state="not-permitted"]')).toBeVisible();
});
