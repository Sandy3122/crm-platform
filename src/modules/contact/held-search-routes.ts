// Held-records search (M8-07; PADR-042, 029, 053): POST /v1/search/held. Only a caller with `retention_hold.view`
// finds held Contacts, and only here: the ordinary POST /v1/search never returns them. Every use writes one audit row
// (`search.held_read`) with the result count only, never the search text, in the same transaction as the read. The text
// travels in the JSON body only and is never echoed; read-only, so no Idempotency-Key. Each candidate is re-checked
// against the Contact and its hold: only active Contacts with an open hold, inside the caller's Locations, are shown.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import { findHeld, MAX_PAGE, SearchQueryRejected, viewerFor } from '../../platform/search/index.ts';
import { getContacts, listContactPointsFor } from './commands.ts';
import {
  bad,
  decodeCursor,
  encodeCursor,
  rejected,
  resultSchema,
  searchResultOf,
  spendSearch,
} from './search-routes.ts';

interface HeldSearchBody {
  entity_type: string;
  name: string;
  limit?: number;
  cursor?: string;
}

export interface HeldSearchRouteDeps {
  clock: Clock;
  /** the server's rate limiter: the held search spends from the same per-user search bucket (M8-08) */
  limiter?: RateLimiter;
}

export function registerContactHeldSearchRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: HeldSearchRouteDeps,
): void {
  app.post<{ Body: HeldSearchBody }>(
    '/v1/search/held',
    {
      schema: {
        body: {
          type: 'object',
          required: ['entity_type', 'name'],
          additionalProperties: false,
          properties: {
            entity_type: { type: 'string', minLength: 1, maxLength: 40 },
            name: { type: 'string', maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE, default: MAX_PAGE },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: resultSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req) => {
      const body = req.body;
      const limit = body.limit ?? MAX_PAGE;
      // inside the pipeline: an unauthenticated caller learns nothing from the body's checks
      return pipeline.run(req, async (p) => {
        spendSearch(deps.limiter, p.principal);
        const grants = await p.access.grants();
        const scope = grants.locations('contacts.view');
        // staff only: the audit row names a Membership. The search layer's held reach is the tenant-wide grant.
        if (p.principal.kind !== 'membership' || scope === 'none' || !grants.has('retention_hold.view'))
          throw new ProblemError('forbidden');
        if (body.entity_type !== 'contact') bad('entity_type', 'unsupported');
        const after = body.cursor === undefined ? undefined : decodeCursor(body.cursor);
        const viewer = viewerFor(grants, 'contacts.view');
        let candidates: { recordId: string; entityType: string }[];
        try {
          candidates = await findHeld(
            p.tx,
            viewer,
            {
              entityType: 'contact',
              name: body.name,
              limit,
              ...(after ? { after: { entityType: 'contact', recordId: after.recordId } } : {}),
            },
            { actorId: p.principal.id, correlationId: String(req.id) },
          );
        } catch (e) {
          if (e instanceof SearchQueryRejected) rejected(e);
          throw e;
        }
        const ids = candidates.map((c) => c.recordId);
        const records = new Map((await getContacts(p.tx, ids)).map((r) => [r.id, r]));
        // the hold is the truth, not the index row: a released hold whose row still says held is not shown here
        const held = await heldAmong(p.tx, 'contact', ids);
        const inScope = (locationId: string | null) =>
          scope === 'all' || (locationId !== null && scope.locationIds.includes(locationId));
        const points = await listContactPointsFor(
          p.tx,
          [...records.values()].filter((r) => r.status === 'active'),
        );
        const data = [];
        for (const id of ids) {
          const r = records.get(id);
          if (r?.status !== 'active' || !held.has(r.id) || !inScope(r.locationId)) continue;
          data.push(searchResultOf(r, points.get(r.id) ?? []));
        }
        // held results are in id order: the cursor carries rank 0 and the last candidate's id
        const last = candidates.at(-1);
        return {
          data,
          next_cursor:
            candidates.length === limit && last ? encodeCursor({ recordId: last.recordId, score: 0 }) : null,
        };
      });
    },
  );
}
