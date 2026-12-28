// Platform notices in the CRM (M17-22, PADR-102): GET /v1/notices and POST /v1/notices/{id}/dismiss. For a signed-in staff
// member only (a service client is 403: a notice is for the people who work in the business). No permission beyond being a
// member: every member of the business sees the notices our team wrote for it.
//
// One tenant transaction under row level security. The tenant is the session's, never a parameter; which notices match is
// decided in src/platform/notices from that tenant's own row and plan row; the identity that dismisses is the session's.
// An unknown notice, another business's, a scheduled or an ended one all answer the same 404. Nothing is cached.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import { identityOfMembership } from '../../identity/second-factor.ts';
import { currentNotices, dismissNotice } from '../../notices/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

/** The person behind the session (a service client is 403). */
async function identityOf(p: PipelineContext): Promise<string> {
  if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
  const identityId = await identityOfMembership(p.tx, p.principal.id);
  if (!identityId) throw new ProblemError('unauthenticated');
  return identityId;
}

export function registerNoticeRoutes(app: FastifyInstance, deps: { pipeline: Pipeline; clock: Clock }): void {
  const { pipeline, clock } = deps;

  app.get('/v1/notices', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      const identityId = await identityOf(p);
      const items = await currentNotices(p.tx, identityId, clock.now());
      return {
        items: items.map((n) => ({
          id: n.id,
          title: n.title,
          text: n.text,
          starts_at: n.startsAt,
          ends_at: n.endsAt,
        })),
      };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post<{ Params: { id: string } }>('/v1/notices/:id/dismiss', async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      const identityId = await identityOf(p);
      const done = await dismissNotice(p.tx, identityId, req.params.id.toLowerCase(), clock.now());
      if (!done) throw new ProblemError('not_found');
      return { status: 204, body: null };
    });
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send();
  });
}
