// The deliveries of a webhook endpoint (PADR-050; M12-14).
//   GET  /v1/webhook-endpoints/{id}/health                              state, waits, response time     200
//   GET  /v1/webhook-endpoints/{id}/deliveries                          newest first; state, cursor     200 { data, next_cursor }
//   GET  /v1/webhook-endpoints/{id}/deliveries/{delivery_id}                                            200 delivery
//   POST /v1/webhook-endpoints/{id}/deliveries/{delivery_id}/replay     a dead one once more            202 delivery
//   POST /v1/webhook-endpoints/{id}/ping                                a signed test message           202 delivery
// All need `webhooks.manage` for the whole tenant; a service client reaches its own endpoints only. Nothing is sent by the API: the
// two writes queue a delivery for the worker, which checks the address, signs and keeps the endpoint's rate as always.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import { type FeedRules, typesWithViewRight } from '../../feed/index.ts';
import { isUuid } from '../../ids.ts';
import {
  getWebhookDelivery,
  getWebhookEndpoint,
  listWebhookDeliveries,
  lockEndpoint,
  pingWebhookEndpoint,
  replayWebhookDelivery,
  type SendAnswer,
  type ViewTypes,
  WEBHOOK_DELIVERY_STATES,
  type WebhookActor,
  type WebhookDeliveryState,
  type WebhookDeliveryView,
  type WebhookEndpointView,
  webhookEndpointHealth,
} from '../../webhooks/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

const ONE = '/v1/webhook-endpoints/:id';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const STR = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const STR_OR_NULL = { type: ['string', 'null'] } as const;
const INT_OR_NULL = { type: ['integer', 'null'] } as const;

const deliveryFields = {
  id: STR,
  webhook_id: STR,
  kind: STR,
  type: STR_OR_NULL,
  state: STR,
  attempts: INT,
  replays: INT,
  created_at: STR,
  next_attempt_at: STR_OR_NULL,
  last_attempt_at: STR_OR_NULL,
  last_status: INT_OR_NULL,
  last_error: STR_OR_NULL,
  last_duration_ms: INT_OR_NULL,
  finished_at: STR_OR_NULL,
} as const;
const healthFields = {
  state: STR,
  state_changed_at: STR,
  consecutive_failures: INT,
  failing_since: STR_OR_NULL,
  last_success_at: STR_OR_NULL,
  waits_until: STR_OR_NULL,
  waiting: INT,
  oldest_waiting_at: STR_OR_NULL,
  response_time_p95_ms: INT_OR_NULL,
  response_time_sample: INT,
} as const;
const all = <T extends object>(properties: T) => ({
  type: 'object',
  required: Object.keys(properties),
  properties,
});
const deliverySchema = all(deliveryFields);

const bad = (field: string, code: string) => new ProblemError('bad_request', { errors: [{ field, code }] });

/** The id of the last delivery of a page. */
const encodeCursor = (id: string) => Buffer.from(id, 'utf8').toString('base64url');
function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw bad('cursor', 'invalid');
  return id;
}

type OnEndpoint = { Params: { id: string } };
type OnDelivery = { Params: { id: string; delivery_id: string } };
type Listing = OnEndpoint & {
  Querystring: { state?: WebhookDeliveryState; limit?: number; cursor?: string };
};

