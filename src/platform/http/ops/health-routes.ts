// The operator console's system health (M17-19), contract api/ops-openapi.yaml (tag Health). Both routes go through
// router.route with the action health.read (owner and support; src/platform/ops/policy.ts). Counts, codes and ages only
// (src/platform/ops/health.ts): never a payload, an error text, a phone number, a page or a person's name. Business ids in
// the address, never names. Reads are not actions: they write no activity-log row (as the business reads of M17-06).
import { businessHealth, type OpsHealthSource, type SystemHealth, systemHealth } from '../../ops/index.ts';
import { OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

export interface OpsHealthDeps {
  /** the modules' own health sources (the adresult module's ad connections); the platform's are always read */
  sources?: readonly OpsHealthSource[] | undefined;
}

/** How long one system answer is reused (it opens up to 500 businesses; operators pressing Check again share it). */
export const SYSTEM_HEALTH_REUSE_MS = 45_000;

type SystemAnswer = Omit<SystemHealth, 'unreadableIds'>;

export function opsHealthRoutes(deps: OpsHealthDeps | undefined): OpsRoutes {
  const sources = deps?.sources ?? [];
  return (router: OpsRouter) => {
    const { db, clock, log } = router.deps;
    // One read at a time per process, reused for SYSTEM_HEALTH_REUSE_MS: the answer is platform-wide counts, the same
    // for every operator allowed to see it, so sharing it shows nobody anything more.
    let last: { at: number; answer: SystemAnswer } | null = null;
    let running: Promise<SystemAnswer> | null = null;
    const readSystem = async (): Promise<SystemAnswer> => {
      const now = clock.now();
      if (last && now.getTime() - last.at < SYSTEM_HEALTH_REUSE_MS) return last.answer;
      running ??= systemHealth(db, now, sources)
        .then(({ unreadableIds, ...answer }) => {
          for (const u of unreadableIds)
            log.warn('ops.health_unreadable', { ref_id: u.id, error_code: u.code });
          last = { at: now.getTime(), answer };
          return answer;
        })
        .finally(() => {
          running = null;
        });
      return running;
    };

    router.route<never>('GET', '/health', 'health.read', {}, async (_req, reply) =>
      reply.send(await readSystem()),
    );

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
