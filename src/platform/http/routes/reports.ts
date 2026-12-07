// Reports (M7; PADR-052): the funnel by Location and month, read from the stored rollups on the primary database.
// Every read applies the viewer's own permissions and Location scope on read. Every answer carries `data_as_of`
// (the oldest transaction time among the rows shown) and marks a cell whose recompute is waiting. Revenue is OMITTED,
// never 0: without `revenue.view` for that Location, and entirely while the platform switch `revenueVisible` is false
// (owner item Q-018: how revenue shows before the finance link is verified is not decided, so nothing shows it).
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import type { Database, TenantTx } from '../../db/index.ts';
import type { PermissionCatalogue } from '../../policy/index.ts';
import {
  ACTIVITY_ORIGIN,
  type AdNameLookup,
  CONTACT_LTV,
  closeReferralMonth,
  FUNNEL_ACTIVITY,
  FUNNEL_SOURCE,
  INQUIRY_ATTRIBUTION,
  INQUIRY_LOST,
  INQUIRY_OUTCOME,
  PLATFORM_QUEUE_SOURCES,
  type QueueSource,
  REFERRAL_COUNTS,
  REVENUE_SOURCE,
  readActivityByOrigin,
  readAttribution,
  readContactLtv,
  readFunnel,
  readFunnelBySource,
  readInquiryOutcomeRange,
  readLost,
  readPortfolio,
  readQueues,
  readReferralReport,
  readRevenueBySource,
  readWorkflowRuns,
  referralWatermark,
  reportCacheKey,
  reportEtag,
} from '../../reporting/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import { tenantsToTry, usableMembership } from '../session.ts';

/** What a report handler returns instead of a body when the caller's validator still matches. */
const NOT_MODIFIED = Symbol('not-modified');

export interface ReportRouteDeps {
  pipeline: Pipeline;
  clock: Clock;
  /** the portfolio view reads one tenant at a time, outside the request's own transaction */
  db: Database;
  catalogue: PermissionCatalogue;
  /** the work kinds, to say who owns a dead item */
  registry?: WorkRegistry;
  /** queues modules own (the platform's own are always there) */
  queueSources?: QueueSource[];
  /** the platform switch; false (the default) hides revenue in every report, whatever the viewer may see */
  revenueVisible?: boolean;
  /** ad names from Meta at read time (M7-15); without it the attribution report carries ids only */
  adNames?: AdNameLookup;
  /** referrer names for the referral report, decided by the Contact module's own check; without it there are no names */
  referrerNames?: ReferrerNameLookup;
}

/**
 * Referrer id -> name, only for the referrers whose Contact this caller may read (the app wires the Contact module's
 * check in; the platform never reads Contacts itself). An id the caller may not see a name for is absent.
 */
export type ReferrerNameLookup = (
  p: PipelineContext,
  referrerIds: readonly string[],
) => Promise<ReadonlyMap<string, string>>;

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

