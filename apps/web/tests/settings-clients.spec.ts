// M12-25b: Settings > Developers > API clients. A client with no role, the two actions that remove access (stop the old key,
// disable), no permission, and the Team invite that never offers the role made for programs. The register form is not on
// this screen (it waits on the branch m12-25b-full-form). Synthetic data only.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { CLIENTS_PAGE, ROLES, visit, world } from './support/clients';
import { forbidden, json, mockApi, page1 } from './support/synthetic';
import { client, clientId } from './support/webhooks';

const detail = (n: number) => `${CLIENTS_PAGE}?client=${clientId(n)}`;

test('a client with no role says it can do nothing and who gives the role; no key material is on the page', async ({ browser }) => {
  const w = world({ grants: {} });
  const page = await visit(browser, w, { path: detail(1) });
  await expect(page.locator('[data-state="no-role"]')).toContainText('no access');
  await expect(page.locator('[data-state="no-role"]')).toContainText('Ask us');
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
  await expect(ask).toContainText('Stop the old key now?');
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
