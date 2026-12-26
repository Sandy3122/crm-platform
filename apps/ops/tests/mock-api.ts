// The ops API mocked at the network layer, for the console's browser specs. Synthetic values only: no server runs.
import type { BrowserContext, Page, Request } from '@playwright/test';

export const CSRF_START = 'csrfstartvalue';
export const CSRF_PRE = 'csrfprevalue';
export const CSRF_SESSION = 'csrfsessionvalue';
// a made-up authenticator key (letters only)
export const MANUAL_KEY = 'JBSWYTDPEHPKTPXPJBSWYTDPEHPKTPXP';

export function me(role: 'owner' | 'support' | 'billing') {
  return {
    operatorId: '01900000-0000-7000-8000-00000000b001',
    role,
    sessionExpiresAt: '2030-01-01T08:00:00.000Z',
    idleExpiresAt: '2030-01-01T00:30:00.000Z',
    stepUpValidUntil: null,
    csrfToken: CSRF_SESSION,
  };
}

export interface MockOptions {
  role: 'owner' | 'support' | 'billing';
  next: 'totp_enrol' | 'totp';
  /** start signed in (GET /me answers 200 at once) */
  signedIn?: boolean;
}

/** Every request the page sent to the ops API, for the spec to check. */
export async function mockOpsApi(target: Page | BrowserContext, opts: MockOptions): Promise<Request[]> {
  const sent: Request[] = [];
  let signedIn = opts.signedIn ?? false;
  const problem = (status: number, code: string) => ({
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ status, code, title: code }),
  });
  await target.route('**/ops/v1/**', async (route) => {
    const req = route.request();
    sent.push(req);
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    const method = req.method();
    if (method === 'GET' && path === '/me')
      return signedIn ? route.fulfill({ json: me(opts.role) }) : route.fulfill(problem(401, 'session_required'));
    if (method === 'GET' && path === '/auth/start') return route.fulfill({ json: { csrfToken: CSRF_START } });
    if (method === 'POST' && path === '/auth/code-request') return route.fulfill({ status: 202, json: {} });
    if (method === 'POST' && path === '/auth/code-verify') {
      const body = req.postDataJSON() as { code?: string };
      if (body.code !== '246810') return route.fulfill(problem(400, 'code_invalid'));
      return route.fulfill({ json: { next: opts.next, csrfToken: CSRF_PRE } });
    }
    if (method === 'POST' && path === '/auth/totp/enrol/start')
      return route.fulfill({
        json: {
          otpauthUri: `otpauth://totp/Operator%20console?secret=${MANUAL_KEY}&issuer=crm-ops`,
          manualKey: MANUAL_KEY,
        },
      });
    if (method === 'POST' && (path === '/auth/totp/enrol/confirm' || path === '/auth/totp/verify')) {
      const body = req.postDataJSON() as { code?: string };
      if (body.code !== '135790') return route.fulfill(problem(400, 'totp_invalid'));
      signedIn = true;
      return route.fulfill({ json: me(opts.role) });
    }
    if (method === 'POST' && path === '/auth/sign-out') {
      signedIn = false;
      return route.fulfill({ status: 204 });
    }
    // Home's Needs a decision list (M17-09): empty unless a spec mocks it (business-actions-mock.ts)
    if (method === 'GET' && path === '/decision-due') return route.fulfill({ json: { items: [] } });
    // and its payment matters (M17-13): none unless a spec mocks them
    if (method === 'GET' && path === '/billing/attention') return route.fulfill({ json: { items: [] } });
    return route.fulfill(problem(500, 'not_mocked'));
  });
  return sent;
}
