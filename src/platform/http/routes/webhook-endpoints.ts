// Webhook endpoints (PADR-043, 050, 099; M12-12b).
//   GET    /v1/webhook-endpoints                            the tenant's, or a client's own              200 { data }
//   POST   /v1/webhook-endpoints                            add one (step-up)                            201 { endpoint, signing_secret }
//   GET    /v1/webhook-endpoints/{id}                                                                    200 endpoint + ETag
//   PATCH  /v1/webhook-endpoints/{id}                       name, url (step-up), subscriptions (If-Match) 200 endpoint + ETag
//   DELETE /v1/webhook-endpoints/{id}                       (If-Match)                                   200 { id }
//   POST   /v1/webhook-endpoints/{id}/rotate-key            new key (step-up, If-Match)                  200 { endpoint, signing_secret }
//   POST   /v1/webhook-endpoints/{id}/previous-key/revoke   end the key overlap now (If-Match)           200 endpoint + ETag
//   POST   /v1/webhook-endpoints/{id}/enable                on again after `paused` or `disabled` (If-Match)  200 endpoint + ETag
// Health, deliveries, replay and ping: webhook-deliveries.ts.
// All need `webhooks.manage` for the whole tenant. Staff also need a fresh second factor where a key is made or the address
// changes; a service client has none to give, and reaches its own endpoints only (PADR-043 lets a client register them).
//
// A write that needs DNS or the secret store runs in two passes, because neither may be called inside a transaction (DNS can
// take 15 seconds) and neither may be called again for a repeated Idempotency-Key:
//   pass 1  the write with every check, but nothing prepared: it throws NeedsPreparation and rolls back, its key row too.
//           A repeat of a finished request is answered here from the stored answer.
//   then    the address check; a row that reserves the key, committed; the secret stored under it.
//   pass 2  the write again, every check included.
// Whatever stops in between leaves at most a reserved row, which names its secret; the sweep removes both within the hour.
// Every step that writes takes the shared lifecycle lock and asks again whether the tenant is open (as a WhatsApp or Meta connect
// does, tenancy/connect-guard.ts), so no key is made once the freeze of an offboarding is through. A store that answers so late that the
// row is gone by then: the request removes the secret it stored.
//
// The idempotency store keeps answers for 24 hours in the database. So the stored answer has `signing_secret: null`, and only
// the request that made the key adds the secret to what it sends.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import type { Database } from '../../db/index.ts';
import type { WebhookEgress } from '../../egress/index.ts';
import { freshFactor } from '../../identity/service-client.ts';
import type { BoundLogger } from '../../log/index.ts';
import { newSecretRef, SecretError, type SecretStore } from '../../secrets/index.ts';
import { connectStandingIn } from '../../tenancy/connect-guard.ts';
import {
  changeEndpoint,
  checkNewEndpoint,
  checkWebhookAddress,
  deleteEndpoint,
  enableEndpoint,
  endOverlap,
  getWebhookEndpoint,
  insertEndpoint,
  listWebhookEndpoints,
  lockEndpoint,
  newWebhookKey,
  overlapActive,
  readSubscriptions,
  reservationStands,
  reserveKey,
  rotateKey,
  WEBHOOK_KEY_PURPOSE,
  WEBHOOK_SCHEMES,
  type WebhookActor,
  type WebhookEndpointView,
  type WebhookScheme,
  type WebhookSubscription,
} from '../../webhooks/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import type { StoredResponse } from '../idempotency.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const MANAGE = 'webhooks.manage';
const BASE = '/v1/webhook-endpoints';

export interface WebhookEndpointDeps {
  pipeline: Pipeline;
  db: Database;
  log: BoundLogger;
  clock: Clock;
  registry: WorkRegistry;
  egress: WebhookEgress;
  /** absent: no key can be stored, so adding an endpoint and rotating answer 503 */
  secrets?: SecretStore | undefined;
}

// `additionalProperties: false` would be silently stripped by Fastify's validator; this refuses an unknown field with 400
const NOTHING = { not: {} } as const;
const STR = { type: 'string' } as const;
const NULLABLE = { type: ['string', 'null'] } as const;

const subscriptionsBody = {
  type: 'array',
  minItems: 1,
  maxItems: 50,
  items: {
    type: 'object',
    required: ['resource_type', 'change_types'],
    additionalProperties: NOTHING,
    properties: {
      resource_type: { type: 'string', maxLength: 64 },
      change_types: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: { type: 'string', maxLength: 64 },
      },
    },
  },
} as const;
const NAME = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' } as const;
const URL_TEXT = { type: 'string', minLength: 1, maxLength: 2048 } as const;

