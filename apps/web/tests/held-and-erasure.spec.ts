// M8-10: the held-records search page (POST /v1/search/held) and the erasure review (the Erase action on a Contact and
// the list of records to review). The API is mocked with synthetic people. Checked: what the browser sends and when
// (a held search is audited, so never while typing), every state in words, keyboard, that nothing typed or listed is in
// the address, the title or the browser's storage, light, dark, right-to-left and phone width.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { type Answer, contact, forbidden, id, json, mockApi, serverError } from './support/synthetic';

const HELD = '/settings/data/held-records';
const REVIEW = '/settings/data/erasure-review';
const ROWS = [
  { id: id('contact', 1), name: 'Test Contact One', location_id: id('location', 1), date_of_birth: '1990-03-10', phone_last4: '0001' },
  { id: id('contact', 2), name: 'Test Contact Two', location_id: id('location', 1), date_of_birth: null, phone_last4: null },
];

interface Sent {
  body: Record<string, unknown>;
  url: string;
}
function heldMock(reply: Answer = json({ data: ROWS, next_cursor: null })) {
  const sent: Sent[] = [];
  const answer: Answer = (route) => {
    const req = route.request();
    sent.push({ body: req.postDataJSON() as Record<string, unknown>, url: req.url() });
    return reply(route);
  };
  return Object.assign(answer, { sent });
}

const input = (page: Page) => page.getByRole('textbox', { name: 'Name', exact: true });
const search = (page: Page) => page.getByRole('button', { name: 'Search', exact: true });

async function openHeld(page: Page, held: Answer) {
  await mockApi(page, { '/v1/search/held': held });
  await page.goto(HELD, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { name: 'Held records', level: 1 })).toBeVisible();
}

