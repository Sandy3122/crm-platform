// Staff invites (M1-16; PADR-039, 071). An admin with members.manage invites by e-mail; the person opens the
// mailed link and is signed in. The link token comes in the JSON body (the staff client reads it from the URL
// fragment), never in a URL the server sees. Every refused link answers the same 401 as a refused code.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import { InvalidEmail, NotStaffMembership } from '../../identity/index.ts';
import { type InviteService, inviteTenant, redeemInvite } from '../../identity/invite.ts';
import { lifecycleLock } from '../../tenancy/lifecycle-lock.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';
import { createSession, sessionCookie } from '../session.ts';
import { requireJson } from './auth.ts';

export function registerInviteRoutes(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; pipeline: Pipeline; invites: InviteService; limiter: RateLimiter },
): void {
  const { db, clock, pipeline, invites, limiter } = deps;

  app.post<{ Body: { email: string } }>(
    '/v1/memberships/invites',
    {
      schema: {
        body: {
          type: 'object',
          required: ['email'],
          additionalProperties: false,
          properties: { email: { type: 'string', minLength: 3, maxLength: 254 } },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const inviter = await pipeline.run(req, async ({ principal, access }) => {
        if (principal.kind !== 'membership') throw new ProblemError('forbidden');
        await access.require('members.manage');
        return principal;
      });
      // M10-20: every invite mails through the tenant's SMTP account; hourly limits per admin and per tenant (429)
      limiter.invite(inviter.tenantId, inviter.id);
      try {
        const { membershipId } = await invites.invite({
          tenantId: inviter.tenantId,
          email: req.body.email,
          invitedBy: inviter.id,
          correlationId: req.id,
        });
        return reply.code(202).send({ membership_id: membershipId });
      } catch (e) {
        if (e instanceof InvalidEmail)
          throw new ProblemError('bad_request', { errors: [{ field: 'email', code: 'format' }] });
        // a platform support Membership is never changed or signed in through a tenant invite
        if (e instanceof NotStaffMembership) throw new ProblemError('forbidden');
        throw e;
      }
    },
  );

  app.post<{ Body: { token: string } }>(
    '/v1/auth/invite',
    {
      preValidation: requireJson,
      schema: {
        body: {
          type: 'object',
          required: ['token'],
          additionalProperties: false,
          properties: { token: { type: 'string', minLength: 1, maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const tenantId = inviteTenant(req.body.token);
      if (!tenantId) throw new ProblemError('unauthenticated');
      // only a selector so far: bound per source address before the database, shared with the cookie path
      limiter.preAuth(req.ip, tenantId);
      const now = clock.now();
      // One transaction: if no session can be made (tenant suspended or in maintenance), the link is not spent either.
      const result = await db.withTenant(tenantId, async (tx) => {
        await lifecycleLock(tx, tenantId, 'shared'); // M12-02d: before anything else, as every write request
        const r = await redeemInvite(tx, { token: req.body.token, now, correlationId: req.id });
        if (!r) return null;
        // M11-09: a valid link of a tenant in maintenance waits (503 with Retry-After); throwing rolls the redemption
        // back, so the link is not spent. Only after the link proved valid: a bad link still answers the plain 401.
        await pipeline.refuseInMaintenance?.(tx);
        const session = await createSession(tx, {
          identityId: r.identityId,
          now,
          correlationId: req.id,
          method: 'email_link',
        });
        if (!session) throw new ProblemError('unauthenticated');
        return session;
      });
      if (!result) throw new ProblemError('unauthenticated');
      return reply.code(201).header('set-cookie', sessionCookie(result.cookie)).send({
        status: 'signed_in',
        tenant_id: tenantId,
        expires_at: result.expiresAt.toISOString(),
        csrf_token: result.csrfToken,
      });
    },
  );
}
