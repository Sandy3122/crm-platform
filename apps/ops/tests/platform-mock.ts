// The Platform pages' API mocked at the network layer (M17-20, M17-21), on top of mockOpsApi. Synthetic values only: made-up
// ids, example.test addresses, no key value is ever answered.
import type { Page, Request } from '@playwright/test';

export const BUSINESS = '01900000-0000-7000-8000-00000000c001';
export const GHOST = '01900000-0000-7000-8000-00000000dead';

const problem = (status: number, code: string, errors?: { field: string; code: string }[]) => ({
  status,
  contentType: 'application/problem+json',
  body: JSON.stringify({ status, code, title: code, ...(errors ? { errors } : {}) }),
});

/** Every Platform request the page sent, for the spec to check. Register AFTER mockOpsApi (the later route wins). */
export async function mockPlatformApi(page: Page): Promise<Request[]> {
  const sent: Request[] = [];
  const keys = [
    { name: 'meta_app_secret', set: false, changedAt: null, inDeployment: false },
    { name: 'meta_verify_token', set: true, changedAt: '2026-12-01T09:00:00.000Z', inDeployment: true },
    { name: 'google_oauth_client_secret', set: false, changedAt: null, inDeployment: false },
    { name: 'webhook_park_key', set: false, changedAt: null, inDeployment: false },
    { name: 'smtp_password', set: true, changedAt: '2026-11-20T09:00:00.000Z', inDeployment: true },
  ];
  await page.route(/\/ops\/v1\/(platform|businesses)\//, async (route) => {
    const req = route.request();
    sent.push(req);
    const url = new URL(req.url());
    const path = url.pathname.replace('/ops/v1', '');
    const m = req.method();
    const body = (m === 'GET' ? {} : req.postDataJSON()) as Record<string, unknown>;
    if (m === 'GET' && path === '/platform/settings')
      return route.fulfill({
        json: {
          signupDailyLimit: { value: 50, deploymentValue: 200, changedAt: '2026-12-20T10:00:00.000Z' },
          keys,
          secretStore: true,
        },
      });
    if (m === 'PUT' && path === '/platform/settings/signup-limit')
      return route.fulfill({ json: { value: body.value, deploymentValue: 200, changedAt: '2026-12-26T12:00:00.000Z' } });
    if (m === 'PUT' && path.startsWith('/platform/keys/')) {
      const name = path.split('/').pop() as string;
      const k = keys.find((x) => x.name === name);
      if (!k) return route.fulfill(problem(404, 'not_found'));
      Object.assign(k, { set: true, changedAt: '2026-12-26T12:00:00.000Z' });
      return route.fulfill({ json: { name, set: true, changedAt: '2026-12-26T12:00:00.000Z' } });
    }
    if (m === 'GET' && path === `/businesses/${BUSINESS}/switches`)
      return route.fulfill({ json: { adResultsMeta: 'running', adResultsGoogle: 'none' } });
    if (path.startsWith(`/businesses/${GHOST}/`)) return route.fulfill(problem(404, 'not_found'));
    if (m === 'POST' && path.endsWith('/maintenance/renew-feed'))
      return route.fulfill({
        json:
          body.mode === 'preview'
            ? { count: 1, businesses: [] }
            : { count: 1, businesses: [{ businessId: BUSINESS, failed: false }] },
      });
    if (m === 'POST' && path === '/platform/maintenance/clear-erased-messages')
      return route.fulfill({ json: { businesses: [{ businessId: BUSINESS, rawMessages: 3, queuedMessages: 1, failed: false }] } });
    if (m === 'POST' && path === '/platform/maintenance/backfill-role-templates')
      return route.fulfill({ json: { businesses: [{ businessId: BUSINESS, created: 1, toppedUp: 2, differs: 0, skipped: false, failed: false }] } });
    if (m === 'POST' && path === '/platform/maintenance/secret-orphans')
      return route.fulfill(problem(409, 'conflict', [{ field: 'job', code: 'store_cannot_list' }]));
    if (m === 'POST' && path.endsWith('/maintenance/clear-ip-allowlist'))
      return route.fulfill({ json: { entries: 2, removed: body.mode === 'run' ? 2 : 0, state: 'on' } });
    if (m === 'POST' && path.endsWith('/maintenance/ad-results-stop'))
      return route.fulfill({ json: { businesses: [{ businessId: BUSINESS, outcome: 'would_stop', open: 4 }] } });
    if (m === 'POST' && path.endsWith('/maintenance/lead-check'))
      return route.fulfill({ json: { moved: false, openedAt: null, pagesWaiting: 0, missing: [], openBefore: null } });
    if (m === 'POST' && path === '/platform/maintenance/partner-key-check')
      return route.fulfill({ json: { usable: true, algorithm: 'ES256', thumbprint: 'abcdefghijklmnop' } });
    if (m === 'GET' && path === '/platform/config')
      return route.fulfill({
        json: {
          settings: [
            { name: 'CRM_DB_HOST', value: 'db.example.invalid' },
            { name: 'CRM_OPS_HOST', value: 'ops.example.invalid' },
            { name: 'CRM_SMTP_PASSWORD', value: 'set' },
          ],
        },
      });
    if (m === 'GET' && path === '/platform/email')
      return route.fulfill({
        json: {
          sender: { from: 'no-reply@example.test', server: 'smtp.example.test:587', tls: 'starttls' },
          mails: [
            { kind: 'login_code', group: 'sign_in' },
            { kind: 'invite', group: 'staff' },
            { kind: 'test_message', group: 'operator' },
          ],
        },
      });
    if (m === 'GET' && path.startsWith('/platform/email/mails/'))
      return route.fulfill({
        json: {
          kind: 'login_code',
          group: 'sign_in',
          subject: 'Your CRM Platform sign-in code',
          text: 'Your sign-in code is 123456.\nIt works for 10 minutes.',
        },
      });
    if (m === 'POST' && path === '/platform/email/test-send') return route.fulfill({ status: 202, json: { sent: true } });
    if (m === 'GET' && path === '/platform/email/deliveries')
      return route.fulfill({
        json: {
          days: Number(url.searchParams.get('days') ?? 7),
          byKind: [
            { kind: 'login_code', sent: 120, failed: 2, bounced: 0 },
            { kind: 'invite', sent: 14, failed: 0, bounced: 0 },
          ],
          byBusiness: [{ businessId: BUSINESS, sent: 30, failed: 1, bounced: 0 }],
        },
      });
    if (m === 'POST' && path === '/platform/email/lookup')
      return route.fulfill({
        json: {
          deliveries: [
            { at: '2026-12-26T11:58:00.000Z', kind: 'login_code', result: 'sent', errorCode: null, businessId: BUSINESS },
            { at: '2026-12-26T11:50:00.000Z', kind: 'login_code', result: 'failed', errorCode: 'EENVELOPE', businessId: null },
          ],
        },
      });
    return route.fulfill(problem(500, 'not_mocked'));
  });
  return sent;
}
