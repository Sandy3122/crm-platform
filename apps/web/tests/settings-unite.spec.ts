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
const TOKEN = 'TEST-FIRST-TOKEN-b83e5a';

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
  { name: 'UAE', places: [UAE, UAE_2], bound: UAE, free: UAE_2, success: /10 Mar 2030.*23:00/, next: /11 Mar 2030.*08:00/, zone: { city: 'Dubai', offset: 'GMT+4' } },
  { name: 'India', places: [INDIA, INDIA_2], bound: INDIA, free: INDIA_2, success: /11 Mar 2030.*00:30/, next: /11 Mar 2030.*09:30/, zone: { city: 'Kolkata', offset: 'GMT+5:30' } },
] as const;
type Tenant = (typeof tenants)[number];

const A = connection(1, { environment: 'production' });
// A leaves the sync fields out (the defaults: every few minutes); B syncs at set times on weekdays; C is manual
const B = connection(2, {
  health: 'unhealthy',
  consecutive_failures: 4,
  last_failure_at: '2030-03-10T20:00:00.000Z',
  sync_mode: 'scheduled',
  sync_times: ['08:00', '18:30'],
  sync_days: [1, 2, 3, 4, 5],
});
const C = connection(3, { health: 'paused', last_success_at: null, sync_mode: 'manual' });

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

/** Every finite animation on the page has ended (a sheet slides in, a dialog fades): a shot is taken at rest. */
const settled = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
const snap = async (page: Page, name: string) => {
  await settled(page);
  await shot(page, name);
};

const open = async (page: Page, w: World, t: Tenant, path = LIST) => {
  await mockUnite(page, w, [...t.places]);
  await page.goto(path);
};
/** A radio is chosen by pressing its label, a day by pressing the label of its checkbox (the inputs are visually hidden). */
const pick = (panel: import('@playwright/test').Locator, name: string) =>
  panel.locator('label').filter({ hasText: name }).first().click();
