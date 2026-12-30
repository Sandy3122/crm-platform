// The signed-in person's second factor (M10-04, PADR-091): an authenticator app (TOTP).
//   GET    /v1/me/second-factor/totp                        200 { data: [{ id, kind, status, created_at, confirmed_at }] }
//          (M10-09: your own active apps, oldest first; no fresh factor needed, no secret material)
//   POST   /v1/me/second-factor/totp/enroll   {}            201 { id, otpauth_uri, secret, expires_at }  (the secret ONCE)
//   POST   /v1/me/second-factor/totp/confirm  { id, code }  200 { id, status: 'active' }
//   DELETE /v1/me/second-factor/totp/{id}                   204
//   POST   /v1/me/second-factor/verify        { code }      200 { kind, verified_at }: stamps THIS session
// Passkeys (M10-04c); the verify bodies are exactly what @simplewebauthn/browser's startRegistration / startAuthentication
// return, and the challenge is found from their clientDataJSON:
//   GET    /v1/me/second-factor/passkey                                                  200 { data: [{ id, kind, status, created_at, confirmed_at }] }
//          (your own active passkeys, oldest first; no fresh factor needed, no key material)
//   POST   /v1/me/second-factor/passkey/register/options       {}                         200 creation options
//   POST   /v1/me/second-factor/passkey/register/verify        RegistrationResponseJSON   201 { id, status: 'active' }
//   POST   /v1/me/second-factor/passkey/authenticate/options   {}                         200 request options
//   POST   /v1/me/second-factor/passkey/authenticate/verify    AuthenticationResponseJSON 200 { kind, verified_at }
//   DELETE /v1/me/second-factor/passkey/{id}                                              204
// Any signed-in Membership (no permission code: it is the person's own factor); a service client is refused (403), as it
// has no person to attach a factor to. Writes take CSRF and an Idempotency-Key. The enrolment secret never enters the
// idempotency record: the stored answer is the id only, and the secret is added to the live answer alone (a replay of
// the same key answers without it; begin again). Every answer is `Cache-Control: no-store`. A wrong code is a 400
// RETURNED from the transaction, so its count and audit row commit; another person's credential id answers like an
// unknown one (404). The model and its rules are src/platform/identity/second-factor.ts.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { type IdentityKeys, staffSignInEmails } from '../../identity/index.ts';
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  beginTotpEnrollment,
  confirmTotpEnrollment,
  finishPasskeyRegistration,
  identityOfMembership,
  listActiveCredentials,
  removeCredential,
  removeTotpCredential,
  type SecondFactorKeys,
  type SecondFactorKind,
  verifySecondFactor,
} from '../../identity/second-factor.ts';
import type { BoundLogger } from '../../log/index.ts';
import { type Mailer, mailErrorCode, type SecondFactorChangedMail } from '../../mail/index.ts';
import type { WebAuthnSite } from '../../security/webauthn.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const BASE = '/v1/me/second-factor';

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;
const CODE = { type: 'string', pattern: '^[0-9]{6}$' } as const;
const B64U = { type: 'string', minLength: 1, maxLength: 8192, pattern: '^[A-Za-z0-9_-]+$' } as const;
/** the outer shape of a browser's WebAuthn answer; the library checks the inside (unknown members are ignored) */
const credentialBody = (inner: Record<string, unknown>, required: string[]) =>
  ({
    type: 'object',
    required: ['id', 'rawId', 'type', 'response'],
    properties: {
      id: B64U,
      rawId: B64U,
      type: { const: 'public-key' },
      response: { type: 'object', required, properties: inner },
    },
  }) as const;
/** a passkey answer (attestation with its certificates) can exceed the 4 KiB of a code body */
const PASSKEY_BODY_LIMIT = 32 * 1024;

/** Where the e-mail notice of a change goes (absent: no notice; the audit row is still written). */
export interface SecondFactorNotices {
  /** the identity keys: the person's sign-in address is read with them, through the one reviewed reader */
  addressKeys: IdentityKeys;
  mailer: Mailer;
  /** called with the sender's error code (mailErrorCode) when the notice could not be sent; never the address */
  onMailFailure?: (mailCode: string) => void;
}

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

const refused = (field: string, code: string) => ({
  status: 400,
  body: problemBody('bad_request', { errors: [{ field, code }] }) as never,
});

