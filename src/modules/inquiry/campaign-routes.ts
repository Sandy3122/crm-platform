// The campaign report's routes (M16-09; PADR-012, 052, 101). `reports.view` alone, on each lead's Location exactly as the funnel
// report reads it: no right anywhere is 403; an asked Location outside the viewer's scope, of another tenant or unknown is the
// same 404. A field outside the one set `/groups` offers (campaignFields) answers `omitted`, like an unknown field. Held leads:
// see campaign-report.ts; a holder's count that took any in writes the breakdown's audit row. Live under the breakdown's guards
// (live-read.ts). Only counts, option ids and the business's own labels leave the server; the time-out answer is a code.
import type { FastifyInstance } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { parseMonthRange } from '../../platform/http/routes/reports.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  type CampaignCounts,
  type CampaignRow,
  campaignFields,
  readCampaignReport,
} from './campaign-report.ts';
import { liveAnswer, NOT_MODIFIED, startLiveRead, stoppedAs503 } from './live-read.ts';
import { listQualifiedStageIds } from './settings.ts';

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

const count = { type: 'integer' } as const;
const countsSchema = {
  type: 'object',
  required: ['leads', 'qualified', 'booked', 'visited', 'customers'],
  properties: { leads: count, qualified: count, booked: count, visited: count, customers: count },
} as const;

const counts = (c: CampaignCounts): CampaignCounts => ({
  leads: c.leads,
  qualified: c.qualified,
  booked: c.booked,
  visited: c.visited,
  customers: c.customers,
});
const row = (r: CampaignRow) => ({
  kind: r.kind,
  option_id: r.optionId,
  label: r.label,
  retired: r.retired,
  ...counts(r),
});

export function registerCampaignReportRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: {
    clock: Clock;
    timeout: string;
    /** the right of the stage list (`inquiries.view` or `inquiry_settings.manage`), from routes.ts */
    settingsReader: (p: PipelineContext) => Promise<void>;
  },
): void {
  // Which stages count as qualified (the stage answer itself stays as it was): the same right as the stage list, no-store
  // like it. Another tenant's stages never appear (row level security of the request's own tenant).
  app.get(
    '/v1/reports/campaigns/qualified-stages',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['stage_id'],
                  properties: { stage_id: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return pipeline.run(req, async (p) => {
        await deps.settingsReader(p);
        return { data: (await listQualifiedStageIds(p.tx)).map((id) => ({ stage_id: id })) };
      });
    },
  );

  app.get(
    '/v1/reports/campaigns/groups',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field_id', 'label', 'url_names'],
                  properties: {
                    field_id: { type: 'string' },
                    label: { type: 'string' },
                    url_names: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        if (!grants.hasAny('reports.view')) throw new ProblemError('forbidden');
        return {
          data: (await campaignFields(p.tx)).map((g) => ({
            field_id: g.def.id,
            label: g.def.label,
            url_names: g.urlNames,
          })),
        };
      });
    },
  );

  app.get<{ Querystring: { field_id: string; from: string; to: string; location_id?: string } }>(
    '/v1/reports/campaigns',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['field_id', 'from', 'to'],
          additionalProperties: false,
          properties: {
            field_id: { type: 'string', maxLength: 200 },
            from: { type: 'string', minLength: 10, maxLength: 10 },
            to: { type: 'string', minLength: 10, maxLength: 10 },
            location_id: { type: 'string', maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'omitted', 'field', 'qualified_marked', 'total', 'data'],
            properties: {
              data_as_of: { type: 'string' },
              omitted: { type: 'boolean' },
              field: {
                type: ['object', 'null'],
                properties: { id: { type: 'string' }, label: { type: 'string' } },
              },
              qualified_marked: { type: 'boolean' },
              total: countsSchema,
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['kind', 'option_id', 'label', 'retired', ...countsSchema.required],
                  properties: {
                    kind: { type: 'string' },
                    option_id: { type: ['string', 'null'] },
                    label: { type: ['string', 'null'] },
                    retired: { type: 'boolean' },
                    ...countsSchema.properties,
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      const out = await stoppedAs503(() =>
        pipeline.run(req, async (p) => {
          const grants = await p.access.grants();
          const scope = grants.locations('reports.view');
          if (scope === 'none') throw new ProblemError('forbidden');
          const range = parseMonthRange(req.query);
          const asked = req.query.location_id;
          // one live report per user at a time, 10 s per statement (shared with the breakdown)
          await startLiveRead(p, deps.timeout);
          let locations: 'all' | string[] = scope === 'all' ? 'all' : scope.locationIds;
          if (asked !== undefined) {
            // outside the viewer's scope, another tenant's or unknown: the same 404 (RLS hides another tenant's Location)
            if (!isUuid(asked) || !grants.has('reports.view', asked)) throw new ProblemError('not_found');
            const here = await p.tx.db
              .selectFrom('platform.location')
              .select('id')
              .where('id', '=', asked)
              .executeTakeFirst();
            if (!here) throw new ProblemError('not_found');
            locations = [asked];
          }
          const answer = <B extends { data_as_of: string }>(body: B) =>
            liveAnswer(
              req,
              reply,
              p,
              grants,
              'reporting.campaigns',
              { field: req.query.field_id, from: range.from, to: range.to, location: asked ?? '' },
              body,
            );
          const asOf = new Date(deps.clock.now()).toISOString();
          const r = await readCampaignReport(p.tx, { fieldId: req.query.field_id, range, locations, grants });
          if (r.kind === 'omitted') {
            const none = { leads: 0, qualified: 0, booked: 0, visited: 0, customers: 0 };
            return answer({
              data_as_of: asOf,
              omitted: true,
              field: null,
              qualified_marked: false,
              total: none,
              data: [],
            });
          }
          if (r.kind !== 'counts') return bad('field_id', r.kind);
          // a holder's count took in held Contacts' leads: the breakdown's audit row, the field and the count only, in the same
          // transaction as the read. A viewer without the right sees them only in the `held` row, so writes nothing.
          if (r.heldSeen > 0)
            await audit(p.tx, {
              actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
              actorId: p.principal.id,
              correlationId: req.id,
              action: 'inquiry.held_breakdown_read',
              entityType: 'inquiry',
              data: { field_id: r.def.id, held_count: r.heldSeen },
            });
          return answer({
            data_as_of: asOf,
            omitted: false,
            field: { id: r.def.id, label: r.def.label },
            qualified_marked: r.qualifiedMarked,
            total: counts(r.total),
            data: r.rows.map(row),
          });
        }),
      );
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );
}
