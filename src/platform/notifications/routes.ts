// The notification-type API (M6-12; PADR-062). The cutover screen of the staff UI (M6-18) is built on these.
//
// Reading needs `workflows.view`; the wording and the timing need `workflows.manage`; the confirmation, the switch
// and the backfill need `workflows.publish`. The five types are platform data: a code that is not one of them
// answers 404, like an unknown id, and nothing here can add a sixth.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../clock/index.ts';
import type { Pipeline, PipelineContext } from '../http/auth.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid } from '../ids.ts';
import type { Actor } from '../policy/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import {
  armBackfill,
  backfillPreview,
  confirmOldSenderOff,
  duplicateFlagCounts,
  flagNotificationDuplicate,
  listNotificationTypes,
  type NotificationCtx,
  type NotificationTypeState,
  notificationImpact,
  notificationRollbackList,
  notificationSendReport,
  setNotificationConfig,
  switchNotificationOff,
  switchNotificationOn,
  typeDef,
} from './index.ts';

const typeSchema = {
  type: 'object',
  required: [
    'code',
    'enabled',
    'start_at',
    'old_sender_off_at',
    'template_name',
    'template_language',
    'offset_minutes',
    'offset_bounds',
    'anchored',
    'trigger_event',
    'location_ids',
    'backfill_armed_at',
    'backfill_armed_runs',
    'switched_off_at',
  ],
  properties: {
    code: { type: 'string' },
    enabled: { type: 'boolean' },
    start_at: { type: ['string', 'null'] },
    old_sender_off_at: { type: ['string', 'null'] },
    old_sender_off_by: { type: ['string', 'null'] },
    template_name: { type: ['string', 'null'] },
    template_language: { type: ['string', 'null'] },
    offset_minutes: { type: 'integer' },
    offset_bounds: {
      type: 'object',
      required: ['min', 'max'],
      properties: { min: { type: 'integer' }, max: { type: 'integer' } },
    },
    anchored: { type: 'boolean' },
    trigger_event: { type: 'string' },
    location_ids: { type: 'array', items: { type: 'string' } },
    workflow_id: { type: ['string', 'null'] },
    backfill_armed_at: { type: ['string', 'null'] },
    backfill_armed_runs: { type: ['integer', 'null'] },
    switched_off_at: { type: ['string', 'null'] },
    duplicate_flags: { type: 'integer' },
  },
} as const;

export interface NotificationRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
}

const present = (s: NotificationTypeState, duplicateFlags?: number) => {
  const def = typeDef(s.code);
  return {
    code: s.code,
    enabled: s.enabled,
    start_at: s.startAt?.toISOString() ?? null,
    old_sender_off_at: s.oldSenderOffAt?.toISOString() ?? null,
    old_sender_off_by: s.oldSenderOffBy,
    template_name: s.templateName,
    template_language: s.templateLanguage,
    offset_minutes: s.offsetMinutes,
    offset_bounds: def?.offsetBounds ?? { min: 0, max: 0 },
    anchored: def?.anchored === true,
    trigger_event: def?.triggerEvent ?? '',
    location_ids: s.locationIds,
    workflow_id: s.workflowId,
    backfill_armed_at: s.backfillArmedAt?.toISOString() ?? null,
    backfill_armed_runs: s.backfillArmedRuns,
    switched_off_at: s.switchedOffAt?.toISOString() ?? null,
    ...(duplicateFlags === undefined ? {} : { duplicate_flags: duplicateFlags }),
  };
};

