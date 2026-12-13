// A stateful mock of the operator-access and second-factor APIs for the M10-09 screen specs. It behaves like the
// contract in api/openapi.yaml (operator-access-requests, me/second-factor): Approve is refused with 403
// `second_factor_required` unless the session verified a code first; a request that is not open (or not approved, for
// Revoke) answers 409 `operator_access_not_open`. Synthetic values only (invented ticket codes, reserved example data).
import { byMethod, type Sent, recordWrites } from '../fixtures';
import { fieldProblem } from './forms';
import { type Answer, json, refuse } from './synthetic';

// Where the two screens live. The paths and the names of controls below are the contract these tests ASSUME (the
// builder may rename one, in the test with a reason, not by working around it).
export const ACCESS_PAGE = '/settings/workspace/operator-access';
export const FACTOR_PAGE = '/settings/account/second-factor';
export const CONFIRM_CODE = '123456';
export const VERIFY_CODE = '654321';
export const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
export const OTPAUTH = `otpauth://totp/Example:admin%40example.invalid?secret=${SECRET}&issuer=Example`;

export interface OperatorRequest {
  id: string;
  operator_issuer: string;
  operator_subject: string;
  status: 'pending' | 'approved' | 'denied' | 'revoked';
  reason_code: string;
  ticket_code: string;
  requested_minutes: number;
  membership_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  requested_location: string | null;
}

export const requestId = (n: number): string => `01900000-0000-7000-8000-a1${String(n).padStart(10, '0')}`;
const ADMIN_MEMBERSHIP = '01900000-0000-7000-8000-a2000000000a';

export function operatorRequest(n: number, status: OperatorRequest['status'], over: Partial<OperatorRequest> = {}): OperatorRequest {
  const decided = status !== 'pending';
  return {
    id: requestId(n),
    operator_issuer: 'https://operators.example.invalid',
    operator_subject: `operator-${n}`,
    status,
    reason_code: 'support_ticket',
    ticket_code: `OPS-${1000 + n}`,
    requested_minutes: 60,
    membership_id: status === 'approved' || status === 'revoked' ? '01900000-0000-7000-8000-a3000000000b' : null,
    decided_by: decided ? ADMIN_MEMBERSHIP : null,
    decided_at: decided ? '2030-01-01T10:00:00.000Z' : null,
    expires_at: status === 'approved' ? '2099-01-01T11:00:00.000Z' : null,
    revoked_at: status === 'revoked' ? '2030-01-01T10:30:00.000Z' : null,
    created_at: '2030-01-01T09:00:00.000Z',
    requested_location: 'ae',
    ...over,
  };
}

export const PASSKEY_ID = '01900000-0000-7000-8000-a5000000000e';

export interface AccessWorld {
  requests: OperatorRequest[];
  /** every write of every route, in the order the browser sent it: "METHOD path" */
  log: string[];
  /** the writes of each route, with headers and bodies */
  approve: Answer & { sent: Sent[] };
  deny: Answer & { sent: Sent[] };
  revoke: Answer & { sent: Sent[] };
  enroll: Answer & { sent: Sent[] };
  confirm: Answer & { sent: Sent[] };
  verify: Answer & { sent: Sent[] };
  state: { verified: boolean; active: boolean };
  /** what GET /v1/me/second-factor/totp answers: the credentials confirmed so far (seeded when `active`) */
  credentials: { id: string; kind: 'totp'; status: 'active'; created_at: string; confirmed_at: string }[];
  /** what GET /v1/me/second-factor/passkey answers: the passkeys registered so far */
  passkeys: { id: string; kind: 'passkey'; status: 'active'; created_at: string; confirmed_at: string }[];
  passkeyRegister: Answer & { sent: Sent[] };
  passkeyOptions: Answer & { sent: Sent[] };
  passkeyVerify: Answer & { sent: Sent[] };
  /** how many times the list was read, so a test can prove the screen draws from it */
  listReads: () => number;
  routes: Record<string, Answer>;
}

/**
 * `endedElsewhere`: ids that another admin already revoked, while this screen still shows them approved (a stale list):
 * a Revoke on one of them answers 409 `operator_access_not_open` and the next list shows it revoked.
 */