async function violations(page: Page) {
  // `[role=log]` is the live-region node the toast library leaves behind after a toast (empty role=img children); not ours
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).exclude('[role="log"]').analyze();
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`);
}

test.describe('held records search', () => {
  test('idle: sends nothing on load or while typing; Enter searches by name with the held endpoint', async ({ page }) => {
    const held = heldMock();
    await openHeld(page, held);
    await expect(page.getByText('Search held contacts')).toBeVisible();
    await input(page).pressSequentially('Test Con');
    await page.waitForTimeout(500);
    expect(held.sent, 'typing sends nothing').toHaveLength(0);
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    expect(held.sent).toHaveLength(1);
    expect(held.sent[0]?.body).toEqual({ entity_type: 'contact', name: 'Test Con', limit: 50 });
    await expect(page.getByText('ending 0001 · Mar 10, 1990')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: '2 found' })).toHaveCount(1);
    await page.getByRole('link', { name: 'Test Contact One' }).click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${ROWS[0]?.id}$`));
  });

  test('the Search button works and a repeat of the same text searches again', async ({ page }) => {
    const held = heldMock();
    await openHeld(page, held);
    await input(page).fill('Test');
    await search(page).click();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    await search(page).click();
    await expect.poll(() => held.sent.length).toBe(2);
  });

  test('too short and a phone number say what to do and send nothing', async ({ page }) => {
    const held = heldMock();
    await openHeld(page, held);
    await input(page).fill('T');
    await input(page).press('Enter');
    await expect(page.getByText('Type at least 2 characters of the name.')).toBeVisible();
    await input(page).fill('0500000001');
    await input(page).press('Enter');
    await expect(page.getByText('Held contacts are searched by name. Type a name, not a phone number.')).toBeVisible();
    await page.waitForTimeout(400);
    expect(held.sent).toHaveLength(0);
  });

  test('searching shows a loading state', async ({ page }) => {
    await openHeld(page, heldMock(async (route) => {
      await new Promise((r) => setTimeout(r, 700));
      await json({ data: ROWS, next_cursor: null })(route);
    }));
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.locator('[data-state="loading"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
  });

  test('cursor paging: Show more adds the next page with the cursor in the body', async ({ page }) => {
    const held = heldMock((route) => {
      const body = route.request().postDataJSON() as { cursor?: string };
      return json(body.cursor ? { data: [ROWS[1]], next_cursor: null } : { data: [ROWS[0]], next_cursor: 'cur-1' })(route);
    });
    await openHeld(page, held);
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    await page.getByRole('button', { name: 'Show more' }).click();
    await expect(page.getByRole('link', { name: 'Test Contact Two' })).toBeVisible();
    expect(held.sent[1]?.body.cursor).toBe('cur-1');
    await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  });

  test('none, 403, 429 with Retry-After, and failure each have their own words', async ({ page }) => {
    let reply: Answer = json({ data: [], next_cursor: null });
    await openHeld(page, heldMock((route) => reply(route)));
    await input(page).fill('Nobody');
    await input(page).press('Enter');
    await expect(page.getByText('No held contacts match').first()).toBeVisible();

    reply = forbidden;
    await input(page).fill('Other');
    await input(page).press('Enter');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    reply = (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '12' },
        body: JSON.stringify({ title: 'Too many', status: 429, code: 'rate_limited' }),
      });
    await input(page).fill('Third');
    await input(page).press('Enter');
    await expect(page.getByText('Too many searches')).toBeVisible();
    await expect(page.getByText('Wait 12 seconds, then try again.')).toBeVisible();

    reply = serverError;
    await input(page).fill('Fourth');
    await input(page).press('Enter');
    await expect(page.getByText('Search is not working right now')).toBeVisible();
    reply = json({ data: ROWS, next_cursor: null });
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
  });

  test('offline says so', async ({ page, context }) => {
    const held = heldMock();
    await openHeld(page, held);
    await context.setOffline(true);
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.getByText('You are offline. Search needs a connection.')).toBeVisible();
  });

  test('the text is never in the address, the title, the storage or a request address', async ({ page }) => {
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    const held = heldMock();
    await openHeld(page, held);
    await input(page).fill('Zyxwv Qrstu');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    expect(page.url()).not.toMatch(/zyxwv|qrstu/i);
    expect(await page.title()).not.toMatch(/zyxwv|qrstu/i);
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(stored).not.toMatch(/zyxwv|qrstu/i);
    expect(urls.filter((u) => /zyxwv|qrstu/i.test(decodeURIComponent(u)))).toEqual([]);
    expect(held.sent[0]?.url.includes('?')).toBe(false);
    expect(await page.locator('main form').count()).toBe(0);
    expect(await input(page).getAttribute('autocomplete')).toBe('off');
  });

  test('sign-out empties the typed name and the results', async ({ page }) => {
    await openHeld(page, heldMock());
    await input(page).fill('Zyxwv Qrstu');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    await signOutAndBack(page, new RegExp(`${HELD}$`));
    await expect(page).toHaveURL(new RegExp(`${HELD}$`));
    await expect(input(page)).toHaveValue('');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toHaveCount(0);
  });

  test('one search at a time: Enter while one runs sends nothing more', async ({ page }) => {
    const held = heldMock(async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await json({ data: ROWS, next_cursor: null })(route);
    });
    await openHeld(page, held);
    await input(page).fill('Test');
    await input(page).press('Enter');
    await input(page).press('Enter');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    expect(held.sent).toHaveLength(1);
  });

  test('more available is said in the count; a 429 keeps Try again off until Retry-After has passed', async ({ page }) => {
    let limited = false;
    const held = heldMock((route) =>
      limited
        ? route.fulfill({ status: 429, contentType: 'application/problem+json', headers: { 'retry-after': '2' }, body: JSON.stringify({ title: 'Too many', status: 429, code: 'rate_limited' }) })
        : json({ data: ROWS, next_cursor: 'cur' })(route),
    );
    await openHeld(page, held);
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.getByRole('status').filter({ hasText: '2 shown, more available' })).toHaveCount(1);
    limited = true;
    await input(page).fill('Other');
    await input(page).press('Enter');
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeDisabled();
    await expect(retry).toBeEnabled({ timeout: 5000 });
  });

  test('makes no third-party request', async ({ page }) => {
    const outside: string[] = [];
    page.on('request', (r) => {
      if (!['localhost', '127.0.0.1'].includes(new URL(r.url()).hostname)) outside.push(r.url());
    });
    await openHeld(page, heldMock());
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    expect(outside).toEqual([]);
  });

  test('phone width: no sideways scroll', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const { mockSignedIn } = await import('./fixtures');
    await mockSignedIn(context);
    const page = await context.newPage();
    await openHeld(page, heldMock());
    await input(page).fill('Test');
    await input(page).press('Enter');
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await context.close();
  });

  test('axe: light, dark and right-to-left, idle and with results', async ({ browser }) => {
    for (const mode of ['light', 'dark', 'rtl'] as const) {
      const context = await browser.newContext({ colorScheme: mode === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' });
      const { mockSignedIn } = await import('./fixtures');
      await mockSignedIn(context);
      const page = await context.newPage();
      if (mode === 'rtl') await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
      await openHeldAny(page);
      if (mode === 'rtl') await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      expect(await violations(page), `${mode} idle`).toEqual([]);
      await page.getByRole('textbox').first().fill('Test');
      await page.getByRole('textbox').first().press('Enter');
      await expect(page.getByRole('list').getByRole('link').first()).toBeVisible();
      expect(await violations(page), `${mode} results`).toEqual([]);
      await context.close();
    }
  });
});

