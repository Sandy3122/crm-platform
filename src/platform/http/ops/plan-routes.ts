// The operator console's plans and limits (M17-08), contract api/ops-openapi.yaml (tag Plans). Every route goes through
// router.route: session, CSRF on writes and the one permission point first.
//  * Business -> Plan and limits (owner): the dry run and the change call setTenantPlan (src/platform/limits/admin.ts), the
//    function of tools/ops/set-plan.ts, with the same checks and refusals; the database trigger refuses an out-of-bounds
//    override again. The change writes the business's audit row (the operator's id and the ticket), and the activity log
//    gets 'attempted' then the result; a dry run gets a 'preview' row.
//  * Platform -> Plans (owner): the plan editor (src/platform/limits/plan-editor.ts). It writes as the provisioning role
//    (the application role only reads the catalogue), logged 'attempted' then the result (runPlatformSteps).
//  * Reads (plan.read, every role): platform data only. Reads write no activity-log row.
import type { Database } from '../../db/index.ts';
import { isUuid } from '../../ids.ts';
import { SetPlanRefused, setTenantPlan } from '../../limits/admin.ts';
import {
  LIMIT_INFO,
  listPlans,
  PlanEditRefused,
  planOfBusiness,
  previewPlanEdit,
  savePlan,
} from '../../limits/plan-editor.ts';
import { recordOpsPreview, runBusinessSteps, runPlatformAction, runPlatformSteps } from '../../ops/index.ts';
import { businessIdOf, OpsRefused } from './refusal.ts';
import { OpsProblem, type OpsRouter } from './router.ts';

const PLAN_CODE = '^[a-z0-9_]{1,32}$';
const reasonTicket = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 21 },
} as const;
const idParams = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: { type: 'string', maxLength: 64 } },
} as const;
const codeParams = {
  type: 'object',
  required: ['code'],
  properties: { code: { type: 'string', pattern: PLAN_CODE } },
} as const;
const counts = {
  type: 'object',
  maxProperties: 64,
  additionalProperties: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
} as const;
const boundsSchema = {
  type: 'object',
  maxProperties: 64,
  additionalProperties: {
    type: 'object',
    required: ['min', 'max'],
    additionalProperties: false,
    properties: {
      min: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
      max: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
    },
  },
} as const;

interface PlanBody {
  planCode: string;
  overrides?: Record<string, number>;
  reason?: string;
  ticket?: string;
}
interface PlanEditBody {
  limits: Record<string, number>;
  bounds: Record<string, { min: number; max: number }>;
  reason?: string;
}

/** The business exists (any state but deleted); else the same 404 as an unknown id. Ids only, as the dispatcher. */
export async function requireBusiness(db: Database, businessId: string): Promise<void> {
  const row = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('state').where('id', '=', businessId).executeTakeFirst(),
  );
  if (!row || row.state === 'deleted') throw new OpsProblem('not_found');
}

/** set-plan's refusals: a value of the request (422, naming the field) */
function setPlanAnswer(e: unknown): never {
  if (e instanceof SetPlanRefused)
    throw new OpsRefused(e.code, {
      field: e.code === 'unknown_plan' ? 'planCode' : 'overrides',
      status: 'validation_failed',
    });
  throw e;
}

function planEditAnswer(e: unknown): never {
  if (e instanceof PlanEditRefused) {
    if (e.code === 'overrides_outside_bounds') throw new OpsRefused(e.code);
    throw new OpsRefused(e.code, { field: e.limit ?? 'limits', status: 'validation_failed' });
  }
  throw e;
}