export function registerWebhookDeliveryRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: Pipeline;
    clock: Clock;
    limiter: RateLimiter;
    registry: WorkRegistry;
    /** who may view which record type: the rules of the feed */
    rules: Partial<FeedRules>;
  },
): void {
  const { pipeline, clock, limiter, rules } = deps;

  async function caller(p: PipelineContext, req: FastifyRequest): Promise<WebhookActor> {
    await p.access.require('webhooks.manage');
    return { kind: p.principal.kind, id: p.principal.id, correlationId: String(req.id) };
  }
  const found = <T>(x: T | null): T => {
    if (x === null) throw new ProblemError('not_found');
    return x;
  };

  /** A client learns nothing of the types it has no view right of, not even a count; staff who manage webhooks see every delivery. */
  const viewTypes = async (p: PipelineContext): Promise<ViewTypes> =>
    p.principal.kind === 'service_client' ? typesWithViewRight(rules, await p.access.grants()) : null;

  /** Reads of an endpoint the caller may see. */
  const read = <T>(
    req: FastifyRequest<OnEndpoint>,
    fn: (p: PipelineContext, endpointId: string) => Promise<T>,
  ): Promise<T> =>
    pipeline.run(req, async (p) => {
      const actor = await caller(p, req);
      const id = req.params.id.toLowerCase();
      const endpoint = found(await getWebhookEndpoint(p.tx, actor, id, clock.now()));
      return fn(p, endpoint.id);
    });

  /** Asks for a delivery, once per Idempotency-Key. */
  const ask = async (
    req: FastifyRequest<OnEndpoint>,
    /** of a replay; without it a ping */
    deliveryId: string | undefined,
    fn: (p: PipelineContext, actor: WebhookActor, cur: WebhookEndpointView) => Promise<SendAnswer | null>,
  ) =>
    pipeline.runWrite<WebhookDeliveryView>(req, async (p) => {
      const actor = await caller(p, req);
      const cur = found(await lockEndpoint(p.tx, actor, req.params.id.toLowerCase(), clock.now()));
      // only what exists takes from the tenant's limit; an unknown id costs the caller's own request limit, as everywhere
      if (deliveryId !== undefined)
        found(await getWebhookDelivery(p.tx, cur.id, deliveryId, await viewTypes(p)));
      limiter.webhookAsked(deliveryId === undefined ? 'ping' : 'replay', p.tx.tenantId, cur.id);
      const r = found(await fn(p, actor, cur));
      if (!r.ok) throw bad(REFUSED_FIELD[r.code], r.code);
      return { status: 202, body: r.delivery };
    });

  app.get<OnEndpoint>(
    `${ONE}/health`,
    { schema: { response: { 200: all(healthFields) } } },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return read(req, async (p, id) => webhookEndpointHealth(p.tx, id, clock.now(), await viewTypes(p)));
    },
  );

  app.get<Listing>(
    `${ONE}/deliveries`,
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            state: { type: 'string', enum: [...WEBHOOK_DELIVERY_STATES] },
            limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: { 200: all({ data: { type: 'array', items: deliverySchema }, next_cursor: STR_OR_NULL }) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return read(req, async (p, id) => {
        const { state, cursor, limit = DEFAULT_LIMIT } = req.query;
        const before = cursor === undefined ? undefined : decodeCursor(cursor);
        const { deliveries, more } = await listWebhookDeliveries(p.tx, id, {
          state,
          before,
          limit,
          viewTypes: await viewTypes(p),
        });
        const last = deliveries.at(-1);
        return { data: deliveries, next_cursor: more && last ? encodeCursor(last.id) : null };
      });
    },
  );

  app.get<OnDelivery>(
    `${ONE}/deliveries/:delivery_id`,
    { schema: { response: { 200: deliverySchema } } },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return read(req, async (p, id) =>
        found(await getWebhookDelivery(p.tx, id, req.params.delivery_id.toLowerCase(), await viewTypes(p))),
      );
    },
  );

  app.post<OnDelivery>(
    `${ONE}/deliveries/:delivery_id/replay`,
    { schema: { response: { 202: deliverySchema } } },
    async (req, reply) => {
      const id = req.params.delivery_id.toLowerCase();
      const r = await ask(req, id, (p, actor, cur) => replayWebhookDelivery(p.tx, deps, actor, cur, id));
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.header('cache-control', 'no-store').code(r.status).send(r.body);
    },
  );

  app.post<OnEndpoint>(
    `${ONE}/ping`,
    { schema: { response: { 202: deliverySchema } } },
    async (req, reply) => {
      const r = await ask(req, undefined, (p, actor, cur) => pingWebhookEndpoint(p.tx, deps, actor, cur));
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.header('cache-control', 'no-store').code(r.status).send(r.body);
    },
  );
}

const REFUSED_FIELD: Record<Extract<SendAnswer, { ok: false }>['code'], string> = {
  client_disabled: 'service_client_id',
  endpoint_paused: 'state',
  endpoint_disabled: 'state',
  not_replayable: 'delivery_id',
  delivery_too_old: 'delivery_id',
};
