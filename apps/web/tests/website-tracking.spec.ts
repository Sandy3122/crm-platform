// M15-S7-5: Integrations > Website tracking. The three setups and what each one sends, the test box for the pattern, the live
// check, the switch for leads from new chats (on the WhatsApp page), a person who may only read, and a website that is not there yet. The website
// key, the name and the pattern are in no address, title or browser storage. Synthetic data only. Run at the milestone close.
import type { Route } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { KEY, siteId, visit, website, world } from './support/ads';
import { expectNoSeriousViolations, shot, storageText } from './support/forms';
import { json, refuse } from './support/synthetic';
import { visit as visitWhatsApp, world as whatsappWorld } from './support/whatsapp';

const PAGE = '/integrations/website-tracking';

/** The chat-lead switch and the test box, answered by a tiny stateful mock; every write is kept. */
function extras(w: ReturnType<typeof world>, state = { make_leads: true }) {
  const log = (route: Route) => {
    const req = route.request();
    w.sent.push({ method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body: req.postDataJSON() ?? undefined });
  };
  return {
    '/v1/integrations/whatsapp/chat-leads': (route: Route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: state });
      log(route);
      Object.assign(state, route.request().postDataJSON());
      return route.fulfill({ json: state });
    },
    '/v1/tracking/websites/pattern-check': (route: Route) => {
      const body = route.request().postDataJSON() as { pattern: string; sample?: string };
      if (body.pattern.includes('*')) return route.fulfill({ json: { valid: false, problem: 'not_allowed', found: [] } });
      const found = body.sample?.match(/\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\b/g) ?? [];
      return route.fulfill({ json: { valid: true, problem: null, found } });
    },
    // a change of the website keeps the WhatsApp part whole, like the API does
    '/v1/tracking/websites/:id': (route: Route) => {
      const s = w.sites[0];
      if (route.request().method() === 'GET' && s) return route.fulfill({ json: s, headers: { etag: `"${s.version}"` } });
      log(route);
      const b = route.request().postDataJSON() as { whatsapp?: Record<string, unknown> };
      if (s) Object.assign(s, { whatsapp: { ...s.whatsapp, ...b.whatsapp }, version: s.version + 1 });
      return route.fulfill({ json: { id: siteId(1), version: s?.version ?? 2, warnings: [] } });
    },
  };
}

test('opens in order, with the script line for this website, and the key is in no address, title or storage', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  await expect(page.getByRole('heading', { name: 'Website tracking', level: 1 })).toBeVisible();
  await expect(page.getByRole('radio', { name: /Just add the script/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: /My site already adds its own visitor ID/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: /Only buttons I mark/ })).toBeChecked();
  const line = (await page.locator('code').filter({ hasText: '/t/v1.js' }).first().textContent()) ?? '';
  expect(line).toContain(`data-website="${KEY}"`);
  // one disclosure for each way a website is built, and the troubles
  await expect(page.locator('[data-platform]')).toHaveCount(7);
  await expect(page.locator('[data-trouble]').first()).toBeVisible();
  expect(page.url()).not.toContain(KEY);
  expect(await page.title()).not.toMatch(/Main website|wk_marker/);
  expect(await storageText(page)).not.toMatch(/wk_marker|Main website|example\.test/);
  await expectNoSeriousViolations(page);
  await shot(page, 'website-tracking');
});

test('"Just add the script" with a number sends the mode and the numbers, with the version it read', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  await page.getByRole('radio', { name: /Just add the script/ }).check();
  await page.getByLabel('Your WhatsApp numbers').fill('+1 555 123 4567');
  await page.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), {
    method: 'PATCH',
    path: `/v1/tracking/websites/${siteId(1)}`,
    ifMatch: '"1"',
    body: { whatsapp: { mode: 'auto', numbers: ['15551234567'] } },
  });
  await expect(page.getByText('All changes saved.')).toBeVisible();
});

test('"My site already adds its own visitor ID" asks where the ID is, tests the pattern in words, and sends the place', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  await page.getByRole('radio', { name: /My site already adds its own visitor ID/ }).check();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Enter where your site keeps the ID.')).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await page.getByRole('radio', { name: /A cookie/ }).check();
  await page.getByLabel('Cookie name').fill('_site_vid');
  // a made-up message: the pattern finds the ID in it
  await page.getByLabel('A made-up message').fill('Hi, I need help v_lq3x9a_k2m1 thanks');
  await page.getByRole('button', { name: 'Test pattern' }).click();
  await expect(page.locator('[data-test-result]')).toContainText('Found 1 ID in this message');
  await expect(page.locator('[data-test-result]')).toContainText('v_lq3x9a_k2m1');
  // a pattern the checker refuses is told in plain words, never as a code
  await page.getByRole('radio', { name: 'I will write my own pattern' }).check();
  await page.getByLabel('Your pattern').fill('v_*');
  await page.getByRole('button', { name: 'Test pattern' }).click();
  await expect(page.locator('[data-test-result]')).toContainText('not allowed');
  await expect(page.locator('[data-test-result]')).not.toContainText('not_allowed');
  await page.getByRole('radio', { name: /IDs like v_xxxx_xxxx/ }).check();
  await page.getByRole('button', { name: 'Save changes' }).click();
  expectWrite(w.sent.at(-1), {
    method: 'PATCH',
    path: `/v1/tracking/websites/${siteId(1)}`,
    ifMatch: '"1"',
    body: {
      whatsapp: {
        mode: 'site_id',
        site_id: { source: 'cookie', name: '_site_vid', pattern: '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b' },
      },
    },
  });
  // the sample message was only ever in the box: not in the address, the title or storage
  expect(await storageText(page)).not.toContain('v_lq3x9a_k2m1');
});