export function accessWorld(
  initial: OperatorRequest[],
  opts: { verified?: boolean; active?: boolean; endedElsewhere?: string[] } = {},
): AccessWorld {
  const requests = initial.map((r) => ({ ...r }));
  const state = { verified: opts.verified ?? false, active: opts.active ?? false };
  const stale = new Set(opts.endedElsewhere ?? []);
  const log: string[] = [];
  let reads = 0;
  const credentials: AccessWorld['credentials'] = state.active
    ? [{ id: '01900000-0000-7000-8000-a4000000000d', kind: 'totp', status: 'active', created_at: '2030-01-01T08:00:00.000Z', confirmed_at: '2030-01-01T08:01:00.000Z' }]
    : [];
  const passkeys: AccessWorld['passkeys'] = [];
  let pendingId = '';
  const find = (route: Parameters<Answer>[0]) => {
    const id = new URL(route.request().url()).pathname.split('/').slice(-2)[0];
    return requests.find((r) => r.id === id);
  };
  const tracked = (answer: Answer): Answer & { sent: Sent[] } => {
    const inner = recordWrites(answer);
    const wrapped = (route: Parameters<Answer>[0]) => {
      log.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
      return inner(route);
    };
    return Object.assign(wrapped, { get sent() { return inner.sent; } }) as Answer & { sent: Sent[] };
  };

  const approve = tracked((route) => {
    const r = find(route);
    if (!r) return refuse(404, 'not_found', 'Not found')(route);
    if (!state.verified) return refuse(403, 'second_factor_required', 'A second factor is required')(route);
    if (r.status !== 'pending') return refuse(409, 'operator_access_not_open', 'Not open')(route);
    Object.assign(r, { status: 'approved', decided_by: ADMIN_MEMBERSHIP, decided_at: '2030-01-01T10:00:00.000Z', expires_at: '2099-01-01T11:00:00.000Z', membership_id: '01900000-0000-7000-8000-a3000000000b' });
    return json(r)(route);
  });
  const deny = tracked((route) => {
    const r = find(route);
    if (!r) return refuse(404, 'not_found', 'Not found')(route);
    if (r.status !== 'pending') return refuse(409, 'operator_access_not_open', 'Not open')(route);
    Object.assign(r, { status: 'denied', decided_by: ADMIN_MEMBERSHIP, decided_at: '2030-01-01T10:00:00.000Z' });
    return json(r)(route);
  });
  const revoke = tracked((route) => {
    const r = find(route);
    if (!r) return refuse(404, 'not_found', 'Not found')(route);
    if (stale.has(r.id)) {
      Object.assign(r, { status: 'revoked', revoked_at: '2030-01-01T10:30:00.000Z' });
      stale.delete(r.id);
    }
    if (r.status !== 'approved') return refuse(409, 'operator_access_not_open', 'Not open')(route);
    Object.assign(r, { status: 'revoked', revoked_at: '2030-01-01T10:30:00.000Z' });
    return json(r)(route);
  });
  const enroll = tracked(
    byMethod({
      POST: (route) => {
        if (state.active && !state.verified) return refuse(403, 'second_factor_required', 'A second factor is required')(route);
        pendingId = '01900000-0000-7000-8000-a4000000000c';
        return json({ id: pendingId, expires_at: '2099-01-01T00:10:00.000Z', otpauth_uri: OTPAUTH, secret: SECRET }, 201)(route);
      },
    }),
  );
  const confirm = tracked(
    byMethod({
      POST: (route) => {
        const body = route.request().postDataJSON() as { id?: string; code?: string };
        if (body.id !== pendingId || body.code !== CONFIRM_CODE) return fieldProblem(400, [{ field: 'code', code: 'not_accepted' }])(route);
        state.active = true;
        credentials.push({ id: pendingId, kind: 'totp', status: 'active', created_at: '2030-01-01T09:00:00.000Z', confirmed_at: '2030-01-01T09:01:00.000Z' });
        return json({ id: pendingId, status: 'active' })(route);
      },
    }),
  );
  const verify = tracked(
    byMethod({
      POST: (route) => {
        const body = route.request().postDataJSON() as { code?: string };
        if (!state.active || body.code !== VERIFY_CODE) return fieldProblem(400, [{ field: 'code', code: 'not_accepted' }])(route);
        state.verified = true;
        return json({ kind: 'totp', verified_at: '2030-01-01T10:00:00.000Z' })(route);
      },
    }),
  );

  // passkeys: the challenges and answers are synthetic strings; the server's own checks are tested in the backend
  const optionsFor = (kind: 'register' | 'authenticate') =>
    tracked(
      byMethod({
        POST: (route) =>
          json(
            kind === 'register'
              ? {
                  challenge: 'Y2hhbGxlbmdlLXJlZw',
                  rp: { id: 'localhost', name: 'Example clinic CRM' },
                  user: { id: 'dXNlci1oYW5kbGU', name: 'admin@example.invalid', displayName: 'Admin' },
                  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                  timeout: 300000,
                  attestation: 'none',
                }
              : { challenge: 'Y2hhbGxlbmdlLWF1dGg', rpId: 'localhost', timeout: 300000, userVerification: 'preferred' },
          )(route),
      }),
    );
  const passkeyOptionsRegister = optionsFor('register');
  const passkeyOptionsAuth = optionsFor('authenticate');
  const passkeyRegister = tracked(
    byMethod({
      POST: (route) => {
        passkeys.push({ id: PASSKEY_ID, kind: 'passkey', status: 'active', created_at: '2030-01-01T09:30:00.000Z', confirmed_at: '2030-01-01T09:30:00.000Z' });
        return json({ id: PASSKEY_ID, status: 'active' }, 201)(route);
      },
    }),
  );
  const passkeyVerify = tracked(
    byMethod({
      POST: (route) => {
        state.verified = true;
        return json({ kind: 'passkey', verified_at: '2030-01-01T10:05:00.000Z' })(route);
      },
    }),
  );

  return {
    requests,
    log,
    passkeys,
    passkeyRegister,
    passkeyOptions: passkeyOptionsRegister,
    passkeyVerify,
    approve,
    deny,
    revoke,
    enroll,
    confirm,
    verify,
    state,
    credentials,
    listReads: () => reads,
    routes: {
      '/v1/operator-access-requests': (route) => json({ data: requests })(route),
      '/v1/operator-access-requests/:id/approve': approve,
      '/v1/operator-access-requests/:id/deny': deny,
      '/v1/operator-access-requests/:id/revoke': revoke,
      '/v1/me/second-factor/totp': (route) => {
        if (route.request().method() !== 'GET') return route.fulfill({ status: 405, body: '' });
        reads += 1;
        return json({ data: credentials })(route);
      },
      '/v1/me/second-factor/passkey': (route) => json({ data: passkeys })(route),
      '/v1/me/second-factor/passkey/register/options': passkeyOptionsRegister,
      '/v1/me/second-factor/passkey/register/verify': passkeyRegister,
      '/v1/me/second-factor/passkey/authenticate/options': passkeyOptionsAuth,
      '/v1/me/second-factor/passkey/authenticate/verify': passkeyVerify,
      '/v1/me/second-factor/totp/enroll': enroll,
      '/v1/me/second-factor/totp/confirm': confirm,
      '/v1/me/second-factor/verify': verify,
    },
  };
}
