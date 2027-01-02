// The operator console's business routes (M17-06 list and page, M17-07 create), contract api/ops-openapi.yaml. Every route
// goes through router.route: the session, CSRF on writes and the one permission point run before the handler.
//  * Reads (business.read, all three roles): platform data and counts only (src/platform/ops/businesses.ts). Business ids
//    in the address, never names. Reads are not actions: they write no activity-log row.
//  * "New business" and "New test business" call the SAME functions as tools/ops/create-tenant.ts and create-sandbox.ts
//    (handed in as OpsBusinessPorts), then send the first admin's invite. The address is used for that and nothing else:
//    never in an answer, the address bar, a log line or the activity log. The activity log gets an 'attempted' row under
//    the business id chosen first, then the result row (runBusinessSteps).
import type { FastifyReply } from 'fastify';
import { InvalidEmail, normalizeEmail } from '../../identity/index.ts';
import { firstTenantAdmin } from '../../identity/invite.ts';
import { isUuid, uuidv7 } from '../../ids.ts';
import { findPack, isCurrencyCode, isTimeZone } from '../../locale/index.ts';
import { BusinessIncomplete, BusinessRefused, type OpsBusinessPorts } from '../../ops/business-ports.ts';
import {
  BUSINESS_STATES,
  type BusinessFilter,
  businessFacts,
  businessOptions,
  listBusinesses,
  MAX_PAGE_SIZE,
  recentBusinessActions,
} from '../../ops/businesses.ts';
import { causeCodeOf, decideOps, recordOpsRefusal, runBusinessSteps } from '../../ops/index.ts';
import { tenantStateOf } from '../../tenancy/index.ts';
import { isPartnerCode, sandboxTenantId } from '../../tenancy/sandbox-id.ts';
import { type OpsContext, OpsProblem, type OpsRouter, type OpsRoutes } from './router.ts';

const STARTING_PLAN = 'plan1';
const reasonTicket = {
  reason: { type: 'string', maxLength: 64 },
  ticket: { type: 'string', maxLength: 21 },
} as const;
const email = { type: 'string', minLength: 3, maxLength: 254 } as const;
const idParams = {
  type: 'object',
  required: ['businessId'],
  properties: { businessId: { type: 'string', maxLength: 64 } },
} as const;

interface ListQuery {
  state?: string;
  plan?: string;
  country?: string;
  decisionDue?: 'true' | 'false';
  page?: number;
  pageSize?: number;
}

interface SearchBody {
  q: string;
  state?: string;
  plan?: string;
  country?: string;
  decisionDue?: boolean;
  page?: number;
  pageSize?: number;
}

const filterProps = {
  state: { type: 'string', enum: [...BUSINESS_STATES] },
  plan: { type: 'string', pattern: '^[a-z0-9_]{1,32}$' },
  country: { type: 'string', pattern: '^[A-Z]{2}$' },
  page: { type: 'integer', minimum: 1, maximum: 10000 },
  pageSize: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE },
} as const;

/** The businesses a resend may reach: one being set up or running (never suspended, closing or closed). */
const INVITE_STATES = new Set(['provisioning', 'active']);

interface NewBusinessBody {
  name: string;
  countryCode: string;
  timeZone: string;
  currency: string;
  planCode?: string;
  locationName?: string;
  adminEmail: string;
  reason: string;
  ticket: string;
}

interface NewTestBusinessBody {
  partner: string;
  number?: number;
  countryCode: 'AE' | 'IN';
  adminEmail: string;
  reason: string;
  ticket: string;
}

/** The address as one plain e-mail address, or 422 naming only the field (never the value). */
function addressOf(raw: string): string {
  try {
    return normalizeEmail(raw);
  } catch (e) {
    if (e instanceof InvalidEmail)
      throw new OpsProblem('validation_failed', { errors: [{ field: 'adminEmail', code: 'format' }] });
    throw e;
  }
}