/** The person behind the request; a service client has none. */
async function person(
  p: PipelineContext,
): Promise<{ identityId: string; membershipId: string; sessionId: string }> {
  const { principal } = p;
  if (principal.kind !== 'membership') throw new ProblemError('forbidden');
  const identityId = await identityOfMembership(p.tx, principal.id);
  if (!identityId) throw new ProblemError('unauthenticated');
  return { identityId, membershipId: principal.id, sessionId: principal.sessionId };
}

function send(
  log: BoundLogger,
  req: FastifyRequest,
  reply: FastifyReply,
  r: { status: number; body: unknown; replayed: boolean },
) {
  // an event code, the route template and the status: never the body, a code, the secret or the URL
  log.info('security.second_factor_request', {
    route: req.routeOptions.url ?? 'unknown',
    method: req.method,
    status_code: r.status,
    outcome: r.replayed ? 'replayed' : r.status < 400 ? 'accepted' : 'refused',
  });
  if (r.replayed) reply.header('idempotent-replayed', 'true');
  reply.header('cache-control', 'no-store');
  if (r.status >= 400) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
  return reply.code(r.status).send(r.body);
}

export function registerSecondFactorRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: Pipeline;
    clock: Clock;
    db: Database;
    keys: SecondFactorKeys;
    /** M10-04c: the one platform-wide WebAuthn site (relying-party id and origin) */
    site: WebAuthnSite;
    log: BoundLogger;
    notices?: SecondFactorNotices;
  },
): void {
  // A child scope: a DELETE (or a POST) that says application/json but carries no body reaches the pipeline, so an
  // unauthenticated caller gets the plain 401 rather than a parser 400; any other body goes to Fastify's own JSON parser.
  void app.register(async (scope) => {
    const json = scope.getDefaultJsonParser('error', 'error');
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 4096 },
      (req, body, done) => (body === '' ? done(null, undefined) : json(req, body as string, done)),
    );
    routes(scope, deps);
  });
  // the passkey routes: the same parser rule with a larger limit
  void app.register(async (scope) => {
    const json = scope.getDefaultJsonParser('error', 'error');
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: PASSKEY_BODY_LIMIT },
      (req, body, done) => (body === '' ? done(null, undefined) : json(req, body as string, done)),
    );
    passkeyRoutes(scope, deps);
  });
}

type Deps = Parameters<typeof registerSecondFactorRoutes>[1];

/** GET /totp and GET /passkey: the person's own active credentials of one kind (ids and dates only), never cached */
async function listOwn(deps: Deps, kind: SecondFactorKind, req: FastifyRequest, reply: FastifyReply) {
  const data = await deps.pipeline.run(req, async (p) => {
    const who = await person(p);
    return listActiveCredentials(p.tx, who.identityId, kind);
  });
  const body = {
    data: data.map((c) => ({
      id: c.id,
      kind: c.kind,
      status: c.status,
      created_at: c.createdAt.toISOString(),
      confirmed_at: c.confirmedAt.toISOString(),
    })),
  };
  return send(deps.log, req, reply, { status: 200, body, replayed: false });
}

/** After the change committed: the person's own address, through the one reviewed reader, never logged. */
function notifier(deps: Deps) {
  return (tenantId: string, membershipId: string, change: SecondFactorChangedMail['change']) => {
    const n = deps.notices;
    if (!n) return;
    const failed = (e: unknown) => n.onMailFailure?.(mailErrorCode(e));
    void staffSignInEmails(deps.db, n.addressKeys, tenantId, [membershipId])
      .then((found) => {
        const to = found.get(membershipId);
        if (!to) return; // an operator Membership or no address on file: nothing to send to
        return n.mailer.sendSecondFactorChanged({ to, change });
      })
      .catch(failed);
  };
}

const actor = (req: FastifyRequest, membershipId: string) => ({
  membershipId,
  correlationId: String(req.id),
});

