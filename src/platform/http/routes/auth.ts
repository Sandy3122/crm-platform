// Sign-in, sign-out and tenant switch (PADR-039, 071). The code request answers 202 whatever the address;
// every refusal at the code check answers the same 401. The cookie is the only place a session secret travels.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { type IdentityProvider, InvalidEmail } from '../../identity/index.ts';
import { isUuid } from '../../ids.ts';
import { endView } from '../../ops/handoff.ts';
import { tenantStandingIn } from '../../tenancy/suspension.ts';
import { csrfTokenOf, type Pipeline, SESSION_OVERALL_MS } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import { clearedSessionCookie, createSession, endSession, sessionCookie } from '../session.ts';

const email = { type: 'string', minLength: 3, maxLength: 254 } as const;

// Login CSRF guard for the two routes that take no session: a cross-site form can send only form or text
// bodies, and a JSON body from another site needs a CORS preflight this API never grants. Checked before the
// body is parsed against the schema, so a future form or text parser cannot reopen it.
export async function requireJson(req: FastifyRequest): Promise<void> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json')
    throw new ProblemError('bad_request', { errors: [{ field: 'content-type', code: 'json_required' }] });
}

/**
 * The one way a verified person gets a session cookie from a code (sign-in, and M11-15 self-serve signup): the session is
 * created in the tenant (its Membership checked there), then 201 with the cookie and the SessionStarted body. No
 * Membership there answers 401. M11-07: a tenant admin may still sign in (read-only) while the tenant is suspended.
 */
