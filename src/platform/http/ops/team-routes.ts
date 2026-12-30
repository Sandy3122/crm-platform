// M17-18 (PADR-102 points 3, 5, 6, 7): Our team and the activity log, owners only. Invite an operator (state invited, the
// address sealed, an invite e-mail), change a role, disable, reset their authenticator: each needs a reason and the
// authenticator code within 10 minutes (policy.ts), and each runs with its activity-log row in ONE platform transaction.
// The last active owner cannot be disabled or demoted (operators.ts, and a database trigger). The activity log is read
// here (filters, pages, a CSV download for owners); no route changes or removes an entry (GET only, no PUT, PATCH or
// DELETE on it, and the database refuses every role).
import type { FastifyReply } from 'fastify';
import type { PlatformTx } from '../../db/index.ts';
import { InvalidEmail, normalizeEmail } from '../../identity/index.ts';
import { mailErrorCode } from '../../mail/index.ts';
import {
  ActivityFilterError,
  type ActivityFilters,
  businessNames,
  changeOperatorRole,
  checkActivityFilters,
  disableOperator,
  inviteOperator,
  LastOwnerRefused,
  listOperatorActions,
  listOperators,
  OperatorInviteRefused,
  OperatorResetRefused,
  type OperatorRole,
  type OperatorView,
  operatorActionsCsv,
  resetOperatorSecondFactor,
  runPlatformAction,
} from '../../ops/index.ts';
import { refusal } from './people-routes.ts';
import { type OpsContext, OpsProblem, type OpsRouter } from './router.ts';

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const ROLE = { type: 'string', enum: ['owner', 'support', 'billing'] } as const;
const reason = { type: 'string', minLength: 1, maxLength: 64 } as const;
const ticket = { type: 'string', minLength: 1, maxLength: 21 } as const;
const idParams = {
  type: 'object',
  required: ['operatorId'],
  properties: { operatorId: { type: 'string', pattern: UUID } },
} as const;
const filterQuery = {
  type: 'object',
  additionalProperties: false,
  properties: {
    operatorId: { type: 'string', maxLength: 36 },
    action: { type: 'string', maxLength: 170 },
    businessId: { type: 'string', maxLength: 36 },
    from: { type: 'string', maxLength: 10 },
    to: { type: 'string', maxLength: 10 },
    cursor: { type: 'string', maxLength: 200 },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
  },
} as const;

type FilterQuery = ActivityFilters & { cursor?: string; limit?: number };

const json = (o: OperatorView) => ({
  operatorId: o.operatorId,
  email: o.email,
  role: o.role,
  state: o.state,
  createdAt: o.createdAt.toISOString(),
  disabledAt: o.disabledAt?.toISOString() ?? null,
  authenticatorSet: o.authenticatorSet,
  inviteExpiresAt: o.inviteExpiresAt?.toISOString() ?? null,
});

const filtersOf = (q: FilterQuery): ActivityFilters => {
  const f: ActivityFilters = {};
  if (q.operatorId) f.operatorId = q.operatorId;
  if (q.action) f.action = q.action;
  if (q.businessId) f.businessId = q.businessId;
  if (q.from) f.from = q.from;
  if (q.to) f.to = q.to;
  return f;
};

const badFilter = (e: unknown): unknown =>
  e instanceof ActivityFilterError
    ? new OpsProblem('validation_failed', { errors: [{ field: e.field, code: 'format' }] })
    : e;

