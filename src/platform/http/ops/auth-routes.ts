// The operator console's sign-in routes (M17-03), exactly as the contract says (api/ops-openapi.yaml): e-mail code, then
// the authenticator code (enrolled at the first sign-in), then a session cookie. No answer holds an e-mail address.
// CSRF: the code routes carry the start token (GET /auth/start); the authenticator routes the token bound to the pre-auth
// cookie; everything after sign-in the token bound to the session cookie. The two code routes take JSON only (a
// cross-site form cannot send it, and a JSON body from another site needs a preflight this API never grants).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { InvalidEmail } from '../../identity/index.ts';
import {
  beginOperatorEnrolment,
  confirmOperatorEnrolment,
  csrfFor,
  csrfMatches,
  endOperatorSession,
  endViewsOfOperator,
  knownDeviceCookie,
  type NewOperatorSession,
  OPS_KNOWN_COOKIE,
  OPS_KNOWN_TTL_MS,
  OPS_PRE_COOKIE,
  OPS_PRE_TTL_MS,
  OPS_SESSION_COOKIE,
  OPS_SESSION_OVERALL_MS,
  type OpsSignInDeps,
  openPreCookie,
  operatorMe,
  type PreAuth,
  preCookie,
  recordOperatorAction,
  requestOperatorCode,
  startToken,
  startTokenValid,
  stepUpOperator,
  stepUpValidUntil,
  verifyOperatorCode,
  verifyOperatorTotp,
} from '../../ops/index.ts';
import { requireJson } from '../routes/auth.ts';
import {
  clearedOpsCookie,
  csrfHeader,
  type OpsDeps,
  OpsProblem,
  type OpsRouter,
  opsCookie,
  readCookie,
  requireOperator,
} from './router.ts';

const email = { type: 'string', minLength: 3, maxLength: 254 } as const;
const sixDigits = { type: 'string', pattern: '^[0-9]{6}$' } as const;
const codeBody = {
  type: 'object',
  required: ['code'],
  additionalProperties: false,
  properties: { code: sixDigits },
} as const;

const signInDeps = (deps: OpsDeps): OpsSignInDeps => ({
  db: deps.db,
  clock: deps.clock,
  mailer: deps.mailer,
  keys: deps.keys,
  onMailFailure: (what, mailCode) =>
    deps.log.error('ops.mail_failed', { error_code: 'mail_failed', reason_code: what, cause_code: mailCode }),
});

/** The pre-auth step of this request: its cookie and CSRF token, or 401 session_required / 403 csrf_failed. */
function requirePre(deps: OpsDeps, req: FastifyRequest): PreAuth {
  const value = readCookie(req, OPS_PRE_COOKIE);
  const pre = openPreCookie(deps.keys.identity, value, deps.clock.now());
  if (!pre || !value) throw new OpsProblem('session_required');
  if (!csrfMatches(deps.keys.identity, value, csrfHeader(req))) throw new OpsProblem('csrf_failed');
  return pre;
}

/** The code routes: JSON only, and the start token in X-Ops-CSRF. */
function codeRouteGuard(deps: OpsDeps) {
  return async (req: FastifyRequest) => {
    try {
      await requireJson(req);
    } catch {
      throw new OpsProblem('validation_failed', {
        errors: [{ field: 'content-type', code: 'json_required' }],
      });
    }
    if (!startTokenValid(deps.keys.identity, csrfHeader(req), deps.clock.now()))
      throw new OpsProblem('csrf_failed');
  };
}

/** 200 Me, the session cookie set and the pre-auth cookie cleared. */
function signedIn(deps: OpsDeps, reply: FastifyReply, session: NewOperatorSession) {
  return reply
    .code(200)
    .header('set-cookie', [
      opsCookie(OPS_SESSION_COOKIE, session.cookie, OPS_SESSION_OVERALL_MS),
      clearedOpsCookie(OPS_PRE_COOKIE),
      opsCookie(
        OPS_KNOWN_COOKIE,
        knownDeviceCookie(deps.keys.identity, session.principal.operatorId, deps.clock.now()),
        OPS_KNOWN_TTL_MS,
      ),
    ])
    .send(operatorMe(session.principal, session.csrfToken, deps.clock.now()));
}

type TotpOutcome = Awaited<ReturnType<typeof verifyOperatorTotp>>;
function answerTotp(deps: OpsDeps, reply: FastifyReply, r: TotpOutcome) {
  if (r.status === 'signed_in') return signedIn(deps, reply, r.session);
  if (r.status === 'rate_limited')
    throw new OpsProblem('rate_limited', { retryAfterSeconds: r.retryAfterSeconds });
  if (r.status === 'expired') throw new OpsProblem('session_required');
  throw new OpsProblem('totp_invalid');
}

