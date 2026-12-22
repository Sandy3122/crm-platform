// The billing answer (M11-06; PADR-097 point 7): GET /v1/billing, behind `billing.view`, checked before anything is read.
// One tenant transaction under row level security: the tenant is the session's or the token's, never a parameter (a
// query string is ignored). The current bundle (term, dates, days left, recorded payment state), the bundle recorded
// after it, and the invoice records (number, period, amount in minor units, currency, state). No name, no address.
import type { FastifyInstance } from 'fastify';
import { readBilling } from '../../billing/read.ts';
import type { Clock } from '../../clock/index.ts';
import type { Pipeline } from '../auth.ts';

const VIEW = 'billing.view';

export function registerBillingRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock },
): void {
  const { pipeline, clock } = deps;
  app.get('/v1/billing', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return readBilling(p.tx, clock.now());
    });
    return reply.header('cache-control', 'no-store').send(body);
  });
}
