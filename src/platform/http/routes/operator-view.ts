// The CRM side of the hand-off (M17-16/17, PADR-102 point 11): POST /v1/auth/handoff exchanges a one-time code, minted by
// /ops/v1 for one approved support-access grant or one founder look, for a tenant-bound, read-only session. The code comes
// in the JSON body (the staff client takes it from the URL fragment and clears the address at once), never in a URL the
// server sees. Every refusal (unknown, used or expired code, an ended grant or look, an operator who is no longer active)
// answers the same 401. The cookie is the staff session cookie, value `h1.<business id>.<secret>`, and lives until the grant
// or look ends; it is set on the CRM address only (the ops address answers no /v1 route at all).
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import type { IdentityKeys } from '../../identity/index.ts';
import { exchangeHandoff } from '../../ops/handoff.ts';
import { csrfToken, SESSION_COOKIE } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';
import { requireJson } from './auth.ts';

const ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Lax';

export function registerOperatorViewRoutes(
  app: FastifyInstance,
  deps: { db: Database; clock: Clock; keys: Pick<IdentityKeys, 'hmacKey'>; limiter: RateLimiter },
): void {
  const { db, clock, keys, limiter } = deps;
  app.post<{ Body: { code: string } }>(
    '/v1/auth/handoff',
    {
      preValidation: requireJson,
      schema: {
        body: {
          type: 'object',
          required: ['code'],
          additionalProperties: false,
          properties: { code: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      // no tenant is known before the code is checked: one budget per source address for every hand-off
      limiter.preAuth(req.ip, 'handoff');
      const now = clock.now();
      const view = await exchangeHandoff(db, keys, { code: req.body.code, now, correlationId: req.id });
      if (!view) throw new ProblemError('unauthenticated');
      const maxAge = Math.max(1, Math.floor((view.endsAt.getTime() - now.getTime()) / 1000));
      return reply
        .code(201)
        .header('set-cookie', `${SESSION_COOKIE}=${view.cookie}; ${ATTRS}; Max-Age=${maxAge}`)
        .send({
          status: 'signed_in',
          tenant_id: view.businessId,
          expires_at: view.endsAt.toISOString(),
          csrf_token: csrfToken(view.secret),
          operator_view: view.kind,
        });
    },
  );
}
