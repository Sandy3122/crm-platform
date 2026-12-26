// The operator console's routes for looking into a business (M17-16 support access, M17-17 founder look), contract
// api/ops-openapi.yaml. Every route goes through router.route: the session, CSRF on writes and the one permission point run
// before the handler (support access: owner and support; the founder look: owner only, and its start needs the
// authenticator code at that moment, checked by the router).
//  * Support access: the request is the command's own function (requestOperatorAccess); the business approves it in the
//    CRM. "Open" works only for an approved, live grant the operator asked for.
//  * Founder look: start (1 to 8 hours, 2 by default), list, open, end. Nothing of it reaches the business.
//  * "Open" answers the CRM address with a one-time code in its FRAGMENT (`<crm>/handoff#<code>`): the browser never sends a
//    fragment to a server, the CRM page clears it at once and posts the code to /v1/auth/handoff. 60 seconds, single use.
// Each action writes its rows in our activity log (runBusinessSteps: 'attempted' first, then the result); reads write none.
import type { FastifyReply } from 'fastify';
import {
  OPERATOR_ACCESS_DEFAULT_MINUTES,
  OPERATOR_ACCESS_MAX_MINUTES,
  OperatorAccessInputError,
  requestOperatorAccess,
} from '../../identity/index.ts';
import { isUuid } from '../../ids.ts';
import {
  endLook,
  LOOK_DEFAULT_MINUTES,
  LOOK_MAX_MINUTES,
  LOOK_MIN_MINUTES,
  LookRefused,
  listLooks,
  listSupportAccess,
  openLook,
  openSupportAccess,
  recordOpsRefusal,
  runBusinessSteps,
  SupportOpenRefused,
  startLook,
} from '../../ops/index.ts';
import { tenantStateOf } from '../../tenancy/index.ts';
import { type OpsContext, OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

const id = { type: 'string', maxLength: 64 } as const;
const businessParams = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: id },
} as const;
const grantParams = {
  type: 'object',
  required: ['businessId', 'grantId'],
  properties: { businessId: id, grantId: id },
} as const;
const lookParams = {
  type: 'object',
  required: ['businessId', 'lookId'],
  properties: { businessId: id, lookId: id },
} as const;
const reasonTicket = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 21 },
} as const;
const location = { type: 'string', maxLength: 64 } as const;

interface SupportRequestBody {
  minutes?: number;
  reason: string;
  ticket: string;
  location?: string;
}
interface LookStartBody {
  minutes?: number;
  reason: string;
  ticket: string;
  code: string;
  location?: string;
}

/** The business id of the address, or 404 (an unknown business answers like any unknown id). */
async function businessOf(router: OpsRouter, params: unknown): Promise<string> {
  const businessId = String((params as { businessId?: unknown }).businessId ?? '').toLowerCase();
  if (!isUuid(businessId)) throw new OpsProblem('not_found');
  if ((await tenantStateOf(router.deps.db, businessId)) === null) throw new OpsProblem('not_found');
  return businessId;
}

const lowerId = (params: unknown, name: 'grantId' | 'lookId'): string => {
  const v = String((params as Record<string, unknown>)[name] ?? '').toLowerCase();
  if (!isUuid(v)) throw new OpsProblem('not_found');
  return v;
};

/** A refusal of the look functions as the ops answer: 404 for an unknown look, else 409 with its code. */
function lookAnswer(e: unknown): never {
  if (e instanceof LookRefused) {
    if (e.code === 'not_found') throw new OpsProblem('not_found');
    throw new OpsProblem('conflict', { errors: [{ field: 'request', code: e.code }] });
  }
  if (e instanceof SupportOpenRefused) {
    if (e.code === 'not_found') throw new OpsProblem('not_found');
    throw new OpsProblem('conflict', { errors: [{ field: 'request', code: e.code }] });
  }
  throw e;
}

