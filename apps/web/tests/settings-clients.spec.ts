// M12-25b, M12-25c: Settings > Developers > API clients. Registering a client with its public key and a role, a private key
// stopped before it is sent, a missing second factor, a role call that fails after the client was made, a client with no role,
// "Give role" and "Change roles" (several roles, a place each), "New key", the two actions that remove access (stop the old key,
// disable), no permission, and the Team invite that never offers the role made for programs. Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { CLIENTS_PAGE, ME, PRIVATE, PROGRAM, PUBLIC, REPORTS, ROLES, visit, world } from './support/clients';
import { expectNoSeriousViolations, storageText } from './support/forms';
import { forbidden, id, json, mockApi, page1, refuse } from './support/synthetic';
import { client, clientId } from './support/webhooks';

const detail = (n: number) => `${CLIENTS_PAGE}?client=${clientId(n)}`;
const MARINA = id('location', 1);

async function fill(page: Page, key = PUBLIC) {
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('Lab system');
  await sheet.getByLabel('Purpose').fill('Keeps a copy of our records');
  await sheet.getByLabel('Public key').fill(key);
  return sheet;
}

/** The role and place of the register sheet, by their labels. */
async function chooseRolePlace(page: Page, sheet: Locator, role: string, place: string | null) {
  await sheet.getByRole('button', { name: /Role$/ }).click();
  await page.getByRole('option', { name: role, exact: true }).click();
  if (place === null) return;
  await sheet.getByRole('button', { name: /Applies to$/ }).click();
  await page.getByRole('option', { name: place, exact: true }).click();
}

/** One row of the roles editor: its two selects are the role (first) and the place (second). */
async function pick(page: Page, row: Locator, which: 0 | 1, option: string) {
  await row.getByRole('button').nth(which).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test('registers a client with its public key and a role in a place; a private key is stopped first; no key in storage, address or title', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  let sheet = await fill(page, PRIVATE);
  await chooseRolePlace(page, sheet, 'Partner program', null);
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('This is, or holds, a private key.', { exact: false })).toBeVisible();
  await expect(sheet.getByLabel('Public key')).toHaveValue('');
  // no place is chosen for the person
  await expect(sheet.getByText('Choose where this role applies.')).toBeVisible();
  expect(w.sent).toHaveLength(0);
  sheet = await fill(page);
  await expectNoSeriousViolations(page);
  await expect(sheet.locator('[data-role-allows]')).toContainText('Read the change feed');
  await sheet.getByRole('button', { name: /Applies to$/ }).click();
  await page.getByRole('option', { name: 'Whole workspace', exact: true }).click();
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('Client registered')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /Copy client id/ })).toBeVisible();
  expectWrite(w.sent[0], {
    method: 'POST',
    path: '/v1/service-clients',
    body: { name: 'Lab system', purpose: 'Keeps a copy of our records', owner_membership_id: ME, public_jwk: JSON.parse(PUBLIC) },
  });
  expectWrite(w.sent[1], {
    method: 'PUT',
    path: `/v1/service-clients/${w.clients[0]?.id}/grants`,
    body: { role_assignments: [{ role_id: PROGRAM, scope_type: 'tenant' }] },
  });
  expect(await storageText(page)).not.toContain('public-marker');
  expect(page.url()).not.toMatch(/Lab|marker/);
  expect(await page.title()).not.toMatch(/Lab|marker/);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('link', { name: 'Lab system' })).toBeVisible();
});

test('an answer that never came locks the fields so that a retry is the same request; when the role call then fails the client has no role and the same button repeats only that call', async ({ browser }) => {
  const w = world({ refuseOnce: { register: refuse(500, 'internal_error', 'Server error'), grants: forbidden } });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page);
  await chooseRolePlace(page, sheet, 'Partner program', 'Whole workspace');
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.locator('[data-state="register-unsure"]')).toContainText('look at the list');
  await expect(sheet.getByLabel('Name')).toHaveAttribute('readonly', '');
  await expect(sheet.getByLabel('Public key')).toHaveAttribute('readonly', '');
  await expect(sheet.getByLabel('Purpose')).toHaveAttribute('readonly', '');
  await expect(sheet.getByText('Locked: we got no clear answer yet', { exact: false }).first()).toBeVisible();
  await expectNoSeriousViolations(page);
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.locator('[data-state="no-role-yet"]')).toBeVisible();
  // the same request, so the same key: the server cannot make a second client
  expect(w.sent[1]?.headers['idempotency-key']).toBe(w.sent[0]?.headers['idempotency-key']);
  expect(w.sent[1]?.body).toEqual(w.sent[0]?.body);
  await sheet.getByRole('button', { name: 'Give the role again' }).click();
  await expect(sheet.getByText('Client registered')).toBeVisible();
  expect(w.sent.map((s) => s.method)).toEqual(['POST', 'POST', 'PUT', 'PUT']);
});

