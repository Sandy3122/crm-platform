// The operator console's business state and the decision-due list (M17-09, PADR-031, PADR-098), contract
// api/ops-openapi.yaml (tag State). Every route goes through router.route.
//  * Business -> State (owner): suspend, reactivate, extend, start and end maintenance call the functions of
//    tools/ops/tenant-lifecycle.ts (src/platform/tenancy/lifecycle.ts) with the same inputs: the allowed-transition matrix,
//    the clinic phone a suspension needs, the move and opening checks, the impact preview (counts only), one audit row in the
//    business and the administrators' notice through the API's registry. A refusal answers the command's own code (409) and
//    the ids it names. A person decides: nothing here runs by itself, and nothing changes on the decision day (PADR-098).
//  * The clinic phone (owner, the same action): setClinicPhone, the command's clinic-phone; the number is never logged.
//  * Home -> Needs a decision (every role): listDecisionDue, the function of tools/ops/decision-due.ts, with each business's
//    name from the console's business read (platform data). Reads write no activity-log row.
import { listDecisionDue } from '../../billing/index.ts';
import { isUuid } from '../../ids.ts';
import type { OpsActionPorts } from '../../ops/action-ports.ts';
import { businessFacts } from '../../ops/businesses.ts';
import { recordOpsPreview, runBusinessSteps } from '../../ops/index.ts';
import {
  checkTransition,
  endMaintenance,
  extendSuspension,
  type LifecycleCommand,
  type LifecycleInput,
  MAX_EXTENSION_DAYS,
  previewImpact,
  reactivate,
  setClinicPhone,
  startMaintenance,
  suspend,
  TransitionRefused,
} from '../../tenancy/lifecycle.ts';
import { requireBusiness } from './plan-routes.ts';
import { businessIdOf, OpsRefused } from './refusal.ts';
import { OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

export const STATE_COMMANDS = [
  'suspend',
  'reactivate',
  'extend',
  'start_maintenance',
  'end_maintenance',
] as const satisfies readonly LifecycleCommand[];

const params = {
  type: 'object',
  required: ['businessId', 'command'],
  properties: {
    businessId: { type: 'string', maxLength: 64 },
    command: { type: 'string', enum: [...STATE_COMMANDS] },
  },
} as const;
const ids = { type: 'array', maxItems: 100, items: { type: 'string', format: 'uuid' } } as const;
const extra = {
  days: { type: 'integer', minimum: 1, maximum: MAX_EXTENSION_DAYS },
  acceptLeftBehind: ids,
  acceptNotOnUnite: ids,
  acceptEntriesLeft: { type: 'boolean' },
} as const;

interface StateBody {
  days?: number;
  acceptLeftBehind?: string[];
  acceptNotOnUnite?: string[];
  acceptEntriesLeft?: boolean;
  reason?: string;
  ticket?: string;
}

const unavailable = (): never => {
  throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
};

/**
 * The lifecycle refusal as the ops answer: 409 with the command's code and the ids it names (connections, visits,
 * Locations). `erasures_not_copied` names erased records, which point at people: only their count is sent.
 */
function transitionAnswer(e: unknown): never {
  if (e instanceof TransitionRefused && e.code === 'erasures_not_copied')
    throw new OpsRefused(e.code, { count: e.ids.length });
  if (e instanceof TransitionRefused) throw new OpsRefused(e.code, { ids: e.ids });
  throw e;
}

export function opsStateRoutes(ports: OpsActionPorts | undefined): OpsRoutes {
  return (router: OpsRouter) => {
    const { db, clock } = router.deps;

    router.route<never>('GET', '/decision-due', 'decision_due.read', {}, async (_req, reply) => {
      const due = await listDecisionDue(db, clock);
      const items = [];
      for (const d of due) {
        const facts = await businessFacts(db, d.tenantId, clock.now());
        items.push({
          businessId: d.tenantId,
          name: facts?.name ?? null,
          state: facts?.state ?? null,
          bundleId: d.bundleId,
          bundleEndedOn: d.endedOn,
          decisionDueOn: d.decisionDueOn,
        });
      }
      return reply.send({ items });
    });

    router.route<StateBody>(
      'POST',
      '/businesses/:businessId/state/:command/preview',
      'owner.preview',
      {
        schema: {
          params,
          body: { type: 'object', additionalProperties: false, properties: extra },
        },
      },
      async (req, reply, ctx) => {
        if (!ports) return unavailable();
        const businessId = businessIdOf(req.params, isUuid);
        const command = (req.params as { command: LifecycleCommand }).command;
        await requireBusiness(db, businessId);
        const meta = { action: `business.state_change.${command}`, businessId };
        try {
          const { from, to } = await checkTransition(
            db,
            command,
            businessId,
            req.body?.acceptLeftBehind ?? [],
            {
              acceptNotOnUnite: req.body?.acceptNotOnUnite,
              now: clock.now(),
            },
          );
          const impact = await previewImpact(db, businessId, clock, ports.impact);
          await recordOpsPreview(db, clock, ctx.actor, meta);
          return reply.send({ command, from, to, impact });
        } catch (e) {
          if (e instanceof TransitionRefused) await recordOpsPreview(db, clock, ctx.actor, meta, e.code);
          return transitionAnswer(e);
        }
      },
    );

    router.route<StateBody>(
      'POST',
      '/businesses/:businessId/state/:command',
      'business.state_change',
      {
        schema: {
          params,
          body: {
            type: 'object',
            required: ['reason', 'ticket'],
            additionalProperties: false,
            properties: {
              ...extra,
              reason: { type: 'string', maxLength: 64 },
              ticket: { type: 'string', maxLength: 21 },
            },
          },
        },
      },
      async (req, reply, ctx) => {
        if (!ports) return unavailable();
        const businessId = businessIdOf(req.params, isUuid);
        const command = (req.params as { command: LifecycleCommand }).command;
        if (command === 'extend' && req.body.days === undefined)
          throw new OpsProblem('validation_failed', { errors: [{ field: 'days', code: 'required' }] });
        await requireBusiness(db, businessId);
        const input: LifecycleInput = {
          tenantId: businessId,
          reason: ctx.reason ?? '',
          operator: ctx.principal.operatorId,
          ticket: ctx.ticket ?? '',
          clock,
          registry: ports.registry,
          acceptLeftBehind: req.body.acceptLeftBehind ?? [],
          acceptNotOnUnite: req.body.acceptNotOnUnite ?? [],
          acceptEntriesLeft: req.body.acceptEntriesLeft === true,
          ...(ports.leadFates ? { leadFates: ports.leadFates } : {}),
          ...(ports.handOn ? { handOn: ports.handOn } : {}),
        };
        const r = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          {
            action: `business.state_change.${command}`,
            businessId,
            reasonCode: ctx.reason,
            ticket: ctx.ticket,
          },
          () =>
            (command === 'suspend'
              ? suspend(db, input)
              : command === 'reactivate'
                ? reactivate(db, input)
                : command === 'extend'
                  ? extendSuspension(db, { ...input, days: req.body.days as number })
                  : command === 'start_maintenance'
                    ? startMaintenance(db, input)
                    : endMaintenance(db, input)
            ).catch(transitionAnswer),
        );
        return reply.send({
          command,
          from: r.from,
          to: r.to,
          decisionDueOn: r.decisionDueOn,
          notified: r.notified,
          // booking ids, visit times and reminder ids only: whom to call now (the command prints the same)
          remindersPassed: (r.remindersPassed ?? []).map((p) => ({
            bookingId: p.bookingId,
            startsAt: p.startsAt.toISOString(),
            laterSetup: p.laterSetup === true,
          })),
          messagesUnread: r.messagesUnread ?? [],
        });
      },
    );

    router.route<{ phone: string | null; reason: string; ticket: string }>(
      'POST',
      '/businesses/:businessId/clinic-phone',
      'business.state_change',
      {
        schema: {
          params: {
            type: 'object',
            required: ['businessId'],
            properties: { businessId: { type: 'string', maxLength: 64 } },
          },
          body: {
            type: 'object',
            required: ['phone', 'reason', 'ticket'],
            additionalProperties: false,
            properties: {
              phone: { type: ['string', 'null'], pattern: '^\\+[1-9][0-9]{6,14}$' },
              reason: { type: 'string', maxLength: 64 },
              ticket: { type: 'string', maxLength: 21 },
            },
          },
        },
      },
      async (req, reply, ctx) => {
        const businessId = businessIdOf(req.params, isUuid);
        await requireBusiness(db, businessId);
        await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          { action: 'business.clinic_phone', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
          () =>
            setClinicPhone(db, {
              tenantId: businessId,
              phone: req.body.phone,
              operator: ctx.principal.operatorId,
              ticket: ctx.ticket ?? '',
              confirm: true,
              clock,
            }).catch(transitionAnswer),
        );
        return reply.send({ set: req.body.phone !== null });
      },
    );
  };
}
