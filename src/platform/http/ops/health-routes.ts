// The operator console's system health (M17-19), contract api/ops-openapi.yaml (tag Health). Both routes go through
// router.route with the action health.read (owner and support; src/platform/ops/policy.ts). Counts, codes and ages only
// (src/platform/ops/health.ts): never a payload, an error text, a phone number, a page or a person's name. Business ids in
// the address, never names. Reads are not actions: they write no activity-log row (as the business reads of M17-06).
import { businessHealth, type OpsHealthSource, systemHealth } from '../../ops/index.ts';
import { OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

export interface OpsHealthDeps {
  /** the modules' own health sources (the adresult module's ad connections); the platform's are always read */
  sources?: readonly OpsHealthSource[] | undefined;
}

export function opsHealthRoutes(deps: OpsHealthDeps | undefined): OpsRoutes {
  const sources = deps?.sources ?? [];
  return (router: OpsRouter) => {
    const { db, clock, log } = router.deps;

    router.route<never>('GET', '/health', 'health.read', {}, async (_req, reply) => {
      const { unreadableIds, ...health } = await systemHealth(db, clock.now(), sources);
      for (const u of unreadableIds) log.warn('ops.health_unreadable', { ref_id: u.id, error_code: u.code });
      return reply.send(health);
    });

    router.route<never>(
      'GET',
      '/businesses/:businessId/health',
      'health.read',
      {
        schema: {
          params: {
            type: 'object',
            required: ['businessId'],
            properties: { businessId: { type: 'string', maxLength: 64 } },
          },
        },
      },
      async (req, reply) => {
        const { businessId } = req.params as { businessId: string };
        const health = await businessHealth(db, businessId.toLowerCase(), clock.now(), sources);
        if (!health) throw new OpsProblem('not_found');
        return reply.send(health);
      },
    );
  };
}
