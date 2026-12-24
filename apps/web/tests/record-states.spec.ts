// M1-18a: the shared record-screen kit shows the designed states (DESIGN_SYSTEM.md §5). The dev-only demo screen
// (src/gallery/mock-records.tsx) mounts the kit on the real contacts endpoints; the API is answered here with
// synthetic data only, so the test covers what each status looks like on screen, not the server.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';

const ID = '01900000-0000-7000-8000-00000000c001';
const SURVIVOR = '01900000-0000-7000-8000-00000000c002';
const DETAIL = `/_mock/records/contacts/${ID}`;

const contact = (id: string, name: string) => ({
  id,
  name,
  date_of_birth: null,
  preferred_language: 'en',
  location_id: null,
  contact_points: [{ id: `${id.slice(0, -1)}9`, kind: 'phone', value: '+971500000001', display: '050 000 0001', primary: true, shared: false }],
  custom_fields: {},
  version: 3,
});

const problem = (status: number, code: string, title: string) => ({
  status,
  contentType: 'application/problem+json',
  headers: { 'x-correlation-id': 'corr-0001' },
  body: JSON.stringify({ type: `https://example.test/problems/${code}`, title, status, code }),
});

type Answer = (route: Route) => Promise<void> | void;
const json = (body: unknown, status = 200): Answer => (route) => route.fulfill({ status, json: body });
const refuse = (status: number, code: string, title: string): Answer => (route) => route.fulfill(problem(status, code, title));

/** Answers GET /v1/contacts/{id} (any id) with `one` and GET /v1/contacts with `many`. */
async function answerApi(page: Page, answers: { one?: Answer; many?: Answer }) {
  await page.route(/\/v1\/contacts\/[0-9a-f-]{36}$/, (route) =>
    answers.one ? answers.one(route) : route.fulfill(problem(500, 'internal', 'Internal error')),
  );
  await page.route(/\/v1\/contacts(\?.*)?$/, (route) =>
    answers.many ? answers.many(route) : route.fulfill(problem(500, 'internal', 'Internal error')),
  );
}

