// M10-09: Settings > Operator access and Settings > Second factor in a real browser against a mocked API, written from
// the task's criteria BEFORE the screens exist (apps/web/src/screens/settings/operator-access.tsx and second-factor.tsx).
// Budget: a few tests per screen, one sample in dark and right-to-left (this spec's operator-access screen).
//
// The contract these tests assume (api/openapi.yaml has the API; the page paths, headings and control names are the
// builder's to match, or to change here with a reason):
//  * routes     /settings/workspace/operator-access (heading "Operator access", a table with a row per request)
//               /settings/account/second-factor     (heading "Second factor")
//  * requests   a row shows the operator's ticket code and requested_location; an open (pending) row has buttons whose
//               names start "Approve" and "Deny", an approved row a button whose name starts "Revoke" (a confirmation
//               dialog, role alertdialog, may sit between the click and the send: its last button confirms)
//  * approve    403 `second_factor_required` shows an alert and a LINK to the second-factor screen (not a dead end);
//               any other 403 shows an alert and no such link
//  * second factor   button "Set up an authenticator app" sends POST totp/enroll and shows the secret once; the field
//               "Confirmation code" and button "Confirm" send POST totp/confirm {id, code} and the credential shows as
//               active; the field "Verification code" and button "Verify now" send POST verify {code}
//  * No list-credentials endpoint exists in the contract yet: what the screen shows as active comes from the confirm
//    answer, and nothing here pins a GET.
// Not covered here (no test): removing a credential (DELETE totp/{id}), the deny path, the 10-minute window expiring,
// and wording. The passkey button (M10-04c) has the one test below.
import type { Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, storageText, themedPage } from './support/forms';
import {
  ACCESS_PAGE,
  accessWorld,
  CONFIRM_CODE,
  FACTOR_PAGE,
  operatorRequest,
  PASSKEY_ID,
  requestId,
  SECRET,
  VERIFY_CODE,
} from './support/operator-access';
import { mockApi } from './support/synthetic';

const rowOf = (page: Page, ticket: string) => page.getByRole('table').getByRole('row').filter({ hasText: ticket });
const act = (page: Page, ticket: string, verb: 'Approve' | 'Deny' | 'Revoke') =>
  rowOf(page, ticket).getByRole('button', { name: new RegExp(`^${verb}`) });

/** Presses a button that may or may not ask first (an alertdialog): confirms it when it does, so both builds pass. */
async function pressAndConfirm(page: Page, button: ReturnType<typeof act>, sent: () => number, before: number) {
  await button.click();
  const dialog = page.getByRole('alertdialog');
  await expect
    .poll(async () => {
      if (sent() > before) return true;
      if (await dialog.isVisible()) {
        await dialog.getByRole('button').last().click();
      }
      return sent() > before;
    })
    .toBe(true);
}

async function enrollAndVerify(page: Page) {
  await page.getByRole('button', { name: 'Set up an authenticator app' }).click();
  await expect(page.getByText(SECRET)).toBeVisible(); // shown once, for typing in by hand
  await page.getByLabel('Confirmation code').fill(CONFIRM_CODE);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
}

