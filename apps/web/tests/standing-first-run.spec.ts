// M11-16 part B: the standing bar (suspended, maintenance), the session check for a member of a suspended workspace, and
// the first-run checklist with its Location form, in a real browser against a mocked API.
// Browser specs run at the milestone close, not per task. Synthetic values only; nothing here is a person.
import { expect, SESSION, test } from './fixtures';
import { forbidden, json, location, mockApi, page1, refuse } from './support/synthetic';

const SESSION_URL = '**/v1/auth/session';
const MEMBERS = '/v1/members';
const WHATSAPP = '/v1/integrations/whatsapp/connections';

test.describe('workspace standing and first run', () => {
  test('a suspended or paused workspace says so on every page, in words, and a non-admin of a suspended one gets sign-out', async ({
    page,
    context,
  }) => {
    await mockApi(page, { [MEMBERS]: forbidden, [WHATSAPP]: json({ data: [] }) });
    await context.route(SESSION_URL, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ json: { ...SESSION, tenant_state: 'suspended' } })
        : route.fallback(),
    );
    await page.goto('/today');
    const bar = page.getByRole('status').filter({ hasText: 'This workspace is suspended' });
    await expect(bar).toContainText('changes are turned off');
    await expect(bar).toContainText('platform operator');

    await context.route(SESSION_URL, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ json: { ...SESSION, tenant_mode: 'maintenance' } })
        : route.fallback(),
    );
    await page.reload();
    await expect(page.getByRole('status').filter({ hasText: 'Maintenance in progress' })).toContainText(
      'changes are paused',
    );

    // fallback: if the session read itself is refused 403 tenant_suspended, one read, sign-out and no retry loop
    let reads = 0;
    await context.route(SESSION_URL, (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      reads += 1;
      return refuse(403, 'tenant_suspended', 'Suspended')(route);
    });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'This workspace is suspended' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    expect(reads).toBe(1);
  });

  test('the checklist adds a Location with one key, says the plan words at the limit, and is hidden for a non-admin', async ({
    page,
  }) => {
    const posts: { key: string | null; body: unknown }[] = [];
    let refuseNext = true;
    await mockApi(page, {
      [MEMBERS]: json({ data: [{ id: 'm1' }], next_cursor: null }),
      [WHATSAPP]: json({ data: [] }),
      '/v1/locations': (route) => {
        if (route.request().method() !== 'POST') return page1([location()])(route);
        posts.push({ key: route.request().headers()['idempotency-key'] ?? null, body: route.request().postDataJSON() });
        if (refuseNext) {
          refuseNext = false;
          return refuse(403, 'plan_limit_reached', 'Plan limit')(route);
        }
        return route.fulfill({ status: 201, json: { id: '01900000-0000-7000-8000-00000000c001' } });
      },
    });
    await page.goto('/today');
    const card = page.locator('[data-checklist="first-run"]');
    await expect(card).toContainText('0 of 4 done');
    await card.getByRole('button', { name: 'Add a Location' }).click();
    await card.getByRole('textbox', { name: 'Name' }).fill('Test Location 1');
    // no country field: the country is the existing Location's, and the time zone (a list) starts as its too
    await expect(card.getByRole('button', { name: /Time zone/ })).toContainText('Asia/Dubai');
    // Cancel returns focus to the button that opened the form
    await card.getByRole('button', { name: 'Cancel' }).click();
    await expect(card.getByRole('button', { name: 'Add a Location' })).toBeFocused();
    await card.getByRole('button', { name: 'Add a Location' }).click();
    await card.getByRole('textbox', { name: 'Name' }).fill('Test Location 1');
    await card.getByRole('button', { name: 'Add Location' }).click();
    await expect(card.getByRole('alert')).toContainText('Your plan has no room for another Location');
    await card.getByRole('button', { name: 'Add Location' }).click();
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[0]?.body).toMatchObject({
      name: 'Test Location 1',
      time_zone: 'Asia/Dubai',
      country_code: location().country_code,
    });
    expect(posts[0]?.key).toBeTruthy();

    // a member who cannot read the staff list is not an administrator: no card
    await mockApi(page, { [MEMBERS]: forbidden, [WHATSAPP]: json({ data: [] }) });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
    await expect(page.locator('[data-checklist="first-run"]')).toHaveCount(0);
  });

  test('the checklist links to the other steps and goes away when hidden', async ({ page }) => {
    await mockApi(page, {
      [MEMBERS]: json({ data: [{ id: 'm1' }], next_cursor: null }),
      [WHATSAPP]: json({ data: [] }),
    });
    await page.goto('/today');
    const card = page.locator('[data-checklist="first-run"]');
    await expect(card.getByRole('link', { name: 'Open Team' })).toHaveAttribute('href', '/settings/workspace/team');
    await expect(card.getByRole('link', { name: 'Open WhatsApp' })).toHaveAttribute('href', '/integrations/whatsapp');
    await expect(card.getByRole('link', { name: 'Open Inbox' })).toHaveAttribute('href', '/inbox');
    await expect(card.locator('[data-step="location"]')).toContainText('(to do)'); // one Location is where every workspace starts
    await expect(card.locator('[data-step="message"]')).toContainText('counts as done once you open the Inbox');
    await card.getByRole('button', { name: 'Hide' }).click();
    await expect(card).toHaveCount(0);
  });
});
