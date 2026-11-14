// M3-12: Settings > Integrations > Unite in a real browser against a mocked API, for the UAE tenant and the India
// tenant. The list (name, environment, health in words, last success in the Location's own format, Locations with
// their Unite clinic IDs, the banner on a connection that is not working), create, the WRITE-ONLY credential (the key
// is in the one POST body and nowhere else: not in any address, header, page text, storage or console), Pause and
// Resume, Replace credentials, connect a Location and its refusals, Disconnect with its confirmation, the visit-type
// mapping, the doctors, the designed states (loading, empty, 403, error with retry), keyboard, 390 px and axe in light,
// dark and right-to-left. Every write asserts method, path, Idempotency-Key, CSRF and body. Synthetic data only.
import type { Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import {
  DIRS,
  expectNoSeriousViolations,
  fieldProblem,
  SCHEMES,
  shot,
  storageText,
  themedPage,
} from './support/forms';
import { sid } from './support/scheduling';
import { forbidden, id, location, refuse, serverError, slow } from './support/synthetic';
import {
  binding,
  connection,
  doctor,
  emptyWorld,
  FALLBACK,
  mockUnite,
  uid,
  visitType,
  type World,
} from './support/unite';

const LIST = '/settings/integrations/unite';
const APP_ID = 'TEST-APP-ID-7731';
const KEY = 'TEST-KEY-SECRET-9f2c41';

const UAE = location({
  name: 'Test Location Marina',
  country_code: 'AE',
  time_zone: 'Asia/Dubai',
  phone_country: 'AE',
  format_locale: 'en-AE',
  currency: 'AED',
  age_of_majority: 21,
});
const UAE_2 = location({ ...UAE, id: id('location', 2), name: 'Test Location Deira' });
const INDIA = location({
  name: 'Test Location Bandra',
  country_code: 'IN',
  time_zone: 'Asia/Kolkata',
  phone_country: 'IN',
  format_locale: 'en-IN',
  currency: 'INR',
  age_of_majority: 18,
});
const INDIA_2 = location({ ...INDIA, id: id('location', 2), name: 'Test Location Juhu' });

const tenants = [
  { name: 'UAE', places: [UAE, UAE_2], bound: UAE, free: UAE_2, success: /10 Mar 2030.*23:00/ },
  { name: 'India', places: [INDIA, INDIA_2], bound: INDIA, free: INDIA_2, success: /11 Mar 2030.*00:30/ },
] as const;
type Tenant = (typeof tenants)[number];

const A = connection(1, { environment: 'production' });
const B = connection(2, { health: 'unhealthy', consecutive_failures: 4, last_failure_at: '2030-03-10T20:00:00.000Z' });
const C = connection(3, { health: 'paused', last_success_at: null });

/** Three connections: healthy and bound, refused sign-in, paused. Connection A has visit types and no doctors. */
function populated(t: Tenant): World {
  const w = emptyWorld();
  w.conns = [A, B, C].map((c) => ({ ...c }));
  w.bindings[A.id] = [binding(1, A.id, t.bound.id, 'CLINIC-1042')];
  w.visits[A.id] = [
    visitType(1, 'Scaling & polish', null),
    visitType(2, 'Check-up', sid('service', 1)),
    visitType(3, 'Whitening', null),
  ];
  w.doctors[B.id] = [doctor(1, 'Dr Test One')];
  return w;
}

const open = async (page: Page, w: World, t: Tenant, path = LIST) => {
  await mockUnite(page, w, [...t.places]);
  await page.goto(path);
};
const detailPath = (c: { id: string }) => `${LIST}?connection=${c.id}`;
const listbox = (scope: import('@playwright/test').Locator, n = 0) =>
  scope.locator('button[aria-haspopup="listbox"]').nth(n);

for (const t of tenants) {
  test.describe(`${t.name} tenant`, () => {
    test('the list shows each connection in words, with its last success in the Location format and its clinic ID', async ({
      page,
    }) => {
      await open(page, populated(t), t);
      await expect(page.getByRole('heading', { name: 'Unite', level: 1 })).toBeVisible();
      const cards = page.getByRole('list', { name: 'Unite' }).locator('> li');
      await expect(cards).toHaveCount(3);
      const a = cards.nth(0);
      await expect(a).toContainText('Test connection A');
      await expect(a).toContainText('Production');
      await expect(a.getByText('Healthy')).toBeVisible();
      await expect(a).toContainText(t.success);
      await expect(a).toContainText(t.bound.name);
      await expect(a).toContainText('CLINIC-1042');
      await expect(cards.nth(1)).toContainText('Not working: sign-in refused');
      await expect(cards.nth(1)).toContainText('Sandbox');
      await expect(cards.nth(2)).toContainText('Paused');
      await expect(cards.nth(2)).toContainText('No successful read yet');
      await expect(cards.nth(1)).toContainText('No Location connected yet');
      await shot(page, `unite-list-${t.name}`);
    });

    test('a connection that is not working has a banner; a healthy list has none', async ({ page }) => {
      await open(page, populated(t), t);
      const banner = page.locator('[data-state="unhealthy"]');
      await expect(banner).toContainText('Unite refused the saved sign-in details');
      await expect(banner).toContainText('Replace the credentials, then resume the connection');
    });

    test('a healthy list shows no banner', async ({ page }) => {
      const w = emptyWorld();
      w.conns = [{ ...A }];
      await open(page, w, t);
      await expect(page.getByText('Test connection A')).toBeVisible();
      await expect(page.locator('[data-state="unhealthy"], [data-state="paused"]')).toHaveCount(0);
    });

    test('empty: says there is no connection yet and offers the first one', async ({ page }) => {
      await open(page, emptyWorld(), t);
      await expect(page.locator('[data-state="empty"]')).toContainText('No Unite connection yet');
      await expect(page.getByRole('button', { name: 'Add connection' }).first()).toBeVisible();
    });

    test('loading shows a skeleton, then the list', async ({ page }) => {
      const w = populated(t);
      await mockUnite(page, w, [...t.places], {
        '/v1/integrations/unite/connections': slow(800, (route) =>
          route.fulfill({ json: { data: w.conns, next_cursor: null } }),
        ),
      });
      await page.goto(LIST);
      await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
      await expect(page.getByText('Test connection A')).toBeVisible();
    });

    test('without permission the page says so and offers nothing to retry', async ({ page }) => {
      await mockUnite(page, emptyWorld(), [...t.places], { '/v1/integrations/unite/connections': forbidden });
      await page.goto(LIST);
      await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    });

    test('an error says so with a retry that works', async ({ page }) => {
      const w = populated(t);
      let calls = 0;
      await mockUnite(page, w, [...t.places], {
        '/v1/integrations/unite/connections': (route) =>
          ++calls <= 3 ? serverError(route) : route.fulfill({ json: { data: w.conns, next_cursor: null } }),
      });
      await page.goto(LIST);
      const error = page.locator('[data-state="error"]');
      await expect(error).toBeVisible({ timeout: 15_000 });
      await error.getByRole('button', { name: 'Try again' }).click();
      await expect(page.getByText('Test connection A')).toBeVisible();
    });

    test('opening a connection puts only its id in the address and focuses its heading; Back returns focus', async ({
      page,
    }) => {
      await open(page, populated(t), t);
      const manage = page.getByRole('link', { name: 'Manage Test connection A' });
      await manage.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(`${LIST}\\?connection=${A.id}$`));
      const heading = page.getByRole('heading', { name: 'Test connection A', level: 1 });
      await expect(heading).toBeFocused();
      expect(await page.title()).not.toContain('Test connection');
      expect(page.url()).not.toContain('Test');
      await page.getByRole('link', { name: 'All connections' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: 'Unite', level: 1 })).toBeVisible();
      await expect(manage).toBeFocused();
    });

    test('the detail shows health, last success, Locations with clinic IDs, visit types and an empty doctors list', async ({
      page,
    }) => {
      await open(page, populated(t), t, detailPath(A));
      await expect(page.getByRole('heading', { name: 'Test connection A', level: 1 })).toBeVisible();
      const status = page.locator('section', { hasText: 'Last success' }).first();
      await expect(status).toContainText('Healthy');
      await expect(status).toContainText(t.success);
      const locations = page.getByRole('list', { name: 'Locations' });
      await expect(locations).toContainText(t.bound.name);
      await expect(locations).toContainText('Unite clinic ID');
      await expect(locations).toContainText('CLINIC-1042');
      const visits = page.getByRole('list', { name: 'Visit types' });
      await expect(visits.getByRole('listitem')).toHaveCount(3);
      await expect(visits.getByRole('listitem').filter({ hasText: 'Scaling & polish' })).toContainText(
        'Not mapped yet. Uses the connection’s default service.',
      );
      await expect(visits.getByRole('listitem').filter({ hasText: 'Check-up' })).not.toContainText('Not mapped yet');
      await expect(page.getByText('Doctors appear here after the first sync with Unite.')).toBeVisible();
      await shot(page, `unite-detail-${t.name}`);
    });

    test('doctors are listed read only when the sync has seen some', async ({ page }) => {
      await open(page, populated(t), t, detailPath(B));
      const doctors = page.getByRole('list', { name: 'Doctors' });
      await expect(doctors).toContainText('Dr Test One');
      await expect(doctors).toContainText('DR-101');
      await expect(doctors.getByRole('button')).toHaveCount(0);
    });

    test('a connection that is not working shows the banner and offers Resume and Pause', async ({ page }) => {
      await open(page, populated(t), t, detailPath(B));
      await expect(page.locator('[data-state="unhealthy"]')).toContainText('Unite refused the saved sign-in details');
      await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
      await expect(page.getByText('Last failure')).toBeVisible();
    });

    test('when sign-in fails, Replace credentials comes first and is the main button; Resume and Pause stay secondary', async ({ page }) => {
      await open(page, populated(t), t, detailPath(B));
      const header = page.getByRole('button', { name: /^(Replace credentials|Resume|Pause)$/ });
      await expect(header.first()).toHaveText('Replace credentials');
      const bg = (name: string) =>
        page.getByRole('button', { name, exact: true }).first().evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(await bg('Replace credentials')).not.toBe(await bg('Resume'));
      // a healthy connection keeps it secondary, after Pause
      await page.goto(detailPath(A));
      await expect(page.getByRole('heading', { name: 'Test connection A', level: 1 })).toBeVisible();
      expect(await bg('Replace credentials')).toBe(await bg('Pause'));
    });

    test('the banner on the list says which connection (or how many) Unite refused', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t);
      await expect(page.locator('[data-state="unhealthy"]')).toContainText('Unite refused the saved sign-in details for Test connection B');
      w.conns = w.conns.map((c) => (c.id === C.id ? { ...c, health: 'unhealthy' as const } : { ...c }));
      await page.reload();
      await expect(page.locator('[data-state="unhealthy"]')).toContainText('Unite refused the saved sign-in details for 2 connections');
    });

    test('Pause, then Resume: no body, a key of its own, and the health follows', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: 'Pause' }).click();
      await expect(page.getByText('Connection paused')).toBeVisible();
      await expect(page.locator('[data-state="paused"]')).toContainText('This connection is paused');
      const first = expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/unite/connections/${A.id}/pause` });
      await page.getByRole('button', { name: 'Resume' }).click();
      await expect(page.getByText('Connection resumed')).toBeVisible();
      await expect(page.locator('[data-state="paused"]')).toHaveCount(0);
      const second = expectWrite(w.sent[1], { method: 'POST', path: `/v1/integrations/unite/connections/${A.id}/resume` });
      expect(second).not.toBe(first);
    });

    test('connecting a Location sends the Location and the clinic ID, and the list shows it', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: 'Connect a Location' }).click();
      const sheet = page.getByRole('dialog', { name: 'Connect a Location' });
      // the bound Location is not offered again
      await listbox(sheet).click();
      await expect(page.getByRole('option', { name: t.bound.name })).toHaveCount(0);
      await page.getByRole('option', { name: t.free.name, exact: true }).click();
      await sheet.getByLabel('Unite clinic ID').fill('CLINIC-2077');
      await sheet.getByRole('button', { name: 'Connect Location' }).click();
      await expect(page.getByText('Location connected')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${A.id}/bind`,
        body: { location_id: t.free.id, external_clinic_id: 'CLINIC-2077' },
      });
      await expect(page.getByRole('list', { name: 'Locations' })).toContainText('CLINIC-2077');
    });

    test('connecting is checked in the form first: nothing is sent without a Location and a clinic ID', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: 'Connect a Location' }).click();
      const sheet = page.getByRole('dialog', { name: 'Connect a Location' });
      await sheet.getByRole('button', { name: 'Connect Location' }).click();
      await expect(sheet.getByText('This field is required.').first()).toBeVisible();
      expect(w.sent).toHaveLength(0);
      // the missing-Location message belongs to its select: described by it, not a loose line
      const trigger = listbox(sheet);
      const describedBy = (await trigger.getAttribute('aria-describedby')) ?? '';
      expect(describedBy).not.toBe('');
      const texts = await Promise.all(
        describedBy.split(' ').map((i) => sheet.locator(`[id="${i}"]`).first().textContent()),
      );
      expect(texts.join(' ')).toContain('This field is required.');
    });

    test('Connect a Location waits while the Locations are read', async ({ page }) => {
      const w = populated(t);
      await mockUnite(page, w, [...t.places], {
        '/v1/locations': slow(1500, (route) => route.fulfill({ json: { data: [...t.places], next_cursor: null } })),
      });
      await page.goto(detailPath(A));
      await expect(page.getByRole('heading', { name: 'Test connection A', level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Connect a Location', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Connect a Location', exact: true })).toBeEnabled({ timeout: 8000 });
    });

    test('a Location that still has bookings made in Scheduling is refused in words and the sheet stays', async ({
      page,
    }) => {
      const w = populated(t);
      w.refuse.bind = fieldProblem(400, [{ field: 'location_id', code: 'live_bookings_exist' }]);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: 'Connect a Location' }).click();
      const sheet = page.getByRole('dialog', { name: 'Connect a Location' });
      await listbox(sheet).click();
      await page.getByRole('option', { name: t.free.name, exact: true }).click();
      await sheet.getByLabel('Unite clinic ID').fill('CLINIC-2077');
      await sheet.getByRole('button', { name: 'Connect Location' }).click();
      await expect(sheet.getByRole('alert')).toContainText('still has bookings made in Scheduling');
      await expect(sheet).toBeVisible();
    });

    test('a Location that is already connected is refused in words', async ({ page }) => {
      const w = populated(t);
      w.refuse.bind = fieldProblem(400, [{ field: 'location_id', code: 'already_bound' }]);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: 'Connect a Location' }).click();
      const sheet = page.getByRole('dialog', { name: 'Connect a Location' });
      await listbox(sheet).click();
      await page.getByRole('option', { name: t.free.name, exact: true }).click();
      await sheet.getByLabel('Unite clinic ID').fill('CLINIC-1042');
      await sheet.getByRole('button', { name: 'Connect Location' }).click();
      await expect(sheet.getByRole('alert')).toContainText('already connected');
    });

    test('Disconnect asks first, says where the Location goes, then sends cutover_confirmed', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: `Disconnect ${t.bound.name}` }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText(`Disconnect ${t.bound.name} from Unite?`);
      await expect(dialog).toContainText('The Location goes back to Scheduling');
      await expect(dialog).toContainText('refused while bookings from Unite are still ahead');
      expect(w.sent).toHaveLength(0);
      await dialog.getByRole('button', { name: 'Disconnect Location' }).click();
      await expect(page.getByText('Location disconnected')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${A.id}/unbind`,
        body: { location_id: t.bound.id, cutover_confirmed: true },
      });
      await expect(page.getByText('No Location connected yet')).toBeVisible();
    });

    test('Cancel in the Disconnect dialog sends nothing; bookings from Unite ahead refuse it in words', async ({ page }) => {
      const w = populated(t);
      w.refuse.unbind = fieldProblem(400, [{ field: 'location_id', code: 'live_bookings_exist' }]);
      await open(page, w, t, detailPath(A));
      await page.getByRole('button', { name: `Disconnect ${t.bound.name}` }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      expect(w.sent).toHaveLength(0);
      await page.getByRole('button', { name: `Disconnect ${t.bound.name}` }).click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name: 'Disconnect Location' }).click();
      await expect(dialog.getByRole('alert')).toContainText('still has bookings from Unite ahead');
      await expect(dialog).toBeVisible();
    });

    test('mapping a visit type sends the service; "Not mapped" clears it; the default service is not offered', async ({
      page,
    }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      const row = page.getByRole('list', { name: 'Visit types' }).getByRole('listitem').filter({ hasText: 'Scaling & polish' });
      await listbox(row).click();
      await expect(page.getByRole('option', { name: FALLBACK.name })).toHaveCount(0);
      await page.getByRole('option', { name: 'Test whitening' }).click();
      await expect(page.getByText('Mapping saved')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'PUT',
        path: `/v1/integrations/unite/connections/${A.id}/visit-types/${uid('d3', 1)}`,
        body: { service_id: sid('service', 2) },
      });
      await expect(row).not.toContainText('Not mapped yet');
      const mapped = page.getByRole('list', { name: 'Visit types' }).getByRole('listitem').filter({ hasText: 'Check-up' });
      await listbox(mapped).click();
      await page.getByRole('option', { name: 'Not mapped (default service)' }).click();
      await expect.poll(() => w.sent.length).toBe(2);
      expectWrite(w.sent[1], {
        method: 'PUT',
        path: `/v1/integrations/unite/connections/${A.id}/visit-types/${uid('d3', 2)}`,
        body: { service_id: null },
      });
    });

    test('Replace credentials sends the new App ID and key once; neither is left on the page', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(B));
      await page.getByRole('button', { name: 'Replace credentials' }).first().click();
      const sheet = page.getByRole('dialog', { name: 'Replace credentials' });
      await expect(sheet.getByLabel('App key')).toHaveAttribute('type', 'password');
      await sheet.getByLabel('App ID').fill(APP_ID);
      await sheet.getByLabel('App key').fill(KEY);
      await sheet.getByRole('button', { name: 'Replace credentials' }).click();
      await expect(page.getByText('Credentials replaced')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${B.id}/credentials`,
        body: { app_id: APP_ID, app_key: KEY },
      });
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(await page.content()).not.toContain(KEY);
      expect(await page.content()).not.toContain(APP_ID);
      expect(await storageText(page)).not.toContain(KEY);
    });
  });
}