test.describe('operator access and second factor', () => {
  test('enrol an authenticator app, see it active, verify now, then approve an open request, end to end', async ({ page }) => {
    const w = accessWorld([operatorRequest(1, 'pending', { requested_location: 'ae' })]);
    await mockApi(page, w.routes);

    await page.goto(FACTOR_PAGE);
    await expect(page.getByRole('heading', { name: 'Second factor', level: 1 })).toBeVisible();
    await enrollAndVerify(page);
    await expect(page.getByText(/active/i).first()).toBeVisible();
    // what is active comes from the server's list, not only from this screen's own memory: the list was read, holds
    // the confirmed credential, and a full reload (no local state) still shows it
    await expect.poll(() => w.listReads()).toBeGreaterThan(1); // once on load (empty), again after the confirmation
    expect(w.credentials).toHaveLength(1);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Second factor', level: 1 })).toBeVisible();
    await expect(page.getByText(/active/i).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Set up an authenticator app' })).toBeVisible();
    // the secret is not kept by the browser, not in the address, and is not asked for twice
    expect(await storageText(page)).not.toContain(SECRET);
    expect(new URL(page.url()).search).toBe('');

    await page.getByLabel('Verification code').fill(VERIFY_CODE);
    await page.getByRole('button', { name: 'Verify now' }).click();
    await expect.poll(() => w.verify.sent.length).toBe(1);

    await page.goto(ACCESS_PAGE);
    await expect(page.getByRole('heading', { name: 'Operator access', level: 1 })).toBeVisible();
    await expect(rowOf(page, 'OPS-1001')).toContainText('ae'); // requested_location is shown (a claim, not proof)
    await pressAndConfirm(page, act(page, 'OPS-1001', 'Approve'), () => w.approve.sent.length, 0);

    // the contract of each write, and the order the admin did them in
    expect(w.enroll.sent).toHaveLength(1);
    expect(w.enroll.sent[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/i);
    expectWrite(w.confirm.sent[0], { method: 'POST', path: '/v1/me/second-factor/totp/confirm', body: { id: expect.any(String), code: CONFIRM_CODE } });
    expectWrite(w.verify.sent[0], { method: 'POST', path: '/v1/me/second-factor/verify', body: { code: VERIFY_CODE } });
    expectWrite(w.approve.sent[0], { method: 'POST', path: `/v1/operator-access-requests/${requestId(1)}/approve` });
    expect(w.log.map((l) => l.split('/').slice(-1)[0])).toEqual(['enroll', 'confirm', 'verify', 'approve']);
    expect(w.approve.sent).toHaveLength(1);
    // the row now shows an approved request that can be revoked, and no longer offers Approve
    await expect(act(page, 'OPS-1001', 'Revoke')).toBeVisible();
    await expect(act(page, 'OPS-1001', 'Approve')).toHaveCount(0);
  });

  test('approve without a fresh second factor is refused and the admin is sent to the second-factor screen, not to a dead end', async ({ page }) => {
    const w = accessWorld([operatorRequest(1, 'pending')], { active: true, verified: false });
    await mockApi(page, w.routes);
    await page.goto(ACCESS_PAGE);
    await pressAndConfirm(page, act(page, 'OPS-1001', 'Approve'), () => w.approve.sent.length, 0);
    await expect(page.getByRole('alert')).toBeVisible();
    // the request stays open: nothing was decided, and it can be tried again
    await expect(act(page, 'OPS-1001', 'Approve')).toBeVisible();
    expect(w.requests[0]?.status).toBe('pending');
    // the way out is inside the refusal itself (not a nav link that happens to be on the page)
    const way = page.getByRole('alert').getByRole('link');
    await expect(way).toBeVisible();
    await way.click();
    await expect(page).toHaveURL(new RegExp(`${FACTOR_PAGE}$`));
    await expect(page.getByRole('heading', { name: 'Second factor', level: 1 })).toBeVisible();
  });

  test('a refusal that is not about the second factor shows an alert and offers no second-factor link', async ({ page }) => {
    // mutation of the rule above: the link must come from `second_factor_required`, not from any 403
    const w = accessWorld([operatorRequest(1, 'pending')], { active: true, verified: true });
    w.routes['/v1/operator-access-requests/:id/approve'] = (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/problem+json',
        body: JSON.stringify({ type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden' }),
      });
    await mockApi(page, w.routes);
    await page.goto(ACCESS_PAGE);
    await act(page, 'OPS-1001', 'Approve').click();
    const dialog = page.getByRole('alertdialog');
    if (await dialog.isVisible()) await dialog.getByRole('button').last().click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('alert').getByRole('link')).toHaveCount(0);
  });

  test('revoke ends an approved request; revoking one that already ended is handled cleanly with a refresh, no dead end', async ({ page }) => {
    const w = accessWorld(
      [operatorRequest(1, 'approved'), operatorRequest(2, 'approved', { requested_location: 'remote_apac' })],
      { active: true, verified: true, endedElsewhere: [requestId(2)] },
    );
    await mockApi(page, w.routes);
    await page.goto(ACCESS_PAGE);
    await expect(rowOf(page, 'OPS-1001')).toContainText('ae');
    await expect(rowOf(page, 'OPS-1002')).toContainText('remote_apac');

    await pressAndConfirm(page, act(page, 'OPS-1001', 'Revoke'), () => w.revoke.sent.length, 0);
    expectWrite(w.revoke.sent[0], { method: 'POST', path: `/v1/operator-access-requests/${requestId(1)}/revoke` });
    await expect(act(page, 'OPS-1001', 'Revoke')).toHaveCount(0);
    await expect(rowOf(page, 'OPS-1001')).toContainText(/revoked/i);

    // a second revoke of access that another admin already ended: the server answers 409 operator_access_not_open
    await pressAndConfirm(page, act(page, 'OPS-1002', 'Revoke'), () => w.revoke.sent.length, 1);
    expectWrite(w.revoke.sent[1], { method: 'POST', path: `/v1/operator-access-requests/${requestId(2)}/revoke` });
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(rowOf(page, 'OPS-1002')).toContainText(/revoked/i); // the list was refreshed
    await expect(act(page, 'OPS-1002', 'Revoke')).toHaveCount(0);
    expect(w.revoke.sent).toHaveLength(2); // no automatic retry
  });
});

// M10-04c: the passkey button. A real authenticator cannot run in Playwright, so the browser's own
// navigator.credentials.create/get are replaced with a stand-in (the real @simplewebauthn/browser still runs on top of
// it and turns the answer into JSON). The first prompt is closed by the person (a cancel, not an error), the second works.
test.describe('passkeys', () => {
  test('add a passkey (a closed prompt is not an error), see it listed, then verify with it', async ({ page }) => {
    const w = accessWorld([], { active: true });
    await mockApi(page, w.routes);
    await page.addInitScript(() => {
      const bytes = (text: string) => new TextEncoder().encode(text).buffer;
      const state = { cancelNext: true };
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: {
          create: async () => {
            (window as unknown as { prompts?: number }).prompts = ((window as unknown as { prompts?: number }).prompts ?? 0) + 1;
            if (state.cancelNext) {
              state.cancelNext = false;
              throw new DOMException('The prompt was closed.', 'NotAllowedError');
            }
            return {
              id: 'cHJvb2YtaWQ',
              rawId: bytes('proof-id'),
              type: 'public-key',
              authenticatorAttachment: 'platform',
              getClientExtensionResults: () => ({}),
              response: { clientDataJSON: bytes('{}'), attestationObject: bytes('attestation'), getTransports: () => ['internal'] },
            };
          },
          get: async () => ({
            id: 'cHJvb2YtaWQ',
            rawId: bytes('proof-id'),
            type: 'public-key',
            authenticatorAttachment: 'platform',
            getClientExtensionResults: () => ({}),
            response: { clientDataJSON: bytes('{}'), authenticatorData: bytes('data'), signature: bytes('sig'), userHandle: null },
          }),
        },
      });
    });

    await page.goto(FACTOR_PAGE);
    await expect(page.getByRole('heading', { name: 'Second factor', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Verify with a passkey' })).toHaveCount(0); // none yet

    // the person closes the browser's prompt: nothing is sent to be verified, nothing alarming is shown
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await expect.poll(() => w.passkeyOptions.sent.length).toBe(1);
    // the prompt was shown and closed, and the button has stopped working on it (a press during that would be ignored)
    await page.waitForFunction(() => (window as unknown as { prompts?: number }).prompts === 1);
    await expect(page.getByRole('button', { name: 'Add a passkey' }).getByRole('img')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(w.passkeyRegister.sent).toHaveLength(0);

    // the second try works: the answer is sent once, and the passkey is listed (also after the list is read again)
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await expect(page.getByRole('button', { name: 'Remove passkey 1' })).toBeVisible();
    expect(w.passkeyRegister.sent).toHaveLength(1);
    expectWrite(w.passkeyRegister.sent[0], {
      method: 'POST',
      path: '/v1/me/second-factor/passkey/register/verify',
      body: expect.objectContaining({
        id: 'cHJvb2YtaWQ',
        type: 'public-key',
        response: expect.objectContaining({ attestationObject: expect.any(String), transports: ['internal'] }),
      }),
    });
    expect(w.passkeys.map((p) => p.id)).toEqual([PASSKEY_ID]);

    // verify now offers the passkey next to the code from an app
    await expect(page.getByLabel('Verification code')).toBeVisible();
    await page.getByRole('button', { name: 'Verify with a passkey' }).click();
    await expect(page.getByText(/^Verified at/)).toBeVisible();
    expect(w.passkeyVerify.sent).toHaveLength(1);
    expectWrite(w.passkeyVerify.sent[0], {
      method: 'POST',
      path: '/v1/me/second-factor/passkey/authenticate/verify',
      body: expect.objectContaining({ id: 'cHJvb2YtaWQ', response: expect.objectContaining({ signature: expect.any(String) }) }),
    });
    // nothing of the ceremony stays in the browser or the address
    expect(await storageText(page)).not.toContain('Y2hhbGxlbmdl');
    expect(new URL(page.url()).search).toBe('');
  });
});

// one axe check per route (light, left-to-right); the dark and right-to-left sample is the operator-access one below
test.describe('accessibility, one per route', () => {
  test('operator access has no serious violation', async ({ page }) => {
    const w = accessWorld([operatorRequest(1, 'pending'), operatorRequest(2, 'approved')], { active: true });
    await mockApi(page, w.routes);
    await page.goto(ACCESS_PAGE);
    await expect(page.getByRole('table')).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  test('second factor has no serious violation, with an app enrolled', async ({ page }) => {
    const w = accessWorld([], { active: true, verified: true });
    await mockApi(page, w.routes);
    await page.goto(FACTOR_PAGE);
    await expect(page.getByRole('heading', { name: 'Second factor', level: 1 })).toBeVisible();
    await expect(page.getByText(/active/i).first()).toBeVisible();
    await expectNoSeriousViolations(page);
  });
});

// the one sample of the operator-access screen in both colour schemes and both directions
for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`operator access: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      const w = accessWorld([operatorRequest(1, 'pending'), operatorRequest(2, 'approved'), operatorRequest(3, 'denied')]);
      await mockApi(page, w.routes);
      await page.goto(ACCESS_PAGE);
      await expect(page.getByRole('table')).toBeVisible();
      await expect(rowOf(page, 'OPS-1001')).toBeVisible();
      await expectNoSeriousViolations(page);
      await shot(page, `settings-operator-access-${scheme}-${dir}`);
      await context.close();
    });
  }
}