/** A refusal of the shared function as the ops answer: 409 conflict with its code, or 422 for an unknown plan. */
function refusalAnswer(e: unknown): never {
  if (e instanceof BusinessRefused) {
    if (e.code === 'unknown_plan')
      throw new OpsProblem('validation_failed', { errors: [{ field: 'planCode', code: 'unknown' }] });
    throw new OpsProblem('conflict', { errors: [{ field: 'request', code: e.code }] });
  }
  throw e;
}

/**
 * M15-S4 (review L3): which step of making a business failed, the activity-log writes around the work included. runBusinessSteps
 * writes an 'attempted' row before the work and a result row after it; when one of those writes fails, the step is
 * `activity_log`, not the work step that ran last.
 */
function stepTracker() {
  let step = 'activity_log'; // the 'attempted' row is written first
  let workFailed = false;
  let workError: unknown;
  return {
    set(s: string) {
      step = s;
    },
    async run(work: () => Promise<void>): Promise<void> {
      try {
        await work();
      } catch (e) {
        workFailed = true;
        workError = e;
        throw e;
      }
      step = 'activity_log'; // the 'done' row comes next
    },
    /** the error that reached the route is not the work's own: the result row could not be written */
    failedAt: (e: unknown): string => (workFailed && e !== workError ? 'activity_log' : step),
  };
}

const unavailable = (): never => {
  throw new OpsProblem('unavailable', { retryAfterSeconds: 60 });
};

/** The by-codes the shared functions store in the business's own audit log: the operator's id and the ticket. */
const byOf = (ctx: OpsContext) => ({
  operator: ctx.principal.operatorId,
  ticket: ctx.ticket ?? '',
  correlationId: ctx.actor.correlationId ?? uuidv7(),
});

