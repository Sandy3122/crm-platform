// UI1-13: Settings > Workspace > Team and Roles in a real browser against a mocked API. The list (e-mail, status,
// roles with their place), Deactivate (a confirmation that says what happens to running work), Reactivate (back with no
// roles), the role editor (the whole new set, Location scope, duplicates caught in the form), the refusals in words
// (nobody can give more than they hold), the read-only Roles matrix, and axe in light, dark and right-to-left.
// Every write asserts method, path, If-Match (the member's ETag), Idempotency-Key, CSRF and body. Synthetic data only.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { chooseOption, DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, json, mockApi, page1, refuse } from './support/synthetic';

const TEAM = '/settings/workspace/team';
const ROLES = '/settings/workspace/roles';
const ADMIN = id('stage', 40);
const FRONT = id('stage', 41);
const MARINA = id('location', 1);

const member = (n: number, over: Record<string, unknown> = {}) => ({
  id: id('contact', 40 + n),
  status: 'active',
  created_at: '2030-01-01T00:00:00.000Z',
  removed_at: null,
  etag: `"etag-${n}"`,
  email: `test.staff${n}@example.test`,
  role_assignments: [],
  ...over,
});
const ANA = member(1, { role_assignments: [{ role_id: ADMIN, role_name: 'Test admin', scope_type: 'tenant', location_id: null }] });
const BEN = member(2, {
  role_assignments: [{ role_id: FRONT, role_name: 'Test front desk', scope_type: 'location', location_id: MARINA }],
});
const OLD = member(3, { status: 'removed', removed_at: '2030-02-01T00:00:00.000Z', etag: '"etag-3"' });
const NOMAIL = member(4, { email: null });

const perm = (key: string, module: string, description: string) => ({ key, module, description });
const CATALOGUE = [
  perm('inquiries.view', 'inquiries', 'See leads'),
  perm('inquiries.edit', 'inquiries', 'Change leads'),
  perm('members.manage', 'platform', 'Invite staff and remove staff'),
];
const roleList = json({
  data: [
    { id: ADMIN, name: 'Test admin', permissions: CATALOGUE, member_count: 1 },
    { id: FRONT, name: 'Test front desk', permissions: [CATALOGUE[0]], member_count: 1 },
  ],
  catalogue: CATALOGUE,
});

const membersApi = (reply = json({ id: ANA.id, status: 'removed', etag: '"etag-new"' })) =>
  recordWrites(byMethod({ GET: page1([ANA, BEN, OLD, NOMAIL]), PATCH: reply }));

