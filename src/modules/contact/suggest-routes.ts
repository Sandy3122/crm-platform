// Autocomplete (M8-08; PADR-036, 053): POST /v1/search/suggest. The prefix travels in the JSON body only (never the
// URL, never a log line or a metric); read-only, so no Idempotency-Key. Up to 10 display names of Contacts the caller
// may see, through the one search layer with the same reach as POST /v1/search (Location scope, the treating-doctor
// scope, the caller's tiers) and the same per-candidate re-check: held, erased, merged and out-of-reach Contacts never
// appear. A suggestion is the Contact record's own name, never a word of free text or of a search row. It spends from
// the same per-user search bucket as POST /v1/search.
import type { FastifyInstance } from 'fastify';
import type { Pipeline } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { treatingScopeOf } from '../../platform/relationship/index.ts';
import {
  type Candidate,
  findCandidates,
  SearchQueryRejected,
  viewerFor,
} from '../../platform/search/index.ts';
import { runSearch, type SearchRouteDeps, visibleCandidates } from './search-routes.ts';

export const MAX_SUGGESTIONS = 10;

interface SuggestBody {
  entity_type: string;
  prefix: string;
  limit?: number;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export function registerContactSuggestRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: Omit<SearchRouteDeps, 'permissions'>,
): void {
  const { clock } = deps;

  app.post<{ Body: SuggestBody }>(
    '/v1/search/suggest',
    {
      schema: {
        body: {
          type: 'object',
          required: ['entity_type', 'prefix'],
          additionalProperties: false,
          properties: {
            entity_type: { type: 'string', minLength: 1, maxLength: 40 },
            prefix: { type: 'string', minLength: 2, maxLength: 100 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_SUGGESTIONS, default: MAX_SUGGESTIONS },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'name'],
                  properties: { id: { type: 'string' }, name: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const body = req.body;
      const limit = body.limit ?? MAX_SUGGESTIONS;
      return runSearch(pipeline, deps.limiter, req, async (p) => {
        // runSearch charges the per-minute bucket and takes one of the tenant's concurrent-search slots
        if (body.entity_type !== 'contact') bad('entity_type', 'unsupported');
        const grants = await p.access.grants();
        const scope = grants.locations('contacts.view');
        const own = treatingScopeOf(grants, p.principal, 'contacts.view');
        const now = clock.now();
        if (scope === 'none' && !own) throw new ProblemError('forbidden');
        const viewer = viewerFor(
          grants,
          'contacts.view',
          undefined,
          own ? { membershipId: own.membershipId, now } : undefined,
        );
        let candidates: Candidate[];
        try {
          // a name query only: the match runs on name keys, never on the free text of any tier
          candidates = await findCandidates(
            p.tx,
            viewer,
            { entityType: 'contact', name: body.prefix, limit },
            deps.telemetry ? { telemetry: deps.telemetry, kind: 'suggest' } : undefined,
          );
        } catch (e) {
          if (!(e instanceof SearchQueryRejected)) throw e;
          // the prefix is never echoed: a fixed field and code
          return bad('prefix', e.message === 'name too short' ? 'too_short' : 'invalid');
        }
        const visible = await visibleCandidates(p.tx, candidates, { scope, own, now });
        return { data: visible.slice(0, limit).map((r) => ({ id: r.id, name: r.name })) };
      });
    },
  );
}
