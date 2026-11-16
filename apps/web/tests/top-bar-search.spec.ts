// M8-10: the search box in the top bar. Type a name or a phone, see who matches (name, date of birth, last four digits of
// the phone), pick with the keyboard or the pointer and land on the Contact. The API is mocked with synthetic people;
// what is checked is what the browser sends and what the screen says in every state, and that the text typed is never
// in the address, the title, the browser's storage or a request address.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { contact, forbidden, id, json, mockApi, refuse, serverError, type Answer } from './support/synthetic';

const ONE = contact(1);
const ROWS = [
  { id: id('contact', 1), name: 'Test Contact One', location_id: id('location', 1), date_of_birth: '1990-03-10', phone_last4: '0001' },
  { id: id('contact', 2), name: 'Test Contact One', location_id: id('location', 1), date_of_birth: '1985-11-02', phone_last4: '0002' },
  { id: id('contact', 3), name: 'Test Contact Three', location_id: null, date_of_birth: null, phone_last4: null },
];

interface Sent {
  body: Record<string, unknown>;
  url: string;
}

/** Answers /v1/search with `reply`, keeping what was sent. */
function searchMock(reply: Answer = json({ data: ROWS, next_cursor: null })) {
  const sent: Sent[] = [];
  const answer: Answer = (route) => {
    const req = route.request();
    sent.push({ body: req.postDataJSON() as Record<string, unknown>, url: req.url() });
    return reply(route);
  };
  return Object.assign(answer, { sent });
}

const box = (page: Page) => page.getByRole('banner').getByRole('combobox', { name: 'Search contacts' });
const list = (page: Page) => page.getByRole('listbox', { name: 'Contacts found' });

async function setup(page: Page, search: Answer, path = '/today') {
  await mockApi(page, { '/v1/search': search, '/v1/contacts/:id': json(ONE) });
  await page.goto(path, { waitUntil: 'networkidle' });
  await expect(box(page)).toBeVisible();
}

