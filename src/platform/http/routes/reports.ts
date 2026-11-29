// Reports (M7; PADR-052): the funnel by Location and month, read from the stored rollups on the primary database.
// Every read applies the viewer's own permissions and Location scope on read. Every answer carries `data_as_of`
// (the oldest transaction time among the rows shown) and marks a cell whose recompute is waiting. Revenue is OMITTED,
// never 0: without `revenue.view` for that Location, and entirely while the platform switch `revenueVisible` is false
// (owner item Q-018: how revenue shows before the finance link is verified is not decided, so nothing shows it).
import type { FastifyInstance } from 'fastify';
import { readFunnel } from '../../reporting/index.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

export interface ReportRouteDeps {
  pipeline: Pipeline;
  /** the platform switch; false (the default) hides revenue in every report, whatever the viewer may see */
  revenueVisible?: boolean;
}

export const MAX_REPORT_MONTHS = 36;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])-01$/;

/** `from` and `to` are first-of-month dates, `from` not after `to`, at most 36 months; otherwise 400. */
export function parseMonthRange(q: { from: string; to: string }): { from: string; to: string } {
  const bad = (field: string, code: string) => new ProblemError('bad_request', { errors: [{ field, code }] });
  if (!MONTH.test(q.from) || Number.isNaN(Date.parse(q.from))) throw bad('from', 'invalid');
  if (!MONTH.test(q.to) || Number.isNaN(Date.parse(q.to))) throw bad('to', 'invalid');
  if (q.to < q.from) throw bad('to', 'range_not_increasing');
  const months =
    (Number(q.to.slice(0, 4)) - Number(q.from.slice(0, 4))) * 12 +
    (Number(q.to.slice(5, 7)) - Number(q.from.slice(5, 7))) +
    1;
  if (months > MAX_REPORT_MONTHS) throw bad('to', 'range_too_long');
  return q;
}

const rangeQuery = {
  type: 'object',
  required: ['from', 'to'],
  additionalProperties: false,
  properties: {
    from: { type: 'string', minLength: 10, maxLength: 10 },
    to: { type: 'string', minLength: 10, maxLength: 10 },
  },
} as const;

const revenueSchema = { type: 'object', additionalProperties: { type: 'integer' } } as const;

export function registerReportRoutes(app: FastifyInstance, deps: ReportRouteDeps): void {
  const { pipeline } = deps;
  const revenueVisible = deps.revenueVisible === true;

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/funnel',
    {
      schema: {
        querystring: rangeQuery,
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'data'],
            properties: {
              data_as_of: { type: ['string', 'null'] },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['period', 'location_id', 'inquiries', 'booked', 'attended', 'pending'],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    inquiries: { type: 'integer' },
                    booked: { type: 'integer' },
                    attended: { type: 'integer' },
                    pending: { type: 'boolean' },
                    revenue: revenueSchema,
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      return pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const report = await readFunnel(tx, access, range, { revenueVisible });
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            inquiries: r.inquiries,
            booked: r.booked,
            attended: r.attended,
            pending: r.pending,
            ...(r.revenue ? { revenue: r.revenue } : {}),
          })),
        };
      });
    },
  );
}