function routes(app: FastifyInstance, deps: Deps): void {
  const { pipeline, clock, keys, log } = deps;
  const notify = notifier(deps);

  // reading your own metadata: a signed-in person, no permission code and no fresh second factor; no secret is read
  app.get(`${BASE}/totp`, (req, reply) => listOwn(deps, 'totp', req, reply));

  app.post(
    `${BASE}/totp/enroll`,
    {
      attachValidation: true,
      schema: { body: { type: 'object', additionalProperties: NOTHING, properties: {} } },
    },
    async (req, reply) => {
      // the secret stays in this closure: it is added to the live answer only, never to the stored one
      let secret: { otpauth_uri: string; secret: string } | undefined;
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await person(p);
        // the body is optional: none, or `{}`; anything else is refused
        if (req.validationError && req.body !== undefined) throw invalid(req.validationError);
        const begun = await beginTotpEnrollment(p.tx, keys, {
          identityId: who.identityId,
          sessionId: who.sessionId,
          now: clock.now(),
          actor: actor(req, who.membershipId),
        });
        if (begun.status === 'second_factor_required') throw new ProblemError('second_factor_required');
        if (begun.status === 'limit_reached') return refused('kind', 'too_many_credentials');
        secret = { otpauth_uri: begun.otpauthUri, secret: begun.secret };
        return {
          status: 201,
          body: { id: begun.id, expires_at: begun.expiresAt.toISOString() } as Record<string, string>,
        };
      });
      if (r.status === 201 && !r.replayed && secret)
        return send(log, req, reply, { ...r, body: { ...r.body, ...secret } });
      return send(log, req, reply, r);
    },
  );

  app.post<{ Body: { id: string; code: string } }>(
    `${BASE}/totp/confirm`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['id', 'code'],
          additionalProperties: NOTHING,
          properties: { id: { type: 'string' }, code: CODE },
        },
      },
    },
    async (req, reply) => {
      let changed: { tenantId: string; membershipId: string } | undefined;
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await person(p);
        if (req.validationError) throw invalid(req.validationError);
        const out = await confirmTotpEnrollment(p.tx, keys, {
          identityId: who.identityId,
          sessionId: who.sessionId,
          credentialId: req.body.id,
          code: req.body.code,
          now: clock.now(),
          actor: actor(req, who.membershipId),
        });
        switch (out.status) {
          case 'not_found':
            throw new ProblemError('not_found');
          case 'rate_limited':
            throw new ProblemError('rate_limited', undefined, out.retryAfterSeconds);
          case 'second_factor_required':
            throw new ProblemError('second_factor_required');
          case 'expired':
            return refused('id', 'expired');
          case 'limit_reached':
            return refused('id', 'too_many_credentials');
          case 'refused':
            return refused('code', 'not_accepted'); // returned: the counted attempt and its audit row commit
          case 'confirmed':
            changed = { tenantId: p.tx.tenantId, membershipId: who.membershipId };
            return { status: 200, body: { id: req.body.id, status: 'active' } as never };
        }
      });
      if (changed && !r.replayed) notify(changed.tenantId, changed.membershipId, 'enrolled');
      return send(log, req, reply, r);
    },
  );

  app.delete<{ Params: { id: string } }>(`${BASE}/totp/:id`, async (req, reply) => {
    let changed: { tenantId: string; membershipId: string } | undefined;
    const r = await pipeline.runWrite(req, async (p) => {
      const who = await person(p);
      const out = await removeTotpCredential(p.tx, {
        identityId: who.identityId,
        sessionId: who.sessionId,
        credentialId: req.params.id,
        now: clock.now(),
        actor: actor(req, who.membershipId),
      });
      if (out.status === 'not_found') throw new ProblemError('not_found');
      if (out.status === 'second_factor_required') throw new ProblemError('second_factor_required');
      changed = { tenantId: p.tx.tenantId, membershipId: who.membershipId };
      return { status: 204, body: null };
    });
    if (changed && !r.replayed) notify(changed.tenantId, changed.membershipId, 'removed');
    return send(log, req, reply, r);
  });

  app.post<{ Body: { code: string } }>(
    `${BASE}/verify`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['code'],
          additionalProperties: NOTHING,
          properties: { code: CODE },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await person(p);
        if (req.validationError) throw invalid(req.validationError);
        const now = clock.now();
        const out = await verifySecondFactor(p.tx, keys, {
          identityId: who.identityId,
          sessionId: who.sessionId,
          code: req.body.code,
          now,
          actor: actor(req, who.membershipId),
        });
        if (out.status === 'rate_limited')
          throw new ProblemError('rate_limited', undefined, out.retryAfterSeconds);
        if (out.status === 'refused') return refused('code', 'not_accepted'); // returned: the count commits
        return { status: 200, body: { kind: 'totp', verified_at: now.toISOString() } as never };
      });
      return send(log, req, reply, r);
    },
  );
}