export function opsPlanRoutes(router: OpsRouter): void {
  const { db, clock } = router.deps;

  router.route<never>('GET', '/plans', 'plan.read', {}, async (_req, reply) =>
    reply.send({ limits: LIMIT_INFO, plans: await listPlans(db) }),
  );

  router.route<never>(
    'GET',
    '/businesses/:businessId/plan',
    'plan.read',
    { schema: { params: idParams } },
    async (req, reply) => {
      const businessId = businessIdOf(req.params, isUuid);
      await requireBusiness(db, businessId);
      return reply.send(await planOfBusiness(db, businessId));
    },
  );

  const planBody = (withReason: boolean) => ({
    type: 'object',
    required: withReason ? ['planCode', 'reason', 'ticket'] : ['planCode'],
    additionalProperties: false,
    properties: {
      planCode: { type: 'string', pattern: PLAN_CODE },
      overrides: counts,
      ...(withReason ? reasonTicket : {}),
    },
  });

  router.route<PlanBody>(
    'POST',
    '/businesses/:businessId/plan/preview',
    'owner.preview',
    { schema: { params: idParams, body: planBody(false) } },
    async (req, reply, ctx) => {
      const businessId = businessIdOf(req.params, isUuid);
      await requireBusiness(db, businessId);
      const meta = { action: 'plan.set', businessId };
      try {
        const r = await setTenantPlan(db, {
          tenantId: businessId,
          plan: req.body.planCode,
          overrides: req.body.overrides ?? {},
          actor: { operator: ctx.principal.operatorId, ticket: 'OPS-0' },
          confirm: false,
          clock,
        });
        await recordOpsPreview(db, clock, ctx.actor, meta);
        return reply.send({ planCode: r.plan, overrides: r.overrides, limits: r.limits });
      } catch (e) {
        if (e instanceof SetPlanRefused) await recordOpsPreview(db, clock, ctx.actor, meta, e.code);
        return setPlanAnswer(e);
      }
    },
  );

  router.route<PlanBody>(
    'POST',
    '/businesses/:businessId/plan',
    'plan.set',
    { schema: { params: idParams, body: planBody(true) } },
    async (req, reply, ctx) => {
      const businessId = businessIdOf(req.params, isUuid);
      await requireBusiness(db, businessId);
      const r = await runBusinessSteps(
        db,
        clock,
        ctx.actor,
        { action: 'plan.set', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
        () =>
          setTenantPlan(db, {
            tenantId: businessId,
            plan: req.body.planCode,
            overrides: req.body.overrides ?? {},
            // the business's audit row: the operator's id and the ticket, as the command writes its handle and ticket
            actor: { operator: ctx.principal.operatorId, ticket: ctx.ticket ?? '' },
            confirm: true,
            clock,
          }).catch(setPlanAnswer),
      );
      return reply.send({ planCode: r.plan, overrides: r.overrides, limits: r.limits });
    },
  );

  const editBody = (withReason: boolean) => ({
    type: 'object',
    required: withReason ? ['limits', 'bounds', 'reason'] : ['limits', 'bounds'],
    additionalProperties: false,
    properties: {
      limits: counts,
      bounds: boundsSchema,
      ...(withReason ? { reason: reasonTicket.reason, ticket: reasonTicket.ticket } : {}),
    },
  });

  router.route<PlanEditBody>(
    'POST',
    '/plans/:code/preview',
    'owner.preview',
    { schema: { params: codeParams, body: editBody(false) } },
    async (req, reply, ctx) => {
      const { code } = req.params as { code: string };
      try {
        const p = await previewPlanEdit(db, code, req.body.limits, req.body.bounds);
        await recordOpsPreview(db, clock, ctx.actor, { action: 'plan.edit' });
        return reply.send(p);
      } catch (e) {
        if (e instanceof PlanEditRefused)
          await recordOpsPreview(db, clock, ctx.actor, { action: 'plan.edit' }, e.code);
        return planEditAnswer(e);
      }
    },
  );

  router.route<PlanEditBody>(
    'PUT',
    '/plans/:code',
    'plan.edit',
    { schema: { params: codeParams, body: editBody(true) } },
    async (req, reply, ctx) => {
      const { code } = req.params as { code: string };
      const meta = { action: 'plan.edit', reasonCode: ctx.reason, ticket: ctx.ticket };
      // the checks and the per-business reads first (they cannot share the write's transaction); a refusal is logged
      const preview = await previewPlanEdit(db, code, req.body.limits, req.body.bounds).catch(
        async (e: unknown) => runPlatformAction(db, clock, ctx.actor, meta, async () => planEditAnswer(e)),
      );
      const { created } = await runPlatformSteps(db, clock, ctx.actor, meta, () =>
        savePlan(db, preview).catch(planEditAnswer),
      );
      return reply.code(created ? 201 : 200).send({ code, created });
    },
  );
}