test('a client with no role says it can do nothing, and Give role gives it one in a place', async ({ browser }) => {
  const w = world({ grants: {} });
  const page = await visit(browser, w, { path: detail(1) });
  await expect(page.locator('[data-state="no-role"]')).toContainText('no access');
  await expectNoSeriousViolations(page);
  await page.getByRole('button', { name: 'Give role' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Add a role' }).click();
  const row = sheet.getByRole('group', { name: 'Role 1' });
  await pick(page, row, 0, 'Reports reader');
  await sheet.getByRole('button', { name: 'Give role' }).click();
  // a role with no place is never put anywhere: nothing was sent
  await expect(sheet.getByText('Choose where this role applies.')).toBeVisible();
  expect(w.sent).toHaveLength(0);
  await pick(page, row, 1, 'Test Location Marina');
  await expect(sheet.locator('[data-role-allows]')).toContainText('Read reports');
  await sheet.getByRole('button', { name: 'Give role' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent[0], {
    method: 'PUT',
    path: `/v1/service-clients/${clientId(1)}/grants`,
    body: { role_assignments: [{ role_id: REPORTS, scope_type: 'location', location_id: MARINA }] },
  });
  await expect(page.locator('[data-state="no-role"]')).toHaveCount(0);
});

test('Change roles sends the complete set with several roles; the sheet warns first, and again when the set gives more', async ({ browser }) => {
  const held = { role_id: REPORTS, role_name: 'Reports reader', scope_type: 'location' as const, location_id: MARINA, expires_at: null };
  const w = world({ grants: { [clientId(1)]: [held] } });
  const page = await visit(browser, w, { path: detail(1) });
  await page.getByRole('button', { name: 'Change roles' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.locator('[data-state="roles-warning"]')).toContainText('complete set');
  await expect(sheet.locator('[data-state="roles-warning"]')).toContainText('second factor verified in the last 10 minutes');
  await expect(sheet.locator('[data-state="roles-widen"]')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Add a role' }).click();
  const second = sheet.getByRole('group', { name: 'Role 2' });
  await pick(page, second, 0, 'Partner program');
  await pick(page, second, 1, 'Whole workspace');
  await expect(sheet.locator('[data-state="roles-widen"]')).toBeVisible();
  await expect(sheet.locator('[data-role-allows]')).toContainText('Read the change feed');
  await expectNoSeriousViolations(page);
  // another administrator changes the roles while the sheet is open: nothing is sent, the current roles are loaded
  w.grants[clientId(1)] = [held, { ...held, scope_type: 'tenant', location_id: null }];
  await sheet.getByRole('button', { name: 'Save roles' }).click();
  await expect(sheet.locator('[data-state="roles-changed"]')).toContainText('Someone changed this client’s roles. These are the current ones.');
  expect(w.sent).toHaveLength(0);
  await expect(sheet.getByRole('group', { name: 'Role 2' })).toBeVisible();
  await expect(sheet.getByRole('group', { name: 'Role 3' })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Add a role' }).click();
  const third = sheet.getByRole('group', { name: 'Role 3' });
  await pick(page, third, 0, 'Partner program');
  await pick(page, third, 1, 'Whole workspace');
  await sheet.getByRole('button', { name: 'Save roles' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent[0], {
    method: 'PUT',
    path: `/v1/service-clients/${clientId(1)}/grants`,
    body: {
      role_assignments: [
        { role_id: REPORTS, scope_type: 'location', location_id: MARINA },
        { role_id: REPORTS, scope_type: 'tenant' },
        { role_id: PROGRAM, scope_type: 'tenant' },
      ],
    },
  });
  await expect(page.getByText('Partner program, whole workspace', { exact: false })).toBeVisible();
});

test('New key says first what happens to the old key, refuses a private key, keeps the text when a second factor is missing, sends If-Match, and is reached by keyboard', async ({ browser }) => {
  const w = world({ refuseOnce: { rotate: refuse(403, 'second_factor_required', 'Second factor needed') } });
  const page = await visit(browser, w, { path: detail(1) });
  const open = page.getByRole('button', { name: 'New key' });
  await open.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet.locator('[data-state="new-key-warning"]')).toContainText('24 hours');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(open).toBeFocused();
  await open.click();
  await sheet.getByLabel('Public key').fill(PRIVATE);
  await sheet.getByRole('button', { name: 'Register new key' }).click();
  await expect(sheet.getByText('This is, or holds, a private key.', { exact: false })).toBeVisible();
  await expect(sheet.getByLabel('Public key')).toHaveValue('');
  expect(w.sent).toHaveLength(0);
  await sheet.getByLabel('Public key').fill(PUBLIC);
  await sheet.getByRole('button', { name: 'Register new key' }).click();
  await expect(sheet.getByText('This needs a second factor verified in the last 10 minutes', { exact: false })).toBeVisible();
  await expect(sheet.getByRole('link', { name: /second factor page/i })).toBeVisible();
  await expect(sheet.getByLabel('Public key')).toHaveValue(PUBLIC);
  await sheet.getByRole('button', { name: 'Register new key' }).click();
  await expect.poll(() => w.sent.length).toBe(2);
  expect(w.sent[1]).toMatchObject({
    method: 'POST',
    path: `/v1/service-clients/${clientId(1)}/rotate-key`,
    headers: { 'if-match': '"1"' },
    body: { public_jwk: JSON.parse(PUBLIC) },
  });
  // the old key now overlaps: it can be stopped, and another new key waits until it is
  await expect(page.getByRole('button', { name: 'Stop the old key now' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New key' })).toHaveCount(0);
  expect(await storageText(page)).not.toContain('public-marker');
});

test('stopping the old key and disabling each ask first, send If-Match and no second factor, and disable cannot be undone', async ({ browser }) => {
  const w = world({ clients: [client(1, { previous_key_thumbprint: 'thumb-old', previous_key_expires_at: '2030-03-12T08:00:00.000Z' })] });
  const page = await visit(browser, w, { path: detail(1) });
  await page.getByRole('button', { name: 'Stop the old key now' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('Stop the old key of Partner booking app now?');
  await ask.getByRole('button', { name: 'Stop old key' }).click();
  expect(w.sent[0]).toMatchObject({ method: 'POST', path: `/v1/service-clients/${clientId(1)}/previous-key/revoke`, headers: { 'if-match': '"1"' } });
  await expect(page.getByRole('button', { name: 'Stop the old key now' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Disable', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText('cannot be undone');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Disable client' }).click();
  expect(w.sent[1]).toMatchObject({ method: 'POST', path: `/v1/service-clients/${clientId(1)}/disable`, headers: { 'if-match': '"2"' } });
  await expect(page.locator('[data-state="client-disabled"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable', exact: true })).toHaveCount(0);
});

test('a disabled client offers no key or role action and says nothing about a key that works', async ({ browser }) => {
  const gone = client(1, { status: 'disabled', disabled_at: '2030-03-01T08:00:00.000Z', previous_key_thumbprint: 'thumb-old', previous_key_expires_at: '2030-03-12T08:00:00.000Z' });
  const page = await visit(browser, world({ clients: [gone] }), { path: detail(1) });
  await expect(page.locator('[data-state="client-disabled"]')).toBeVisible();
  await expect(page.getByRole('button', { name: /Stop the old key|Disable|New key|Register a key|Change roles|Give role/ })).toHaveCount(0);
  await expect(page.getByText(/still works|It works until/)).toHaveCount(0);
});

test('without the right to manage service clients the page shows no data and no button works', async ({ browser }) => {
  const w = world({ readRefuse: { clients: forbidden } });
  const page = await visit(browser, w);
  await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Register client' })).toHaveCount(0);
  expect(w.sent).toHaveLength(0);
});

test('the Team invite offers the roles for people and never the one made for programs', async ({ page }) => {
  await mockApi(page, { '/v1/members': page1([]), '/v1/roles': json({ data: ROLES, catalogue: [] }) });
  await page.goto('/settings/workspace/team');
  await page.getByRole('button', { name: 'Invite someone' }).click();
  const dialog = page.getByRole('dialog', { name: 'Invite someone' });
  await dialog.getByRole('button', { name: 'Add a role' }).click();
  await dialog.getByRole('button', { name: /Role$/ }).click();
  await expect(page.getByRole('option', { name: 'Doctor', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Partner program', exact: true })).toHaveCount(0);
});

test('a person who already holds the program role sees it, and can take it off', async ({ page }) => {
  const person = {
    id: '01900000-0000-7000-8000-d700000000a1',
    status: 'active',
    created_at: '2030-01-01T00:00:00.000Z',
    removed_at: null,
    etag: '"etag-1"',
    email: 'test.staff1@example.test',
    role_assignments: [{ role_id: PROGRAM, role_name: 'Partner program', scope_type: 'tenant', location_id: null }],
  };
  const api = recordWrites(byMethod({ GET: page1([person]), PATCH: json({ ...person, etag: '"etag-2"', role_assignments: [] }) }));
  await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': json({ data: ROLES, catalogue: [] }) });
  await page.goto('/settings/workspace/team');
  await page.getByRole('row', { name: /test\.staff1@/ }).getByRole('button', { name: 'Roles' }).click();
  const sheet = page.getByRole('dialog', { name: 'Roles' });
  await expect(sheet.getByRole('button', { name: /Role$/ }).first()).toContainText('Partner program');
  await sheet.getByRole('button', { name: 'Remove' }).first().click();
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => api.sent.length).toBe(1);
  expect(api.sent[0]?.body).toEqual({ role_assignments: [] });
});