const setDay = async (panel: import('@playwright/test').Locator, day: string, on: boolean) => {
  if ((await panel.getByRole('checkbox', { name: day }).isChecked()) !== on) await pick(panel, day);
};
const syncPanel = (page: Page) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name: 'When to sync', level: 2 }) });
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
      await expect(a).toContainText('Production: real clinic data');
      await expect(a.getByText('Healthy')).toBeVisible();
      await expect(a).toContainText(t.success);
      await expect(a).toContainText(t.bound.name);
      await expect(a).toContainText('CLINIC-1042');
      await expect(cards.nth(1)).toContainText('Not working: sign-in refused');
      await expect(cards.nth(1)).toContainText('Sandbox: test data only');
      await expect(cards.nth(2)).toContainText('Paused');
      await expect(cards.nth(2)).toContainText('No successful read yet');
      await expect(cards.nth(1)).toContainText('No Location connected yet');
      await snap(page, `unite-list-${t.name}`);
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
      const status = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Status', level: 2 }) });
      await expect(status).toContainText('Healthy');
      // the last time is said once, in the sync panel, not twice
      await expect(status).not.toContainText('Last success');
      await expect(syncPanel(page).locator('dl')).toContainText(t.success);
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
      await snap(page, `unite-detail-${t.name}`);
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

    test('Replace credentials: the first token is optional, masked, sent only when typed, and never left behind', async ({
      page,
    }) => {
      const w = populated(t);
      const seen: string[] = [];
      page.on('request', (r) => {
        if (JSON.stringify([r.url(), r.headers()]).includes(TOKEN)) seen.push(r.url());
      });
      page.on('console', (m) => {
        if (m.text().includes(TOKEN)) seen.push('console');
      });
      await open(page, w, t, detailPath(B));
      await page.getByRole('button', { name: 'Replace credentials' }).first().click();
      const sheet = page.getByRole('dialog', { name: 'Replace credentials' });
      const token = sheet.getByLabel('First token (optional)');
      await expect(token).toHaveAttribute('type', 'password');
      await expect(token).toHaveAttribute('autocomplete', 'off');
      await expect(token).not.toHaveAttribute('required', /.*/);
      await expect(sheet).toContainText('Most connections do not need it');
      // left empty: it is not in the body at all
      await sheet.getByLabel('App ID').fill(APP_ID);
      await sheet.getByLabel('App key').fill(KEY);
      await sheet.getByRole('button', { name: 'Replace credentials' }).click();
      await expect(page.getByText('Credentials replaced')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${B.id}/credentials`,
        body: { app_id: APP_ID, app_key: KEY },
      });
      // typed: it is in the body, once, with the other two
      await page.getByRole('button', { name: 'Replace credentials' }).first().click();
      const again = page.getByRole('dialog', { name: 'Replace credentials' });
      await expect(again.getByLabel('First token (optional)')).toHaveValue('');
      await again.getByLabel('App ID').fill(APP_ID);
      await again.getByLabel('App key').fill(KEY);
      await again.getByLabel('First token (optional)').fill(TOKEN);
      await again.getByRole('button', { name: 'Replace credentials' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expectWrite(w.sent[1], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${B.id}/credentials`,
        body: { app_id: APP_ID, app_key: KEY, initial_token: TOKEN },
      });
      expect(await page.content()).not.toContain(TOKEN);
      expect(await storageText(page)).not.toContain(TOKEN);
      expect(await page.title()).not.toContain(TOKEN);
      expect(page.url()).not.toContain(TOKEN);
      expect(seen).toEqual([]);
      // closed without saving: nothing is kept either
      await page.getByRole('button', { name: 'Replace credentials' }).first().click();
      const third = page.getByRole('dialog', { name: 'Replace credentials' });
      await third.getByLabel('First token (optional)').fill(TOKEN);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(await page.content()).not.toContain(TOKEN);
      await page.getByRole('button', { name: 'Replace credentials' }).first().click();
      await expect(
        page.getByRole('dialog', { name: 'Replace credentials' }).getByLabel('First token (optional)'),
      ).toHaveValue('');
      expect(w.sent).toHaveLength(2);
    });

    test('create: the environment is told in words, the sandbox sentence shows only for a sandbox, the first token is sent only when typed', async ({
      page,
    }) => {
      const w = emptyWorld();
      // the first token is watched like the key: in no address, header or console line, only in the one body
      const seen: string[] = [];
      page.on('request', (r) => {
        if (JSON.stringify([r.url(), r.headers()]).includes(TOKEN)) seen.push(r.url());
      });
      page.on('console', (m) => {
        if (m.text().includes(TOKEN)) seen.push('console');
      });
      await open(page, w, t);
      await page.getByRole('button', { name: 'Add connection' }).first().click();
      const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
      await expect(sheet.getByText('Sandbox: test data only')).toBeVisible();
      // the sentence is the Environment select's description, so a screen reader hears it with the choice
      const sandboxNote = 'Unite’s test system has “prod” in its web address. That is expected. The CRM asks Unite whether this is a test connection and stops if it is not.';
      await expect(sheet).toContainText(sandboxNote);
      const describedBy = (await listbox(sheet).getAttribute('aria-describedby')) ?? '';
      const heard = await Promise.all(
        describedBy.split(' ').filter(Boolean).map((i) => sheet.locator(`[id="${i}"]`).first().textContent()),
      );
      expect(heard.join(' ')).toContain(sandboxNote);
      await snap(page, `unite-create-sandbox-${t.name}`);
      await listbox(sheet).click();
      await page.getByRole('option', { name: 'Production' }).click();
      await expect(sheet.getByText('Production: real clinic data')).toBeVisible();
      await expect(sheet).not.toContainText('has “prod” in its web address');
      await expect(sheet).toContainText('Production reads and changes real clinic data.');
      await listbox(sheet).click();
      await page.getByRole('option', { name: 'Sandbox' }).click();
      await sheet.getByLabel('Name', { exact: true }).fill('Test clinic group');
      await sheet.getByLabel('App ID').fill(APP_ID);
      await sheet.getByLabel('App key').fill(KEY);
      const token = sheet.getByLabel('First token (optional)');
      await expect(token).toHaveAttribute('type', 'password');
      await expect(token).toHaveAttribute('autocomplete', 'off');
      await token.fill(TOKEN);
      await snap(page, `unite-create-token-${t.name}`);
      await sheet.getByRole('button', { name: 'Add connection' }).click();
      await expect(page.getByText('Connection added')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: '/v1/integrations/unite/connections',
        body: { name: 'Test clinic group', environment: 'sandbox', app_id: APP_ID, app_key: KEY, initial_token: TOKEN },
      });
      expect(await page.content()).not.toContain(TOKEN);
      expect(await storageText(page)).not.toContain(TOKEN);
      expect(await page.title()).not.toContain(TOKEN);
      expect(page.url()).not.toContain(TOKEN);
      expect(seen).toEqual([]);
      await page.getByRole('button', { name: 'Add connection' }).first().click();
      await expect(
        page.getByRole('dialog', { name: 'Add a Unite connection' }).getByLabel('First token (optional)'),
      ).toHaveValue('');
    });

    /* ---- When to sync ---- */

    test('When to sync: the default is every few minutes; last and next sync are in the Location format', async ({
      page,
    }) => {
      await open(page, populated(t), t, detailPath(A));
      const panel = syncPanel(page);
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('radio', { name: 'Every few minutes' })).toBeChecked();
      await expect(panel.getByRole('radio')).toHaveCount(3);
      await expect(panel).toContainText('Checks Unite every few minutes. This is the default.');
      await expect(panel).toContainText('Nothing is read from Unite until you press Sync now.');
      await expect(panel.getByText('At set times', { exact: true })).toBeVisible();
      // each explanation is tied to its choice
      const described = await panel.getByRole('radio', { name: 'At set times' }).getAttribute('aria-describedby');
      const scheduledHelp = (await panel.locator(`[id="${described}"]`).textContent()) ?? '';
      expect(scheduledHelp).toContain('in each Location’s own time zone');
      expect(scheduledHelp).toContain('Between syncs, changes made in Unite (new or moved bookings) do not show in the CRM yet.');
      // a less frequent schedule is said to make the copy older, more strongly for manual
      const manualId = await panel.getByRole('radio', { name: 'Only when you press Sync now' }).getAttribute('aria-describedby');
      const manualHelp = (await panel.locator(`[id="${manualId}"]`).textContent()) ?? '';
      expect(manualHelp).toContain('the copy only gets older');
      // no times or days until the choice needs them
      await expect(panel.getByLabel('Time 1', { exact: true })).toHaveCount(0);
      await expect(panel.getByRole('checkbox')).toHaveCount(0);
      const facts = panel.locator('dl');
      await expect(facts).toContainText('Last synced');
      await expect(facts).toContainText(t.success);
      await expect(facts).toContainText('Next sync');
      await expect(facts).toContainText(t.next);
      await expect(facts).toContainText('Every few minutes');
      await panel.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await snap(page, `unite-sync-default-${t.name}`);
    });

    test('When to sync: at set times sends the times sorted and the days chosen, and the facts follow', async ({
      page,
    }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      const panel = syncPanel(page);
      await pick(panel, 'At set times');
      // seven days, Monday first, all on; one empty time to fill
      const days = panel.getByRole('checkbox');
      await expect(days).toHaveCount(7);
      expect(await days.evaluateAll((els) => els.map((e) => (e.closest('label') as HTMLElement).innerText.trim()))).toEqual(
        ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
      );
      for (let i = 0; i < 7; i++) await expect(days.nth(i)).toBeChecked();
      const first = panel.getByLabel('Time 1', { exact: true });
      await first.fill('18:30');
      await panel.getByRole('button', { name: 'Add a time' }).click();
      // Add moves focus to the new field; "8:00" is written as 08:00 when the field is left
      const second = panel.getByLabel('Time 2', { exact: true });
      await expect(second).toBeFocused();
      await second.fill('8:00');
      await second.blur();
      await expect(second).toHaveValue('08:00');
      await setDay(panel, 'Saturday', false);
      await setDay(panel, 'Sunday', false);
      await panel.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await snap(page, `unite-sync-scheduled-${t.name}`);
      await panel.getByRole('button', { name: 'Save schedule' }).click();
      await expect(page.getByText('Sync schedule saved')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${A.id}/sync-schedule`,
        body: { mode: 'scheduled', times: ['08:00', '18:30'], days: [1, 2, 3, 4, 5] },
      });
      await expect(panel.locator('dl')).toContainText('Syncs at 08:00 and 18:30, Mon to Fri');
      // focus stayed on the button that was pressed
      await expect(panel.getByRole('button', { name: 'Save schedule' })).toBeFocused();
    });

    test('When to sync: "only when you press Sync now" sends the mode alone; the next sync says so', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      const panel = syncPanel(page);
      await pick(panel, 'Only when you press Sync now');
      await panel.getByRole('button', { name: 'Save schedule' }).click();
      await expect(page.getByText('Sync schedule saved')).toBeVisible();
      expectWrite(w.sent[0], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${A.id}/sync-schedule`,
        body: { mode: 'manual' },
      });
      await expect(panel.locator('dl').getByText('Only when you press Sync now', { exact: true }).first()).toBeVisible();
      await expect(panel.locator('dl')).not.toContainText(t.next);
      // and back to every few minutes: the mode alone again
      await pick(panel, 'Every few minutes');
      await panel.getByRole('button', { name: 'Save schedule' }).click();
      await expect.poll(() => w.sent.length).toBe(2);
      expectWrite(w.sent[1], {
        method: 'POST',
        path: `/v1/integrations/unite/connections/${A.id}/sync-schedule`,
        body: { mode: 'continuous' },
      });
      await expect(panel.locator('dl')).toContainText('Every few minutes');
    });

    test('Sync now: no body, a key, a confirmation; focus stays on the button', async ({ page }) => {
      const w = populated(t);
      await open(page, w, t, detailPath(A));
      const panel = syncPanel(page);
      const button = panel.getByRole('button', { name: 'Sync now' });
      await button.click();
      // said once, in the status line (no toast on top of it)
      await expect(panel.getByRole('status').filter({ hasText: 'Sync started' })).toContainText(
        'New data from Unite arrives over the next few minutes',
      );
      await expect(page.getByText('Sync started', { exact: true })).toHaveCount(0);
      expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/unite/connections/${A.id}/sync-now` });
      await expect(button).toBeFocused();
    });

    test('Sync now is offered in every mode (a healthy connection with a Location)', async ({ page }) => {
      const w = populated(t);
      w.conns = w.conns.map((c) => ({ ...c, health: 'healthy' as const, consecutive_failures: 0 }));
      w.bindings[B.id] = [binding(2, B.id, t.bound.id, 'CLINIC-2')];
      w.bindings[C.id] = [binding(3, C.id, t.bound.id, 'CLINIC-3')];
      await open(page, w, t, detailPath(C));
      await expect(syncPanel(page).getByRole('radio', { name: 'Only when you press Sync now' })).toBeChecked();
      await expect(syncPanel(page).getByRole('button', { name: 'Sync now' })).toBeEnabled();
      await page.goto(detailPath(B));
      await expect(syncPanel(page).getByRole('radio', { name: 'At set times' })).toBeChecked();
      await expect(syncPanel(page).getByRole('button', { name: 'Sync now' })).toBeEnabled();
      await page.goto(detailPath(A));
      await expect(syncPanel(page).getByRole('radio', { name: 'Every few minutes' })).toBeChecked();
      await expect(syncPanel(page).getByRole('button', { name: 'Sync now' })).toBeEnabled();
    });

    test('the time zone is named when a Location is bound: in the times help, the facts and the list card', async ({ page }) => {
      const w = populated(t);
      w.conns = w.conns.map((c) => (c.id === A.id ? { ...c, sync_mode: 'scheduled' as const, sync_times: ['08:00'], sync_days: [1, 2, 3, 4, 5, 6, 7] } : c));
      await open(page, w, t, detailPath(A));
      const panel = syncPanel(page);
      await expect(panel.locator('dl')).toContainText(`Syncs at 08:00 (${t.zone.city} time)`);
      await expect(panel.getByLabel('Time 1', { exact: true })).toBeVisible();
      const help = panel.locator('fieldset');
      await expect(help).toContainText(`Times are in ${t.zone.city} time (${t.zone.offset}).`);
      await expect(help).not.toContainText('Each Location uses its own time zone');
      await page.goto(LIST);
      await expect(page.getByRole('list', { name: 'Unite' }).locator('> li').nth(0)).toContainText(`Syncs at 08:00 (${t.zone.city} time)`);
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

  test('a refusal of the first token is shown on that field, in words, and the token is not echoed', async ({ page }) => {
    const w = emptyWorld();
    w.refuse.create = fieldProblem(400, [{ field: 'initial_token', code: 'invalid' }]);
    const seen: string[] = [];
    page.on('console', (m) => {
      if (m.text().includes(TOKEN)) seen.push('console');
    });
    await open(page, w, tenants[0]);
    await page.getByRole('button', { name: 'Add connection' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Add a Unite connection' });
    await sheet.getByLabel('Name', { exact: true }).fill('Test clinic group');
    await sheet.getByLabel('App ID').fill(APP_ID);
    await sheet.getByLabel('App key').fill(KEY);
    const token = sheet.getByLabel('First token (optional)');
    await token.fill(TOKEN);
    await sheet.getByRole('button', { name: 'Add connection' }).click();
    await expect(token).toHaveAttribute('aria-invalid', 'true');
    await expect(token).toBeFocused();
    const describedBy = (await token.getAttribute('aria-describedby')) ?? '';
    const heard = await Promise.all(
      describedBy.split(' ').filter(Boolean).map((i) => sheet.locator(`[id="${i}"]`).first().textContent()),
    );
    expect(heard.join(' ')).toContain('This value is not valid. Check it and try again.');
    await expect(sheet).toBeVisible();
    // the other fields are not blamed
    await expect(sheet.getByLabel('App key')).not.toHaveAttribute('aria-invalid', 'true');
    expect(await sheet.innerText()).not.toContain(TOKEN);
    expect(await page.title()).not.toContain(TOKEN);
    expect(page.url()).not.toContain(TOKEN);
    expect(seen).toEqual([]);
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
    await page.keyboard.press('Tab');
    await expect(sheet.getByLabel('First token (optional)')).toBeFocused();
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

test.describe('When to sync: states, refusals, keyboard', () => {
  const t = tenants[0];
  const times = (panel: ReturnType<typeof syncPanel>, n: number) => panel.getByLabel(`Time ${n}`, { exact: true });

  test('the saved times and days of a scheduled connection are shown; the list says how each one syncs', async ({
    page,
  }) => {
    await open(page, populated(t), t, detailPath(B));
    const panel = syncPanel(page);
    await expect(panel.getByRole('radio', { name: 'At set times' })).toBeChecked();
    await expect(times(panel, 1)).toHaveValue('08:00');
    await expect(times(panel, 2)).toHaveValue('18:30');
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      await expect(panel.getByRole('checkbox', { name: d })).toBeChecked();
    }
    await expect(panel.getByRole('checkbox', { name: 'Saturday' })).not.toBeChecked();
    await expect(panel.getByRole('checkbox', { name: 'Sunday' })).not.toBeChecked();
    await page.goto(LIST);
    const cards = page.getByRole('list', { name: 'Unite' }).locator('> li');
    await expect(cards.nth(0)).toContainText('Every few minutes');
    await expect(cards.nth(1)).toContainText('Syncs at 08:00 and 18:30, Mon to Fri');
    await expect(cards.nth(2)).toContainText('Only when you press Sync now');
  });

  test('an unhealthy or paused connection says why nothing is planned, and Sync now is off with its reason', async ({ page }) => {
    await open(page, populated(t), t, detailPath(B));
    const panel = syncPanel(page);
    await expect(panel.locator('dl')).toContainText('Not until the credentials are replaced and the connection is resumed');
    const button = panel.getByRole('button', { name: 'Sync now' });
    await expect(button).toBeDisabled();
    await expect(panel.getByText('Replace the credentials to sync')).toBeVisible();
    // the reason is the button's description
    const described = (await button.getAttribute('aria-describedby')) ?? '';
    expect(await panel.locator(`[id="${described}"]`).textContent()).toContain('Replace the credentials to sync');
    await page.goto(detailPath(C));
    await expect(syncPanel(page).locator('dl')).toContainText('Not until the connection is resumed');
    await expect(syncPanel(page).getByRole('button', { name: 'Sync now' })).toBeDisabled();
    await expect(syncPanel(page).getByText('Resume the connection to sync')).toBeVisible();
  });

  test('no Location bound: the next sync and Sync now say so, and the zone is not talked about', async ({ page }) => {
    const w = populated(t);
    w.conns = [{ ...A }];
    w.bindings = {};
    await open(page, w, t, detailPath(A));
    const panel = syncPanel(page);
    await expect(panel.locator('dl')).toContainText('Not until a Location is connected');
    await expect(panel.getByRole('button', { name: 'Sync now' })).toBeDisabled();
    await expect(panel.getByText('Connect a Location to start syncing')).toBeVisible();
    await pick(panel, 'At set times');
    await expect(panel).not.toContainText('each Location’s own time zone');
    await expect(panel).not.toContainText('Each Location uses its own time zone');
    await expect(panel.locator('fieldset')).toContainText('Connect a Location to set the time zone.');
    await expect(panel.getByRole('radio', { name: 'At set times' })).toBeChecked();
    // saving still works: the choice is kept for when a Location is connected
    await panel.getByLabel('Time 1', { exact: true }).fill('08:00');
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    await expect(page.getByText('Sync schedule saved')).toBeVisible();
  });

  test('"Not saved yet" shows while the form differs from what is saved; times are put in order after a save', async ({ page }) => {
    const w = populated(t);
    await open(page, w, t, detailPath(B));
    const panel = syncPanel(page);
    const note = panel.getByText('Not saved yet');
    await expect(note).toHaveCount(0);
    await panel.getByRole('button', { name: 'Add a time' }).click();
    await expect(note).toBeVisible();
    await panel.getByLabel('Time 3', { exact: true }).fill('7:15');
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    await expect(page.getByText('Sync schedule saved')).toBeVisible();
    await expect(note).toHaveCount(0);
    // the fields now match the summary: 07:15, 08:00, 18:30
    await expect(panel.getByLabel('Time 1', { exact: true })).toHaveValue('07:15');
    await expect(panel.getByLabel('Time 2', { exact: true })).toHaveValue('08:00');
    await expect(panel.getByLabel('Time 3', { exact: true })).toHaveValue('18:30');
    await expect(panel.locator('dl')).toContainText('Syncs at 07:15, 08:00, and 18:30, Mon to Fri');
    // a change and then the same again as saved is not a change
    await pick(panel, 'Only when you press Sync now');
    await expect(note).toBeVisible();
    await pick(panel, 'At set times');
    await expect(note).toHaveCount(0);
  });

  test('the time format and zone help is read with each time field', async ({ page }) => {
    await open(page, populated(t), t, detailPath(B));
    const panel = syncPanel(page);
    const field = panel.getByLabel('Time 1', { exact: true });
    const described = ((await field.getAttribute('aria-describedby')) ?? '').split(' ');
    const heard = await Promise.all(described.map((i) => panel.locator(`[id="${i}"]`).first().textContent()));
    expect(heard.join(' ')).toContain('24 hour clock, for example 08:00 or 18:30');
  });

  test('Sync now refused as not healthy says what to do for a refused sign-in (stale screen)', async ({ page }) => {
    // the screen thinks the connection is fine, the server knows better: the refusal is worded for a paused one
    const w = populated(t);
    w.refuse.syncNow = fieldProblem(400, [{ field: 'connection_id', code: 'not_healthy' }]);
    await open(page, w, t, detailPath(A));
    const panel = syncPanel(page);
    await panel.getByRole('button', { name: 'Sync now' }).click();
    await expect(panel.getByRole('alert')).toHaveText('Resume the connection first.');
    // the refusal line has an icon like the field errors
    await expect(panel.getByRole('alert').locator('svg')).toHaveCount(1);
    await expect(panel.getByRole('button', { name: 'Sync now' })).toBeFocused();
  });

  for (const [code, words] of [
    ['not_healthy', 'Resume the connection first.'],
    ['no_locations', 'Connect a Location first.'],
    ['sync_too_soon', 'Sync now was pressed a moment ago. Try again in a few minutes.'],
  ] as const) {
    test(`Sync now refused with ${code}: ${words}`, async ({ page }) => {
      const w = populated(t);
      w.refuse.syncNow = fieldProblem(400, [{ field: 'connection_id', code }]);
      await open(page, w, t, detailPath(A));
      const panel = syncPanel(page);
      await panel.getByRole('button', { name: 'Sync now' }).click();
      await expect(panel.getByRole('alert')).toHaveText(words);
      await expect(panel.getByText('Sync started')).toHaveCount(0);
      expect(await panel.innerText()).not.toContain(code);
    });
  }

  test('without permission, Save and Sync now are refused in words; the facts stay', async ({ page }) => {
    const w = populated(t);
    w.refuse.schedule = forbidden;
    w.refuse.syncNow = forbidden;
    await open(page, w, t, detailPath(A));
    const panel = syncPanel(page);
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    await expect(panel.getByRole('alert')).toContainText('You do not have permission to do this.');
    await expect(panel.locator('dl')).toContainText('Last synced');
    await panel.getByRole('button', { name: 'Sync now' }).click();
    await expect(panel.getByRole('alert').filter({ hasText: 'permission' })).toHaveCount(2);
  });

  test('the connection itself without permission shows the designed 403 and no panel', async ({ page }) => {
    const w = populated(t);
    await mockUnite(page, w, [...t.places], { '/v1/integrations/unite/connections/:id': forbidden });
    await page.goto(detailPath(A));
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'When to sync' })).toHaveCount(0);
  });

  test('the detail waits for the connection, then shows the panel', async ({ page }) => {
    const w = populated(t);
    await mockUnite(page, w, [...t.places], {
      '/v1/integrations/unite/connections/:id': slow(800, (route) => {
        const c = w.conns.find((x) => route.request().url().includes(x.id));
        return route.fulfill({ json: { ...c, last_contract_check_at: null, last_contract_check_ok: null, locations: [] } });
      }),
    });
    await page.goto(detailPath(A));
    await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
    await expect(syncPanel(page)).toBeVisible();
  });

  test('checked in the form first: nothing is sent without a time and a day; each problem is on its field', async ({
    page,
  }) => {
    const w = populated(t);
    await open(page, w, t, detailPath(A));
    const panel = syncPanel(page);
    await pick(panel, 'At set times');
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
      await setDay(panel, d, false);
    }
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    expect(w.sent).toHaveLength(0);
    // the empty time is the first thing to fix: focus is there, and its words are tied to it
    await expect(times(panel, 1)).toBeFocused();
    await expect(times(panel, 1)).toHaveAttribute('aria-invalid', 'true');
    await expect(panel).toContainText('Enter a time, for example 08:30.');
    await expect(panel).toContainText('Choose at least one day.');
    await expect(panel.getByRole('checkbox', { name: 'Monday' })).toHaveAttribute('aria-invalid', 'true');
    // a bad and a repeated time
    await times(panel, 1).fill('25:00');
    await panel.getByRole('button', { name: 'Add a time' }).click();
    await times(panel, 2).fill('09:00');
    await panel.getByRole('button', { name: 'Add a time' }).click();
    await times(panel, 3).fill('9:00');
    await setDay(panel, 'Monday', true);
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    await expect(panel).toContainText('Enter a time like 08:30, on a 24 hour clock.');
    await expect(panel).toContainText('This time is already in the list.');
    await expect(times(panel, 1)).toBeFocused();
    expect(w.sent).toHaveLength(0);
    // fixing a field clears its message
    await times(panel, 1).fill('07:00');
    await expect(panel).not.toContainText('Enter a time like 08:30, on a 24 hour clock.');
  });

  test('at most eight times; removing a time moves focus to its neighbour, then to Add', async ({ page }) => {
    await open(page, populated(t), t, detailPath(A));
    const panel = syncPanel(page);
    await pick(panel, 'At set times');
    const add = panel.getByRole('button', { name: 'Add a time' });
    for (let i = 0; i < 7; i++) await add.click();
    await expect(panel.getByLabel(/^Time \d$/)).toHaveCount(8);
    await expect(add).toBeDisabled();
    await panel.getByRole('button', { name: 'Remove time 8' }).click();
    await expect(times(panel, 7)).toBeFocused();
    await expect(add).toBeEnabled();
    for (let i = 7; i >= 1; i--) await panel.getByRole('button', { name: `Remove time ${i}` }).click();
    await expect(add).toBeFocused();
    // no time left: Save says so
    await panel.getByRole('button', { name: 'Save schedule' }).click();
    await expect(panel).toContainText('Add at least one time.');
  });

  test('server refusals are put on the right field in words, never as codes', async ({ page }) => {
    const w = populated(t);
    await open(page, w, t, detailPath(B));
    const panel = syncPanel(page);
    const save = panel.getByRole('button', { name: 'Save schedule' });
    for (const [field, code, words, target] of [
      ['times', 'invalid', 'Check the times. Use a 24 hour clock, like 08:30.', times(panel, 1)],
      ['times', 'too_many', 'Use at most 8 times.', times(panel, 1)],
      ['times', 'required', 'Add at least one time.', times(panel, 1)],
      ['days', 'required', 'Choose at least one day.', panel.getByRole('checkbox', { name: 'Monday' })],
      ['days', 'invalid', 'Choose days from Monday to Sunday.', panel.getByRole('checkbox', { name: 'Monday' })],
    ] as const) {
      w.refuse.schedule = fieldProblem(400, [{ field, code }]);
      await save.click();
      await expect(panel).toContainText(words);
      await expect(target).toBeFocused();
      expect(await panel.innerText()).not.toContain(code);
    }
    w.refuse.schedule = fieldProblem(400, [{ field: 'mode', code: 'invalid' }]);
    await save.click();
    await expect(panel).toContainText('Choose when to sync.');
    await expect(panel.getByRole('radio', { name: 'At set times' })).toBeFocused();
    // an answer the form does not know a field for still says something, in words
    w.refuse.schedule = refuse(500, 'internal_error', 'Boom');
    await save.click();
    await expect(panel.getByRole('alert').first()).toBeVisible();
    expect(await panel.innerText()).not.toContain('internal_error');
  });

  test('keyboard: arrows choose the mode, Tab reaches the times and days, Enter in a time saves', async ({ page }) => {
    const w = populated(t);
    await open(page, w, t, detailPath(A));
    const panel = syncPanel(page);
    await panel.getByRole('radio', { name: 'Every few minutes' }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByRole('radio', { name: 'At set times' })).toBeChecked();
    await page.keyboard.press('Tab');
    await expect(times(panel, 1)).toBeFocused();
    await page.keyboard.type('07:15');
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: 'Remove time 1' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: 'Add a time' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(times(panel, 2)).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(times(panel, 1)).toBeFocused();
    // days: Tab from Add reaches Monday, Space toggles it
    await panel.getByRole('button', { name: 'Add a time' }).focus();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('checkbox', { name: 'Monday' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(panel.getByRole('checkbox', { name: 'Monday' })).not.toBeChecked();
    await page.keyboard.press('Space');
    await times(panel, 2).fill('');
    await panel.getByRole('button', { name: 'Remove time 2' }).focus();
    await page.keyboard.press('Enter');
    await times(panel, 1).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Sync schedule saved')).toBeVisible();
    expectWrite(w.sent[0], {
      method: 'POST',
      path: `/v1/integrations/unite/connections/${A.id}/sync-schedule`,
      body: { mode: 'scheduled', times: ['07:15'], days: [1, 2, 3, 4, 5, 6, 7] },
    });
  });

  test('Save shows a busy state, keeps focus and sends once on a double press', async ({ page }) => {
    const w = populated(t);
    await mockUnite(page, w, [...t.places], {
      '/v1/integrations/unite/connections/:id/sync-schedule': slow(800, (route) => {
        w.sent.push({ method: 'POST', path: new URL(route.request().url()).pathname, headers: route.request().headers(), body: route.request().postDataJSON() });
        return route.fulfill({ json: { ...A, sync_mode: 'manual' } });
      }),
    });
    await page.goto(detailPath(A));
    const panel = syncPanel(page);
    await pick(panel, 'Only when you press Sync now');
    const save = panel.getByRole('button', { name: 'Save schedule' });
    await save.click();
    const busy = panel.getByRole('button', { name: 'Saving…' });
    await expect(busy).toBeVisible();
    await expect(busy).toBeFocused();
    await busy.click({ force: true });
    await expect(page.getByText('Sync schedule saved')).toBeVisible();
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
        await snap(page, `unite-list-${scheme}-${dir}`);
        await page.getByRole('button', { name: 'Add connection' }).first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await snap(page, `unite-create-${scheme}-${dir}`);
        await page.keyboard.press('Escape');
        await page.goto(detailPath(A));
        await expect(page.getByRole('heading', { name: 'Test connection A', level: 1 })).toBeVisible();
        await expect(page.getByRole('list', { name: 'Visit types' }).getByRole('listitem')).toHaveCount(3);
        await expectNoSeriousViolations(page);
        await snap(page, `unite-detail-${scheme}-${dir}`);
        await page.getByRole('button', { name: /^Disconnect / }).click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await snap(page, `unite-confirm-${scheme}-${dir}`);
        await page.getByRole('alertdialog').getByRole('button', { name: /Cancel|إلغاء/ }).click();
        await page.goto(detailPath(B));
        await expect(page.locator('[data-state="unhealthy"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await snap(page, `unite-unhealthy-${scheme}-${dir}`);
        // the schedule panel with a problem on a time
        const panel = syncPanel(page);
        await panel.getByLabel('Time 1', { exact: true }).fill('25:00');
        await panel.getByRole('button', { name: 'Save schedule' }).click();
        await expect(panel).toContainText('Enter a time like 08:30');
        await expectNoSeriousViolations(page);
        await panel.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await snap(page, `unite-sync-errors-${scheme}-${dir}`);
        await page.getByRole('button', { name: 'Replace credentials' }).first().click();
        await expect(page.getByRole('dialog', { name: 'Replace credentials' })).toBeVisible();
        await expectNoSeriousViolations(page);
        await snap(page, `unite-replace-${scheme}-${dir}`);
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
      await snap(page, `unite-list-phone-${scheme}`);
      await page.goto(detailPath(A));
      await expect(page.getByRole('list', { name: 'Visit types' }).getByRole('listitem')).toHaveCount(3);
      await expect.poll(wide).toBeLessThanOrEqual(0);
      await expectNoSeriousViolations(page);
      await snap(page, `unite-detail-phone-${scheme}`);
      // the schedule panel in "At set times": the times list and the seven days fit the phone width
      await page.goto(detailPath(B));
      const panel = syncPanel(page);
      await expect(panel.getByLabel('Time 2', { exact: true })).toBeVisible();
      await expect(panel.getByRole('checkbox')).toHaveCount(7);
      await panel.getByRole('button', { name: 'Add a time' }).click();
      await panel.getByLabel('Time 3', { exact: true }).fill('25:00');
      await panel.getByRole('button', { name: 'Save schedule' }).click();
      await expect(panel).toContainText('Enter a time like 08:30');
      await expect.poll(wide).toBeLessThanOrEqual(0);
      await expectNoSeriousViolations(page);
      await panel.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await snap(page, `unite-sync-phone-${scheme}`);
      await context.close();
    });
  }
});