export async function startSession(
  reply: FastifyReply,
  deps: { db: Database; clock: Clock; pipeline: Pipeline },
  input: { tenantId: string; identityId: string; correlationId: string },
): Promise<FastifyReply> {
  const { pipeline } = deps;
  const session = await deps.db.withTenant(input.tenantId, (tx) =>
    createSession(tx, {
      identityId: input.identityId,
      now: deps.clock.now(),
      correlationId: input.correlationId,
      admitsWhileSuspended: pipeline.admitsWhileSuspended?.bind(pipeline),
    }),
  );
  if (!session) throw new ProblemError('unauthenticated');
  return reply
    .code(201)
    .header('cache-control', 'no-store')
    .header('set-cookie', sessionCookie(session.cookie))
    .send({
      status: 'signed_in',
      tenant_id: input.tenantId,
      expires_at: session.expiresAt.toISOString(),
      csrf_token: session.csrfToken,
    });
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; pipeline: Pipeline; identity: IdentityProvider },
): void {
  const { db, clock, pipeline, identity } = deps;

  app.post<{ Body: { email: string } }>(
    '/v1/auth/code',
    {
      preValidation: requireJson,
      schema: {
        body: { type: 'object', required: ['email'], additionalProperties: false, properties: { email } },
      },
    },
    async (req, reply) => {
      try {
        await identity.beginSignIn({ email: req.body.email, source: req.ip });
      } catch (e) {
        if (e instanceof InvalidEmail)
          throw new ProblemError('bad_request', { errors: [{ field: 'email', code: 'format' }] });
        throw e;
      }
      return reply.code(202).header('cache-control', 'no-store').send({});
    },
  );

  app.post<{ Body: { email: string; code: string; tenant_id?: string } }>(
    '/v1/auth/session',
    {
      preValidation: requireJson,
      schema: {
        body: {
          type: 'object',
          required: ['email', 'code'],
          additionalProperties: false,
          properties: {
            email,
            code: { type: 'string', pattern: '^[0-9]{6}$' },
            tenant_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const { tenant_id: wanted } = req.body;
      if (wanted !== undefined && !isUuid(wanted)) throw new ProblemError('unauthenticated');
      const r = await identity.completeSignIn({
        email: req.body.email,
        code: req.body.code,
        source: req.ip,
        ...(wanted ? { tenantId: wanted } : {}),
      });
      if (r.status === 'rate_limited') throw new ProblemError('rate_limited', undefined, r.retryAfterSeconds);
      if (r.status === 'refused') throw new ProblemError('unauthenticated');
      if (r.status === 'choose_tenant')
        return reply.code(200).send({ status: 'choose_tenant', tenant_ids: r.tenantIds });
      return startSession(
        reply,
        { db, clock, pipeline },
        {
          tenantId: r.tenantId,
          identityId: r.identityId,
          correlationId: req.id,
        },
      );
    },
  );

  // "Am I signed in?" for the staff client, which cannot read the HttpOnly cookie. Identifiers and the CSRF
  // token only: no name or e-mail. It counts as activity, like any other request, so the client must not poll it.
  app.get('/v1/auth/session', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const p = await pipeline.run(req, async ({ principal }) => principal);
    if (p.kind !== 'membership') throw new ProblemError('forbidden');
    return reply.code(200).send({
      tenant_id: p.tenantId,
      // M17-16/17: a hand-off session ends with its grant or look
      expires_at: (p.view
        ? p.view.endsAt
        : new Date(p.authenticatedAt.getTime() + SESSION_OVERALL_MS)
      ).toISOString(),
      csrf_token: csrfTokenOf(req),
      // the caller's own Membership id (an id, no name): the staff client needs it for "assign to me"
      membership_id: p.id,
      // M17-16/17: present only for a read-only operator session made by the hand-off (the staff client shows a banner)
      ...(p.view ? { operator_view: p.view.kind } : {}),
    });
  });

  // M11-16: the standing of the session's OWN tenant (row security shows only its row), for the staff client's notice
  // bar: three codes (M12-19: the kind), nothing else about the tenant. Its own read, so the session answer's contract stays as it was.
  app.get('/v1/auth/session/standing', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const standing = await pipeline.run(req, async ({ tx, principal }) => {
      if (principal.kind !== 'membership') throw new ProblemError('forbidden');
      return tenantStandingIn(tx);
    });
    return reply.code(200).send({
      tenant_state: standing.suspended ? 'suspended' : 'active',
      tenant_mode: standing.maintenance ? 'maintenance' : 'normal',
      tenant_kind: standing.sandbox ? 'sandbox' : 'standard',
    });
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    const view = await pipeline.run(req, async ({ tx, principal }) => {
      if (principal.kind !== 'membership') throw new ProblemError('forbidden');
      // M17-16/17: a hand-off session is a platform row, ended after this transaction; nothing is written in the business
      if (principal.view) return principal.view;
      await endSession(tx, {
        sessionId: principal.sessionId,
        membershipId: principal.id,
        reason: 'logout',
        now: clock.now(),
        correlationId: req.id,
      });
      return undefined;
    });
    if (view) await endView(db, view.handoffId, clock.now());
    return reply.code(204).header('set-cookie', clearedSessionCookie()).send();
  });

  // The new session is created (and the target Membership re-checked) before the old one ends, so a
  // refused switch leaves the person where they were.
  app.post<{ Body: { tenant_id: string } }>(
    '/v1/auth/switch',
    {
      schema: {
        body: {
          type: 'object',
          required: ['tenant_id'],
          additionalProperties: false,
          properties: { tenant_id: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const target = req.body.tenant_id;
      if (!isUuid(target)) throw new ProblemError('forbidden');
      const cur = await pipeline.run(req, async ({ tx, principal }) => {
        if (principal.kind !== 'membership') throw new ProblemError('forbidden');
        const m = await tx.db
          .selectFrom('iam.membership')
          .select('identity_id')
          .where('id', '=', principal.id)
          .executeTakeFirstOrThrow();
        return { ...principal, identityId: m.identity_id };
      });
      if (target === cur.tenantId)
        throw new ProblemError('bad_request', { errors: [{ field: 'tenant_id', code: 'same_tenant' }] });
      const session = await db.withTenant(target, (tx) =>
        createSession(tx, {
          identityId: cur.identityId,
          now: clock.now(),
          correlationId: req.id,
          admitsWhileSuspended: pipeline.admitsWhileSuspended?.bind(pipeline),
        }),
      );
      if (!session) throw new ProblemError('forbidden'); // no Membership there, or no such tenant: the same answer
      await db.withTenant(cur.tenantId, (tx) =>
        endSession(tx, {
          sessionId: cur.sessionId,
          membershipId: cur.id,
          reason: 'switched',
          now: clock.now(),
          correlationId: req.id,
        }),
      );
      return reply.code(200).header('set-cookie', sessionCookie(session.cookie)).send({
        status: 'switched',
        tenant_id: target,
        expires_at: session.expiresAt.toISOString(),
        csrf_token: session.csrfToken,
      });
    },
  );
}