test('the live check says "Not seen yet" until the click and the chat were seen, and Check again reads them', async ({ browser }) => {
  const w = world({ sites: [website(1, { last_seen_at: null })] });
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  const live = page.locator('[data-part="live"]');
  await expect(live.locator('[data-moment="never"]')).toHaveCount(3);
  const first = w.sites[0];
  if (first)
    Object.assign(first, {
      last_seen_at: '2030-03-11T07:30:00.000Z',
      last_whatsapp_click_at: '2030-03-11T07:40:00.000Z',
      last_whatsapp_match_at: '2030-03-11T07:50:00.000Z',
    });
  await live.getByRole('button', { name: 'Check again' }).click();
  await expect(live.locator('[data-moment="seen"]')).toHaveCount(3);
  await expect(live.getByRole('link', { name: /utm_source=crm_test/ })).toHaveAttribute('href', 'https://www1.example.test/?utm_source=crm_test');
});

test('the switch for leads from new chats is on the WhatsApp page, starts on, sends the new value, and a refusal makes it read-only', async ({ browser }) => {
  const state = { make_leads: true };
  const w = whatsappWorld();
  const page = await visitWhatsApp(browser, w, {}, {
    '/v1/integrations/whatsapp/chat-leads': (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: state });
      const sent = route.request();
      w.sent.push({ method: sent.method(), path: new URL(sent.url()).pathname, headers: sent.headers(), body: sent.postDataJSON() });
      return state.make_leads ? (Object.assign(state, sent.postDataJSON()), route.fulfill({ json: state })) : refuse(403, 'forbidden', 'Forbidden')(route);
    },
  });
  const toggle = page.getByRole('switch', { name: /Make a lead from new chats/ });
  await expect(toggle).toBeChecked();
  await toggle.click();
  expectWrite(w.sent.at(-1), { method: 'PUT', path: '/v1/integrations/whatsapp/chat-leads', body: { make_leads: false } });
  await expect(toggle).not.toBeChecked();
  // turned back on, the server now refuses: the switch is read-only and the line says who may change it
  await toggle.click();
  await expect(page.locator('[data-hint="who-may-change"]')).toBeVisible();
  await expect(toggle).toBeDisabled();
  // the Website tracking page only points to it
  const tracking = await visit(browser, world(), { path: PAGE }, extras(world()));
  await expect(tracking.getByRole('switch')).toHaveCount(0);
  await expect(tracking.getByRole('link', { name: 'Open the WhatsApp page' })).toBeVisible();
});

test('"Only buttons I mark" shows a copyable marked link, and a quiet live check points at the mode', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  await expect(page.locator('[data-part="marked-example"] code')).toContainText('data-crm-whatsapp');
  await expect(page.locator('[data-hint="marked-no-click"]')).toBeVisible();
  await expect(page.getByRole('radio', { name: /Just add the script/ })).toBeVisible();
  await expect(page.getByText('Recommended')).toBeVisible();
});

test('the page has no serious accessibility violation with the visitor ID setup and a test result showing', async ({ browser }) => {
  const w = world({
    sites: [website(1, { whatsapp: { mode: 'site_id', numbers: [], site_id: { source: 'cookie', name: '_site_vid', pattern: '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b' } } })],
  });
  const page = await visit(browser, w, { path: PAGE }, extras(w));
  await page.getByLabel('A made-up message').fill('Hi v_lq3x9a_k2m1');
  await page.getByRole('button', { name: 'Test pattern' }).click();
  await expect(page.locator('[data-test-result]')).toContainText('Found 1 ID');
  await expectNoSeriousViolations(page);
});

test('no website yet leads to Websites (or says who to ask); a person who may only look sees a read-only form; a refusal is one sentence', async ({ browser }) => {
  const none = await visit(browser, world({ sites: [] }), { path: PAGE }, {});
  await expect(none.getByText('Add a website first')).toBeVisible();
  await expect(none.getByRole('button', { name: 'Go to Websites' })).toBeVisible();
  const noRight = await visit(browser, world({ sites: [], may: false }), { path: PAGE }, {});
  await expect(noRight.getByText('Ask an administrator to add a website.')).toBeVisible();

  const w = world({ may: false });
  const reader = await visit(browser, w, { path: PAGE }, extras(w));
  await expect(reader.getByText('You can see these settings but not change them.')).toBeVisible();
  await expect(reader.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await expect(reader.getByRole('radio', { name: /Just add the script/ })).toBeDisabled();

  const refused = world({ readRefuse: { sites: refuse(403, 'forbidden', 'Forbidden') } });
  const denied = await visit(browser, refused, { path: PAGE }, { '/v1/integrations/whatsapp/chat-leads': json({ make_leads: true }) });
  await expect(denied.getByText('You do not have access to website tracking')).toBeVisible();
});