test.describe('team', () => {
  test('lists staff with e-mail, status and roles with their place; deactivated last; no invite button', async ({ page }) => {
    await mockApi(page, { '/v1/members': membersApi() });
    await page.goto(TEAM);
    await expect(page.getByRole('heading', { name: 'Team', level: 1 })).toBeVisible();
    const rows = page.getByRole('table', { name: 'Team' }).getByRole('row');
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(1)).toContainText('test.staff1@example.test');
    await expect(rows.nth(1)).toContainText('Test admin');
    await expect(rows.nth(1)).toContainText('Whole workspace');
    await expect(rows.nth(2)).toContainText('Test front desk');
    await expect(rows.nth(2)).toContainText('Test Location Marina');
    await expect(rows.nth(3)).toContainText('Staff member'); // no e-mail on file
    await expect(rows.nth(4)).toContainText('Deactivated');
    await expect(page.getByText('Inviting new staff is not available here yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: /invite/i })).toHaveCount(0);
  });

  test('Deactivate asks first, says what happens to running work, then sends {status:"removed"} with the member ETag', async ({ page }) => {
    const api = membersApi();
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff1@/ }).getByRole('button', { name: 'Deactivate' }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Deactivate test\.staff1@example\.test\?/ }));
    await expect(dialog).toContainText('Work that is already running may finish');
    expect(api.sent).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Deactivate' }).click();
    await expect(page.getByText('Deactivated', { exact: true }).first()).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/members/${ANA.id}`,
      ifMatch: '"etag-1"',
      body: { status: 'removed' },
    });
  });

  test('Reactivate sends {status:"active"} and says the person starts with no roles', async ({ page }) => {
    const api = membersApi(json({ id: OLD.id, status: 'active', etag: '"etag-x"' }));
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff3@/ }).getByRole('button', { name: 'Reactivate' }).click();
    await expect(page.getByText('Reactivated with no roles')).toBeVisible();
    expectWrite(api.sent[0], { method: 'PATCH', path: `/v1/members/${OLD.id}`, ifMatch: '"etag-3"', body: { status: 'active' } });
  });

  test('the role editor sends the WHOLE new set, with a Location scope', async ({ page }) => {
    const api = membersApi(json({ id: BEN.id, status: 'active', etag: '"etag-y"' }));
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': roleList });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff2@/ }).getByRole('button', { name: 'Roles' }).click();
    const sheet = page.getByRole('dialog', { name: 'Roles' });
    await expect(sheet.getByRole('button', { name: /Role$/ }).first()).toContainText('Test front desk');
    await sheet.getByRole('button', { name: 'Add a role' }).click();
    await chooseOption(page, sheet.locator('div.rounded-\\[var\\(--radius-panel\\)\\]').nth(1), 'Role', 'Test admin');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Roles updated')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/members/${BEN.id}`,
      ifMatch: '"etag-2"',
      body: {
        role_assignments: [
          { role_id: FRONT, scope_type: 'location', location_id: MARINA },
          { role_id: ADMIN, scope_type: 'tenant' },
        ],
      },
    });
  });

  // M10-11 (milestone review HIGH-2): a treating-doctor scope used to be read as "Whole workspace" and saved back
  // tenant-wide, so any edit gave a Doctor every patient's clinical data. The one added test of this file (15th): it is
  // the regression test for that patient-privacy bug.
  test('a treating-doctor role is shown as such and kept when another role is added', async ({ page }) => {
    const DOCTOR = id('stage', 42);
    const DORA = member(5, {
      role_assignments: [{ role_id: DOCTOR, role_name: 'Test doctor', scope_type: 'treating_doctor', location_id: null }],
    });
    const api = recordWrites(
      byMethod({ GET: page1([DORA]), PATCH: json({ id: DORA.id, status: 'active', etag: '"etag-z"' }) }),
    );
    const roles = json({
      data: [
        { id: DOCTOR, name: 'Test doctor', permissions: [CATALOGUE[0]], member_count: 1 },
        { id: FRONT, name: 'Test front desk', permissions: [CATALOGUE[0]], member_count: 1 },
      ],
      catalogue: CATALOGUE,
    });
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': roles });
    await page.goto(TEAM);
    const row = page.getByRole('row', { name: /test\.staff5@/ });
    await expect(row).toContainText('Contacts they treat');
    await expect(row).not.toContainText('Whole workspace');
    await row.getByRole('button', { name: 'Roles' }).click();
    const sheet = page.getByRole('dialog', { name: 'Roles' });
    await expect(sheet.getByRole('button', { name: /Applies to$/ }).first()).toContainText('Contacts they treat');
    await sheet.getByRole('button', { name: 'Add a role' }).click();
    await chooseOption(page, sheet.locator('div.rounded-\\[var\\(--radius-panel\\)\\]').nth(1), 'Role', 'Test front desk');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Roles updated')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/members/${DORA.id}`,
      ifMatch: '"etag-5"',
      body: {
        role_assignments: [
          { role_id: DOCTOR, scope_type: 'treating_doctor' },
          { role_id: FRONT, scope_type: 'tenant' },
        ],
      },
    });
  });

  // M10-11 isolation audit (MEDIUM): after a 412 the sheet kept the rows it opened with and sent them under the new
  // ETag, so another admin's narrowing (whole workspace -> patients they treat) was silently undone. The 16th test of
  // this file: it guards the same patient-privacy rule as the one above, on the concurrent path.
  test('after a 412 Reload, the roles are read again: another admin’s narrower scope is kept', async ({ page }) => {
    const DOCTOR = id('stage', 42);
    const doctorAt = (scope_type: string, etag: string) =>
      member(5, {
        etag,
        role_assignments: [{ role_id: DOCTOR, role_name: 'Test doctor', scope_type, location_id: null }],
      });
    let narrowed = false; // another admin narrows Dora while this one is editing
    const list = (route: Parameters<ReturnType<typeof page1>>[0]) =>
      page1([narrowed ? doctorAt('treating_doctor', '"etag-9"') : doctorAt('tenant', '"etag-5"')])(route);
    const api = recordWrites(list, [
      (route) => {
        narrowed = true;
        return refuse(412, 'precondition_failed', 'Changed by someone else')(route);
      },
      json({ id: id('contact', 45), status: 'active', etag: '"etag-10"' }),
    ]);
    const roles = json({
      data: [
        { id: DOCTOR, name: 'Test doctor', permissions: [CATALOGUE[0]], member_count: 1 },
        { id: FRONT, name: 'Test front desk', permissions: [CATALOGUE[0]], member_count: 1 },
      ],
      catalogue: CATALOGUE,
    });
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': roles });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff5@/ }).getByRole('button', { name: 'Roles' }).click();
    const sheet = page.getByRole('dialog', { name: 'Roles' });
    await sheet.getByRole('button', { name: 'Add a role' }).click();
    await chooseOption(page, sheet.locator('div.rounded-\\[var\\(--radius-panel\\)\\]').nth(1), 'Role', 'Test front desk');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await sheet.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByRole('button', { name: /Applies to$/ }).first()).toContainText('Contacts they treat');
    await sheet.getByRole('button', { name: 'Add a role' }).click();
    await chooseOption(page, sheet.locator('div.rounded-\\[var\\(--radius-panel\\)\\]').nth(1), 'Role', 'Test front desk');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Roles updated')).toBeVisible();
    expectWrite(api.sent[1], {
      method: 'PATCH',
      path: `/v1/members/${id('contact', 45)}`,
      ifMatch: '"etag-9"',
      body: {
        role_assignments: [
          { role_id: DOCTOR, scope_type: 'treating_doctor' },
          { role_id: FRONT, scope_type: 'tenant' },
        ],
      },
    });
  });

  test('the same role twice for the same place is caught in the form and nothing is sent', async ({ page }) => {
    const api = membersApi();
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': roleList });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff1@/ }).getByRole('button', { name: 'Roles' }).click();
    const sheet = page.getByRole('dialog', { name: 'Roles' });
    await sheet.getByRole('button', { name: 'Add a role' }).click();
    await chooseOption(page, sheet.locator('div.rounded-\\[var\\(--radius-panel\\)\\]').nth(1), 'Role', 'Test admin');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByText('The same role is listed twice for the same place.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('giving more than you hold is refused in words and the sheet stays open', async ({ page }) => {
    const api = membersApi(refuse(403, 'forbidden', 'You cannot give out more than you hold.'));
    await mockApi(page, { '/v1/members': api, '/v1/members/:id': api, '/v1/roles': roleList });
    await page.goto(TEAM);
    await page.getByRole('row', { name: /test\.staff2@/ }).getByRole('button', { name: 'Roles' }).click();
    const sheet = page.getByRole('dialog', { name: 'Roles' });
    await sheet.getByRole('button', { name: 'Remove this role' }).click();
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toBeVisible();
    await expect(sheet).toBeVisible();
  });

  test('without permission the Team page shows the not-permitted state', async ({ page }) => {
    await mockApi(page, { '/v1/members': forbidden });
    await page.goto(TEAM);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });

  test('keeps no address in the page address, the title or browser storage', async ({ page }) => {
    await mockApi(page, { '/v1/members': membersApi() });
    await page.goto(TEAM);
    await expect(page.getByText('test.staff1@example.test')).toBeVisible();
    expect(page.url()).not.toContain('staff');
    expect(await page.title()).not.toContain('staff');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(stored).not.toContain('example.test');
  });
});

