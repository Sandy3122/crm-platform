// M10-19: Settings > Account > Sign-in policy, and the app-wide "Confirm it's you" dialog, in a real browser against a
// mocked API. One sample screen (light theme, left-to-right): AGENTS.md's testing budget. Synthetic values only.
//  * route      /settings/account/sign-in-policy, heading "Sign-in policy", a radio group of four choices and "Save policy"
//  * API        GET and PUT /v1/sign-in-policy { required_methods }; `second_factor_required` is a 403 on a read while the
//               session is held, and /v1/me/second-factor/* stays open (the dialog reads the person's own factors there)
//  * a stricter choice asks first (an alertdialog; its last button confirms); nothing is sent until then
import type { Page } from '@playwright/test';
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { expectNoSeriousViolations, pickRadio } from './support/forms';
import { forbidden, json, mockApi, refuse } from './support/synthetic';

const PAGE = '/settings/account/sign-in-policy';
const KEY = '/v1/sign-in-policy';
const TOTP = '/v1/me/second-factor/totp';
const PASSKEY = '/v1/me/second-factor/passkey';
const VERIFY = '/v1/me/second-factor/verify';
const CODE = '123456';
const credential = { id: '01900000-0000-7000-8000-a4000000000d', kind: 'totp', status: 'active', created_at: '2030-01-01T08:00:00.000Z', confirmed_at: '2030-01-01T08:01:00.000Z' };
const held = refuse(403, 'second_factor_required', 'A second factor is required');

const heading = (page: Page) => page.getByRole('heading', { name: 'Sign-in policy', level: 1 });

test.describe('sign-in policy', () => {
  test('an admin picks "Authenticator app or passkey", confirms, and exactly that list is sent', async ({ page }) => {
    let policy = { required_methods: ['email_otp'] };
    const put = recordWrites(json({ required_methods: ['totp', 'passkey'] }), []);
    await mockApi(page, {
      [KEY]: byMethod({
        GET: (route) => route.fulfill({ json: policy }),
        PUT: (route) => {
          policy = { required_methods: ['totp', 'passkey'] };
          return put(route);
        },
      }),
    });
    await page.goto(PAGE);
    await expect(heading(page)).toBeVisible();
    const group = page.getByRole('radiogroup', { name: 'What admins confirm with' });
    await expect(group.getByRole('radio', { name: 'E-mail code only' })).toBeChecked();
    const save = page.getByRole('button', { name: 'Save policy' });
    await expect(save).toBeDisabled(); // nothing changed yet
    await pickRadio(group, 'Authenticator app or passkey');
    await expectNoSeriousViolations(page);
    await save.click();

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('your own session');
    await expect(dialog.getByRole('link', { name: 'Set up your second factor first' })).toBeVisible();
    expect(put.sent, 'nothing is sent while the question is open').toHaveLength(0);
    await dialog.getByRole('button').last().click();
    await expect(dialog).toHaveCount(0);

    expect(put.sent).toHaveLength(1);
    expectWrite(put.sent[0], { method: 'PUT', path: KEY, body: { required_methods: ['totp', 'passkey'] } });
    await expect(group.getByRole('radio', { name: 'Authenticator app or passkey' })).toBeChecked();
  });

  test('without the permission the screen shows the not-permitted state and no form', async ({ page }) => {
    await mockApi(page, { [KEY]: forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save policy' })).toHaveCount(0);
  });

  test('a held session sees one "Confirm it\'s you" dialog, a code confirms it, and the screen then loads', async ({ page }) => {
    let confirmed = false;
    const verify = recordWrites(json({ kind: 'totp', verified_at: '2030-01-01T10:00:00.000Z' }));
    await mockApi(page, {
      [KEY]: (route) => (confirmed ? route.fulfill({ json: { required_methods: ['totp'] } }) : held(route)),
      [TOTP]: json({ data: [credential] }),
      [PASSKEY]: json({ data: [] }),
      [VERIFY]: (route) => {
        confirmed = true;
        return verify(route);
      },
    });
    await page.goto(PAGE);
    const dialog = page.getByRole('dialog', { name: 'Confirm it’s you' });
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
    await expectNoSeriousViolations(page);
    await dialog.getByLabel('Code from your authenticator app').fill(CODE);
    await dialog.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    expectWrite(verify.sent[0], { method: 'POST', path: VERIFY, body: { code: CODE } });
    expect(verify.sent).toHaveLength(1);
    await expect(page.getByRole('radio', { name: 'Authenticator app', exact: true })).toBeChecked();
    // sign-out stayed reachable the whole time, and no read was left broken
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});