export function opsBusinessRoutes(ports: OpsBusinessPorts | undefined): OpsRoutes {
  return (router: OpsRouter) => {
    const { db, clock, log } = router.deps;

    /**
     * M15-S4: a business that could not be made, logged with the step that failed (the route's own step, or the
     * provisioning step inside it) and a safe cause code (causeCodeOf: an SQLSTATE, a class name or a refusal code).
     */
    const createFailed = (e: unknown, step: string) =>
      log.error('ops.business_create_failed', {
        error_code: 'business_incomplete',
        step: e instanceof BusinessIncomplete ? `${step}.${e.step}` : step,
        cause_code: causeCodeOf(e),
      });

    /** The list answer, with each business that could not be read logged by id and error code (never failing the list). */
    const listAnswer = async (filter: BusinessFilter) => {
      const { unreadable, ...page } = await listBusinesses(db, clock.now(), filter);
      for (const u of unreadable) log.warn('ops.business_unreadable', { ref_id: u.id, error_code: u.code });
      return page;
    };

    // the list without search text: codes only, so they may sit in the address
    router.route<never>(
      'GET',
      '/businesses',
      'business.read',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: { ...filterProps, decisionDue: { type: 'string', enum: ['true', 'false'] } },
          },
        },
      },
      async (req, reply) => {
        const q = req.query as ListQuery;
        return reply.send(
          await listAnswer({
            state: q.state as BusinessFilter['state'],
            plan: q.plan,
            country: q.country,
            decisionDue: q.decisionDue === undefined ? undefined : q.decisionDue === 'true',
            page: q.page,
            pageSize: q.pageSize,
          }),
        );
      },
    );

    // the same list with search text: a name part or an id goes in the body, never in a URL (PADR-102 point 8)
    router.route<SearchBody>(
      'POST',
      '/businesses/search',
      'business.read',
      {
        schema: {
          body: {
            type: 'object',
            required: ['q'],
            additionalProperties: false,
            properties: {
              ...filterProps,
              decisionDue: { type: 'boolean' },
              q: { type: 'string', minLength: 1, maxLength: 200 },
            },
          },
        },
      },
      async (req, reply) => {
        const b = req.body as SearchBody;
        return reply.send(
          await listAnswer({
            state: b.state as BusinessFilter['state'],
            plan: b.plan,
            country: b.country,
            decisionDue: b.decisionDue,
            q: b.q,
            page: b.page,
            pageSize: b.pageSize,
          }),
        );
      },
    );

    router.route<never>('GET', '/businesses/options', 'business.read', {}, async (_req, reply) =>
      reply.send(await businessOptions(db)),
    );

    router.route<never>(
      'GET',
      '/businesses/:businessId',
      'business.read',
      { schema: { params: idParams } },
      async (req, reply) => {
        const { businessId } = req.params as { businessId: string };
        const business = await businessFacts(db, businessId.toLowerCase(), clock.now());
        if (!business) throw new OpsProblem('not_found');
        return reply.send({ business, recentActions: await recentBusinessActions(db, business.id) });
      },
    );

    router.route<NewBusinessBody>(
      'POST',
      '/businesses',
      'business.create',
      {
        schema: {
          body: {
            type: 'object',
            required: ['name', 'countryCode', 'timeZone', 'currency', 'adminEmail', 'reason', 'ticket'],
            additionalProperties: false,
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 200 },
              countryCode: { type: 'string', pattern: '^[A-Z]{2}$' },
              timeZone: { type: 'string', minLength: 1, maxLength: 64 },
              currency: { type: 'string', pattern: '^[A-Z]{3}$' },
              planCode: { type: 'string', pattern: '^[a-z0-9_]{1,32}$' },
              locationName: { type: 'string', minLength: 1, maxLength: 200 },
              adminEmail: email,
              ...reasonTicket,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        if (!ports) return unavailable();
        const b = req.body;
        const name = b.name.trim();
        const locationName = (b.locationName ?? '').trim() || name;
        const errors: { field: string; code: string }[] = [];
        if (!name) errors.push({ field: 'name', code: 'required' });
        if (!findPack(b.countryCode)) errors.push({ field: 'countryCode', code: 'unsupported' });
        if (!isTimeZone(b.timeZone)) errors.push({ field: 'timeZone', code: 'invalid' });
        if (!isCurrencyCode(b.currency)) errors.push({ field: 'currency', code: 'invalid' });
        if (errors.length > 0) throw new OpsProblem('validation_failed', { errors });
        const adminEmail = addressOf(b.adminEmail);
        const planCode = b.planCode ?? STARTING_PLAN;
        // another plan than the starting one is a plan change too: the one permission point decides it (owner only)
        if (planCode !== STARTING_PLAN) {
          const plan = decideOps('plan.set', ctx.principal, { reason: ctx.reason }, clock.now());
          if (!plan.allowed) {
            await recordOpsRefusal(
              db,
              clock,
              ctx.actor,
              { action: 'plan.set', reasonCode: ctx.reason },
              plan.code,
            );
            throw new OpsProblem('role_forbidden');
          }
        }
        const businessId = uuidv7();
        const by = byOf(ctx);
        const steps = stepTracker();
        try {
          await runBusinessSteps(
            db,
            clock,
            ctx.actor,
            { action: 'business.create', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
            () =>
              steps.run(async () => {
                steps.set('provision');
                try {
                  await ports.create({
                    businessId,
                    name,
                    countryCode: b.countryCode,
                    locationName,
                    timeZone: b.timeZone,
                    currency: b.currency,
                    planCode,
                    adminEmail,
                    by,
                  });
                } catch (e) {
                  refusalAnswer(e);
                }
                steps.set('invite');
                await ports.invites.invite({
                  tenantId: businessId,
                  email: adminEmail,
                  invitedBy: null,
                  operator: { operator: by.operator, ticket: by.ticket },
                  correlationId: by.correlationId,
                });
              }),
          );
        } catch (e) {
          if (e instanceof BusinessIncomplete || !(e instanceof OpsProblem)) {
            createFailed(e, steps.failedAt(e));
            throw new OpsProblem('internal_error');
          }
          throw e;
        }
        return reply.code(201).send({ businessId });
      },
    );

    router.route<NewTestBusinessBody>(
      'POST',
      '/businesses/test',
      'business.create_sandbox',
      {
        schema: {
          body: {
            type: 'object',
            required: ['partner', 'countryCode', 'adminEmail', 'reason', 'ticket'],
            additionalProperties: false,
            properties: {
              partner: { type: 'string', minLength: 3, maxLength: 32 },
              number: { type: 'integer', minimum: 1, maximum: 999 },
              countryCode: { type: 'string', enum: ['AE', 'IN'] },
              adminEmail: email,
              ...reasonTicket,
            },
          },
        },
      },
      async (req, reply, ctx) => {
        if (!ports) return unavailable();
        const b = req.body;
        if (!isPartnerCode(b.partner))
          throw new OpsProblem('validation_failed', { errors: [{ field: 'partner', code: 'format' }] });
        const adminEmail = addressOf(b.adminEmail);
        const number = b.number ?? 1;
        const businessId = sandboxTenantId(b.partner, number);
        const by = byOf(ctx);
        let made = false;
        const steps = stepTracker();
        try {
          await runBusinessSteps(
            db,
            clock,
            ctx.actor,
            { action: 'business.create_sandbox', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
            () =>
              steps.run(async () => {
                steps.set('provision');
                try {
                  made = (
                    await ports.createTest({
                      partner: b.partner,
                      number,
                      countryCode: b.countryCode,
                      adminEmail,
                      by,
                    })
                  ).made;
                } catch (e) {
                  refusalAnswer(e);
                }
                steps.set('invite');
                if (made)
                  await ports.invites.invite({
                    tenantId: businessId,
                    email: adminEmail,
                    invitedBy: null,
                    operator: { operator: by.operator, ticket: by.ticket },
                    correlationId: by.correlationId,
                  });
              }),
          );
        } catch (e) {
          if (e instanceof BusinessIncomplete || !(e instanceof OpsProblem)) {
            createFailed(e, steps.failedAt(e));
            throw new OpsProblem('internal_error');
          }
          throw e;
        }
        return reply.code(made ? 201 : 200).send({ businessId, made });
      },
    );

    router.route<{ reason: string; ticket: string }>(
      'POST',
      '/businesses/:businessId/invite',
      'business.invite_resend',
      {
        schema: {
          params: idParams,
          body: {
            type: 'object',
            required: ['reason', 'ticket'],
            additionalProperties: false,
            properties: { ...reasonTicket },
          },
        },
      },
      async (req, reply: FastifyReply, ctx) => {
        if (!ports) return unavailable();
        const businessId = (req.params as { businessId: string }).businessId.toLowerCase();
        if (!isUuid(businessId)) throw new OpsProblem('not_found');
        const state = await tenantStateOf(db, businessId);
        if (state === null) throw new OpsProblem('not_found');
        // a suspended, closing or closed business gets no new sign-in link: refused, and the refusal is in our log
        if (!INVITE_STATES.has(state)) {
          await recordOpsRefusal(
            db,
            clock,
            ctx.actor,
            { action: 'business.invite_resend', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
            'business_state',
          );
          throw new OpsProblem('conflict', { errors: [{ field: 'request', code: 'business_state' }] });
        }
        const by = byOf(ctx);
        await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          { action: 'business.invite_resend', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
          async () => {
            const admin = await firstTenantAdmin(db, businessId);
            if (!admin)
              throw new OpsProblem('conflict', { errors: [{ field: 'request', code: 'no_admin' }] });
            // the admin already took over: their own team invites people from here on
            if (admin.accepted)
              throw new OpsProblem('conflict', { errors: [{ field: 'request', code: 'invite_accepted' }] });
            const address = (await ports.invites.signInEmails(businessId, [admin.membershipId])).get(
              admin.membershipId,
            );
            if (!address)
              throw new OpsProblem('conflict', { errors: [{ field: 'request', code: 'no_address' }] });
            await ports.invites.invite({
              tenantId: businessId,
              email: address,
              invitedBy: null,
              operator: { operator: by.operator, ticket: by.ticket },
              correlationId: by.correlationId,
            });
          },
        );
        return reply.code(202).send({});
      },
    );
  };
}