export function opsTeamRoutes(router: OpsRouter): void {
  const { deps } = router;
  const { db, clock } = deps;
  const keys = deps.keys.identity;

  const one = async (tx: PlatformTx, operatorId: string) => {
    const [o] = await listOperators(tx, keys, operatorId);
    if (!o) throw new OpsProblem('not_found');
    return json(o);
  };
  const meta = (ctx: OpsContext, action: string) => ({ action, reasonCode: ctx.reason, ticket: ctx.ticket });

  router.route('GET', '/operators', 'operator.read', {}, async (_req, reply) => {
    const items = await db.withPlatform((tx) => listOperators(tx, keys));
    return reply.code(200).send({ items: items.map(json) });
  });

  router.route<{ email: string; role: OperatorRole; reason: string }>(
    'POST',
    '/operators',
    'operator.invite',
    {
      schema: {
        body: {
          type: 'object',
          required: ['email', 'role', 'reason'],
          additionalProperties: false,
          properties: { email: { type: 'string', minLength: 3, maxLength: 254 }, role: ROLE, reason, ticket },
        },
      },
    },
    async (req, reply, ctx) => {
      let resent = false;
      const made = await runPlatformAction(db, clock, ctx.actor, meta(ctx, 'operator.invite'), async (tx) => {
        try {
          const invited = await inviteOperator(tx, keys, req.body, clock.now());
          resent = invited.resent;
          return one(tx, invited.operatorId);
        } catch (e) {
          if (e instanceof InvalidEmail)
            throw refusal('validation_failed', 'email_format', {
              errors: [{ field: 'email', code: 'format' }],
            });
          if (e instanceof OperatorInviteRefused) throw refusal('conflict', 'address_in_use');
          throw e;
        }
      });
      // after the commit; a failed send is an event code only (never the address), and the owner can invite again
      void deps.mailer
        .sendOperatorInvite({ to: normalizeEmail(req.body.email), consoleUrl: `https://${deps.host}` })
        .catch((e) =>
          deps.log.error('ops.mail_failed', {
            error_code: 'mail_failed',
            reason_code: 'operator_invite',
            cause_code: mailErrorCode(e),
          }),
        );
      // a person still invited gets the invite again (200); a new operator is 201
      return reply.code(resent ? 200 : 201).send(made);
    },
  );

  type IdReq = { Params: { operatorId: string } };
  const idOf = (req: unknown) => (req as { params: IdReq['Params'] }).params.operatorId;

  /** After `changed` is false: why nothing changed (no such operator: 404; otherwise 409). */
  const whyUnchanged = async (tx: PlatformTx, operatorId: string): Promise<never> => {
    const exists = await tx.db
      .selectFrom('platform.operator')
      .select('id')
      .where('id', '=', operatorId)
      .executeTakeFirst();
    throw exists ? new OpsProblem('conflict') : new OpsProblem('not_found');
  };
  const lastOwner = (e: unknown): unknown =>
    e instanceof LastOwnerRefused ? new OpsProblem('last_owner') : e;

  router.route<{ role: OperatorRole; reason: string }>(
    'POST',
    '/operators/:operatorId/role',
    'operator.role_change',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['role', 'reason'],
          additionalProperties: false,
          properties: { role: ROLE, reason, ticket },
        },
      },
    },
    async (req, reply, ctx) => {
      const id = idOf(req);
      const out = await runPlatformAction(
        db,
        clock,
        ctx.actor,
        meta(ctx, 'operator.role_change'),
        async (tx) => {
          let changed: boolean;
          try {
            changed = await changeOperatorRole(tx, id, req.body.role, clock.now());
          } catch (e) {
            throw lastOwner(e);
          }
          if (!changed) await whyUnchanged(tx, id);
          return one(tx, id);
        },
      );
      return reply.code(200).send(out);
    },
  );

  router.route<{ reason: string }>(
    'POST',
    '/operators/:operatorId/disable',
    'operator.disable',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['reason'],
          additionalProperties: false,
          properties: { reason, ticket },
        },
      },
    },
    async (req, reply, ctx) => {
      const id = idOf(req);
      const out = await runPlatformAction(db, clock, ctx.actor, meta(ctx, 'operator.disable'), async (tx) => {
        let changed: boolean;
        try {
          changed = await disableOperator(tx, id, clock.now());
        } catch (e) {
          throw lastOwner(e);
        }
        if (!changed) await whyUnchanged(tx, id);
        return one(tx, id);
      });
      return reply.code(200).send(out);
    },
  );

  router.route<{ reason: string; ticket: string }>(
    'POST',
    '/operators/:operatorId/second-factor-reset',
    'operator.second_factor_reset',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['reason', 'ticket'],
          additionalProperties: false,
          properties: { reason, ticket },
        },
      },
    },
    async (req, reply, ctx) => {
      const id = idOf(req);
      const out = await runPlatformAction(
        db,
        clock,
        ctx.actor,
        meta(ctx, 'operator.second_factor_reset'),
        async (tx) => {
          try {
            await resetOperatorSecondFactor(
              tx,
              { operatorId: id, byOperatorId: ctx.principal.operatorId },
              clock.now(),
            );
          } catch (e) {
            if (e instanceof OperatorResetRefused)
              throw e.refusalCode === 'not_found'
                ? new OpsProblem('not_found')
                : refusal('conflict', 'own_authenticator');
            throw e;
          }
          return one(tx, id);
        },
      );
      return reply.code(200).send(out);
    },
  );

  // ---------- the activity log: read only ----------

  router.route(
    'GET',
    '/activity',
    'activity.read',
    { schema: { querystring: filterQuery } },
    async (req, reply) => {
      const q = req.query as FilterQuery;
      try {
        const page = await db.withPlatform((tx) =>
          listOperatorActions(tx, filtersOf(q), {
            ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
            ...(q.limit !== undefined ? { limit: q.limit } : {}),
          }),
        );
        const names = await businessNames(
          db,
          page.items.flatMap((e) => (e.businessId ? [e.businessId] : [])),
        );
        return reply.code(200).send({
          items: page.items.map((e) => ({
            ...e,
            at: e.at.toISOString(),
            businessName: e.businessId ? (names.get(e.businessId) ?? null) : null,
          })),
          nextCursor: page.nextCursor,
        });
      } catch (e) {
        throw badFilter(e);
      }
    },
  );

  router.route(
    'GET',
    '/activity/export',
    'activity.export',
    { schema: { querystring: filterQuery } },
    async (req, reply: FastifyReply, ctx) => {
      const q = req.query as FilterQuery;
      let filters: ActivityFilters;
      try {
        filters = checkActivityFilters(filtersOf(q));
      } catch (e) {
        throw badFilter(e);
      }
      // the download itself is in the log (who took a copy, when)
      const out = await runPlatformAction(db, clock, ctx.actor, { action: 'activity.export' }, (tx) =>
        operatorActionsCsv(tx, filters),
      );
      return reply
        .code(200)
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="activity-log.csv"')
        .header('x-rows-truncated', out.truncated ? 'true' : 'false')
        .send(out.csv);
    },
  );
}
