// M12-25b: Settings > Developers > API clients. A client with no role, the two actions that remove access (stop the old key,
// disable), no permission, and the Team invite that never offers the role made for programs. The register form is not on
// this screen (it waits on the branch m12-25b-full-form). Synthetic data only.
import { byMethod, expect, recordWrites, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { CLIENTS_PAGE, PROGRAM, ROLES, visit, world } from './support/clients';
import { forbidden, json, mockApi, page1 } from './support/synthetic';
import { client, clientId } from './support/webhooks';

const detail = (n: number) => `${CLIENTS_PAGE}?client=${clientId(n)}`;

test('a client with no role says it can do nothing and who gives the role; no key material is on the page', async ({ browser }) => {
  const w = world({ grants: {} });
  const page = await visit(browser, w, { path: detail(1) });
  await expect(page.locator('[data-state="no-role"]')).toContainText('no access');
  await expect(page.locator('[data-state="no-role"]')).toContainText('platform operator');
  await expect(page.getByRole('button', { name: /Give role|Register client/ })).toHaveCount(0);
  await expectNoSeriousViolations(page);
  expect(w.sent).toHaveLength(0);
  expect(page.url()).not.toMatch(/marker/);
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

test('a disabled client offers no key action and says nothing about a key that works', async ({ browser }) => {
  const gone = client(1, { status: 'disabled', disabled_at: '2030-03-01T08:00:00.000Z', previous_key_thumbprint: 'thumb-old', previous_key_expires_at: '2030-03-12T08:00:00.000Z' });
  const page = await visit(browser, world({ clients: [gone] }), { path: detail(1) });
  await expect(page.locator('[data-state="client-disabled"]')).toBeVisible();
  await expect(page.getByRole('button', { name: /Stop the old key|Disable/ })).toHaveCount(0);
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

test('the whole path is by keyboard: Disable opens its question, Escape closes it and the focus returns', async ({ browser }) => {
  const w = world({ clients: [client(1, { previous_key_thumbprint: 'thumb-old', previous_key_expires_at: '2030-03-12T08:00:00.000Z' })] });
  const page = await visit(browser, w, { path: detail(1) });
  const disable = page.getByRole('button', { name: 'Disable', exact: true });
  await disable.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await expectNoSeriousViolations(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(disable).toBeFocused();
  expect(w.sent).toHaveLength(0);
});
