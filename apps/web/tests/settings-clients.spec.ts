// M12-25b: Settings > Developers > API clients. Registering a client with its public key and a role, a private key stopped
// before it is sent, a missing second factor, a role call that fails after the client was made, a client with no role, the
// two actions that remove access (stop the old key, disable), no permission, and the Team invite that never offers the role
// made for programs. Synthetic data only.
import { expect, expectWrite, test } from './fixtures';
import { chooseOption, expectNoSeriousViolations, storageText } from './support/forms';
import { CLIENTS_PAGE, ME, PRIVATE, PROGRAM, PUBLIC, REPORTS, ROLES, visit, world } from './support/clients';
import { forbidden, json, mockApi, page1, refuse } from './support/synthetic';
import { client, clientId } from './support/webhooks';

const detail = (n: number) => `${CLIENTS_PAGE}?client=${clientId(n)}`;

async function fill(page: import('@playwright/test').Page, key = PUBLIC) {
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Name').fill('Lab system');
  await sheet.getByLabel('Purpose').fill('Keeps a copy of our records');
  await sheet.getByLabel('Public key').fill(key);
  return sheet;
}

test('registers a client with its public key and a role; the role is explained first; no key in storage, address or title', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page);
  await expectNoSeriousViolations(page);
  await chooseOption(page, sheet, 'Role', 'Partner program');
  await expect(sheet.locator('[data-role-allows]')).toContainText('Read the change feed');
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('Client registered')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /Copy client id/ })).toBeVisible();
  expectWrite(w.sent[0], {
    method: 'POST',
    path: '/v1/service-clients',
    body: { name: 'Lab system', purpose: 'Keeps a copy of our records', owner_membership_id: ME, public_jwk: JSON.parse(PUBLIC) },
  });
  const created = w.clients[0];
  expectWrite(w.sent[1], {
    method: 'PUT',
    path: `/v1/service-clients/${created?.id}/grants`,
    body: { role_assignments: [{ role_id: PROGRAM, scope_type: 'tenant' }] },
  });
  expect(await storageText(page)).not.toContain('public-marker');
  expect(page.url()).not.toMatch(/Lab|marker/);
  expect(await page.title()).not.toMatch(/Lab|marker/);
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('link', { name: 'Lab system' })).toBeVisible();
});

test('a private key is stopped before it is sent, and the field is cleared', async ({ browser }) => {
  const w = world();
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page, PRIVATE);
  await chooseOption(page, sheet, 'Role', 'Partner program');
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('This is a private key.', { exact: false })).toBeVisible();
  await expect(sheet.getByLabel('Public key')).toHaveValue('');
  expect(w.sent).toHaveLength(0);
});

test('a missing second factor is explained with a way to verify, and what was typed is kept', async ({ browser }) => {
  const w = world({ refuseOnce: { register: refuse(403, 'second_factor_required', 'Second factor needed') } });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page);
  await chooseOption(page, sheet, 'Role', 'Partner program');
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('second factor verified in the last 10 minutes', { exact: false })).toBeVisible();
  await expect(sheet.getByRole('link', { name: /second factor page/i })).toBeVisible();
  await expect(sheet.getByLabel('Name')).toHaveValue('Lab system');
  await expect(sheet.getByLabel('Public key')).toHaveValue(PUBLIC);
});

test('when the role call fails the client exists with no role; the same button repeats only the role call', async ({ browser }) => {
  const w = world({ refuseOnce: { grants: forbidden } });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page);
  await chooseOption(page, sheet, 'Role', 'Partner program');
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.locator('[data-state="no-role-yet"]')).toBeVisible();
  await sheet.getByRole('button', { name: 'Give the role again' }).click();
  await expect(sheet.getByText('Client registered')).toBeVisible();
  expect(w.sent.map((s) => s.method)).toEqual(['POST', 'PUT', 'PUT']);
});

test('a client with no role says it can do nothing, and Give role gives it one', async ({ browser }) => {
  const w = world({ grants: {} });
  const page = await visit(browser, w, { path: detail(1) });
  await expect(page.locator('[data-state="no-role"]')).toContainText('no access');
  await page.getByRole('button', { name: 'Give role' }).first().click();
  const sheet = page.getByRole('dialog');
  await chooseOption(page, sheet, 'Role', 'Reports reader');
  await chooseOption(page, sheet, 'Where it applies', 'Test Location Marina');
  await sheet.getByRole('button', { name: 'Give role' }).click();
  await expect.poll(() => w.sent.length).toBe(1);
  expectWrite(w.sent[0], {
    method: 'PUT',
    path: `/v1/service-clients/${clientId(1)}/grants`,
    body: { role_assignments: [{ role_id: REPORTS, scope_type: 'location', location_id: expect.any(String) }] },
  });
  await expect(page.locator('[data-state="no-role"]')).toHaveCount(0);
});

test('stopping the old key and disabling each ask first, send If-Match and no second factor, and disable cannot be undone', async ({ browser }) => {
  const w = world({ clients: [client(1, { previous_key_thumbprint: 'thumb-old', previous_key_expires_at: '2030-03-12T08:00:00.000Z' })] });
  const page = await visit(browser, w, { path: detail(1) });
  await page.getByRole('button', { name: 'Stop the old key now' }).click();
  const ask = page.getByRole('alertdialog');
  await expect(ask).toContainText('Stop the old key now?');
  await ask.getByRole('button', { name: 'Stop old key' }).click();
  expectWrite(w.sent[0], { method: 'POST', path: `/v1/service-clients/${clientId(1)}/previous-key/revoke`, ifMatch: '"1"' });
  await expect(page.getByRole('button', { name: 'Stop the old key now' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Disable', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toContainText('cannot be undone');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Disable client' }).click();
  expectWrite(w.sent[1], { method: 'POST', path: `/v1/service-clients/${clientId(1)}/disable`, ifMatch: '"2"' });
  await expect(page.locator('[data-state="client-disabled"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable', exact: true })).toHaveCount(0);
});

test('when the roles cannot be read the form says so, and the client is made without a role', async ({ browser }) => {
  const w = world({ readRefuse: { roles: forbidden } });
  const page = await visit(browser, w);
  await page.getByRole('button', { name: 'Register client' }).first().click();
  const sheet = await fill(page);
  await expect(sheet.getByText('You cannot give a role')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /Role$/ })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Register client' }).click();
  await expect(sheet.getByText('Client registered')).toBeVisible();
  expect(w.sent.map((s) => s.method)).toEqual(['POST']);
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
