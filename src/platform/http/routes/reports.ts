// Reports (M7; PADR-052): the funnel by Location and month, read from the stored rollups on the primary database.
// Every read applies the viewer's own permissions and Location scope on read. Every answer carries `data_as_of`
// (the oldest transaction time among the rows shown) and marks a cell whose recompute is waiting. Revenue is OMITTED,
// never 0: without `revenue.view` for that Location, and entirely while the platform switch `revenueVisible` is false
// (owner item Q-018: how revenue shows before the finance link is verified is not decided, so nothing shows it).
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import { closeReferralMonth, readFunnel, readReferralReport } from '../../reporting/index.ts';
import type { Pipeline } from '../auth.ts';
import { ProblemError } from '../problems.ts';

export interface ReportRouteDeps {
  pipeline: Pipeline;
  clock: Clock;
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

/** One first-of-month date (`YYYY-MM-01`); anything else is a 400 naming the field. */
export function parseMonth(field: string, v: string): string {
  if (!MONTH.test(v) || Number.isNaN(Date.parse(v)))
    throw new ProblemError('bad_request', { errors: [{ field, code: 'invalid' }] });
  return v;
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

/** Adjustment lines summed per (source month, referrer, step, patient kind); a group that nets to zero is left out. */
function groupAdjustments(
  lines: { sourceMonth: string; referrerId: string; step: string; patientKind: string; delta: number }[],
) {
  const groups = new Map<
    string,
    { source_month: string; referrer_id: string | null; step: string; patient_kind: string; delta: number }
  >();
  for (const l of lines) {
    const key = [l.sourceMonth, l.referrerId, l.step, l.patientKind].join('|');
    const g = groups.get(key) ?? {
      source_month: l.sourceMonth,
      referrer_id: l.referrerId === '' ? null : l.referrerId,
      step: l.step,
      patient_kind: l.patientKind,
      delta: 0,
    };
    g.delta += l.delta;
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.delta !== 0)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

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
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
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

  // ---- the referral report (PADR-052): counts per referrer and month, new and existing, no money ----------------------

  const countsSchema = {
    type: 'object',
    required: ['new', 'existing'],
    properties: { new: { type: 'integer' }, existing: { type: 'integer' } },
  } as const;

  app.get<{ Querystring: { month: string } }>(
    '/v1/reports/referrals',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['month'],
          additionalProperties: false,
          properties: { month: { type: 'string', minLength: 10, maxLength: 10 } },
        },
        response: {
          200: {
            type: 'object',
            required: ['month', 'closed', 'data_as_of', 'data', 'adjustments'],
            properties: {
              month: { type: 'string' },
              closed: { type: 'boolean' },
              data_as_of: { type: ['string', 'null'] },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['referrer_id', 'enquiries', 'booked', 'attended'],
                  properties: {
                    referrer_id: { type: ['string', 'null'] },
                    enquiries: countsSchema,
                    booked: countsSchema,
                    attended: countsSchema,
                  },
                },
              },
              adjustments: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['source_month', 'referrer_id', 'step', 'patient_kind', 'delta'],
                  properties: {
                    source_month: { type: 'string' },
                    referrer_id: { type: ['string', 'null'] },
                    step: { type: 'string' },
                    patient_kind: { type: 'string' },
                    delta: { type: 'integer' },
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
      return pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('referral_report.view')) throw new ProblemError('forbidden');
        const month = parseMonth('month', req.query.month);
        const r = await readReferralReport(tx, access, { month });
        return {
          month: r.month,
          closed: r.closed,
          data_as_of: r.dataAsOf ? r.dataAsOf.toISOString() : null,
          // `''` is "no referrer": shown as null; ordered by referrer id so the answer is stable
          data: Object.entries(r.byReferrer)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([referrer, c]) => ({
              referrer_id: referrer === '' ? null : referrer,
              enquiries: c.enquiries,
              booked: c.booked,
              attended: c.attended,
            })),
          // grouped +1 / -1 lines: counts only, never the patient behind a line (the patient list opens through the list API)
          adjustments: groupAdjustments(r.adjustments),
        };
      });
    },
  );

  app.post<{ Params: { month: string } }>(
    '/v1/reports/referrals/:month/close',
    {
      // the path is checked inside the pipeline, after the session and its CSRF token (a forged request is refused first)
      attachValidation: true,
      schema: {
        params: {
          type: 'object',
          required: ['month'],
          properties: { month: { type: 'string', minLength: 10, maxLength: 10 } },
        },
        response: {
          200: {
            type: 'object',
            required: ['month', 'closed'],
            properties: { month: { type: 'string' }, closed: { type: 'boolean' } },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require('referral_report.close');
        if (req.validationError)
          throw new ProblemError('bad_request', { errors: [{ field: 'month', code: 'invalid' }] });
        const month = parseMonth('month', req.params.month);
        const { closed } = await closeReferralMonth(p.tx, { clock: deps.clock }, p.access, { month });
        // only the call that actually closed the month leaves a trace; a repeat changes and records nothing
        if (closed)
          await audit(p.tx, {
            actorType: p.principal.kind,
            actorId: p.principal.id,
            action: 'referral_report.closed',
            entityType: 'referral_report',
            correlationId: String(req.id),
            data: { month },
          });
        return { status: 200, body: { month, closed } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(200).header('cache-control', 'no-store').send(r.body);
    },
  );
}