test.describe('top bar search', () => {
  test('sends nothing until something is typed, then searches by name and lists the people with what tells them apart', async ({ page }) => {
    const search = searchMock();
    await setup(page, search);
    expect(search.sent, 'nothing is sent on load').toHaveLength(0);
    await box(page).fill('Test Con');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(search.sent).toHaveLength(1);
    expect(search.sent[0]?.body).toEqual({ entity_type: 'contact', name: 'Test Con', limit: 10 });
    // two people with one name are told apart by the date of birth and the last four digits
    const first = list(page).getByRole('option').nth(0);
    const second = list(page).getByRole('option').nth(1);
    await expect(first).toContainText('Test Contact One');
    await expect(first).toContainText('ending 0001');
    await expect(first).toContainText('Mar 10, 1990');
    await expect(second).toContainText('ending 0002');
    await expect(second).toContainText('Nov 2, 1985');
    // a row with neither shows the name alone
    await expect(list(page).getByRole('option').nth(2)).toHaveText('Test Contact Three');
    await expect(page.getByRole('status').filter({ hasText: '3 found' })).toHaveCount(1);
  });

  test('digits and a plus sign search by phone; a short phone says how many digits it needs', async ({ page }) => {
    const search = searchMock();
    await setup(page, search);
    await box(page).fill('+971 50 000 0001');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(search.sent[0]?.body).toEqual({ entity_type: 'contact', phone: '+971500000001', limit: 10 });
    await box(page).fill('0500');
    await expect(page.getByText('Type at least 6 digits of the phone number.').first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(search.sent, 'a phone that is too short is not sent').toHaveLength(1);
  });

  test('one character says how many are needed and sends nothing', async ({ page }) => {
    const search = searchMock();
    await setup(page, search);
    await box(page).fill('T');
    await expect(page.getByText('Type at least 2 characters of the name.').first()).toBeVisible();
    await page.waitForTimeout(500);
    expect(search.sent).toHaveLength(0);
  });

  test('keyboard: arrows move through the results, Enter opens the Contact and clears the box, Escape closes the list', async ({ page }) => {
    await setup(page, searchMock());
    await box(page).fill('Test');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    await box(page).press('Escape');
    await expect(list(page)).toHaveCount(0);
    await expect(box(page)).toBeFocused();
    await box(page).press('ArrowDown');
    await expect(list(page)).toBeVisible();
    await expect(box(page)).toHaveAttribute('aria-activedescendant', /.+/);
    await box(page).press('Enter');
    await expect(page).toHaveURL(new RegExp(`/contacts/${ROWS[0]?.id}$`));
    await expect(box(page)).toHaveValue('');
    await expect(list(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
  });

  test('a click on a row opens that Contact', async ({ page }) => {
    await setup(page, searchMock());
    await box(page).fill('Test');
    await list(page).getByRole('option').nth(1).click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${ROWS[1]?.id}$`));
  });

  test('no match has its own words', async ({ page }) => {
    await setup(page, searchMock(json({ data: [], next_cursor: null })));
    await box(page).fill('Nobody');
    await expect(page.getByText('No match. Check the spelling or try a phone number.').first()).toBeVisible();
  });

  test('more matches than the list shows are said in words', async ({ page }) => {
    await setup(page, searchMock(json({ data: ROWS, next_cursor: 'abc' })));
    await box(page).fill('Test');
    await expect(page.getByText('More people match. Type more of the name or phone to narrow the list.').first()).toBeVisible();
  });

  test('searching: the words show while the answer is awaited', async ({ page }) => {
    await setup(page, searchMock(async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await json({ data: ROWS, next_cursor: null })(route);
    }));
    await box(page).fill('Test');
    await expect(page.getByText('Searching…').first()).toBeVisible();
    await expect(list(page).getByRole('option')).toHaveCount(3);
  });

  test('a refused search (403) says the person has no access', async ({ page }) => {
    await setup(page, searchMock(forbidden));
    await box(page).fill('Test');
    await expect(page.getByText('You do not have access to search contacts.').first()).toBeVisible();
  });

  test('a failed search says so and Enter tries again', async ({ page }) => {
    let calls = 0;
    const search = searchMock((route) => (++calls === 1 ? serverError(route) : json({ data: ROWS, next_cursor: null })(route)));
    await setup(page, search);
    await box(page).fill('Test');
    await expect(page.getByText('Search is not working right now. Press Enter to try again.').first()).toBeVisible();
    await box(page).press('Enter');
    await expect(list(page).getByRole('option')).toHaveCount(3);
  });

  test('a search the API refuses (400) says search is not working and offers Enter, and never shows the text sent', async ({ page }) => {
    await setup(page, searchMock(refuse(400, 'bad_request', 'Bad request')));
    await box(page).fill('Test');
    await expect(page.getByText('Search is not working right now. Press Enter to try again.').first()).toBeVisible();
    await expect(page.getByText('Test', { exact: true })).toHaveCount(0);
  });

  test('offline says so', async ({ page, context }) => {
    await setup(page, searchMock());
    await context.setOffline(true);
    await box(page).fill('Test');
    await expect(page.getByText('You are offline. Search needs a connection.').first()).toBeVisible();
    await context.setOffline(false);
  });

  test('the text typed is never in the address, the title, the browser storage or a request address', async ({ page }) => {
    const search = searchMock();
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await setup(page, search);
    const secret = 'Zyxwv Qrstu';
    await box(page).fill(secret);
    await expect(list(page).getByRole('option')).toHaveCount(3);
    await box(page).press('ArrowDown');
    await box(page).press('Enter');
    await expect(page).toHaveURL(/\/contacts\//);
    expect(page.url()).not.toMatch(/zyxwv|qrstu/i);
    expect(await page.title()).not.toMatch(/zyxwv|qrstu/i);
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(stored).not.toMatch(/zyxwv|qrstu/i);
    expect(urls.filter((u) => /zyxwv|qrstu/i.test(decodeURIComponent(u)))).toEqual([]);
    expect(search.sent[0]?.url.includes('?')).toBe(false);
    // the input is not in a form, so Enter can never make an address with the text in it
    expect(await page.locator('header form').count()).toBe(0);
    expect(await box(page).getAttribute('autocomplete')).toBe('off');
  });

  test('the box has its own name next to the command palette button', async ({ page }) => {
    await setup(page, searchMock());
    await expect(page.getByRole('banner').getByRole('button', { name: 'Search or go to…' })).toBeVisible();
    await expect(box(page)).toBeVisible();
  });

  test('makes no third-party request', async ({ page }) => {
    const outside: string[] = [];
    page.on('request', (r) => {
      if (!['localhost', '127.0.0.1'].includes(new URL(r.url()).hostname)) outside.push(r.url());
    });
    await setup(page, searchMock());
    await box(page).fill('Test');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(outside).toEqual([]);
  });

  test('phone width: the box fits the screen with the list open and the page does not scroll sideways', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const { mockSignedIn } = await import('./fixtures');
    await mockSignedIn(context);
    const page = await context.newPage();
    await setup(page, searchMock());
    const input = await box(page).boundingBox();
    expect(input?.width ?? 0).toBeGreaterThan(100);
    await box(page).fill('Test');
    const rows = list(page).getByRole('option');
    await expect(rows).toHaveCount(3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow, 'no sideways scroll').toBe(false);
    const edge = await list(page).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: window.innerWidth };
    });
    expect(edge.left).toBeGreaterThanOrEqual(0);
    expect(edge.right).toBeLessThanOrEqual(edge.width);
    await context.close();
  });
});

test.describe('top bar search accessibility', () => {
  /**
   * While the list is open React Aria hides the rest of the page from assistive technology (aria-hidden on its
   * containers: useComboBox calls ariaHideOutside, and Popover isNonModal does not change that), and axe reports the
   * links and buttons inside as "aria-hidden-focus". Tab closes the list and brings them back at once, and the rule is
   * kept for the closed box. The same named gap as the command palette's list in nav.spec.ts.
   */
  async function violations(page: Page) {
    const open = (await page.getByRole('listbox').count()) > 0;
    const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']);
    const results = await (open ? builder.disableRules(['aria-hidden-focus']) : builder).analyze();
    const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    return bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
  }

  test('light: closed, with results, and with a message', async ({ page }) => {
    await setup(page, searchMock());
    expect(await violations(page)).toEqual([]);
    await box(page).fill('Test');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(await violations(page)).toEqual([]);
    await box(page).fill('T');
    await expect(page.getByText('Type at least 2 characters of the name.').first()).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });

  test('dark: with results and with no match', async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: 'dark' });
    const { mockSignedIn } = await import('./fixtures');
    await mockSignedIn(context);
    const page = await context.newPage();
    await setup(page, searchMock());
    await box(page).fill('Test');
    await expect(list(page).getByRole('option')).toHaveCount(3);
    expect(await violations(page)).toEqual([]);
    await context.close();
  });

  test('right-to-left: the list opens under the box, reads right-to-left and has no violation', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
    await setup(page, searchMock());
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const input = box(page);
    await input.fill('Test');
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(page.getByRole('option')).toHaveCount(3);
    const dir = await page.getByRole('listbox').evaluate((el) => getComputedStyle(el).direction);
    expect(dir).toBe('rtl');
    const [i, l] = await Promise.all([input.boundingBox(), page.getByRole('listbox').boundingBox()]);
    // the list starts at the box's right (start) edge in right-to-left
    expect(Math.abs((l?.x ?? 0) + (l?.width ?? 0) - ((i?.x ?? 0) + (i?.width ?? 0)))).toBeLessThan(4);
    expect(await violations(page)).toEqual([]);
  });
});