test.describe('roles', () => {
  test('shows every permission by module against every role, ticks where a role holds it, and no edit box', async ({ page }) => {
    await mockApi(page, { '/v1/roles': roleList });
    await page.goto(ROLES);
    await expect(page.getByRole('heading', { name: 'Roles', level: 1 })).toBeVisible();
    const table = page.getByRole('table', { name: 'Roles' });
    await expect(table.getByRole('columnheader', { name: /Test admin/ })).toContainText('1 people');
    await expect(table.getByRole('row', { name: /Change leads/ }).getByRole('cell').nth(0)).toContainText('Allowed');
    await expect(table.getByRole('row', { name: /Change leads/ }).getByRole('cell').nth(1)).toContainText('Not allowed');
    await expect(table.getByRole('row', { name: /See leads/ }).getByRole('cell').nth(1)).toContainText('Allowed');
    await expect(page.getByRole('textbox')).toHaveCount(0);
  });

  test('without permission the Roles page shows the not-permitted state', async ({ page }) => {
    await mockApi(page, { '/v1/roles': forbidden });
    await page.goto(ROLES);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`team with the role editor, and roles: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/members': membersApi(), '/v1/roles': roleList });
      await page.goto(TEAM);
      await expect(page.getByRole('table', { name: 'Team' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await page.getByRole('row', { name: /test\.staff1@/ }).getByRole('button', { name: 'Roles' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page);
      await page.goto(ROLES);
      await expect(page.getByRole('table', { name: 'Roles' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