export function registerNotificationRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: NotificationRouteDeps,
): void {
  const { clock, registry } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): NotificationCtx => ({
    tx: p.tx,
    clock,
    access: p.access,
    actor: {
      kind: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      id: p.principal.id,
    } satisfies Actor,
    correlationId: req.id,
  });

  /** A code the platform knows, or the 404 an unknown id gets. */
  const codeOr404 = (code: string): string => {
    if (!typeDef(code)) throw new ProblemError('not_found');
    return code;
  };

  const stateOr404 = async (p: PipelineContext, code: string): Promise<NotificationTypeState> => {
    const s = (await listNotificationTypes(p.tx)).find((t) => t.code === codeOr404(code));
    if (!s) throw new ProblemError('not_found');
    return s;
  };

  app.get(
    '/v1/notification-types',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: typeSchema } },
          },
        },
      },
    },
    async (req: FastifyRequest, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        const types = await listNotificationTypes(p.tx);
        const flags = await duplicateFlagCounts(p.tx);
        return { data: types.map((t) => present(t, flags[t.code] ?? 0)) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { code: string } }>(
    '/v1/notification-types/:code',
    { schema: { response: { 200: typeSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        const s = await stateOr404(p, req.params.code);
        const flags = await duplicateFlagCounts(p.tx);
        return present(s, flags[s.code] ?? 0);
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.put<{
    Params: { code: string };
    Body: {
      template_name?: string;
      template_language?: string;
      offset_minutes?: number;
      location_ids?: string[];
    };
  }>(
    '/v1/notification-types/:code',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            template_name: { type: 'string', minLength: 1, maxLength: 200 },
            template_language: { type: 'string', minLength: 2, maxLength: 5 },
            offset_minutes: { type: 'integer', minimum: -20160, maximum: 20160 },
            location_ids: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 100 },
          },
        },
        response: { 200: typeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        for (const id of req.body.location_ids ?? [])
          if (!isUuid(id))
            throw new ProblemError('bad_request', {
              errors: [{ field: 'location_ids', code: 'invalid' }],
            });
        const s = await setNotificationConfig(ctxOf(req, p), codeOr404(req.params.code), {
          ...(req.body.template_name !== undefined ? { templateName: req.body.template_name } : {}),
          ...(req.body.template_language !== undefined
            ? { templateLanguage: req.body.template_language }
            : {}),
          ...(req.body.offset_minutes !== undefined ? { offsetMinutes: req.body.offset_minutes } : {}),
          ...(req.body.location_ids !== undefined ? { locationIds: req.body.location_ids } : {}),
        });
        return { status: 200, body: present(s) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.post<{ Params: { code: string } }>(
    '/v1/notification-types/:code/old-sender-off',
    { schema: { response: { 200: typeSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const s = await confirmOldSenderOff(ctxOf(req, p), codeOr404(req.params.code));
        return { status: 200, body: present(s) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.get<{ Params: { code: string }; Querystring: { start_at?: string } }>(
    '/v1/notification-types/:code/impact',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { start_at: { type: 'string', format: 'date-time' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['code', 'due_bookings', 'due_recipients', 'bookings_near_start', 'start_at'],
            properties: {
              code: { type: 'string' },
              due_bookings: { type: 'integer' },
              due_recipients: { type: 'integer' },
              bookings_near_start: { type: 'integer' },
              start_at: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        const at = req.query.start_at ? new Date(req.query.start_at) : undefined;
        if (at && Number.isNaN(at.getTime()))
          throw new ProblemError('bad_request', { errors: [{ field: 'start_at', code: 'invalid' }] });
        const i = await notificationImpact(
          p.tx,
          codeOr404(req.params.code),
          clock.now(),
          ...(at ? ([at] as const) : ([] as const)),
        );
        return {
          code: i.code,
          due_bookings: i.dueBookings,
          due_recipients: i.dueRecipients,
          bookings_near_start: i.bookingsNearStart,
          start_at: i.startAt?.toISOString() ?? null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { code: string }; Body: { start_at: string } }>(
    '/v1/notification-types/:code/switch-on',
    {
      schema: {
        body: {
          type: 'object',
          required: ['start_at'],
          additionalProperties: false,
          properties: { start_at: { type: 'string', format: 'date-time' } },
        },
        response: { 200: typeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const startAt = new Date(req.body.start_at);
        if (Number.isNaN(startAt.getTime()))
          throw new ProblemError('bad_request', { errors: [{ field: 'start_at', code: 'invalid' }] });
        const s = await switchNotificationOn(ctxOf(req, p), codeOr404(req.params.code), { startAt });
        return { status: 200, body: present(s) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.post<{ Params: { code: string } }>(
    '/v1/notification-types/:code/switch-off',
    { schema: { response: { 200: typeSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const s = await switchNotificationOff(ctxOf(req, p), codeOr404(req.params.code));
        return { status: 200, body: present(s) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  const backfillSchema = {
    type: 'object',
    required: ['code', 'bookings', 'recipients', 'armed_at'],
    properties: {
      code: { type: 'string' },
      bookings: { type: 'integer' },
      recipients: { type: 'integer' },
      armed_at: { type: ['string', 'null'] },
      armed: { type: 'integer' },
    },
  } as const;

  app.get<{ Params: { code: string } }>(
    '/v1/notification-types/:code/backfill',
    { schema: { response: { 200: backfillSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        const b = await backfillPreview(p.tx, codeOr404(req.params.code), clock.now());
        return {
          code: b.code,
          bookings: b.bookings,
          recipients: b.recipients,
          armed_at: b.armedAt?.toISOString() ?? null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { code: string } }>(
    '/v1/notification-types/:code/backfill',
    { schema: { response: { 200: backfillSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const code = codeOr404(req.params.code);
        const before = await backfillPreview(p.tx, code, clock.now());
        const out = await armBackfill(ctxOf(req, p), code, { registry });
        return {
          status: 200,
          body: {
            code,
            bookings: before.bookings,
            recipients: before.recipients,
            armed_at: (out.alreadyArmedAt ?? clock.now()).toISOString(),
            armed: out.armed,
          },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.get<{ Params: { code: string } }>(
    '/v1/notification-types/:code/send-report',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['day', 'sends'],
                  properties: { day: { type: 'string' }, sends: { type: 'integer' } },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        return { data: await notificationSendReport(p.tx, codeOr404(req.params.code), clock.now()) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { code: string } }>(
    '/v1/notification-types/:code/rollback-list',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['booking_id', 'location_id', 'starts_at', 'due_at'],
                  properties: {
                    booking_id: { type: 'string' },
                    location_id: { type: 'string' },
                    starts_at: { type: 'string' },
                    due_at: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.view');
        const rows = await notificationRollbackList(p.tx, codeOr404(req.params.code), clock.now());
        return {
          data: rows.map((r) => ({
            booking_id: r.bookingId,
            location_id: r.locationId,
            starts_at: r.startsAt.toISOString(),
            due_at: r.dueAt.toISOString(),
          })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { code: string }; Body: { conversation_id: string } }>(
    '/v1/notification-types/:code/duplicate-flags',
    {
      schema: {
        body: {
          type: 'object',
          required: ['conversation_id'],
          additionalProperties: false,
          properties: { conversation_id: { type: 'string', format: 'uuid' } },
        },
        response: { 204: { type: 'null' } },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.body.conversation_id)) throw new ProblemError('not_found');
        await flagNotificationDuplicate(ctxOf(req, p), codeOr404(req.params.code), req.body.conversation_id);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
