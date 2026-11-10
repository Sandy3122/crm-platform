// M1-18a: the navigation framework in a real browser (05f §7.1 #23, #24; TASKS-UI0.md:164-202).
// One config drives the sidebar, bottom bar, breadcrumbs, record tabs, titles and the command palette; the
// words are the generic defaults; every address holds ids and fixed words only. Synthetic ids only.
import AxeBuilder from '@axe-core/playwright';
import { expect, mockSignedIn, test } from './fixtures';

const ID = '01900000-0000-7000-8000-00000000c001';

test.describe('sidebar', () => {
  test('shows the generic record words and none of the old healthcare ones', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    for (const name of ['Today', 'Inbox', 'Calendar', 'Contacts', 'Companies', 'Leads', 'Deals', 'Activities', 'Reports', 'Settings']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.getByRole('link', { name: /patients|enquiries|roles/i })).toHaveCount(0);
    await expect(nav.getByText(/^\d+$/), 'no made-up unread badge').toHaveCount(0);
  });

  test('marks the open module current, also on a record inside it', async ({ page }) => {
    await page.goto(`/contacts/${ID}/deals`, { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Contacts', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'Deals', exact: true })).not.toHaveAttribute('aria-current', 'page');
  });

  test('a group opens under its module with the open page marked; the module redirects to its first page', async ({ page }) => {
    await page.goto('/settings', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/settings\/workspace\/locations$/);
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByText('Workspace', { exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Locations', exact: true })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('link', { name: 'Team', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/workspace\/team$/);
    await page.goto('/settings/workspace', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/settings\/workspace\/locations$/);
  });

  test('collapses to icons and keeps every link reachable by name', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Leads', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
  });
});

test.describe('record frame: breadcrumbs and tabs', () => {
  test('a record shows breadcrumbs from the config and its tabs as real routes', async ({ page }) => {
    await page.goto(`/contacts/${ID}/deals`, { waitUntil: 'networkidle' });
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByRole('link', { name: 'Contacts' })).toHaveAttribute('href', '/contacts');
    await expect(crumbs.getByRole('link', { name: 'Contact', exact: true })).toHaveAttribute('href', `/contacts/${ID}`);
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Deals');

    const tabs = page.getByRole('navigation', { name: 'Sections of this record' });
    await expect(tabs.getByRole('link')).toHaveText(['Overview', 'Leads', 'Deals', 'Activities', 'Companies']);
    await expect(tabs.getByRole('link', { name: 'Deals' })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: 'Overview' })).not.toHaveAttribute('aria-current', 'page');

    await tabs.getByRole('link', { name: 'Activities' }).click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${ID}/activities$`));
    await expect(tabs.getByRole('link', { name: 'Activities' })).toHaveAttribute('aria-current', 'page');
    await tabs.getByRole('link', { name: 'Overview' }).click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${ID}$`));
    await expect(tabs.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  });

  test('a list page has no tab strip and no breadcrumb row of its own', async ({ page }) => {
    await page.goto('/contacts', { waitUntil: 'networkidle' });
    await expect(page.getByRole('navigation', { name: 'Sections of this record' })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Contacts', level: 1 })).toBeVisible();
  });

  test('a screen that is not built yet says so instead of staying blank', async ({ page }) => {
    await page.goto('/deals', { waitUntil: 'networkidle' });
    await expect(page.getByText('This screen is not built yet.')).toBeVisible();
  });
});

test.describe('unknown addresses', () => {
  test('show a fixed not-found page that never echoes the address', async ({ page }) => {
    await page.goto('/no-such-page-for-zzname', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'This page does not exist' })).toBeVisible();
    await expect(page.getByText(/zzname|no-such-page/i)).toHaveCount(0);
    await expect(page).toHaveTitle('Page not found · Clinic CRM');
    await page.getByRole('link', { name: 'Go to Today' }).click();
    await expect(page).toHaveURL(/\/today$/);
  });
});

test.describe('command palette', () => {
  test('opens a page from the keyboard using the config labels', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Search or go to…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog.getByRole('option', { name: 'Leads' })).toBeVisible();
    await expect(dialog.getByRole('option', { name: /patients|enquiries/i })).toHaveCount(0);
    await dialog.getByRole('option', { name: 'Leads' }).click();
    await expect(page).toHaveURL(/\/leads$/);
    await expect(dialog).toBeHidden();
  });
});

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 800 } });

  test('the bottom bar has a More sheet so no module is out of reach', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const bar = page.getByRole('navigation', { name: 'Main' }).last();
    await expect(bar.getByRole('link', { name: 'Contacts' })).toBeVisible();
    await bar.getByRole('button', { name: 'More' }).click();
    const sheet = page.getByRole('dialog', { name: 'More' });
    for (const name of ['Calendar', 'Companies', 'Deals', 'Activities', 'Reports', 'Settings']) {
      await expect(sheet.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await sheet.getByRole('link', { name: 'Companies', exact: true }).click();
    await expect(page).toHaveURL(/\/companies$/);
    await expect(sheet).toBeHidden();
  });
});

test.describe('privacy', () => {
  test('addresses hold ids and fixed words only, and nothing is kept in browser storage', async ({ page }) => {
    const seen: string[] = [];
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) seen.push(new URL(f.url()).pathname + new URL(f.url()).search);
    });
    await page.goto('/contacts', { waitUntil: 'networkidle' });
    await page.goto(`/contacts/${ID}/companies`, { waitUntil: 'networkidle' });
    await page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link', { name: 'Leads' }).click();
    await page.waitForURL(/\/leads$/);
    for (const url of seen) expect(url, url).toMatch(/^\/[a-z-]+(\/(?:[0-9a-f-]{36}|[a-z-]+))*$/);
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
  });
});

const ROUTES = [
  { path: '/contacts', name: 'contacts list' },
  { path: `/contacts/${ID}/deals`, name: 'contact deals tab' },
  { path: '/settings/workspace/locations', name: 'settings group page' },
  { path: '/no-such-page', name: 'not found' },
];

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    for (const route of ROUTES) {
      test(`a11y ${scheme} ${dir}: ${route.name} has no serious or critical violations`, async ({ browser }) => {
        const context = await browser.newContext({ colorScheme: scheme });
        if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
        await mockSignedIn(context);
        const page = await context.newPage();
        await page.goto(route.path, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
        await context.close();
      });
    }
  }
}
