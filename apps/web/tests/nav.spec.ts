// M1-18a: the navigation framework in a real browser (05f §7.1 #23, #24; TASKS-UI0.md:164-202).
// One config drives the sidebar, bottom bar, breadcrumbs, record tabs, titles and the command palette; the
// words are the generic defaults; every address holds ids and fixed words only. Synthetic ids only.
import AxeBuilder from '@axe-core/playwright';
import { expect, mockSignedIn, test } from './fixtures';
import { type Page } from '@playwright/test';
import { mockApi, notFound, page1 } from './support/synthetic';

const ID = '01900000-0000-7000-8000-00000000c001';

// The record screens now read the API. These tests only look at the frame around a screen (sidebar, breadcrumbs,
// tabs), so the API answers with fixed synthetic replies. Without this, a record route would call the dev proxy
// (port 3000) and the result would depend on whatever answers there.
const answerRecords = (page: Page) => mockApi(page, { '/v1/contacts': page1([]), '/v1/contacts/:id': notFound });
test.beforeEach(({ page }) => answerRecords(page));

test.describe('sidebar', () => {
  test('shows the generic record words and none of the old healthcare ones', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    for (const name of ['Today', 'Inbox', 'Calendar', 'Contacts', 'Companies', 'Leads', 'Deals', 'Activities', 'Reports', 'Automations', 'Ads', 'Products', 'Team', 'Integrations', 'Developers', 'Settings']) {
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
    // Settings is a module with `subNav: 'sidebar'`: its groups and pages are the secondary panel beside the screen
    const nav = page.getByRole('navigation', { name: 'Settings', exact: true });
    await expect(nav.getByText('Workspace', { exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Locations', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Locations', exact: true })).toHaveCount(0);
    await nav.getByRole('link', { name: 'Operator access', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/workspace\/operator-access$/);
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

test.describe('work areas outside Settings (M16-07a)', () => {
  test('the new entries open and show their pages; the collapsed menu names each one on focus', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await nav.getByRole('link', { name: 'Automations', exact: true }).click();
    await expect(page).toHaveURL(/\/automations\/workflows$/);
    await expect(nav.getByRole('link', { name: 'Standard messages', exact: true })).toBeVisible();
    await nav.getByRole('link', { name: 'Team', exact: true }).click();
    await expect(page).toHaveURL(/\/team\/people$/);
    await expect(nav.getByRole('link', { name: 'Roles', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    // a plain entry is a link, an entry with pages is a button that opens its menu; each shows its name on keyboard focus
    for (const [role, name] of [['link', 'Products'], ['button', 'Automations'], ['button', 'Team'], ['button', 'Developers']] as const) {
      const entry = nav.getByRole(role, { name, exact: true });
      await entry.focus();
      await page.keyboard.press('Shift+Tab'); // a key press, so the focus counts as keyboard focus and shows the name
      await page.keyboard.press('Tab');
      await expect(entry).toBeFocused();
      await expect(page.getByRole('tooltip').filter({ hasText: name }), name).toBeVisible();
      await expect(entry, `${name}: the name is not also its description`).not.toHaveAttribute('aria-describedby', /.+/);
    }
  });

  test('the collapsed menu reaches a page by keyboard, marks the open one, and Escape returns focus to the icon', async ({ page }) => {
    await page.goto('/team/roles', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    const team = nav.getByRole('button', { name: 'Team', exact: true });
    await team.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'Team' });
    await expect(menu).toBeVisible();
    // the pages are real links; the open one is the current page (not "checked"); the visible heading is not read again
    const roles = menu.getByRole('menuitem', { name: 'Roles' });
    await expect(roles).toHaveAttribute('href', '/team/roles');
    await expect(roles).toHaveAttribute('aria-current', 'page');
    await expect(menu.getByRole('menuitem', { name: 'People' })).not.toHaveAttribute('aria-current', 'page');
    await expect(menu.getByRole('menuitemradio')).toHaveCount(0);
    await expect(page.getByRole('dialog').locator('[aria-hidden="true"]', { hasText: 'Team' })).toHaveCount(1); // the heading is drawn, hidden from the tree
    // Ctrl or Cmd click opens the page in a new tab and leaves this one where it is
    const [tab] = await Promise.all([
      page.context().waitForEvent('page'),
      menu.getByRole('menuitem', { name: 'People' }).click({ modifiers: ['ControlOrMeta'] }),
    ]);
    expect(new URL(tab.url()).pathname).toBe('/team/people');
    await tab.close();
    await expect(page).toHaveURL(/\/team\/roles$/);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(team).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu.getByRole('menuitem', { name: 'People' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/team\/field-visibility$/);
    await expect(menu).toBeHidden();
  });

  test('a short screen scrolls the menu and keeps Lock and the collapse button in view', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto('/today', { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    expect(await nav.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect(page.getByRole('button', { name: 'Lock' })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeInViewport();
  });

  test('after a route change the current link is scrolled into view in the menu, and the page does not move', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto('/developers/api-clients', { waitUntil: 'networkidle' });
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    const current = nav.getByRole('link', { name: 'API clients', exact: true });
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(async () => {
      const inside = await current.evaluate((el) => {
        const link = el.getBoundingClientRect();
        const box = el.closest('nav')?.getBoundingClientRect();
        return !!box && link.top >= box.top - 1 && link.bottom <= box.bottom + 1;
      });
      expect(inside).toBe(true);
    }).toPass();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test('an old Settings address opens the new page with its search and hash, and Back skips it', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.goto(`/settings/developers/webhooks?endpoint=${ID}#keys`, { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(new RegExp(`/developers/webhooks\\?endpoint=${ID}#keys$`));
    await page.goto('/settings/developers/api-usage?client=c1&days=30', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/developers\/api-clients\?client=c1&days=30$/);
    await page.goto('/settings/workspace/team', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/team\/people$/);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/settings\//);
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

  test('Reports opens its own screen, never the not-built placeholder', async ({ page }) => {
    // M7-13 built the last screen of the navigation config. The placeholder (ComingSoon, nav/frame.tsx) stays for
    // the next route that is added to the config before its screen; no real route shows it today.
    await page.goto('/reports', { waitUntil: 'networkidle' });
    await expect(page.getByText('This screen is not built yet.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
  });
});

test.describe('unknown addresses', () => {
  test('show a fixed not-found page that never echoes the address', async ({ page }) => {
    await page.goto('/no-such-page-for-zzname', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'This page does not exist' })).toBeVisible();
    await expect(page.getByText(/zzname|no-such-page/i)).toHaveCount(0);
    await expect(page).toHaveTitle('Page not found · CRM Platform');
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
    for (const name of ['Calendar', 'Companies', 'Deals', 'Activities', 'Reports', 'Locations', 'People']) {
      await expect(sheet.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await sheet.getByRole('link', { name: 'Companies', exact: true }).click();
    await expect(page).toHaveURL(/\/companies$/);
    await expect(sheet).toBeHidden();
  });
});

test.describe('phone width: nested pages, overlays and keyboard', () => {
  test.use({ viewport: { width: 390, height: 800 } });

  /**
   * `skip` names a rule left out on purpose. The only use: `scrollable-region-focusable` on the command palette's
   * list. Focus stays in the search field (virtual focus; React Aria forces tabindex -1 on the list) and the arrow
   * keys scroll it, so it is operable by keyboard, but axe cannot see that. Named gap in docs/build/TASKS-M1.md.
   */
  const serious = async (page: import('@playwright/test').Page, skip: string[] = []) => {
    // axe reads colours, so let the entrance animation of the overlay finish first
    await expect(page.locator('[data-entering]')).toHaveCount(0);
    await page.waitForTimeout(500); // colours are final only after the transition has fully settled
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).disableRules(skip).analyze();
    return results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  };

  test('every Settings page can be reached from the More sheet, and More shows when you are inside it', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const bar = page.getByRole('navigation', { name: 'Main' }).last();
    await bar.getByRole('button', { name: 'More' }).click();
    const sheet = page.getByRole('dialog', { name: 'More' });
    for (const name of ['All automations', 'Products', 'People', 'Webhooks', 'API clients']) {
      await expect(sheet.getByRole('link', { name, exact: true }), name).toBeVisible(); // the new entries are in More
    }
    await sheet.getByRole('link', { name: 'People', exact: true }).click();
    await expect(page).toHaveURL(/\/team\/people$/);
    await expect(sheet).toBeHidden();
    await expect(bar.getByRole('button', { name: 'More' })).toHaveClass(/text-\[var\(--color-accent\)\]/);
    await bar.getByRole('button', { name: 'More' }).click();
    await expect(page.getByRole('dialog', { name: 'More' }).getByRole('link', { name: 'People', exact: true })).toHaveAttribute('aria-current', 'page');
  });

  test('the More sheet has no serious violations, holds focus and closes with Escape, returning focus', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    const more = page.getByRole('navigation', { name: 'Main' }).last().getByRole('button', { name: 'More' });
    await more.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'More' });
    await expect(sheet).toBeVisible();
    expect(await serious(page)).toEqual([]);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(await sheet.evaluate((el) => el.contains(document.activeElement)), 'focus stays inside the sheet').toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(more).toBeFocused();
  });

  test('the command palette has no serious violations, works by keyboard and closes with Escape', async ({ page }) => {
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Search or go to…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    expect(await serious(page, ['scrollable-region-focusable'])).toEqual([]);
    // the list is operable by keyboard: focus stays in the search field while the arrow keys move the highlight
    const input = dialog.getByRole('combobox').or(dialog.getByRole('searchbox')).first();
    await expect(input).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(dialog.getByRole('option').first()).toHaveAttribute('data-focused', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(dialog.getByRole('option').nth(1)).toHaveAttribute('data-focused', 'true');
    await expect(dialog.getByRole('option').first()).not.toHaveAttribute('data-focused', 'true');
    await page.keyboard.press('Enter'); // the second destination is Inbox
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(dialog).toBeHidden();
    // and Escape closes it without going anywhere
    await page.getByRole('button', { name: 'Search or go to…' }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/inbox$/);
  });
});

test.describe('desktop overlays and the collapsed sidebar', () => {
  test('the collapsed sidebar has no serious violations; its toggle reports its state', async ({ page }) => {
    await page.goto('/contacts', { waitUntil: 'networkidle' });
    const toggle = page.getByRole('button', { name: 'Collapse sidebar' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    const collapsed = page.getByRole('button', { name: 'Expand sidebar' });
    await expect(collapsed).toHaveAttribute('aria-expanded', 'false');
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
    expect(results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
  });

  test('a group crumb is plain text (the group only redirects), the page crumb is current', async ({ page }) => {
    await page.goto('/team/people', { waitUntil: 'networkidle' });
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByText('Team')).toBeVisible();
    await expect(crumbs.getByRole('link')).toHaveCount(0);
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText('People');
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
        await answerRecords(page);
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