/** The heading text differs in Arabic only if a catalogue exists; the catalogues are empty, so wait for the page. */
async function openHeldAny(page: Page) {
  await mockApi(page, { '/v1/search/held': heldMock() });
  await page.goto(HELD, { waitUntil: 'networkidle' });
  await expect(page.getByRole('textbox').first()).toBeVisible();
}

const REVIEW_ROWS = [
  { entity_type: 'contact', record_id: id('contact', 5) },
  { entity_type: 'company', record_id: id('company', 1) },
  { entity_type: 'merge_request', record_id: id('deal', 1) },
];

async function erase(page: Page, reply: Answer) {
  const sent: string[] = [];
  await mockApi(page, {
    '/v1/contacts/:id': json(contact(1)),
    '/v1/contacts/:id/erasure': (route) => {
      sent.push(route.request().method());
      return reply(route);
    },
  });
  await page.goto(`/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Erase contact' }).click();
  return sent;
}

/** Signs out through the menu, then goes back inside the app (no reload), so only memory could still hold the page's data. */
async function signOutAndBack(page: Page, back: RegExp) {
  await page.route('**/v1/auth/logout', (route) => route.fulfill({ status: 204 }));
  const out = page.waitForRequest((r) => r.url().endsWith('/v1/auth/logout'));
  await page.getByRole('button', { name: /account|user|profile/i }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await out;
  // the mocked session still answers, so the app leaves /sign-in at once: walk back through the history in the app
  for (let i = 0; i < 4 && !back.test(page.url()); i++) {
    await page.goBack();
    await page.waitForTimeout(300);
  }
}

test.describe('erase a contact and review', () => {
  test('the dialog names the action, Cancel has the focus and sends nothing', async ({ page }) => {
    const sent = await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: [] }, 202));
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('heading', { name: 'Erase this contact?' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Erase contact' })).toBeFocused();
    expect(sent).toEqual([]);
  });

  test('confirming opens the review list with links; unknown types are not links; nothing is in the address or storage', async ({ page }) => {
    const sent = await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(page).toHaveURL(new RegExp(`${REVIEW}$`));
    expect(sent).toEqual(['POST']);
    await expect(page.getByRole('heading', { name: 'Erasure review', level: 1 })).toBeVisible();
    await expect(page.getByText('They are never changed automatically').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Contact · 000005' })).toHaveAttribute('href', `/contacts/${id('contact', 5)}`);
    await expect(page.getByRole('link', { name: 'Company · 000001' })).toHaveAttribute('href', `/companies/${id('company', 1)}`);
    await expect(page.getByText('Other record · 000001')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Other record · 000001' })).toHaveCount(0);
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state]));
    expect(stored).not.toContain(id('contact', 5));
    expect(await page.title()).not.toContain(id('contact', 5));
    // the list is in memory only: a reload shows the empty explanation
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByText('Nothing to review here')).toBeVisible();
  });

  test('Done reviewing empties the list; an empty review says so', async ({ page }) => {
    await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await page.getByRole('button', { name: 'Done reviewing' }).click();
    await expect(page.getByText('Nothing to review here')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Erasure review', level: 1 })).toBeFocused();
  });

  test('an empty review says so in words', async ({ page }) => {
    await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: [] }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(page.getByText('No other record was found that may mention the erased person.')).toBeVisible();
  });

  test('a hold and a refusal are said in words and the dialog stays open', async ({ page }) => {
    const refuse409: Answer = (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/problem+json',
        body: JSON.stringify({ title: 'Held', status: 409, code: 'record_held' }),
      });
    await erase(page, refuse409);
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Erase contact' }).click();
    await expect(dialog.getByText('This contact is under a retention hold. Release the hold before erasing.')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/contacts/${id('contact', 1)}$`));
  });

  test('a refused erase (403) says so', async ({ page }) => {
    await erase(page, forbidden);
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Erase contact' }).click();
    await expect(dialog.getByText('You do not have permission to erase a contact.')).toBeVisible();
  });

  test('axe: the dialog and the review list in light, dark and right-to-left', async ({ browser }) => {
    for (const mode of ['light', 'dark', 'rtl'] as const) {
      const context = await browser.newContext({ colorScheme: mode === 'dark' ? 'dark' : 'light' });
      const { mockSignedIn } = await import('./fixtures');
      await mockSignedIn(context);
      const page = await context.newPage();
      if (mode === 'rtl') await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
      await mockApi(page, {
        '/v1/contacts/:id': json(contact(1)),
        '/v1/contacts/:id/erasure': json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202),
      });
      await page.goto(`/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Erase contact' }).click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      await page.waitForTimeout(500); // the dialog fades in; check its final colours
      expect(await violations(page), `${mode} dialog`).toEqual([]);
      await page.getByRole('alertdialog').getByRole('button').last().click();
      await expect(page).toHaveURL(new RegExp(`${REVIEW}$`));
      await expect(page.getByRole('list').getByRole('link').first()).toBeVisible();
      await expect(page.locator('[data-title]')).toHaveCount(0, { timeout: 15_000 }); // the toast is gone, so axe never sees it fading
      expect(await violations(page), `${mode} review`).toEqual([]);
      await context.close();
    }
  });

  test('phone width: the review list does not scroll sideways', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const { mockSignedIn } = await import('./fixtures');
    await mockSignedIn(context);
    const page = await context.newPage();
    await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(page.getByRole('link', { name: 'Contact · 000005' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await context.close();
  });

  test('the dialog says who is erased (name, date of birth, Location), that merged Contacts go too, and the toast is plural-aware', async ({ page }) => {
    await erase(page, json({ erased_ids: [id('contact', 1), id('contact', 2)], review_record_ids: [] }, 202));
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Test Contact One · Mar 10, 1990 · Test Location Marina');
    await expect(dialog).toContainText('Any contacts merged into this one are erased too.');
    await dialog.getByRole('button', { name: 'Erase contact' }).click();
    await expect(page.getByRole('heading', { name: '2 contacts erased', level: 2 })).toBeVisible();
  });

  test('a cut list says so above the list', async ({ page }) => {
    await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS, review_truncated: true }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(
      page.getByText('Only the first 50 are listed. More records may mention this person: search for them before you finish.'),
    ).toBeVisible();
  });

  test('Back after an erase shows the erased state, never the cached name or date of birth', async ({ page }) => {
    let erased = false;
    await mockApi(page, {
      '/v1/contacts/:id': async (route) => {
        if (!erased) return json(contact(1))(route);
        await new Promise((r) => setTimeout(r, 1500)); // the 410 is slow: the cache must not fill the gap
        return erasedAnswer(route);
      },
      '/v1/contacts/:id/erasure': (route) => {
        erased = true;
        return json({ erased_ids: [id('contact', 1)], review_record_ids: [] }, 202)(route);
      },
    });
    await page.goto(`/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Erase contact' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(page).toHaveURL(new RegExp(`${REVIEW}$`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/contacts/${id('contact', 1)}$`));
    await page.waitForTimeout(400);
    await expect(page.getByText('Test Contact One')).toHaveCount(0);
    await expect(page.getByText('Mar 10, 1990')).toHaveCount(0);
    await expect(page.locator('[data-state="erased"]')).toBeVisible({ timeout: 10_000 });
  });

  test('two erasures make two groups; Done reviewing removes only its own; opened rows are marked', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts': json({ data: [contact(1)], next_cursor: null }),
      '/v1/contacts/:id': json(contact(1)),
      '/v1/contacts/:id/erasure': json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202),
      '/v1/companies/:id': json({ id: id('company', 1), name: 'Test Company One', status: 'active', custom_fields: {}, version: 1 }),
    });
    await page.goto(`/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
    for (const round of [1, 2]) {
      await page.getByRole('button', { name: 'Erase contact' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
      await expect(page).toHaveURL(new RegExp(`${REVIEW}$`));
      await expect(page.getByRole('heading', { level: 2, name: '1 contact erased' })).toHaveCount(round);
      if (round === 1) {
        // in-app (no reload, so the first list stays in memory): to the Contacts list and the record again
        await page.getByRole('link', { name: 'Contacts', exact: true }).first().click();
        await page.getByRole('link', { name: 'Test Contact One' }).first().click();
      }
    }
    await expect(page.getByRole('button', { name: 'Done reviewing' })).toHaveCount(2);
    // open a Company from the list and come back: the row says Opened
    await page.getByRole('link', { name: 'Company · 000001' }).first().click();
    await expect(page).toHaveURL(new RegExp(`/companies/${id('company', 1)}$`));
    await page.goBack();
    await expect(page.getByText('Opened')).toHaveCount(2); // the same record is listed in both groups
    await page.getByRole('button', { name: 'Done reviewing' }).first().click();
    await expect(page.getByRole('heading', { level: 2, name: '1 contact erased' })).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Erasure review', level: 1 })).toBeFocused();
  });

  // UI review 2026-12-06. The privacy case a single page cannot show: a SECOND tab, already drawn, holding the
  // erased person's name in a list it is not going to read again on its own. `queryClient.clear()` emptied that
  // tab's cache and told its screen nothing, so the name stayed on it. This is privacy, not wording, so it gets
  // its test (the project's test rule). One test, both tabs, the real BroadcastChannel.
  test('a second tab stops showing the erased person without anybody navigating', async ({ browser }) => {
    const context = await browser.newContext();
    const { mockSignedIn } = await import('./fixtures');
    await mockSignedIn(context);
    let erased = false;
    const handlers = {
      '/v1/contacts': (route: import('@playwright/test').Route) =>
        json({ data: erased ? [] : [contact(1)], next_cursor: null })(route),
      '/v1/contacts/:id': (route: import('@playwright/test').Route) =>
        (erased ? erasedAnswer : json(contact(1)))(route),
      '/v1/contacts/:id/erasure': (route: import('@playwright/test').Route) => {
        erased = true;
        return json({ erased_ids: [id('contact', 1)], review_record_ids: [] }, 202)(route);
      },
    };

    // tab B: the Contacts list, on display, with the person's name on it
    const watching = await context.newPage();
    await mockApi(watching, handlers);
    await watching.goto('/contacts', { waitUntil: 'networkidle' });
    await expect(watching.getByRole('link', { name: 'Test Contact One' })).toBeVisible();

    // tab A: erase the same person
    const erasing = await context.newPage();
    await mockApi(erasing, handlers);
    await erasing.goto(`/contacts/${id('contact', 1)}`, { waitUntil: 'networkidle' });
    await erasing.getByRole('button', { name: 'Erase contact' }).click();
    await erasing.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(erasing).toHaveURL(new RegExp(`${REVIEW}$`));

    // tab B was never touched: no reload, no navigation, no click, not even focus
    await expect(watching.getByRole('link', { name: 'Test Contact One' })).toHaveCount(0, { timeout: 10_000 });
    await expect(watching).toHaveURL(/\/contacts$/); // and it is still on the same screen, still signed in
    await context.close();
  });

  test('sign-out empties the review list', async ({ page }) => {
    await erase(page, json({ erased_ids: [id('contact', 1)], review_record_ids: REVIEW_ROWS }, 202));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Erase contact' }).click();
    await expect(page.getByRole('link', { name: 'Contact · 000005' })).toBeVisible();
    await signOutAndBack(page, new RegExp(`${REVIEW}$`));
    await expect(page).toHaveURL(new RegExp(`${REVIEW}$`));
    await expect(page.getByText('Nothing to review here')).toBeVisible();
  });
});

const erasedAnswer: Answer = (route) =>
  route.fulfill({
    status: 410,
    contentType: 'application/problem+json',
    body: JSON.stringify({ title: 'Gone', status: 410, code: 'record_erased' }),
  });