function passkeyRoutes(app: FastifyInstance, deps: Deps): void {
  const { pipeline, clock, keys, log, site } = deps;
  const notify = notifier(deps);
  const PK = `${BASE}/passkey`;
  const EMPTY = { body: { type: 'object', additionalProperties: NOTHING, properties: {} } } as const;

  // reading your own passkeys: the same low-risk read as GET /totp (no fresh factor, no key material)
  app.get(PK, (req, reply) => listOwn(deps, 'passkey', req, reply));

  app.post(`${PK}/register/options`, { attachValidation: true, schema: EMPTY }, async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      const who = await person(p);
      if (req.validationError && req.body !== undefined) throw invalid(req.validationError);
      const out = await beginPasskeyRegistration(p.tx, site, {
        identityId: who.identityId,
        sessionId: who.sessionId,
        now: clock.now(),
      });
      if (out.status === 'second_factor_required') throw new ProblemError('second_factor_required');
      if (out.status !== 'options') return refused('kind', 'too_many_credentials');
      return { status: 200, body: out.options as never };
    });
    return send(log, req, reply, r);
  });

  app.post(
    `${PK}/register/verify`,
    {
      attachValidation: true,
      schema: {
        body: credentialBody({ clientDataJSON: B64U, attestationObject: B64U }, [
          'clientDataJSON',
          'attestationObject',
        ]),
      },
    },
    async (req, reply) => {
      let changed: { tenantId: string; membershipId: string } | undefined;
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await person(p);
        if (req.validationError) throw invalid(req.validationError);
        const out = await finishPasskeyRegistration(p.tx, site, {
          identityId: who.identityId,
          sessionId: who.sessionId,
          response: req.body,
          now: clock.now(),
          actor: actor(req, who.membershipId),
        });
        switch (out.status) {
          case 'second_factor_required':
            throw new ProblemError('second_factor_required');
          case 'limit_reached':
            return refused('kind', 'too_many_credentials');
          case 'refused':
            return refused('response', 'not_accepted'); // returned: the consumed challenge stays consumed
          case 'registered':
            changed = { tenantId: p.tx.tenantId, membershipId: who.membershipId };
            return { status: 201, body: { id: out.id, status: 'active' } as never };
        }
      });
      if (changed && !r.replayed) notify(changed.tenantId, changed.membershipId, 'enrolled');
      return send(log, req, reply, r);
    },
  );

  app.post(`${PK}/authenticate/options`, { attachValidation: true, schema: EMPTY }, async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      const who = await person(p);
      if (req.validationError && req.body !== undefined) throw invalid(req.validationError);
      const out = await beginPasskeyAuthentication(p.tx, site, {
        identityId: who.identityId,
        sessionId: who.sessionId,
        now: clock.now(),
      });
      if (out.status !== 'options') return refused('kind', 'no_passkey');
      return { status: 200, body: out.options as never };
    });
    return send(log, req, reply, r);
  });

  app.post(
    `${PK}/authenticate/verify`,
    {
      attachValidation: true,
      schema: {
        body: credentialBody({ clientDataJSON: B64U, authenticatorData: B64U, signature: B64U }, [
          'clientDataJSON',
          'authenticatorData',
          'signature',
        ]),
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await person(p);
        if (req.validationError) throw invalid(req.validationError);
        const now = clock.now();
        const out = await verifySecondFactor(p.tx, keys, {
          identityId: who.identityId,
          sessionId: who.sessionId,
          passkey: { response: req.body, site },
          now,
          actor: actor(req, who.membershipId),
        });
        if (out.status === 'rate_limited')
          throw new ProblemError('rate_limited', undefined, out.retryAfterSeconds);
        if (out.status === 'refused') return refused('response', 'not_accepted'); // returned: the count commits
        return { status: 200, body: { kind: 'passkey', verified_at: now.toISOString() } as never };
      });
      return send(log, req, reply, r);
    },
  );

  app.delete<{ Params: { id: string } }>(`${PK}/:id`, async (req, reply) => {
    let changed: { tenantId: string; membershipId: string } | undefined;
    const r = await pipeline.runWrite(req, async (p) => {
      const who = await person(p);
      const out = await removeCredential(p.tx, {
        identityId: who.identityId,
        sessionId: who.sessionId,
        credentialId: req.params.id,
        kind: 'passkey',
        now: clock.now(),
        actor: actor(req, who.membershipId),
      });
      if (out.status === 'not_found') throw new ProblemError('not_found');
      if (out.status === 'second_factor_required') throw new ProblemError('second_factor_required');
      changed = { tenantId: p.tx.tenantId, membershipId: who.membershipId };
      return { status: 204, body: null };
    });
    if (changed && !r.replayed) notify(changed.tenantId, changed.membershipId, 'removed');
    return send(log, req, reply, r);
  });
}