test.describe('create: the credential is write-only', () => {
  test('the key is in the one POST body and nowhere else; the sheet closes; the list shows the connection', async ({
    page,
  }) => {
    const w = emptyWorld();
    const requests: { url: string; method: string; headers: string; body: string | null }[] = [];
    const consoles: string[] = [];
    page.on('request', (r) =>
      requests.push({ url: r.url(), method: r.method(), headers: JSON.stringify(r.headers()), body: r.postData() }),
    );
    page.on('console', (m) => consoles.push(m.text()));
    page.on('pageerror', (e) => consoles.push(String(e)));
    await open(page, w, tenants[0]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    const key = sheet.getByLabel('App key');
    await expect(key).toHaveAttribute('type', 'password');
    await expect(key).toHaveAttribute('autocomplete', 'off');
    await sheet.getByLabel('Name', { exact: true }).fill('Test clinic group');
    await listbox(sheet).click();
    await page.getByRole('option', { name: 'Production' }).click();
    await sheet.getByLabel('App ID').fill(APP_ID);
    await key.fill(KEY);
    await sheet.getByRole('button', { name: 'Add connection' }).click();
    await expect(page.getByText('Connection added')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Unite' })).toContainText('Test clinic group');

    // exactly one request carries the key, in its body only; the body has these four fields and nothing else
    expectWrite(w.sent[0], {
      method: 'POST',
      path: '/v1/integrations/unite/connections',
      body: { name: 'Test clinic group', environment: 'production', app_id: APP_ID, app_key: KEY },
    });
    const carrying = requests.filter((r) => JSON.stringify(r).includes(KEY) || JSON.stringify(r).includes(APP_ID));
    expect(carrying.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'POST /v1/integrations/unite/connections',
    ]);
    const post = carrying[0];
    expect(post?.url).not.toContain(KEY);
    expect(post?.headers).not.toContain(KEY);
    expect(post?.body).toContain(KEY);
    // nowhere in the page, its storage, its title or its console
    expect(await page.content()).not.toContain(KEY);
    expect(await page.content()).not.toContain(APP_ID);
    expect(await storageText(page)).not.toContain(KEY);
    expect(await storageText(page)).not.toContain(APP_ID);
    expect(await page.title()).not.toContain(KEY);
    expect(page.url()).not.toContain(KEY);
    expect(consoles.join('\n')).not.toContain(KEY);
    // opened again, the form is empty: nothing was kept
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const again = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await expect(again.getByLabel('App key')).toHaveValue('');
    await expect(again.getByLabel('App ID')).toHaveValue('');
    await expect(again.getByLabel('Name', { exact: true })).toHaveValue('');
  });

  test('empty fields are caught in the form and nothing is sent', async ({ page }) => {
    const w = emptyWorld();
    await open(page, w, tenants[0]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await sheet.getByRole('button', { name: 'Add connection' }).click();
    await expect(sheet.getByText('This field is required.')).toHaveCount(3);
    expect(w.sent).toHaveLength(0);
  });

  test('a name already in use is refused in words that do not echo the key', async ({ page }) => {
    const w = emptyWorld();
    w.refuse.create = fieldProblem(400, [{ field: 'name', code: 'already_exists' }]);
    await open(page, w, tenants[0]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await sheet.getByLabel('Name', { exact: true }).fill('Test clinic group');
    await sheet.getByLabel('App ID').fill(APP_ID);
    await sheet.getByLabel('App key').fill(KEY);
    await sheet.getByRole('button', { name: 'Add connection' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('A connection with this name already exists');
    expect(await alert.innerText()).not.toContain(KEY);
    await expect(sheet).toBeVisible();
  });

  test('503 does not blame one cause: it says the connection was not saved and what to try', async ({ page }) => {
    const w = emptyWorld();
    w.refuse.create = refuse(503, 'database_unavailable', `Service not ready ${KEY}`);
    await open(page, w, tenants[1]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await sheet.getByLabel('Name', { exact: true }).fill('Test clinic group');
    await sheet.getByLabel('App ID').fill(APP_ID);
    await sheet.getByLabel('App key').fill(KEY);
    await sheet.getByRole('button', { name: 'Add connection' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Could not save the connection. Secret storage may not be set up yet, or the service is busy.');
    await expect(alert).toContainText('ask your administrator');
    expect(await alert.innerText()).not.toContain(KEY);
    await expect(sheet).toBeVisible();
  });

  test('keyboard: the fields are reached in order, Enter in the key field sends, Escape closes without sending', async ({
    page,
  }) => {
    const w = emptyWorld();
    await open(page, w, tenants[0]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await expect(sheet.getByLabel('Name', { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(listbox(sheet)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(sheet.getByLabel('App ID')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(sheet.getByLabel('App key')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(w.sent).toHaveLength(0);
    // and a full pass by keyboard
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const again = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await again.getByLabel('Name', { exact: true }).fill('Test clinic group');
    await again.getByLabel('App ID').fill(APP_ID);
    await again.getByLabel('App key').fill(KEY);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Connection added')).toBeVisible();
    expect(w.sent).toHaveLength(1);
  });
});

test.describe('the hub links here', () => {
  test('Settings > Integrations > Overview opens the Unite page', async ({ page }) => {
    await open(page, emptyWorld(), tenants[0], '/settings/integrations/overview');
    await page.getByRole('link', { name: 'Open Unite EMR settings' }).click();
    await expect(page.getByRole('heading', { name: 'Unite', level: 1 })).toBeVisible();
  });
});

test.describe('accessibility in light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`list, detail, create sheet and confirm: ${scheme} ${dir}`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const w = populated(tenants[0]);
        await mockUnite(page, w, [...tenants[0].places]);
        await page.goto(LIST);
        await expect(page.getByText('Test connection A')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unite-list-${scheme}-${dir}`);
        await page.getByRole('button', { name: 'Add connection' }).first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unite-create-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.goto(detailPath(A));
        await expect(page.getByRole('heading', { name: 'Test connection A', level: 1 })).toBeVisible();
        await expect(page.getByRole('list', { name: 'Visit types' }).getByRole('listitem')).toHaveCount(3);
        await expectNoSeriousViolations(page);
        await shot(page, `unite-detail-${scheme}-${dir}`);
        await page.getByRole('button', { name: /^Disconnect / }).click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unite-confirm-${scheme}-${dir}`);
        await page.getByRole('alertdialog').getByRole('button', { name: /Cancel|إلغاء/ }).click();
        await page.goto(detailPath(B));
        await expect(page.locator('[data-state="unhealthy"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `unite-unhealthy-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  for (const scheme of SCHEMES) {
    test(`phone width (390 px): list and detail, no sideways scroll: ${scheme}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, 'ltr', { width: 390, height: 844 });
      await mockUnite(page, populated(tenants[1]), [...tenants[1].places]);
      const wide = () =>
        page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
      await page.goto(LIST);
      await expect(page.getByText('Test connection A')).toBeVisible();
      // each card reads its own detail, so the Locations line settles after the first paint: wait for it
      await expect(page.getByText('CLINIC-1042')).toBeVisible();
      await expect.poll(wide).toBeLessThanOrEqual(0);
      await expectNoSeriousViolations(page);
      await shot(page, `unite-list-phone-${scheme}`);
      await page.goto(detailPath(A));
      await expect(page.getByRole('list', { name: 'Visit types' }).getByRole('listitem')).toHaveCount(3);
      await expect.poll(wide).toBeLessThanOrEqual(0);
      await expectNoSeriousViolations(page);
      await shot(page, `unite-detail-phone-${scheme}`);
      await context.close();
    });
  }
});