export function opsAccessRoutes(): OpsRoutes {
  return (router: OpsRouter) => {
    const { db, clock } = router.deps;
    const keys = router.deps.keys.identity;
    const handoffUrl = (code: string) => `${router.deps.crmOrigin ?? ''}/handoff#${code}`;
    const meta = (ctx: OpsContext, action: string, businessId: string) => ({
      action,
      businessId,
      reasonCode: ctx.reason,
      ticket: ctx.ticket,
    });

    // ---- support access (M17-16) ----
    router.route<never>(
      'GET',
      '/businesses/:businessId/support-access',
      'support_access.read',
      { schema: { params: businessParams } },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const data = await listSupportAccess(db, {
          businessId,
          identityId: ctx.principal.identityId,
          now: clock.now(),
        });
        return reply.code(200).send({ data });
      },
    );

    router.route<SupportRequestBody>(
      'POST',
      '/businesses/:businessId/support-access',
      'support_access.request',
      {
        schema: {
          params: businessParams,
          body: {
            type: 'object',
            required: ['reason', 'ticket'],
            additionalProperties: false,
            properties: {
              minutes: { type: 'integer', minimum: 1, maximum: OPERATOR_ACCESS_MAX_MINUTES },
              ...reasonTicket,
              location,
            },
          },
        },
      },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const made = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          meta(ctx, 'support_access.request', businessId),
          async () => {
            try {
              // the SAME function as tools/ops/request-operator-access.ts: one pending request and one audit row there
              return await requestOperatorAccess(db, {
                tenantId: businessId,
                identityId: ctx.principal.identityId,
                reasonCode: ctx.reason ?? '',
                ticketCode: ctx.ticket ?? '',
                requestedMinutes: req.body.minutes ?? OPERATOR_ACCESS_DEFAULT_MINUTES,
                correlationId: ctx.actor.correlationId,
                ...(req.body.location !== undefined ? { requestedLocation: req.body.location } : {}),
              });
            } catch (e) {
              if (e instanceof OperatorAccessInputError) {
                const code = /location is not allowed/.test(e.message) ? 'location_not_allowed' : 'refused';
                throw new OpsProblem('conflict', { errors: [{ field: 'request', code }] });
              }
              throw e;
            }
          },
        );
        return reply.code(201).send({ id: made.id });
      },
    );

    router.route<never>(
      'POST',
      '/businesses/:businessId/support-access/:grantId/open',
      'support_access.open',
      { schema: { params: grantParams } },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const grantId = lowerId(req.params, 'grantId');
        const minted = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          meta(ctx, 'support_access.open', businessId),
          () =>
            openSupportAccess(db, keys, {
              businessId,
              grantId,
              operatorId: ctx.principal.operatorId,
              identityId: ctx.principal.identityId,
              now: clock.now(),
            }),
        ).catch(lookAnswer);
        return reply
          .code(200)
          .send({ url: handoffUrl(minted.code), expiresAt: minted.expiresAt.toISOString() });
      },
    );

    // ---- the founder look (M17-17) ----
    router.route<never>(
      'GET',
      '/businesses/:businessId/looks',
      'founder_look.read',
      { schema: { params: businessParams } },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const data = await listLooks(db, clock, { businessId, operatorId: ctx.principal.operatorId });
        return reply.code(200).send({ data });
      },
    );

    router.route<LookStartBody>(
      'POST',
      '/businesses/:businessId/looks',
      'founder_look.start',
      {
        schema: {
          params: businessParams,
          body: {
            type: 'object',
            required: ['reason', 'ticket', 'code'],
            additionalProperties: false,
            properties: {
              minutes: { type: 'integer', minimum: LOOK_MIN_MINUTES, maximum: LOOK_MAX_MINUTES },
              ...reasonTicket,
              code: { type: 'string', pattern: '^[0-9]{6}$' },
              location,
            },
          },
        },
      },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const minutes = req.body.minutes ?? LOOK_DEFAULT_MINUTES;
        const look = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          { ...meta(ctx, 'founder_look.start', businessId), durationMinutes: minutes },
          () =>
            startLook(db, clock, {
              businessId,
              operatorId: ctx.principal.operatorId,
              identityId: ctx.principal.identityId,
              minutes,
              reasonCode: ctx.reason ?? '',
              ticket: ctx.ticket ?? '',
              location: req.body.location,
            }),
        ).catch(lookAnswer);
        return reply.code(201).send({ id: look.id, expiresAt: look.expiresAt.toISOString() });
      },
    );

    router.route<never>(
      'POST',
      '/businesses/:businessId/looks/:lookId/open',
      'founder_look.open',
      { schema: { params: lookParams } },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const lookId = lowerId(req.params, 'lookId');
        const minted = await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          meta(ctx, 'founder_look.open', businessId),
          () => openLook(db, keys, clock, { businessId, lookId, operatorId: ctx.principal.operatorId }),
        ).catch(lookAnswer);
        return reply
          .code(200)
          .send({ url: handoffUrl(minted.code), expiresAt: minted.expiresAt.toISOString() });
      },
    );

    router.route<never>(
      'POST',
      '/businesses/:businessId/looks/:lookId/end',
      'founder_look.end',
      { schema: { params: lookParams } },
      async (req, reply: FastifyReply, ctx) => {
        const businessId = await businessOf(router, req.params);
        const lookId = lowerId(req.params, 'lookId');
        try {
          // the end row is written with the end itself, in one platform transaction (founder-look.ts)
          await endLook(db, clock, {
            businessId,
            lookId,
            operatorId: ctx.principal.operatorId,
            role: ctx.principal.role,
            ...(ctx.actor.correlationId ? { correlationId: ctx.actor.correlationId } : {}),
          });
        } catch (e) {
          if (e instanceof LookRefused)
            await recordOpsRefusal(db, clock, ctx.actor, meta(ctx, 'founder_look.end', businessId), e.code);
          lookAnswer(e);
        }
        return reply.code(204).send();
      },
    );
  };
}
