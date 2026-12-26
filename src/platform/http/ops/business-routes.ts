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
import { decideOps, recordOpsRefusal, runBusinessSteps } from '../../ops/index.ts';
import { TENANT_ADMIN_ROLE } from '../../policy/index.ts';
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
  q?: string;
  page?: number;
  pageSize?: number;
}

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

    router.route<never>(
      'GET',
      '/businesses',
      'business.read',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              state: { type: 'string', enum: [...BUSINESS_STATES] },
              plan: { type: 'string', pattern: '^[a-z0-9_]{1,32}$' },
              country: { type: 'string', pattern: '^[A-Z]{2}$' },
              decisionDue: { type: 'string', enum: ['true', 'false'] },
              q: { type: 'string', maxLength: 200 },
              page: { type: 'integer', minimum: 1, maximum: 10000 },
              pageSize: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE },
            },
          },
        },
      },
      async (req, reply) => {
        const q = req.query as ListQuery;
        const filter: BusinessFilter = {
          state: q.state as BusinessFilter['state'],
          plan: q.plan,
          country: q.country,
          decisionDue: q.decisionDue === undefined ? undefined : q.decisionDue === 'true',
          q: q.q,
          page: q.page,
          pageSize: q.pageSize,
        };
        return reply.send(await listBusinesses(db, clock.now(), filter));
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
        try {
          await runBusinessSteps(
            db,
            clock,
            ctx.actor,
            { action: 'business.create', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
            async () => {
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
              await ports.invites.invite({
                tenantId: businessId,
                email: adminEmail,
                invitedBy: null,
                operator: { operator: by.operator, ticket: by.ticket },
                correlationId: by.correlationId,
              });
            },
          );
        } catch (e) {
          if (e instanceof BusinessIncomplete || !(e instanceof OpsProblem)) {
            log.error('ops.business_create_failed', { error_code: 'business_incomplete' });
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
        try {
          await runBusinessSteps(
            db,
            clock,
            ctx.actor,
            { action: 'business.create_sandbox', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
            async () => {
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
              if (made)
                await ports.invites.invite({
                  tenantId: businessId,
                  email: adminEmail,
                  invitedBy: null,
                  operator: { operator: by.operator, ticket: by.ticket },
                  correlationId: by.correlationId,
                });
            },
          );
        } catch (e) {
          if (e instanceof BusinessIncomplete || !(e instanceof OpsProblem)) {
            log.error('ops.business_create_failed', { error_code: 'business_incomplete' });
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
      'business.create',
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
        if (!isUuid(businessId) || !(await businessFacts(db, businessId, clock.now())))
          throw new OpsProblem('not_found');
        const by = byOf(ctx);
        await runBusinessSteps(
          db,
          clock,
          ctx.actor,
          { action: 'business.create', businessId, reasonCode: ctx.reason, ticket: ctx.ticket },
          async () => {
            // the first admin: the oldest active staff Membership holding the system "Tenant admin" role
            const admin = await db.withTenant(businessId, async (tx) => {
              const row = await tx.db
                .selectFrom('iam.role_assignment as a')
                .innerJoin('iam.role as r', 'r.id', 'a.role_id')
                .innerJoin('iam.membership as m', 'm.id', 'a.membership_id')
                .select(['m.id', 'm.created_at'])
                .where('r.name', '=', TENANT_ADMIN_ROLE)
                .where('r.is_system', '=', true)
                .where('m.status', '=', 'active')
                .where('m.kind', '=', 'staff')
                .orderBy('m.created_at')
                .orderBy('m.id')
                .limit(1)
                .executeTakeFirst();
              if (!row) return null;
              const used = await tx.db
                .selectFrom('iam.membership_invite')
                .select('id')
                .where('membership_id', '=', row.id)
                .where('used_at', 'is not', null)
                .executeTakeFirst();
              return { membershipId: row.id, accepted: used !== undefined };
            });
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