/** The names shown, as one hash: a change to any of them changes the validator, and no name is in it. */
function namesDigest(names: ReadonlyMap<string, string>): string {
  const sorted = [...names.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('base64url');
}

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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.funnel',
            permission: 'reports.view',
            kinds: [{ name: FUNNEL_ACTIVITY.name, definitionVersion: FUNNEL_ACTIVITY.definitionVersion }],
            range: range,
            extra: { revenueVisible },
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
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
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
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
                    referrer_name: { type: 'string' },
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
                    referrer_name: { type: 'string' },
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
      const out = await pipeline.run(req, async (p) => {
        const { tx, access } = p;
        if (!(await access.grants()).hasAny('referral_report.view')) throw new ProblemError('forbidden');
        const month = parseMonth('month', req.query.month);
        // the report is read before the validator: the names shown are part of it, so a rename, an erasure or a change
        // of what this viewer may read never leaves an old name standing behind a 304
        const r = await readReferralReport(tx, access, { month });
        const ids = [
          ...new Set([...Object.keys(r.byReferrer), ...r.adjustments.map((a) => a.referrerId)]),
        ].filter((id) => id !== '');
        const names: ReadonlyMap<string, string> =
          deps.referrerNames && ids.length > 0 ? await deps.referrerNames(p, ids) : new Map();
        const named = (id: string) => {
          const name = id === '' ? undefined : names.get(id);
          return name === undefined ? {} : { referrer_name: name };
        };
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.referrals',
            permission: 'referral_report.view',
            kinds: [{ name: REFERRAL_COUNTS.name, definitionVersion: REFERRAL_COUNTS.definitionVersion }],
            range: { from: month, to: month },
            // the names go into the key as a hash only (the one cache-key helper hashes every part): never a name in it
            extra: { month, names: namesDigest(names) },
            watermark: await referralWatermark(tx, access, month),
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        return {
          month: r.month,
          closed: r.closed,
          data_as_of: r.dataAsOf ? r.dataAsOf.toISOString() : null,
          // `''` is "no referrer": shown as null; ordered by referrer id so the answer is stable
          data: Object.entries(r.byReferrer)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([referrer, c]) => ({
              referrer_id: referrer === '' ? null : referrer,
              ...named(referrer),
              enquiries: c.enquiries,
              booked: c.booked,
              attended: c.attended,
            })),
          // grouped +1 / -1 lines: counts only, never the patient behind a line (the patient list opens through the list API)
          adjustments: groupAdjustments(r.adjustments).map((g) => ({ ...g, ...named(g.referrer_id ?? '') })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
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

  // ---- the portfolio view (PADR-052): one tenant transaction per tenant, combined in memory, nothing stored ------------

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/portfolio',
    {
      schema: {
        querystring: rangeQuery,
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'tenants', 'totals'],
            properties: {
              data_as_of: { type: ['string', 'null'] },
              tenants: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['tenant_id', 'tenant_name', 'data_as_of', 'data'],
                  properties: {
                    tenant_id: { type: 'string' },
                    tenant_name: { type: 'string' },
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
              totals: {
                type: 'object',
                required: ['inquiries', 'booked', 'attended'],
                properties: {
                  inquiries: { type: 'integer' },
                  booked: { type: 'integer' },
                  attended: { type: 'integer' },
                  revenue: revenueSchema,
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      // who is asking, from the session; the tenants to read are found from this person's own Memberships, never from
      // the request (a tenant named by the caller would be a selector, and API paths and headers carry none)
      const who = await pipeline.run(req, async ({ tx, principal }) => {
        if (principal.kind !== 'membership') throw new ProblemError('forbidden');
        const m = await tx.db
          .selectFrom('iam.membership')
          .select('identity_id')
          .where('id', '=', principal.id)
          .executeTakeFirstOrThrow();
        return { identityId: m.identity_id };
      });
      const range = parseMonthRange(req.query);
      const now = deps.clock.now();
      const viewer = (await tenantsToTry(deps.db, who.identityId)).map((tenantId) => ({
        tenantId,
        // checked in the tenant's own transaction, in the same snapshot as the read
        resolve: async (tx: TenantTx) => {
          const m = await usableMembership(tx, who.identityId, now);
          return m ? { kind: 'membership' as const, id: m.id } : null;
        },
      }));
      const report = await readPortfolio(
        deps.db,
        { clock: deps.clock, catalogue: deps.catalogue, revenueVisible },
        viewer,
        range,
      );
      let oldest: Date | null = null;
      for (const t of report.tenants)
        if (t.report.dataAsOf && (!oldest || t.report.dataAsOf < oldest)) oldest = t.report.dataAsOf;
      return {
        data_as_of: oldest ? oldest.toISOString() : null,
        tenants: report.tenants.map((t) => ({
          tenant_id: t.tenantId,
          tenant_name: t.tenantName,
          data_as_of: t.report.dataAsOf ? t.report.dataAsOf.toISOString() : null,
          data: t.report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            inquiries: r.inquiries,
            booked: r.booked,
            attended: r.attended,
            pending: r.pending,
            ...(r.revenue ? { revenue: r.revenue } : {}),
          })),
        })),
        totals: report.totals,
      };
    },
  );

  // ---- the Inquiry outcome report (PADR-052, 038): open, won and lost, lost by why, from the STORED outcome ---------------

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/outcomes',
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
                  required: [
                    'period',
                    'location_id',
                    'total',
                    'open',
                    'won',
                    'lost',
                    'lost_by',
                    'rule_versions',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    total: { type: 'integer' },
                    open: { type: 'integer' },
                    won: { type: 'integer' },
                    lost: { type: 'integer' },
                    lost_by: {
                      type: 'object',
                      required: ['explicit', 'inactivity', 'automation'],
                      properties: {
                        explicit: { type: 'integer' },
                        inactivity: { type: 'integer' },
                        automation: { type: 'integer' },
                      },
                    },
                    rule_versions: { type: 'array', items: { type: 'integer' } },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.outcomes',
            permission: 'reports.view',
            kinds: [{ name: INQUIRY_OUTCOME.name, definitionVersion: INQUIRY_OUTCOME.definitionVersion }],
            range: range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readInquiryOutcomeRange(tx, access, range);
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            total: r.total,
            open: r.open,
            won: r.won,
            lost: r.lost,
            lost_by: r.lostBy,
            rule_versions: r.ruleVersions,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );

  // ---- the funnel by first-touch source (PADR-052): activity and cohort views, captured and imported -------------------

  const stepCounts = {
    type: 'object',
    required: ['inquiries', 'booked', 'attended'],
    properties: {
      inquiries: { type: 'integer' },
      booked: { type: 'integer' },
      attended: { type: 'integer' },
    },
  } as const;

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/funnel-by-source',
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
                  required: [
                    'period',
                    'location_id',
                    'source_category',
                    'activity',
                    'captured',
                    'imported',
                    'cohort',
                    'maturity_months',
                    'rule_versions',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    source_category: { type: ['string', 'null'] },
                    activity: stepCounts,
                    captured: stepCounts,
                    imported: stepCounts,
                    cohort: stepCounts,
                    maturity_months: { type: 'integer' },
                    rule_versions: { type: 'array', items: { type: 'integer' } },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.funnel_source',
            permission: 'reports.view',
            extra: { thisMonth: deps.clock.now().toISOString().slice(0, 7) },
            kinds: [{ name: FUNNEL_SOURCE.name, definitionVersion: FUNNEL_SOURCE.definitionVersion }],
            range: range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readFunnelBySource(tx, access, range);
        const now = deps.clock.now();
        const monthIndex = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
        const thisMonth = now.getUTCFullYear() * 12 + now.getUTCMonth();
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            source_category: r.sourceCategory,
            activity: r.activity,
            captured: r.captured,
            imported: r.imported,
            cohort: r.cohort,
            // how old the cohort is: 0 in the month itself, 1 the month after, ... (a cohort's booked and attended grow with it)
            maturity_months: Math.max(0, thisMonth - monthIndex(r.period)),
            rule_versions: r.ruleVersions,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );

  // ---- workflow run analytics (PADR-052, 051): from the published run-fact view, per month, ids and codes only ----------

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/workflows',
    {
      schema: {
        querystring: rangeQuery,
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'truncated', 'retained_from', 'data'],
            properties: {
              data_as_of: { type: 'string' },
              truncated: { type: 'boolean' },
              retained_from: { type: 'string' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: [
                    'period',
                    'workflow_id',
                    'workflow_name',
                    'workflow_version',
                    'state',
                    'reason',
                    'origin',
                    'chain_depth',
                    'runs',
                  ],
                  properties: {
                    period: { type: 'string' },
                    workflow_id: { type: 'string' },
                    workflow_name: { type: ['string', 'null'] },
                    workflow_version: { type: 'integer' },
                    state: { type: 'string' },
                    reason: { type: ['string', 'null'] },
                    origin: { type: 'string' },
                    chain_depth: { type: 'integer' },
                    runs: { type: 'integer' },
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
        const report = await readWorkflowRuns(tx, access, { clock: deps.clock }, range);
        return {
          data_as_of: report.dataAsOf.toISOString(),
          truncated: report.truncated,
          retained_from: report.retainedFrom,
          data: report.rows.map((r) => ({
            period: r.period,
            workflow_id: r.workflowId,
            workflow_name: r.workflowName,
            workflow_version: r.workflowVersion,
            state: r.state,
            reason: r.reason,
            origin: r.origin,
            chain_depth: r.chainDepth,
            runs: r.runs,
          })),
        };
      });
    },
  );

  // ---- operational queues (PADR-052 dashboard 1): what waits for a person, how long, and where the list opens -----------

  const queueSources = [...PLATFORM_QUEUE_SOURCES, ...(deps.queueSources ?? [])];
  app.get(
    '/v1/reports/queues',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data_as_of', 'data'],
            properties: {
              data_as_of: { type: 'string' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['key', 'status', 'count', 'capped', 'oldest_at', 'path'],
                  properties: {
                    key: { type: 'string' },
                    status: { type: 'string' },
                    count: { type: ['integer', 'null'] },
                    capped: { type: 'boolean' },
                    oldest_at: { type: ['string', 'null'] },
                    path: { type: ['string', 'null'] },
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
        const now = deps.clock.now();
        const queues = await readQueues(tx, access, queueSources, { now, registry: deps.registry });
        return {
          data_as_of: now.toISOString(),
          data: queues.map((q) => ({
            key: q.key,
            status: q.status,
            count: q.count,
            capped: q.capped,
            oldest_at: q.oldestAt ? q.oldestAt.toISOString() : null,
            path: q.path,
          })),
        };
      });
    },
  );

  // ---- ad-level attribution and activity by origin (PADR-052 05d 222-230): stored rollups, counts only -------------------

  const steps = {
    type: 'object',
    required: ['inquiries', 'booked', 'attended'],
    properties: {
      inquiries: { type: 'integer' },
      booked: { type: 'integer' },
      attended: { type: 'integer' },
    },
  } as const;

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/attribution',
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
                  required: [
                    'period',
                    'location_id',
                    'campaign_id',
                    'adset_id',
                    'ad_id',
                    'activity',
                    'cohort',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    campaign_id: { type: ['string', 'null'] },
                    adset_id: { type: ['string', 'null'] },
                    ad_id: { type: ['string', 'null'] },
                    ad_name: { type: ['string', 'null'] },
                    activity: steps,
                    cohort: steps,
                    pending: { type: 'boolean' },
                  },
                },
              },
              ad_names_unavailable: { type: 'boolean' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        // whether names can be had at all is part of the validator: a copy without names is never kept as current once
        // a Page is connected (or after it is removed)
        const named = deps.adNames ? await deps.adNames.connected(tx) : false;
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.attribution',
            permission: 'reports.view',
            kinds: [
              { name: INQUIRY_ATTRIBUTION.name, definitionVersion: INQUIRY_ATTRIBUTION.definitionVersion },
            ],
            range,
            extra: { adNames: named },
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readAttribution(tx, access, range);
        return { tenantId: tx.tenantId, report };
      });
      if (out === NOT_MODIFIED) return reply.code(304).send();
      const { tenantId, report } = out;
      // ad names are asked of Meta AFTER the report's transaction has ended (no database connection is held while Meta
      // answers), from the session's tenant only. The ETag covers the stored counts; a 304 above never asks Meta. An
      // answer whose names could not be read carries NO ETag, so a client never keeps a names-less copy as current.
      const adIds = report.rows.map((r) => r.adId).filter((id): id is string => id !== null);
      const named =
        deps.adNames && adIds.length > 0
          ? await deps.adNames(tenantId, adIds)
          : { names: new Map<string, string>(), unavailable: false };
      if (named.unavailable) reply.removeHeader('etag');
      return {
        data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
        ...(named.unavailable ? { ad_names_unavailable: true } : {}),
        data: report.rows.map((r) => ({
          period: r.period,
          location_id: r.locationId,
          campaign_id: r.campaignId,
          adset_id: r.adsetId,
          ad_id: r.adId,
          ad_name: r.adId === null ? null : (named.names.get(r.adId) ?? null),
          activity: r.activity,
          cohort: r.cohort,
          pending: r.pending,
        })),
      };
    },
  );

  // lost Inquiries by the reason staff chose (the tenant's own code) or by the workflow version that closed them: stored counts
  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/lost-reasons',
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
                  required: ['period', 'location_id', 'reason_key', 'workflow', 'lost', 'pending'],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    reason_key: { type: ['string', 'null'] },
                    workflow: {
                      type: ['object', 'null'],
                      required: ['id', 'version'],
                      properties: { id: { type: 'string' }, version: { type: 'integer' } },
                    },
                    lost: { type: 'integer' },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.lost',
            permission: 'reports.view',
            kinds: [{ name: INQUIRY_LOST.name, definitionVersion: INQUIRY_LOST.definitionVersion }],
            range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readLost(tx, access, range);
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            reason_key: r.reasonKey,
            workflow: r.workflow,
            lost: r.lost,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/activity-by-origin',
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
                  required: [
                    'period',
                    'location_id',
                    'origin',
                    'stage_changes',
                    'referrer_changes',
                    'tasks_created',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    origin: { type: 'string' },
                    stage_changes: { type: 'integer' },
                    referrer_changes: { type: 'integer' },
                    tasks_created: { type: 'integer' },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.activity_origin',
            permission: 'reports.view',
            kinds: [{ name: ACTIVITY_ORIGIN.name, definitionVersion: ACTIVITY_ORIGIN.definitionVersion }],
            range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readActivityByOrigin(tx, access, range);
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            origin: r.origin,
            stage_changes: r.stageChanges,
            referrer_changes: r.referrerChanges,
            tasks_created: r.tasksCreated,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );
  // ---- M7-16: the two money reports -------------------------------------------------------------------------
  // Both go through the ONE revenue gate of M7-02 (the platform switch AND `revenue.view` for the Location), and
  // both refuse rather than answer with the amounts stripped out. These reports are only about money: a row with
  // no amounts would read as "no revenue from this source", which is the one thing they must never say. So a
  // caller who may see money in no Location at all gets 403, and a Location they may not see money for is simply
  // not in the rows. While the platform switch is off (PADR-087: revenue stays hidden until the finance link is
  // verified) that means every caller gets 403, which is exactly what the owner asked for.
  const maySeeMoneySomewhere = async (access: {
    grants: () => Promise<{ hasAny: (p: string) => boolean }>;
  }) => (deps.revenueVisible ?? false) && (await access.grants()).hasAny('revenue.view');

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/revenue-by-source',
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
                  required: [
                    'period',
                    'location_id',
                    'source_category',
                    'unattributed',
                    'revenue',
                    'invoices',
                    'link_methods',
                    'rebooked',
                    'group_booking',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    source_category: { type: ['string', 'null'] },
                    unattributed: { type: 'boolean' },
                    revenue: { type: 'object', additionalProperties: { type: 'integer' } },
                    invoices: { type: 'integer' },
                    link_methods: { type: 'object', additionalProperties: { type: 'integer' } },
                    rebooked: { type: 'integer' },
                    group_booking: { type: 'integer' },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        if (!(await maySeeMoneySomewhere(access))) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.revenue_source',
            permission: 'revenue.view',
            kinds: [{ name: REVENUE_SOURCE.name, definitionVersion: REVENUE_SOURCE.definitionVersion }],
            range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readRevenueBySource(tx, access, range, {
          revenueVisible: deps.revenueVisible ?? false,
        });
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            source_category: r.sourceCategory,
            unattributed: r.unattributed,
            revenue: r.revenue,
            invoices: r.invoices,
            link_methods: r.linkMethods,
            rebooked: r.rebooked,
            group_booking: r.groupBooking,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );

  app.get<{ Querystring: { from: string; to: string } }>(
    '/v1/reports/lifetime-value',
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
                  required: [
                    'period',
                    'location_id',
                    'source_category',
                    'contacts',
                    'paying_contacts',
                    'invoices',
                    'revenue',
                    'age_months',
                    'pending',
                  ],
                  properties: {
                    period: { type: 'string' },
                    location_id: { type: 'string' },
                    source_category: { type: ['string', 'null'] },
                    contacts: { type: 'integer' },
                    paying_contacts: { type: 'integer' },
                    invoices: { type: 'integer' },
                    revenue: { type: 'object', additionalProperties: { type: 'integer' } },
                    age_months: { type: 'integer' },
                    pending: { type: 'boolean' },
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
      const out = await pipeline.run(req, async ({ tx, access }) => {
        if (!(await access.grants()).hasAny('reports.view')) throw new ProblemError('forbidden');
        if (!(await maySeeMoneySomewhere(access))) throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const tag = reportEtag(
          await reportCacheKey(tx, access, {
            namespace: 'reporting.contact_ltv',
            permission: 'revenue.view',
            kinds: [{ name: CONTACT_LTV.name, definitionVersion: CONTACT_LTV.definitionVersion }],
            range,
          }),
        );
        reply.header('etag', tag);
        if (req.headers['if-none-match'] === tag) return NOT_MODIFIED;
        const report = await readContactLtv(tx, access, range, {
          revenueVisible: deps.revenueVisible ?? false,
          clock: deps.clock,
        });
        return {
          data_as_of: report.dataAsOf ? report.dataAsOf.toISOString() : null,
          data: report.rows.map((r) => ({
            period: r.period,
            location_id: r.locationId,
            source_category: r.sourceCategory,
            contacts: r.contacts,
            paying_contacts: r.payingContacts,
            invoices: r.invoices,
            revenue: r.revenue,
            age_months: r.ageMonths,
            pending: r.pending,
          })),
        };
      });
      return out === NOT_MODIFIED ? reply.code(304).send() : out;
    },
  );
}