const endpointSchema = {
  type: 'object',
  required: [
    'id',
    'name',
    'service_client_id',
    'service_client_status',
    'url',
    'signature_scheme',
    'subscriptions',
    'state',
    'keys',
    'created_at',
    'updated_at',
    'etag',
  ],
  properties: {
    id: STR,
    name: STR,
    service_client_id: STR,
    service_client_status: STR,
    url: STR,
    signature_scheme: STR,
    subscriptions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['resource_type', 'change_types'],
        properties: { resource_type: STR, change_types: { type: 'array', items: STR } },
      },
    },
    state: STR,
    keys: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'public_key', 'created_at', 'expires_at'],
        properties: { id: STR, public_key: NULLABLE, created_at: STR, expires_at: NULLABLE },
      },
    },
    created_at: STR,
    updated_at: STR,
    etag: STR,
  },
} as const;
const keyResultSchema = {
  type: 'object',
  required: ['endpoint', 'signing_secret'],
  properties: { endpoint: endpointSchema, signing_secret: NULLABLE },
} as const;

interface KeyResult {
  endpoint: WebhookEndpointView;
  signing_secret: string | null;
}

const bad = (field: string, code: string) => new ProblemError('bad_request', { errors: [{ field, code }] });

/** Paths and keywords of the schema, never what was sent. */
function valid(req: FastifyRequest): void {
  if (!req.validationError) return;
  const found = (req.validationError.validation ?? []) as { instancePath: string; keyword: string }[];
  throw new ProblemError('bad_request', {
    errors: found.map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

class StaleEndpoint extends Error {
  readonly current: string;
  constructor(current: string) {
    super('stale webhook endpoint etag');
    this.current = current;
  }
}

/** Pass 1 found nothing wrong: prepare what is named here, outside every transaction, and run the write again. */
class NeedsPreparation extends Error {
  readonly need: { url?: string | undefined; key?: WebhookScheme | undefined };
  constructor(need: NeedsPreparation['need']) {
    super('webhook endpoint: preparation needed');
    this.need = need;
  }
}

interface Prepared {
  address?: { url: string; host: string };
  key?: { id: string; showOnce: string | null };
}

function subscriptionsOf(asked: WebhookSubscription[]): WebhookSubscription[] {
  const r = readSubscriptions(asked);
  if (!r.ok) throw bad('subscriptions', r.code);
  return r.subscriptions;
}

/** The lower-case form, as the database gives ids back. */
const idOf = (req: FastifyRequest<{ Params: { id: string } }>) => req.params.id.toLowerCase();

export function registerWebhookEndpointRoutes(app: FastifyInstance, deps: WebhookEndpointDeps): void {
  const { pipeline, db, clock, egress, secrets } = deps;
  const refuseInMaintenance = pipeline.refuseInMaintenance;
  if (!refuseInMaintenance)
    throw new Error('webhook endpoints: the pipeline must be able to refuse in maintenance');

  async function caller(p: PipelineContext, req: FastifyRequest): Promise<WebhookActor> {
    await p.access.require(MANAGE);
    return { kind: p.principal.kind, id: p.principal.id, correlationId: String(req.id) };
  }

  /** Staff only: a client has no second factor, its signed token is what it has. */
  async function stepUp(p: PipelineContext, req: FastifyRequest): Promise<void> {
    const { principal } = p;
    if (principal.kind !== 'membership') return;
    const actor = {
      membershipId: principal.id,
      sessionId: principal.sessionId,
      correlationId: String(req.id),
    };
    if (!(await freshFactor(p.tx, actor, clock.now()))) throw new ProblemError('second_factor_required');
  }

  /** The endpoint, locked, at the version the caller read. */
  async function forChange(
    p: PipelineContext,
    actor: WebhookActor,
    req: FastifyRequest<{ Params: { id: string } }>,
  ): Promise<WebhookEndpointView> {
    const cur = await lockEndpoint(p.tx, actor, idOf(req), clock.now());
    if (!cur) throw new ProblemError('not_found');
    const raw = req.headers['if-match'];
    if (!raw) throw new ProblemError('precondition_required');
    if ((/^(?:W\/)?"([^"]*)"$/.exec(raw)?.[1] ?? raw) !== cur.etag) throw new StaleEndpoint(cur.etag);
    return cur;
  }

  async function open(p: PipelineContext): Promise<void> {
    if ((await connectStandingIn(p.tx, undefined)) !== 'ok') throw new ProblemError('tenant_suspended');
    // the mode was read before the lock: maintenance may have started since
    if (!pipeline.refuseInMaintenance) throw new Error('webhook endpoints: no maintenance check');
    await pipeline.refuseInMaintenance(p.tx);
  }

  async function prepare(req: FastifyRequest, need: NeedsPreparation['need']): Promise<Prepared> {
    const out: Prepared = {};
    if (need.url !== undefined) {
      const checked = await checkWebhookAddress(egress, need.url);
      if (!checked.ok) throw bad('url', checked.code);
      out.address = { url: checked.url, host: checked.host };
    }
    if (need.key) {
      if (!secrets) throw new ProblemError('database_unavailable');
      const key = newWebhookKey(need.key);
      const ref = newSecretRef(WEBHOOK_KEY_PURPOSE);
      const scheme = need.key;
      const { id, tenantId } = await pipeline.run(req, async (p) => {
        const actor = await caller(p, req);
        await open(p);
        const reserved = { scheme, ref, publicKey: key.publicKey };
        return { id: await reserveKey(p.tx, deps, reserved, actor.correlationId), tenantId: p.tx.tenantId };
      });
      const stored = await secrets.putAt(tenantId, ref, key.signingKey).then(
        () => true,
        () => false, // the error is not passed on: a store's own message could name the reference
      );
      if (!(await db.withTenant(tenantId, (tx) => reservationStands(tx, id)))) {
        await secrets.remove(ref).catch((e: unknown) => {
          if (e instanceof SecretError && e.code === 'not_found') return;
          deps.log.error('webhook.key_left_in_store', { ref_type: 'webhook_key', ref_id: id });
        });
        throw new ProblemError('database_unavailable');
      }
      if (!stored) throw new ProblemError('database_unavailable');
      out.key = { id, showOnce: key.showOnce };
    }
    return out;
  }

  /** The two passes. `prepared` is what this request made; a repeat answered from the store never used it. */
  async function write<T>(
    req: FastifyRequest,
    fn: (p: PipelineContext, prepared: Prepared) => Promise<StoredResponse<T>>,
  ): Promise<StoredResponse<T> & { replayed: boolean; prepared: Prepared }> {
    try {
      return { ...(await pipeline.runWrite(req, (p) => open(p).then(() => fn(p, {})))), prepared: {} };
    } catch (e) {
      if (!(e instanceof NeedsPreparation)) throw e;
      const prepared = await prepare(req, e.need);
      try {
        return { ...(await pipeline.runWrite(req, (p) => open(p).then(() => fn(p, prepared)))), prepared };
      } catch (again) {
        // the endpoint's address was changed by someone else in between
        if (again instanceof NeedsPreparation) throw new ProblemError('request_in_progress', undefined, 1);
        throw again;
      }
    }
  }

  const answering =
    <R extends FastifyRequest>(fn: (req: R, reply: FastifyReply) => Promise<FastifyReply>) =>
    async (req: R, reply: FastifyReply) => {
      try {
        return await fn(req, reply.header('cache-control', 'no-store'));
      } catch (e) {
        if (!(e instanceof StaleEndpoint)) throw e;
        return reply
          .code(412)
          .header('etag', `"${e.current}"`)
          .type(PROBLEM_CONTENT_TYPE)
          .send(problemBody('precondition_failed'));
      }
    };

  function send(reply: FastifyReply, r: { status: number; replayed: boolean }, body: unknown, etag?: string) {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    if (etag !== undefined) reply.header('etag', `"${etag}"`);
    return reply.code(r.status).send(body);
  }

  const sendKeyResult = (
    reply: FastifyReply,
    r: StoredResponse<KeyResult> & { replayed: boolean; prepared: Prepared },
  ) =>
    send(
      reply,
      r,
      { ...r.body, signing_secret: r.replayed ? null : (r.prepared.key?.showOnce ?? null) },
      r.body.endpoint.etag,
    );

  app.get(
    BASE,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: endpointSchema } },
          },
        },
      },
    },
    answering(async (req, reply) => {
      const data = await pipeline.run(req, async (p) =>
        listWebhookEndpoints(p.tx, await caller(p, req), clock.now()),
      );
      return reply.send({ data });
    }),
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 200: endpointSchema } } },
    answering(async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const found = await pipeline.run(req, async (p) =>
        getWebhookEndpoint(p.tx, await caller(p, req), idOf(req), clock.now()),
      );
      if (!found) throw new ProblemError('not_found');
      return reply.header('etag', `"${found.etag}"`).send(found);
    }),
  );

  interface CreateBody {
    name: string;
    service_client_id?: string;
    url: string;
    signature_scheme?: WebhookScheme;
    subscriptions: WebhookSubscription[];
  }
  app.post<{ Body: CreateBody }>(
    BASE,
    {
      attachValidation: true, // checked inside the pipeline, after the credential and the permission
      schema: {
        body: {
          type: 'object',
          required: ['name', 'url', 'subscriptions'],
          additionalProperties: NOTHING,
          properties: {
            name: NAME,
            service_client_id: { type: 'string', maxLength: 64 },
            url: URL_TEXT,
            signature_scheme: { type: 'string', enum: [...WEBHOOK_SCHEMES] },
            subscriptions: subscriptionsBody,
          },
        },
        response: { 201: keyResultSchema },
      },
    },
    answering(async (req: FastifyRequest<{ Body: CreateBody }>, reply) => {
      const r = await write<KeyResult>(req, async (p, { address, key }) => {
        const actor = await caller(p, req);
        valid(req);
        await stepUp(p, req);
        const b = req.body;
        const subscriptions = subscriptionsOf(b.subscriptions);
        const serviceClientId =
          b.service_client_id?.toLowerCase() ?? (actor.kind === 'service_client' ? actor.id : undefined);
        if (serviceClientId === undefined) throw bad('service_client_id', 'required');
        const check = await checkNewEndpoint(p.tx, actor, serviceClientId);
        if (check === 'not_found') throw new ProblemError('not_found');
        if (check === 'client_disabled') throw bad('service_client_id', check);
        const scheme = b.signature_scheme ?? 'v2a';
        if (!address || !key) throw new NeedsPreparation({ url: b.url, key: scheme });
        const input = { name: b.name.trim(), serviceClientId, scheme, subscriptions };
        const endpoint = await insertEndpoint(p.tx, deps, actor, input, address, key.id);
        return { status: 201, body: { endpoint, signing_secret: null } };
      });
      return sendKeyResult(reply, r);
    }),
  );

  interface ChangeBody {
    name?: string;
    url?: string;
    subscriptions?: WebhookSubscription[];
  }
  type ChangeRequest = FastifyRequest<{ Params: { id: string }; Body: ChangeBody }>;
  app.patch<{ Params: { id: string }; Body: ChangeBody }>(
    `${BASE}/:id`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: NOTHING,
          properties: { name: NAME, url: URL_TEXT, subscriptions: subscriptionsBody },
        },
        response: { 200: endpointSchema },
      },
    },
    answering(async (req: ChangeRequest, reply) => {
      const r = await write<WebhookEndpointView>(req, async (p, { address }) => {
        const actor = await caller(p, req);
        valid(req);
        const b = req.body;
        const subscriptions = b.subscriptions && subscriptionsOf(b.subscriptions);
        const cur = await forChange(p, actor, req);
        if (cur.service_client_status !== 'active') throw bad('service_client_id', 'client_disabled');
        // the address it already has is no change, in whatever form it was typed
        const moves = b.url !== undefined && URL.parse(b.url)?.href !== cur.url;
        if (moves) {
          await stepUp(p, req);
          if (!address) throw new NeedsPreparation({ url: b.url });
        }
        const change = { name: b.name?.trim(), address: moves ? address : undefined, subscriptions };
        return { status: 200, body: await changeEndpoint(p.tx, deps, actor, cur, change) };
      });
      return send(reply, r, r.body, r.body.etag);
    }),
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 200: { type: 'object', required: ['id'], properties: { id: STR } } } } },
    answering(async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const actor = await caller(p, req);
        const cur = await forChange(p, actor, req);
        await deleteEndpoint(p.tx, deps, actor, cur);
        return { status: 200, body: { id: cur.id } };
      });
      return send(reply, r, r.body);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/rotate-key`,
    { schema: { response: { 200: keyResultSchema } } },
    answering(async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const r = await write<KeyResult>(req, async (p, { key }) => {
        const actor = await caller(p, req);
        await stepUp(p, req);
        const cur = await forChange(p, actor, req);
        if (cur.service_client_status !== 'active') throw bad('service_client_id', 'client_disabled');
        if (overlapActive(cur)) throw new ProblemError('key_overlap_active');
        if (!key) throw new NeedsPreparation({ key: cur.signature_scheme });
        const endpoint = await rotateKey(p.tx, deps, actor, cur, key.id);
        return { status: 200, body: { endpoint, signing_secret: null } };
      });
      return sendKeyResult(reply, r);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/previous-key/revoke`,
    { schema: { response: { 200: endpointSchema } } },
    answering(async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const actor = await caller(p, req);
        const cur = await forChange(p, actor, req);
        return { status: 200, body: await endOverlap(p.tx, deps, actor, cur) };
      });
      return send(reply, r, r.body, r.body.etag);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/enable`,
    { schema: { response: { 200: endpointSchema } } },
    answering(async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const actor = await caller(p, req);
        const cur = await forChange(p, actor, req);
        if (cur.service_client_status !== 'active') throw bad('service_client_id', 'client_disabled');
        return { status: 200, body: await enableEndpoint(p.tx, deps, actor, cur) };
      });
      return send(reply, r, r.body, r.body.etag);
    }),
  );
}
