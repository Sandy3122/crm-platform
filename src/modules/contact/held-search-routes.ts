// Held-records search (M8-07; PADR-042, 029, 053): POST /v1/search/held. Only a caller with `retention_hold.view`
// finds held Contacts (only at Locations where they also hold `contacts.view`; M8 gap 5), and only here: the ordinary POST /v1/search never returns them. Every use writes one audit row
// (`search.held_read`) with the result count only, never the search text, in the same transaction as the read. The text
// travels in the JSON body only and is never echoed; read-only, so no Idempotency-Key. Each candidate is re-checked
// against the Contact and its hold: only active Contacts with an open hold, inside the caller's Locations, are shown.
// Held Leads (M8 gap 3): `entity_type: inquiry` through the presenter the Inquiry module registers (`SearchEntity.held`),
// with the read rule of a held Contact's Lead; the same audit row, rate and telemetry.
import type { FastifyInstance } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import {
  auditHeldRead,
  type Candidate,
  findHeld,
  heldViewerFor,
  MAX_PAGE,
  SearchQueryRejected,
  type SearchTelemetry,
} from '../../platform/search/index.ts';
import { getContacts, listContactPointsFor } from './commands.ts';
import {
  bad,
  decodeCursor,
  encodeCursor,
  pageOfShown,
  rejected,
  resultSchema,
  runSearch,
  type SearchEntity,
  searchResultOf,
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
  /**
   * The one search telemetry, shared with the other search routes (M8-12 review, low: the held search recorded
   * none, so a held search that timed out or capped left no trace anywhere). Measured under its own `held` kind.
   */
  telemetry?: SearchTelemetry;
  /** other types with held records (a held Contact's Leads); a type without `held` stays 400 unsupported */
  entities?: SearchEntity[];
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
      return runSearch(pipeline, deps.limiter, req, async (p) => {
        // runSearch charges the per-minute bucket and takes one of the tenant's concurrent-search slots
        const grants = await p.access.grants();
        const actor = {
          actorType:
            p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
          actorId: p.principal.id,
          correlationId: String(req.id),
        };
        const observe = deps.telemetry
          ? { observe: { telemetry: deps.telemetry, kind: 'held' as const } }
          : {};
        const findOrRefuse = async (
          viewer: Parameters<typeof findHeld>[1],
          q: Parameters<typeof findHeld>[2],
        ): Promise<Candidate[]> => {
          try {
            const found = await findHeld(p.tx, viewer, q, actor, { audit: false });
            return found.map((c) => ({ ...c, score: 0 }));
          } catch (e) {
            if (e instanceof SearchQueryRejected) rejected(e);
            throw e;
          }
        };
        // another type's held records (a held Contact's Leads), through its module's presenter
        const typed =
          body.entity_type === 'contact'
            ? undefined
            : deps.entities?.find((e) => e.entityType === body.entity_type && e.held);
        if (typed?.held) {
          const held = typed.held;
          // the type's own door: no grant is 403, not an empty page
          if (!held.mayView(grants)) throw new ProblemError('forbidden');
          const after = body.cursor === undefined ? undefined : decodeCursor(body.cursor);
          const viewer = held.viewer(grants);
          const alsoContactIn = held.alsoContactIn?.(grants);
          const { shown, next } = await pageOfShown({
            limit,
            after,
            clock: deps.clock,
            ...observe,
            fetch: (cursor) =>
              findOrRefuse(viewer, {
                entityType: typed.entityType,
                name: body.name,
                limit: MAX_PAGE,
                ...(alsoContactIn ? { alsoContactIn } : {}),
                ...(cursor ? { after: { entityType: typed.entityType, recordId: cursor.recordId } } : {}),
              }),
            show: (candidates) =>
              held.present(
                p.tx,
                grants,
                candidates.map((c) => c.recordId),
              ),
          });
          // one audit row per call, after the re-check: the count is what is shown (never the search text)
          await auditHeldRead(p.tx, actor, typed.entityType, shown.length);
          return {
            data: shown,
            next_cursor: next ? encodeCursor({ recordId: next.recordId, score: 0 }) : null,
          };
        }
        // `contacts.view` and `retention_hold.view` in some scope each; a staff member or a service client, as the read
        // of one held Contact allows (M8 gap 5). The audit row names which of the two searched.
        if (!grants.hasAny('contacts.view') || !grants.hasAny('retention_hold.view'))
          throw new ProblemError('forbidden');
        if (body.entity_type !== 'contact') bad('entity_type', 'unsupported');
        const after = body.cursor === undefined ? undefined : decodeCursor(body.cursor);
        // the held reach: only Locations where the caller holds BOTH permissions (inside the query and the re-check)
        const viewer = heldViewerFor(grants, 'contacts.view');
        const scope = viewer.locations;
        const { shown, next } = await pageOfShown({
          limit,
          after,
          clock: deps.clock,
          ...observe,
          // held results are in id order: rank 0 and the record id make the cursor
          fetch: (cursor) =>
            findOrRefuse(viewer, {
              entityType: 'contact',
              name: body.name,
              limit: MAX_PAGE,
              ...(cursor ? { after: { entityType: 'contact', recordId: cursor.recordId } } : {}),
            }),
          show: async (candidates) => {
            const ids = candidates.map((c) => c.recordId);
            const records = new Map((await getContacts(p.tx, ids)).map((r) => [r.id, r]));
            // the hold is the truth, not the index row: a released hold whose row still says held is not shown here
            const held = await heldAmong(p.tx, 'contact', ids);
            const inScope = (locationId: string | null) =>
              scope === 'all' ||
              (scope !== 'none' && locationId !== null && scope.locationIds.includes(locationId));
            return ids.flatMap((id) => {
              const r = records.get(id);
              return r?.status === 'active' && held.has(r.id) && inScope(r.locationId) ? [r] : [];
            });
          },
        });
        // one audit row per call, after the re-check: the count is what is shown (never the search text)
        await auditHeldRead(p.tx, actor, 'contact', shown.length);
        const points = await listContactPointsFor(p.tx, shown);
        return {
          data: shown.map((r) => searchResultOf(r, points.get(r.id) ?? [])),
          next_cursor: next ? encodeCursor({ recordId: next.recordId, score: 0 }) : null,
        };
      });
    },
  );
}