test.describe('record detail states', () => {
  test('loaded: the record shows, with no skeleton left', async ({ page }) => {
    await answerApi(page, { one: json(contact(ID, 'Test Contact One')) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    await expect(page.getByText('050 000 0001')).toBeVisible();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
  });

  test('loading: a skeleton in the final layout is announced, then replaced', async ({ page }) => {
    await answerApi(page, {
      one: async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.fulfill({ json: contact(ID, 'Test Contact One') });
      },
    });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Loading' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test Contact One' })).toBeVisible();
  });

  test('forbidden (403): the designed not-permitted state, no data', async ({ page }) => {
    await answerApi(page, { one: refuse(403, 'forbidden', 'Forbidden') });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toContainText('You do not have access to this');
  });

  test('not found (404): unknown and not-yours look exactly the same and never echo the id', async ({ page }) => {
    await answerApi(page, { one: refuse(404, 'not_found', 'Not found') });
    await page.goto(DETAIL);
    const unknown = page.locator('[data-state="not-found"]');
    await expect(unknown).toContainText('We could not find this record');
    const first = await unknown.innerText();

    await page.unroute(/\/v1\/contacts\/[0-9a-f-]{36}$/);
    await page.route(/\/v1\/contacts\/[0-9a-f-]{36}$/, refuse(404, 'tenant_mismatch_pretending_unknown', 'Something else'));
    await page.goto(`/_mock/records/contacts/${SURVIVOR}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    expect(await page.locator('[data-state="not-found"]').innerText()).toBe(first);
    await expect(page.getByText(SURVIVOR)).toHaveCount(0);
  });

  test('erased (410): says so and shows no data', async ({ page }) => {
    await answerApi(page, { one: refuse(410, 'record_erased', 'Gone') });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="erased"]')).toContainText('This record was erased');
    await expect(page.getByText('Test Contact One')).toHaveCount(0);
  });

  test('merged (301): follows to the survivor, moves the address and says what happened', async ({ page }) => {
    // A real HTTP server answers with a real 301, so the browser itself follows the redirect (response.redirected
    // is set by the browser, not faked). Playwright does not intercept the hop after a mocked 301.
    const cors = { 'access-control-allow-origin': '*' };
    let origin = '';
    const server = createServer((req, res) => {
      if (req.url === `/v1/contacts/${ID}`) {
        res.writeHead(301, { ...cors, location: `${origin}/v1/contacts/${SURVIVOR}`, 'content-type': 'application/problem+json' });
        res.end('{"code":"record_merged","status":301}');
      } else if (req.url === `/v1/contacts/${SURVIVOR}`) {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify(contact(SURVIVOR, 'Test Contact Survivor')));
      } else {
        res.writeHead(404, cors);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await page.route(new RegExp(`/v1/contacts/${ID}$`), (route) => route.continue({ url: `${origin}/v1/contacts/${ID}` }));
      // the survivor's own screen reads the survivor once the address has moved
      await page.route(new RegExp(`/v1/contacts/${SURVIVOR}$`), json(contact(SURVIVOR, 'Test Contact Survivor')));
      await page.route(/\/v1\/locations(\?.*)?$/, json({ data: [], next_cursor: null }));
      await page.goto(DETAIL);
      // the demo screen has no tabs of its own: a merged record is sent to the real Contact screen
      // (the path comes from the navigation config, `useRecord({ entity: 'contact' })`)
      await expect(page).toHaveURL(new RegExp(`/contacts/${SURVIVOR}$`));
      await expect(page.getByRole('heading', { name: 'Test Contact Survivor', level: 1 })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'was merged into this one' })).toBeVisible();
      // the dead address is replaced in the history, so Back does not bounce through it
      await page.goBack();
      await expect(page).not.toHaveURL(new RegExp(`${ID}$`));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('server error: words, the correlation id to quote, and a working retry', async ({ page }) => {
    let calls = 0;
    await answerApi(page, {
      one: (route) => {
        calls += 1;
        return calls <= 3 ? route.fulfill(problem(500, 'internal', 'Internal error')) : route.fulfill({ json: contact(ID, 'Test Contact One') });
      },
    });
    await page.goto(DETAIL);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
  });
});

test.describe('record list states', () => {
  test('rows show and open the record', async ({ page }) => {
    await answerApi(page, {
      many: json({ data: [contact(ID, 'Test Contact One'), contact(SURVIVOR, 'Test Contact Two')], next_cursor: null }),
      one: json(contact(ID, 'Test Contact One')),
    });
    await page.goto('/_mock/records/contacts');
    await expect(page.getByRole('link', { name: 'Test Contact Two' })).toBeVisible();
    await page.getByRole('link', { name: 'Test Contact One' }).click();
    await expect(page).toHaveURL(new RegExp(`${ID}$`));
  });

  test('empty: says what the place is for', async ({ page }) => {
    await answerApi(page, { many: json({ data: [], next_cursor: null }) });
    await page.goto('/_mock/records/contacts');
    await expect(page.getByText('No contacts yet')).toBeVisible();
  });

  test('loading: a table skeleton', async ({ page }) => {
    await answerApi(page, {
      many: async (route) => {
        await new Promise((r) => setTimeout(r, 1200));
        await route.fulfill({ json: { data: [], next_cursor: null } });
      },
    });
    await page.goto('/_mock/records/contacts');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
  });

  test('forbidden (403): the not-permitted state', async ({ page }) => {
    await answerApi(page, { many: refuse(403, 'forbidden', 'Forbidden') });
    await page.goto('/_mock/records/contacts');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });
});

test.describe('privacy', () => {
  test('addresses and storage hold no names; the cursor stays out of the address', async ({ page }) => {
    await answerApi(page, {
      many: json({ data: [contact(ID, 'Test Contact One')], next_cursor: 'opaque-cursor' }),
      one: json(contact(ID, 'Test Contact One')),
    });
    const urls: string[] = [];
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) urls.push(f.url());
    });
    await page.goto('/_mock/records/contacts');
    await page.getByRole('link', { name: 'Test Contact One' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    for (const url of urls) {
      expect(url).not.toMatch(/Test|Contact%20One|opaque-cursor|\?/i);
    }
    await expect(page).toHaveTitle('Records · CRM Platform'); // a fixed title, never the name on screen
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
  });
});

const STATES: { name: string; list?: boolean; setup: (page: Page) => Promise<void> }[] = [
  { name: 'loaded', setup: (p) => answerApi(p, { one: json(contact(ID, 'Test Contact One')) }) },
  { name: 'forbidden', setup: (p) => answerApi(p, { one: refuse(403, 'forbidden', 'Forbidden') }) },
  { name: 'not found', setup: (p) => answerApi(p, { one: refuse(404, 'not_found', 'Not found') }) },
  { name: 'erased', setup: (p) => answerApi(p, { one: refuse(410, 'record_erased', 'Gone') }) },
  { name: 'empty list', list: true, setup: (p) => answerApi(p, { many: json({ data: [], next_cursor: null }) }) },
];

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    for (const state of STATES) {
      test(`a11y ${scheme} ${dir}: ${state.name} has no serious or critical violations`, async ({ browser }) => {
        const context = await browser.newContext({ colorScheme: scheme });
        if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
        await mockSignedIn(context);
        const page = await context.newPage();
        await state.setup(page);
        await page.goto(state.list ? '/_mock/records/contacts' : DETAIL, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
        await context.close();
      });
    }
  }
}