export function opsAuthRoutes(router: OpsRouter): void {
  const { deps } = router;
  const signIn = signInDeps(deps);
  // the pre-auth step is checked before the body is validated (401/403 before 422), and kept for the handler
  const pres = new WeakMap<FastifyRequest, PreAuth>();
  const withPre = {
    preValidation: async (req: FastifyRequest) => {
      pres.set(req, requirePre(deps, req));
    },
  };
  const preOf = (req: FastifyRequest): PreAuth => {
    const pre = pres.get(req);
    if (!pre) throw new OpsProblem('session_required');
    return pre;
  };

  router.publicRoute('GET', '/auth/start', {}, async (_req, reply) =>
    reply.code(200).send({ csrfToken: startToken(deps.keys.identity, deps.clock.now()) }),
  );

  router.publicRoute<{ email: string }>(
    'POST',
    '/auth/code-request',
    {
      preValidation: codeRouteGuard(deps),
      schema: {
        body: { type: 'object', required: ['email'], additionalProperties: false, properties: { email } },
      },
    },
    async (req, reply) => {
      let r: Awaited<ReturnType<typeof requestOperatorCode>>;
      try {
        r = await requestOperatorCode(signIn, {
          email: req.body.email,
          source: req.ip,
          known: readCookie(req, OPS_KNOWN_COOKIE),
        });
      } catch (e) {
        if (e instanceof InvalidEmail)
          throw new OpsProblem('validation_failed', { errors: [{ field: 'email', code: 'format' }] });
        throw e;
      }
      if (r.status === 'rate_limited')
        throw new OpsProblem('rate_limited', { retryAfterSeconds: r.retryAfterSeconds });
      return reply.code(202).send({});
    },
  );

  router.publicRoute<{ email: string; code: string }>(
    'POST',
    '/auth/code-verify',
    {
      preValidation: codeRouteGuard(deps),
      schema: {
        body: {
          type: 'object',
          required: ['email', 'code'],
          additionalProperties: false,
          properties: { email, code: sixDigits },
        },
      },
    },
    async (req, reply) => {
      const r = await verifyOperatorCode(signIn, {
        email: req.body.email,
        code: req.body.code,
        source: req.ip,
        known: readCookie(req, OPS_KNOWN_COOKIE),
      });
      if (r.status === 'rate_limited')
        throw new OpsProblem('rate_limited', { retryAfterSeconds: r.retryAfterSeconds });
      if (r.status === 'refused') throw new OpsProblem('code_invalid');
      const value = preCookie(deps.keys.identity, r.operatorId, deps.clock.now());
      return reply
        .code(200)
        .header('set-cookie', opsCookie(OPS_PRE_COOKIE, value, OPS_PRE_TTL_MS))
        .send({ next: r.next, csrfToken: csrfFor(deps.keys.identity, value) });
    },
  );

  router.publicRoute('POST', '/auth/totp/enrol/start', withPre, async (req, reply) => {
    const r = await beginOperatorEnrolment(signIn, preOf(req));
    if (r.status === 'expired') throw new OpsProblem('session_required');
    if (r.status === 'already_enrolled') throw new OpsProblem('conflict');
    // the secret is answered once, here: never logged, never stored in plain text
    return reply.code(200).send({ otpauthUri: r.otpauthUri, manualKey: r.manualKey });
  });

  router.publicRoute<{ code: string }>(
    'POST',
    '/auth/totp/enrol/confirm',
    { ...withPre, schema: { body: codeBody } },
    async (req, reply) => {
      const r = await confirmOperatorEnrolment(signIn, preOf(req), { code: req.body.code, source: req.ip });
      return answerTotp(deps, reply, r);
    },
  );

  router.publicRoute<{ code: string }>(
    'POST',
    '/auth/totp/verify',
    { ...withPre, schema: { body: codeBody } },
    async (req, reply) => {
      const r = await verifyOperatorTotp(signIn, preOf(req), { code: req.body.code, source: req.ip });
      return answerTotp(deps, reply, r);
    },
  );

  router.route<{ code: string }>(
    'POST',
    '/auth/step-up',
    'session.step_up',
    { schema: { body: codeBody } },
    async (req, reply, ctx) => {
      const r = await stepUpOperator(signIn, ctx.principal, { code: req.body.code, source: req.ip });
      if (r.status === 'rate_limited')
        throw new OpsProblem('rate_limited', { retryAfterSeconds: r.retryAfterSeconds });
      if (r.status === 'refused') throw new OpsProblem('totp_invalid');
      const until = stepUpValidUntil({ stepUpAt: r.at }, deps.clock.now());
      return reply.code(200).send({ stepUpValidUntil: until?.toISOString() ?? null });
    },
  );

  // Sign-out always clears the cookies. A live session is ended (its CSRF token required) and logged; without one there
  // is nothing to end, and the answer is the same 204.
  router.publicRoute('POST', '/auth/sign-out', { action: 'session.sign_out' }, async (req, reply) => {
    const current = await requireOperator(deps, req).catch(() => null);
    if (current) {
      const { principal, cookie } = current;
      if (!csrfMatches(deps.keys.identity, cookie, csrfHeader(req))) throw new OpsProblem('csrf_failed');
      await deps.db.withPlatform(async (tx) => {
        await endOperatorSession(tx, principal.sessionId, 'logout', deps.clock.now());
        // M17-16/17: signing out of the console also closes this operator's read-only windows in the CRM
        await endViewsOfOperator(tx, principal.operatorId, deps.clock.now());
        await recordOperatorAction(
          tx,
          {
            operatorId: principal.operatorId,
            operatorRole: principal.role,
            action: 'session.signed_out',
            result: 'done',
            correlationId: req.id,
          },
          deps.clock,
        );
      });
    }
    return reply
      .code(204)
      .header('set-cookie', [clearedOpsCookie(OPS_SESSION_COOKIE), clearedOpsCookie(OPS_PRE_COOKIE)])
      .send();
  });

  router.route('GET', '/me', 'session.read', {}, async (_req, reply, ctx) =>
    reply
      .code(200)
      .send(operatorMe(ctx.principal, csrfFor(deps.keys.identity, ctx.cookie), deps.clock.now())),
  );
}
