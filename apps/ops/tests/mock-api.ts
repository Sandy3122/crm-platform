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
  /** M17-18: the activity log has entries (by default it is empty) */
  activity?: 'empty' | 'full';
  /** M17-18: the owner is the last active owner (a demotion or disable of self is refused) */
  lastOwner?: boolean;
}

// M17-15/18: People, Our team and the activity log (synthetic ids, names and addresses only)
export const STAFF_ADDRESS = 'front.desk@harbour.example.test';
export const STAFF_ID = '01900000-0000-7000-8000-00000000c001';
export const SELF_ID = '01900000-0000-7000-8000-00000000b001';
export function staffUser(signInBlocked = false) {
  return {
    staffUserId: STAFF_ID,
    signInBlocked,
    businesses: [
      {
        businessId: '01900000-0000-7000-8000-00000000d001',
        businessName: 'Harbour Dental',
        businessState: 'active',
        membership: 'active',
        roles: ['Front desk'],
      },
      {
        businessId: '01900000-0000-7000-8000-00000000d002',
        businessName: 'Northside Fitness',
        businessState: 'active',
        membership: 'active',
        roles: ['Billing clerk', 'Reports'],
      },
    ],
  };
}
const operator = (id: string, role: string, state: string, email: string, authenticatorSet = true) => ({
  operatorId: id,
  role,
  state,
  email,
  authenticatorSet,
  createdAt: '2026-12-01T09:00:00.000Z',
  disabledAt: null,
  // an invite works for 7 days; the billing invite in this mock has run out, a new one is open
  inviteExpiresAt: state === 'invited' ? (email.startsWith('billing') ? '2026-12-08T09:00:00.000Z' : '2030-01-08T09:00:00.000Z') : null,
});
export function operators() {
  return [
    operator(SELF_ID, 'owner', 'active', 'owner@ops.example.test'),
    operator('01900000-0000-7000-8000-00000000b002', 'support', 'active', 'support@ops.example.test'),
    operator('01900000-0000-7000-8000-00000000b003', 'billing', 'invited', 'billing@ops.example.test', false),
  ];
}
export function activityEntry(n: number) {
  return {
    id: `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`,
    at: new Date(Date.UTC(2026, 11, 26, 12, 0) - n * 60_000).toISOString(),
    operatorId: n % 2 ? SELF_ID : '01900000-0000-7000-8000-00000000b002',
    operatorRole: n % 2 ? 'owner' : 'support',
    action: n % 3 ? 'staff.read' : 'staff.sign_in_block',
    businessId: n % 3 ? null : '01900000-0000-7000-8000-00000000d001',
    businessName: n % 3 ? null : 'Harbour Dental',
    reasonCode: 'locked_out',
    ticket: 'OPS-4101',
    result: n % 4 ? 'done' : 'refused',
    resultCode: n % 4 ? null : 'not_found',
    correlationId: null,
    durationMinutes: null,
  };
}

/** Every request the page sent to the ops API, for the spec to check. */
export async function mockOpsApi(target: Page | BrowserContext, opts: MockOptions): Promise<Request[]> {
  const sent: Request[] = [];
  let signedIn = opts.signedIn ?? false;
  let steppedUp = false;
  let blocked = false;
  const team = operators();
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
    // M17-15: People
    if (method === 'POST' && path === '/staff-users/lookup') {
      const body = req.postDataJSON() as { email?: string };
      if (!/^[^@\s*%]+@[^@\s*%]+\.[a-z]+$/i.test(body.email?.trim() ?? ''))
        return route.fulfill({
          status: 422,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            status: 422,
            code: 'validation_failed',
            errors: [{ field: 'email', code: 'exact_email_required' }],
          }),
        });
      if (body.email?.trim().toLowerCase() !== STAFF_ADDRESS) return route.fulfill(problem(404, 'not_found'));
      return route.fulfill({ json: staffUser(blocked) });
    }
    const staffAction = /^\/staff-users\/([^/]+)\/([a-z-]+)$/.exec(path);
    if (method === 'POST' && staffAction) {
      if (staffAction[1] !== STAFF_ID) return route.fulfill(problem(404, 'not_found'));
      if (staffAction[2] === 'sign-in-block') blocked = true;
      if (staffAction[2] === 'sign-in-unblock') blocked = false;
      return route.fulfill({ json: staffUser(blocked) });
    }
    // M17-18: Our team (owner actions ask for the authenticator code once)
    if (method === 'POST' && path === '/auth/step-up') {
      const body = req.postDataJSON() as { code?: string };
      if (body.code !== '135790') return route.fulfill(problem(400, 'totp_invalid'));
      steppedUp = true;
      return route.fulfill({ json: { stepUpValidUntil: '2030-01-01T00:10:00.000Z' } });
    }
    if (method === 'GET' && path === '/operators') return route.fulfill({ json: { items: team } });
    if (method === 'POST' && path.startsWith('/operators')) {
      if (!steppedUp) return route.fulfill(problem(403, 'step_up_required'));
      const body = (req.postDataJSON() ?? {}) as { email?: string; role?: string };
      if (path === '/operators') {
        // an address still invited gets the invite again (200); a new one is added (201)
        const again = team.find((o) => o.email === body.email && o.state === 'invited');
        if (again) {
          again.inviteExpiresAt = '2030-01-08T09:00:00.000Z';
          return route.fulfill({ status: 200, json: again });
        }
        const added = operator('01900000-0000-7000-8000-00000000b009', body.role ?? 'support', 'invited', body.email ?? '', false);
        team.push(added);
        return route.fulfill({ status: 201, json: added });
      }
      const m = /^\/operators\/([^/]+)\/([a-z-]+)$/.exec(path);
      const target = team.find((o) => o.operatorId === m?.[1]);
      if (!m || !target) return route.fulfill(problem(404, 'not_found'));
      if (opts.lastOwner && target.operatorId === SELF_ID && m[2] !== 'second-factor-reset')
        return route.fulfill(problem(409, 'last_owner'));
      if (m[2] === 'role') target.role = body.role ?? target.role;
      if (m[2] === 'disable') target.state = 'disabled';
      if (m[2] === 'second-factor-reset') target.authenticatorSet = false;
      return route.fulfill({ json: target });
    }
    // M17-18: the activity log
    if (method === 'GET' && path === '/activity') {
      if (opts.activity !== 'full') return route.fulfill({ json: { items: [], nextCursor: null } });
      const cursor = new URL(req.url()).searchParams.get('cursor');
      const start = cursor ? 50 : 0;
      const items = Array.from({ length: cursor ? 10 : 50 }, (_, i) => activityEntry(start + i + 1));
      return route.fulfill({ json: { items, nextCursor: cursor ? null : 'cGFnZXR3bw' } });
    }
    if (method === 'GET' && path === '/activity/export')
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/csv; charset=utf-8', 'x-rows-truncated': 'false' },
        body: 'at,operator_id,action\r\n2026-12-26T12:00:00.000Z,01900000-0000-7000-8000-00000000b001,staff.read\r\n',
      });
    return route.fulfill(problem(500, 'not_mocked'));
  });
  return sent;
}
