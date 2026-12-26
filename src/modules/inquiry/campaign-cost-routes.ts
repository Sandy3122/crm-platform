// The campaign costs a business types (M16-16; PADR-012, 052, 101). Read: `reports.view` at every Location (a cost is for the
// whole business, so a viewer of some Locations only gets 403). Write: `tracking.manage` (the person who maps URL values to the
// campaign field), never `revenue.view`. A read of an unknown field, or another tenant's, answers `omitted` as the report does; a
// write naming one, or an unknown option, is the same 404, and so is another tenant's cost id. No new Problem code.
// The report's own answer is unchanged: the screen puts the two together and divides.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { parseMonth, parseMonthRange } from '../../platform/http/routes/reports.ts';
import { isCurrencyCode } from '../../platform/locale/index.ts';
import {
  type CampaignCost,
  COST_AMOUNT_MAX,
  COST_ROWS_MAX,
  type CostCtx,
  CostOptionUnknown,
  costFieldOf,
  listCampaignCosts,
  removeCampaignCost,
  setCampaignCosts,
} from './campaign-costs.ts';
import { ifMatch } from './routes.ts';

const BASE = '/v1/reports/campaigns/costs';
const WRITE = 'tracking.manage';
const READ = 'reports.view';

const S = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const BOOL = { type: 'boolean' } as const;
const costSchema = {
  type: 'object',
  required: ['id', 'option_id', 'month', 'currency', 'amount_minor', 'version', 'option_retired'],
  properties: {
    id: S,
    option_id: S,
    month: S,
    currency: S,
    amount_minor: INT,
    version: INT,
    option_retired: BOOL,
  },
} as const;
const listSchema = {
  type: 'object',
  required: ['omitted', 'field_offered', 'data'],
  properties: { omitted: BOOL, field_offered: BOOL, data: { type: 'array', items: costSchema } },
} as const;
const setSchema = {
  type: 'object',
  required: ['data'],
  properties: { data: { type: 'array', items: costSchema } },
} as const;

const view = (c: CampaignCost) => ({
  id: c.id,
  option_id: c.optionId,
  month: c.month,
  currency: c.currency,
  amount_minor: c.amountMinor,
  version: c.version,
  option_retired: c.optionRetired,
});

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

type SetBody = {
  field_id: string;
  month: string;
  rows: { option_id: string; currency: string; amount_minor: number; version?: number | null }[];
};

export function registerCampaignCostRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock },
): void {
  const ctxOf = (req: FastifyRequest, p: PipelineContext): CostCtx => ({
    tx: p.tx,
    clock: deps.clock,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: String(req.id),
    },
  });
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(r.status).header('cache-control', 'no-store');
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };

  app.get<{ Querystring: { field_id: string; from: string; to: string } }>(
    BASE,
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
          },
        },
        response: { 200: listSchema },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return pipeline.run(req, async (p) => {
        // the whole business's money: every Location, or nothing
        if ((await p.access.grants()).locations(READ) !== 'all') throw new ProblemError('forbidden');
        const range = parseMonthRange(req.query);
        const field = await costFieldOf(p.tx, req.query.field_id);
        // unknown, another tenant's, or a field nobody can type costs for: `omitted`, exactly as the report answers it
        if (!field) return { omitted: true, field_offered: false, data: [] };
        return {
          omitted: false,
          field_offered: field.offered,
          data: (await listCampaignCosts(p.tx, field, range)).map(view),
        };
      });
    },
  );

  app.put<{ Body: SetBody }>(
    BASE,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['field_id', 'month', 'rows'],
          additionalProperties: false,
          properties: {
            field_id: { type: 'string', maxLength: 200 },
            month: { type: 'string', minLength: 10, maxLength: 10 },
            rows: {
              type: 'array',
              minItems: 1,
              maxItems: COST_ROWS_MAX,
              items: {
                type: 'object',
                required: ['option_id', 'currency', 'amount_minor'],
                additionalProperties: false,
                properties: {
                  version: { type: ['integer', 'null'], minimum: 1, maximum: 2147483647 },
                  option_id: { type: 'string', minLength: 1, maxLength: 100 },
                  currency: { type: 'string', minLength: 3, maxLength: 3 },
                  amount_minor: { type: 'integer', minimum: 0, maximum: COST_AMOUNT_MAX },
                },
              },
            },
          },
        },
        response: { 200: setSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        // permission (403) first, then the body (400), then the field (404)
        await p.access.require(WRITE);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const month = parseMonth('month', b.month);
        const seen = new Set<string>();
        b.rows.forEach((row, i) => {
          if (!isCurrencyCode(row.currency)) bad(`rows[${i}].currency`, 'invalid');
          const key = `${row.option_id}\u0000${row.currency}`;
          if (seen.has(key)) bad(`rows[${i}]`, 'duplicate');
          seen.add(key);
        });
        const field = await costFieldOf(p.tx, b.field_id);
        // a field the report no longer offers keeps its amounts, but takes no new one
        if (!field?.offered) throw new ProblemError('not_found');
        try {
          const rows = await setCampaignCosts(
            ctxOf(req, p),
            field,
            month,
            b.rows.map((x) => ({
              optionId: x.option_id,
              currency: x.currency,
              amountMinor: x.amount_minor,
              version: x.version ?? null,
            })),
          );
          return { status: 200, body: { data: rows.map(view) } };
        } catch (e) {
          if (e instanceof CostOptionUnknown) throw new ProblemError('not_found');
          throw e;
        }
      });
      return send(reply, r);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/:id`,
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(WRITE);
        const expectedVersion = ifMatch(req);
        if (!(await removeCampaignCost(ctxOf(req, p), req.params.id, expectedVersion)))
          throw new ProblemError('not_found');
        return { status: 204, body: null };
      });
      return send(reply, r);
    },
  );
}
