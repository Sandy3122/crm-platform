// M10-07: Settings > Workspace > Field visibility in a real browser against a mocked API. The table (a row per role,
// the three field-visibility columns), a change that flips at once and sends the contract, a refusal that flips it
// back and says why, the locked Tenant admin row, the not-permitted state, and one sample in light, dark and
// right-to-left (this screen is the sample: the other screens are not repeated). Synthetic data only.
import { expect, expectWrite, recordWrites, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, themedPage } from './support/forms';
import { forbidden, id, json, mockApi, refuse } from './support/synthetic';
import type { Answer } from './support/synthetic';

const PATH = '/settings/workspace/field-visibility';
const ADMIN = id('stage', 40);
const FRONT = id('stage', 41);
const DOCTOR = id('stage', 42);

const perm = (key: string, module: string, description: string) => ({ key, module, description });
const SENSITIVE = perm('sensitive_data.view', 'platform', 'See sensitive details');
const HEALTH = perm('health_data.view', 'platform', 'See health details');
const CLINICAL = perm('clinical_record.view', 'platform', 'See the clinical record');
const BREAK_GLASS = perm('break_glass.use', 'platform', 'Open one Contact you do not treat, briefly, with a reason (audited)');
const CATALOGUE = [perm('inquiries.view', 'inquiries', 'See leads'), SENSITIVE, HEALTH, CLINICAL, BREAK_GLASS];

const role = (roleId: string, name: string, permissions: unknown[], over: Record<string, unknown> = {}) => ({
  id: roleId,
  name,
  permissions,
  member_count: 1,
  is_system: false,
  ...over,
});
const ADMIN_ROLE = role(ADMIN, 'Tenant admin', CATALOGUE, { is_system: true });
const FRONT_ROLE = role(FRONT, 'Test front desk', [CATALOGUE[0], SENSITIVE]);
const DOCTOR_ROLE = role(DOCTOR, 'Test doctor', [CATALOGUE[0], SENSITIVE, HEALTH, CLINICAL, BREAK_GLASS]);
const rolesList = json({ data: [ADMIN_ROLE, FRONT_ROLE, DOCTOR_ROLE], catalogue: CATALOGUE });

const box = (page: import('@playwright/test').Page, roleName: string, column: string) =>
  page.getByRole('checkbox', { name: `${column} for ${roleName}` });

/** GET lists the roles; POST waits for `release()`, then answers with `reply`. */
function roleApi(reply: Answer) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const post = recordWrites(async (route) => {
    await gate;
    await reply(route);
  });
  const answer: Answer = (route) => (route.request().method() === 'GET' ? rolesList(route) : post(route));
  return { post, release, answer };
}

test.describe('field visibility', () => {
  test('one row per role and one column per field-visibility permission, ticked where the role holds it', async ({ page }) => {
    await mockApi(page, { '/v1/roles': rolesList });
    await page.goto(PATH);
    await expect(page.getByRole('heading', { name: 'Field visibility', level: 1 })).toBeVisible();
    const table = page.getByRole('table', { name: 'Field visibility' });
    for (const name of ['Sensitive data', 'Health data', 'Clinical record', 'Emergency access']) {
      await expect(table.getByRole('columnheader', { name })).toBeVisible();
    }
    await expect(table.getByRole('row')).toHaveCount(4); // header + 3 roles
    await expect(box(page, 'Test front desk', 'Sensitive data')).toBeChecked();
    await expect(box(page, 'Test front desk', 'Health data')).not.toBeChecked();
    await expect(box(page, 'Test doctor', 'Clinical record')).toBeChecked();
    await shot(page, 'settings-field-visibility');
  });

  test('a change by keyboard flips at once, keeps focus through the wait and sends the permission and the choice', async ({ page }) => {
    const changed = role(FRONT, 'Test front desk', [CATALOGUE[0], SENSITIVE, HEALTH]);
    const api = roleApi(json(changed));
    await mockApi(page, { '/v1/roles': api.answer, '/v1/roles/:id/field-visibility': api.answer });
    await page.goto(PATH);
    const health = box(page, 'Test front desk', 'Health data');
    await expect(health).not.toBeChecked();
    await health.focus();
    await page.keyboard.press('Space');
    // the answer is held back: the box already shows the new choice, and the keyboard stays on it
    await expect(health).toBeChecked();
    await expect(health).toBeFocused();
    await page.keyboard.press('Space'); // a second press while waiting changes nothing
    await expect(health).toBeChecked();
    api.release();
    await expect.poll(() => api.post.sent.length).toBe(1);
    await expect(health).toBeChecked();
    await expect(health).toBeFocused();
    expect(api.post.sent).toHaveLength(1);
    expectWrite(api.post.sent[0], {
      method: 'POST',
      path: `/v1/roles/${FRONT}/field-visibility`,
      body: { permission: 'health_data.view', granted: true },
    });
  });

  test('a refused change flips back and says why, inline', async ({ page }) => {
    const api = roleApi(refuse(403, 'forbidden', 'Forbidden'));
    await mockApi(page, { '/v1/roles': api.answer, '/v1/roles/:id/field-visibility': api.answer });
    await page.goto(PATH);
    const sensitive = box(page, 'Test front desk', 'Sensitive data');
    await expect(sensitive).toBeChecked();
    await sensitive.locator('xpath=ancestor::label').click();
    await expect(sensitive).not.toBeChecked();
    api.release();
    await expect(sensitive).toBeChecked();
    await expect(sensitive).toBeEnabled();
    await expect(page.getByRole('alert')).toContainText('Could not change Sensitive data for Test front desk');
    await expect(page.getByRole('alert')).toContainText(
      'You can only give or take away access you have yourself, and you cannot change a role you hold.',
    );
    expect(api.post.sent).toHaveLength(1);
  });

  test('the Tenant admin row is read-only and tied to its reason, ticked as the role really holds; no other row is locked', async ({ page }) => {
    // the platform repairs this role on its own cycle, so it can lack a permission for a while: the box shows that
    const lacking = role(ADMIN, 'Tenant admin', [CATALOGUE[0], SENSITIVE, HEALTH], { is_system: true });
    await mockApi(page, { '/v1/roles': json({ data: [lacking, FRONT_ROLE, DOCTOR_ROLE], catalogue: CATALOGUE }) });
    await page.goto(PATH);
    for (const column of ['Sensitive data', 'Health data', 'Clinical record']) {
      await expect(box(page, 'Tenant admin', column)).toHaveAttribute('aria-readonly', 'true');
      await expect(box(page, 'Tenant admin', column)).toHaveAccessibleDescription(/always has every permission/);
      await expect(box(page, 'Test doctor', column)).toBeEnabled();
    }
    await expect(box(page, 'Tenant admin', 'Health data')).toBeChecked();
    await expect(box(page, 'Tenant admin', 'Clinical record')).not.toBeChecked();
    await box(page, 'Tenant admin', 'Health data').focus();
    await expect(box(page, 'Tenant admin', 'Health data')).toBeFocused();
    await expect(page.getByText('Tenant admin always has every permission.')).toBeVisible();
  });

  test('without permission to manage roles the page shows the not-permitted state and no table', async ({ page }) => {
    await mockApi(page, { '/v1/roles': forbidden });
    await page.goto(PATH);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  });
});

// the one sample of this screen in both colour schemes and both directions
for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`field visibility: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/roles': rolesList });
      await page.goto(PATH);
      await expect(page.getByRole('table')).toBeVisible();
      await expectNoSeriousViolations(page);
      await shot(page, `settings-field-visibility-${scheme}-${dir}`);
      await context.close();
    });
  }
}
