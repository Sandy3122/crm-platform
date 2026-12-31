// WhatsApp settings API (M4-10; PADR-081 items 2, 3, 7 and 9, PADR-035, 031, 013): the tenant's Gallabox
// connections with their health and Locations, the asynchronous admin writes (connect, pause, resume, rotate the webhook
// token, remove) and their request status, the connection checklist, which connection sends for a Location, the
// template list with why a template is blocked and how many sends wait on it, the staff action that sets a template's
// platform category, and the contact-time windows and tenant default. snake_case, problem+json errors,
// Idempotency-Key on every write.
//
// Who may do what: `integrations.view` for reads, `integrations.manage` for writes, both tenant-wide (no new
// permission). The permission is checked before the body is validated (403 either way). Another tenant's connection,
// request, template or Location, an unknown id and a malformed id answer the same 404 (RLS hides the other tenant's rows;
// a malformed id never reaches SQL).
//
// The admin writes are asynchronous (see src/platform/messaging/settings.ts for why): the route answers 202 with the
// request (`pending`); `GET .../requests/{id}` says `done` or `failed` with one fixed code (`keys_refused`,
// `channel_unavailable`, `provider_failed`, `invalid_input`, `not_found`). A connect's key pair goes to the secret store
// (with the number to display) and nowhere else: no response, row, work item, audit row or log line holds it. Without a
// secret store or a public base URL (the webhook address) a connect, rotate or remove answers 503
// `database_unavailable` ("Service not ready"), as the Unite routes do: no new Problem code. Refusals of the data are
// 400 `bad_request` with an errors[] code (`no_webhook`, `idempotency_key_used`, `out_of_bounds`).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { ChecklistItem, ContactWindow } from '../../platform/db/schema.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  CHECKLIST_ITEMS,
  type ChecklistEntry,
  CONTACT_TIME_PREFERENCES,
  CONTACT_WINDOWS,
  type ConnectionRequestKind,
  type ConnectionRequestView,
  type ContactTimePreference,
  chatLeadsOn,
  connectionSecretRefs,
  createConnectionRequest,
  GALLABOX_REGIONS,
  GALLABOX_SECRET_PURPOSE,
  type GallaboxRegion,
  gallaboxStoredRegion,
  getChecklist,
  getConnectionRequest,
  getSettingsConnection,
  type LocationLink,
  type LocationWindows,
  listConnectionRequests,
  listLocationLinks,
  listSettingsConnections,
  listSettingsTemplates,
  locationWindows,
  lockLiveConnection,
  RequestKeyUsed,
  type SettingsConnection,
  type SettingsTemplate,
  setChatLeads,
  setChecklistItem,
  setGallaboxStoredRegion,
  setLocationConnection,
  setLocationWindow,
  setTemplatePlatformCategory,
  setTenantDefaultPreference,
  tenantDefaultPreference,
  unsetLocationConnection,
  windowInBounds,
  windowsInOrder,
} from '../../platform/messaging/index.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { lockLocation } from '../scheduling/index.ts';
import { refuseInSandbox } from './clinic-only.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/integrations/whatsapp';
const UNAVAILABLE = 'database_unavailable' as const;
const DEFAULT_LIMIT = 50;

const NOTHING = { not: {} } as const;
const TEXT = (max: number) => ({ type: 'string', minLength: 1, maxLength: max }) as const;
const PROVIDER_ID = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,255}$' } as const;
const S = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;
const INT = { type: 'integer' } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;

const healthSchema = {
  type: ['object', 'null'],
  required: ['quality_rating', 'tier', 'broadcast_limit', 'unhealthy', 'needs_rotation', 'last_checked_at'],
  properties: {
    quality_rating: NS,
    tier: NS,
    broadcast_limit: { type: ['integer', 'null'] },
    unhealthy: { type: 'boolean' },
    needs_rotation: { type: 'boolean' },
    last_checked_at: NS,
  },
} as const;
const connectionProps = {
  id: S,
  provider: S,
  status: S,
  display_phone: S,
  account_id: S,
  channel_id: S,
  last_event_at: NS,
  created_at: S,
  health: healthSchema,
  location_ids: { type: 'array', items: S },
  checklist_confirmed: INT,
  checklist_total: INT,
  checklist_complete: { type: 'boolean' },
  waiting_for_template: { type: 'boolean' },
  region: { enum: [...GALLABOX_REGIONS] },
} as const;
const connectionSchema = obj(connectionProps);
const requestSchema = obj({
  id: S,
  kind: S,
  connection_id: NS,
  status: S,
  error_code: NS,
  created_at: S,
  updated_at: S,
  completed_at: NS,
});
const checklistEntrySchema = obj({
  item: S,
  confirmed: { type: 'boolean' },
  confirmed_by: NS,
  confirmed_at: NS,
});
const checklistSchema = obj({
  connection_id: S,
  complete: { type: 'boolean' },
  items: { type: 'array', items: checklistEntrySchema },
});
const detailSchema = obj({
  ...connectionProps,
  checklist: { type: 'array', items: checklistEntrySchema },
  latest_request: { anyOf: [requestSchema, { type: 'null' }] },
});
const linkSchema = obj({ location_id: S, connection_id: NS, created_at: NS });
const templateSchema = obj({
  id: S,
  connection_id: S,
  name: S,
  language: S,
  platform_category: S,
  provider_category: S,
  effective_category: S,
  status: S,
  awaiting_platform_category: { type: 'boolean' },
  sendable: { type: 'boolean' },
  blocked_reason: NS,
  open_sends: INT,
  affected_bookings: INT,
  last_synced_at: NS,
  updated_at: S,
});
const rangeSchema = obj({ start_minute: INT, end_minute: INT });
const windowsSchema = obj({ morning: rangeSchema, afternoon: rangeSchema, evening: rangeSchema });
const locationWindowsSchema = obj({ location_id: S, windows: windowsSchema });
const contactTimeSchema = obj({
  default_preference: S,
  locations: { type: 'array', items: locationWindowsSchema },
});
const list = (item: object) => obj({ data: { type: 'array', items: item } });
const page = (item: object) => obj({ data: { type: 'array', items: item }, next_cursor: NS });

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/**
 * A list of fields: the secret reference, the token digest and the webhook id are never selected for a response.
 * `region` (M15-S8) is read from the stored key pair by the caller; only that one field leaves it.
 */
const presentConnection = (c: SettingsConnection, region: GallaboxRegion = 'default') => ({
  id: c.id,
  provider: c.provider,
  status: c.status,
  display_phone: c.displayPhone,
  account_id: c.accountId,
  channel_id: c.channelId,
  last_event_at: iso(c.lastEventAt),
  created_at: iso(c.createdAt) as string,
  health: c.health
    ? {
        quality_rating: c.health.qualityRating,
        tier: c.health.tier,
        broadcast_limit: c.health.broadcastLimit,
        unhealthy: c.health.unhealthy,
        needs_rotation: c.health.needsRotation,
        last_checked_at: iso(c.health.lastCheckedAt),
      }
    : null,
  location_ids: [...c.locationIds],
  checklist_confirmed: c.checklistConfirmed,
  checklist_total: c.checklistTotal,
  checklist_complete: c.checklistConfirmed === c.checklistTotal,
  waiting_for_template: c.waitingForTemplate,
  region,
});
const presentRequest = (r: ConnectionRequestView) => ({
  id: r.id,
  kind: r.kind,
  connection_id: r.connectionId,
  status: r.status,
  error_code: r.errorCode,
  created_at: iso(r.createdAt) as string,
  updated_at: iso(r.updatedAt) as string,
  completed_at: iso(r.completedAt),
});
const presentEntry = (e: ChecklistEntry) => ({
  item: e.item,
  confirmed: e.confirmed,
  confirmed_by: e.confirmedBy,
  confirmed_at: iso(e.confirmedAt),
});
const presentChecklist = (connectionId: string, items: ChecklistEntry[]) => ({
  connection_id: connectionId,
  complete: items.every((i) => i.confirmed),
  items: items.map(presentEntry),
});
const presentLink = (l: LocationLink) => ({
  location_id: l.locationId,
  connection_id: l.connectionId,
  created_at: iso(l.createdAt),
});
const presentTemplate = (t: SettingsTemplate) => ({
  id: t.id,
  connection_id: t.connectionId,
  name: t.name,
  language: t.language,
  platform_category: t.platformCategory,
  provider_category: t.providerCategory,
  effective_category: t.effectiveCategory,
  status: t.status,
  awaiting_platform_category: t.awaitingPlatformCategory,
  sendable: t.blockedReason === null,
  blocked_reason: t.blockedReason,
  open_sends: t.openSends,
  affected_bookings: t.affectedBookings,
  last_synced_at: iso(t.lastSyncedAt),
  updated_at: iso(t.updatedAt) as string,
});
const presentWindows = (locationId: string, w: LocationWindows) => ({
  location_id: locationId,
  windows: Object.fromEntries(
    CONTACT_WINDOWS.map((k) => [k, { start_minute: w[k].start, end_minute: w[k].end }]),
  ),
});

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export interface WhatsAppRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  secrets: SecretStore | undefined;
  /** the public https base URL of this platform (CRM_PUBLIC_BASE_URL): the webhook address of a connection */
  publicBaseUrl: string | undefined;
  /**
   * Whether this process serves the Gallabox webhook receiver (CRM_WEBHOOK_PARK_KEY set, M4 review H4): without it a
   * connect would register a webhook at an address that answers 404, so connect, rotate and remove answer 503. The
   * composition root always passes the real value; absent means the caller mounted the receiver itself (tests).
   */
  webhookReceiver?: boolean;
}

export function registerWhatsAppSettingsRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: WhatsAppRouteDeps,
): void {
  const { clock, registry } = deps;

  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: String(req.id),
  });
  const memberOf = (p: PipelineContext) => (p.principal.kind === 'membership' ? p.principal.id : undefined);
  /** Permission (403) first, then the body (400). */
  async function writer(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  };
  const idempotencyKeyOf = (req: FastifyRequest): string => String(req.headers['idempotency-key'] ?? '');
  /** The provider can be reached for a connection only with a secret store and the webhook's base address. */
  const providerReady = (): SecretStore => {
    if (!deps.secrets || !deps.publicBaseUrl || deps.webhookReceiver === false)
      throw new ProblemError(UNAVAILABLE);
    return deps.secrets;
  };
  const connectionOr404 = async (p: PipelineContext, id: string) =>
    (await getSettingsConnection(p.tx, id)) ?? notFound();
  const liveOr404 = async (p: PipelineContext, id: string) =>
    (await lockLiveConnection(p.tx, id)) ?? notFound();
  const locationOr404 = async (p: PipelineContext, id: string) =>
    (isUuid(id) ? ((await lockLocation(p.tx, id)) ?? notFound()) : notFound()).id;
  /** M15-S8: the Gallabox region of each connection, from its stored key pair (`default` without a secret store). */
  async function regionsOf(p: PipelineContext, ids: readonly string[]): Promise<Map<string, GallaboxRegion>> {
    const out = new Map<string, GallaboxRegion>();
    const secrets = deps.secrets;
    if (!secrets) return out;
    for (const [id, ref] of await connectionSecretRefs(p.tx, ids))
      out.set(id, await gallaboxStoredRegion(secrets, ref, p.tx.tenantId));
    return out;
  }

  async function queue(
    req: FastifyRequest,
    p: PipelineContext,
    kind: ConnectionRequestKind,
    extra: { connectionId?: string; secretRef?: string; accountId?: string; channelId?: string },
  ): Promise<ConnectionRequestView> {
    const member = memberOf(p);
    let view: ConnectionRequestView;
    try {
      view = await createConnectionRequest(p.tx, registry, clock, {
        kind,
        idempotencyKey: idempotencyKeyOf(req),
        correlationId: String(req.id),
        ...(member !== undefined ? { membershipId: member } : {}),
        ...extra,
      });
    } catch (e) {
      if (e instanceof RequestKeyUsed) throw refuse('idempotency-key', 'idempotency_key_used');
      throw e;
    }
    await audit(p.tx, {
      ...actorOf(req, p),
      action: `integration.whatsapp.${kind}_requested`,
      entityType: 'connection_request',
      entityId: view.id,
      data: extra.connectionId !== undefined ? { connection_id: extra.connectionId } : {},
    });
    return view;
  }

  // ---- connections ------------------------------------------------------------------------------------------------

  app.get(
    `${BASE}/connections`,
    { schema: { response: { 200: list(connectionSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const rows = await listSettingsConnections(p.tx);
        const regions = await regionsOf(
          p,
          rows.map((c) => c.id),
        );
        return { data: rows.map((c) => presentConnection(c, regions.get(c.id))) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/connections/:id`,
    { schema: { response: { 200: detailSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const c = await connectionOr404(p, req.params.id);
        const latest = (await listConnectionRequests(p.tx, { connectionId: c.id, limit: 1 }))[0];
        return {
          ...presentConnection(c, (await regionsOf(p, [c.id])).get(c.id)),
          checklist: (await getChecklist(p.tx, c.id)).map(presentEntry),
          latest_request: latest ? presentRequest(latest) : null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Body: {
      account_id: string;
      channel_id: string;
      api_key: string;
      api_secret: string;
      display_phone: string;
      region?: GallaboxRegion;
    };
  }>(
    `${BASE}/connections`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['account_id', 'channel_id', 'api_key', 'api_secret', 'display_phone'],
          additionalProperties: NOTHING,
          properties: {
            account_id: PROVIDER_ID,
            channel_id: PROVIDER_ID,
            api_key: TEXT(500),
            api_secret: TEXT(500),
            display_phone: TEXT(50),
            region: { enum: [...GALLABOX_REGIONS] },
          },
        },
        response: { 202: requestSchema },
      },
    },
    async (req, reply) => {
      const write = async (p: PipelineContext) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        const secrets = providerReady();
        const b = req.body;
        // the pair (and the number to display) as one secret, in the shape the Gallabox client reads
        const ref = await secrets.put(
          p.tx.tenantId,
          GALLABOX_SECRET_PURPOSE,
          JSON.stringify({
            apiKey: b.api_key,
            apiSecret: b.api_secret,
            displayPhone: b.display_phone,
            region: b.region ?? 'default',
          }),
        );
        stored.push({ ref, secrets, tenantId: p.tx.tenantId });
        const view = await queue(req, p, 'connect', {
          secretRef: ref,
          accountId: b.account_id,
          channelId: b.channel_id,
        });
        return { status: 202, body: presentRequest(view) };
      };
      // Every secret this request stored is removed on ANY failure: in the write's transaction, at its commit or in the
      // idempotency bookkeeping after it (M4 review L5). If the write ran more than once (a retried transaction), only
      // the secret the committed request names is kept.
      const stored: { ref: SecretRef; secrets: SecretStore; tenantId: string }[] = [];
      let r: Awaited<ReturnType<typeof pipeline.runWrite<ReturnType<typeof presentRequest>>>>;
      try {
        r = await pipeline.runWrite(req, write);
      } catch (e) {
        for (const s of stored) await s.secrets.remove(s.ref, s.tenantId).catch(() => undefined);
        throw e;
      }
      for (const s of stored.slice(0, -1)) await s.secrets.remove(s.ref, s.tenantId).catch(() => undefined);
      return send(reply, r);
    },
  );

  // M15-S8: the Gallabox region of a live connection. Only the stored key pair changes (rewritten in place); the next call
  // to Gallabox, the template sync and the health check included, uses it. No provider call here, so it answers at once.
  app.patch<{ Params: { id: string }; Body: { region: GallaboxRegion } }>(
    `${BASE}/connections/:id`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['region'],
          additionalProperties: NOTHING,
          properties: { region: { enum: [...GALLABOX_REGIONS] } },
        },
        response: { 200: connectionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const c = await liveOr404(p, req.params.id);
        if (!deps.secrets) throw new ProblemError(UNAVAILABLE);
        const ref = (await connectionSecretRefs(p.tx, [c.id])).get(c.id) ?? notFound();
        await setGallaboxStoredRegion(deps.secrets, ref, p.tx.tenantId, req.body.region);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.region_set',
          entityType: 'whatsapp_connection',
          entityId: c.id,
          data: { region: req.body.region },
        });
        const view = (await getSettingsConnection(p.tx, c.id)) ?? notFound();
        return { status: 200, body: presentConnection(view, req.body.region) };
      });
      return send(reply, r);
    },
  );

  for (const [path, kind] of [
    ['pause', 'pause'],
    ['resume', 'resume'],
    ['rotate-token', 'rotate'],
    ['remove', 'remove'],
  ] as const) {
    app.post<{ Params: { id: string } }>(
      `${BASE}/connections/:id/${path}`,
      { schema: { response: { 202: requestSchema } } },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          if (kind === 'rotate') await refuseInSandbox(p.tx);
          const c = await liveOr404(p, req.params.id);
          if (kind === 'rotate' || kind === 'remove') providerReady();
          if (kind === 'rotate' && !c.hasWebhook) throw refuse('connection', 'no_webhook');
          const view = await queue(req, p, kind, { connectionId: c.id });
          return { status: 202, body: presentRequest(view) };
        });
        return send(reply, r);
      },
    );
  }

  // ---- requests ---------------------------------------------------------------------------------------------------

  app.get<{ Querystring: { connection_id?: string; limit?: number; cursor?: string } }>(
    `${BASE}/requests`,
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connection_id: TEXT(64),
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: TEXT(200),
          },
        },
        response: { 200: page(requestSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const q = req.query;
        if (q.connection_id !== undefined && !isUuid(q.connection_id))
          throw refuse('connection_id', 'invalid');
        let before: string | undefined;
        if (q.cursor !== undefined) {
          before = Buffer.from(q.cursor, 'base64url').toString('utf8');
          if (!isUuid(before)) throw refuse('cursor', 'invalid');
        }
        const limit = q.limit ?? DEFAULT_LIMIT;
        const rows = await listConnectionRequests(p.tx, {
          limit: limit + 1,
          ...(q.connection_id !== undefined ? { connectionId: q.connection_id } : {}),
          ...(before !== undefined ? { before } : {}),
        });
        const kept = rows.slice(0, limit);
        const last = kept[kept.length - 1];
        return {
          data: kept.map(presentRequest),
          next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/requests/:id`,
    { schema: { response: { 200: requestSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return presentRequest((await getConnectionRequest(p.tx, req.params.id)) ?? notFound());
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // ---- the checklist (PADR-081 item 9) ----------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    `${BASE}/connections/:id/checklist`,
    { schema: { response: { 200: checklistSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const c = await connectionOr404(p, req.params.id);
        return presentChecklist(c.id, await getChecklist(p.tx, c.id));
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.put<{ Params: { id: string; item: string }; Body: { confirmed: boolean } }>(
    `${BASE}/connections/:id/checklist/:item`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['confirmed'],
          additionalProperties: NOTHING,
          properties: { confirmed: { type: 'boolean' } },
        },
        response: { 200: checklistSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const c = await liveOr404(p, req.params.id);
        const item = req.params.item as ChecklistItem;
        if (!CHECKLIST_ITEMS.includes(item)) notFound();
        await setChecklistItem(p.tx, clock, c.id, item, req.body.confirmed, memberOf(p) ?? null);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: req.body.confirmed
            ? 'integration.whatsapp.checklist_confirmed'
            : 'integration.whatsapp.checklist_withdrawn',
          entityType: 'whatsapp_connection',
          entityId: c.id,
          data: { item },
        });
        return { status: 200, body: presentChecklist(c.id, await getChecklist(p.tx, c.id)) };
      });
      return send(reply, r);
    },
  );

  // ---- which connection sends for a Location ----------------------------------------------------------------------

  app.get(`${BASE}/locations`, { schema: { response: { 200: list(linkSchema) } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return { data: (await listLocationLinks(p.tx)).map(presentLink) };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.put<{ Params: { locationId: string }; Body: { connection_id: string } }>(
    `${BASE}/locations/:locationId`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['connection_id'],
          additionalProperties: NOTHING,
          properties: { connection_id: TEXT(64) },
        },
        response: { 200: linkSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        // the connection first, then the Location (one lock order for every map write)
        const c = await liveOr404(p, req.body.connection_id);
        const locationId = await locationOr404(p, req.params.locationId);
        const link = await setLocationConnection(p.tx, locationId, c.id);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.location_set',
          entityType: 'location',
          entityId: locationId,
          data: { connection_id: c.id },
        });
        return { status: 200, body: presentLink(link) };
      });
      return send(reply, r);
    },
  );

  app.delete<{ Params: { locationId: string } }>(
    `${BASE}/locations/:locationId`,
    { schema: { response: { 200: linkSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const locationId = await locationOr404(p, req.params.locationId);
        const had = await unsetLocationConnection(p.tx, locationId);
        if (had)
          await audit(p.tx, {
            ...actorOf(req, p),
            action: 'integration.whatsapp.location_unset',
            entityType: 'location',
            entityId: locationId,
          });
        return { status: 200, body: { location_id: locationId, connection_id: null, created_at: null } };
      });
      return send(reply, r);
    },
  );

  // ---- templates --------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    `${BASE}/connections/:id/templates`,
    { schema: { response: { 200: list(templateSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const c = await connectionOr404(p, req.params.id);
        return { data: (await listSettingsTemplates(p.tx, c.id)).map(presentTemplate) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string }; Body: { platform_category: 'transactional' | 'marketing' } }>(
    `${BASE}/templates/:id/platform-category`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['platform_category'],
          additionalProperties: NOTHING,
          properties: { platform_category: { enum: ['transactional', 'marketing'] } },
        },
        response: { 200: templateSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        // only a template the sync registered blocked (the rule is in the platform function and a trigger)
        const t =
          (await setTemplatePlatformCategory(
            p.tx,
            registry,
            clock,
            req.params.id,
            req.body.platform_category,
            String(req.id),
          )) ?? notFound();
        if (t === 'not_awaiting') throw refuse('template', 'not_awaiting_category');
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.template_category_set',
          entityType: 'whatsapp_template',
          entityId: t.id,
          data: { platform_category: t.platformCategory },
        });
        return { status: 200, body: presentTemplate(t) };
      });
      return send(reply, r);
    },
  );

  // ---- leads from new chats (M15-S7, PADR-105 decision 10; on by default) -------------------------------------------

  const chatLeadsSchema = obj({ make_leads: { type: 'boolean' } });
  app.get(`${BASE}/chat-leads`, { schema: { response: { 200: chatLeadsSchema } } }, async (req, reply) => {
    const { body, mayManage } = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return { body: { make_leads: await chatLeadsOn(p.tx) }, mayManage: await p.access.can(MANAGE) };
    });
    // the standard `Allow` header says whether this person may switch it (the page draws it read-only otherwise)
    return reply
      .header('allow', mayManage ? 'GET, PUT' : 'GET')
      .header('cache-control', 'no-store')
      .send(body);
  });

  app.put<{ Body: { make_leads: boolean } }>(
    `${BASE}/chat-leads`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['make_leads'],
          additionalProperties: NOTHING,
          properties: { make_leads: { type: 'boolean' } },
        },
        response: { 200: chatLeadsSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const v = await setChatLeads(p.tx, clock, req.body.make_leads, memberOf(p) ?? null);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.chat_leads_set',
          entityType: 'parameter',
          data: { make_leads: req.body.make_leads, version: v.version },
        });
        return { status: 200, body: { make_leads: req.body.make_leads } };
      });
      return send(reply, r);
    },
  );

  // ---- contact-time windows and the tenant default (PADR-035) -----------------------------------------------------

  const contactTimeBody = async (p: PipelineContext) => {
    const locations = await p.tx.db.selectFrom('platform.location').select('id').orderBy('id').execute();
    const out = [];
    for (const l of locations) out.push(presentWindows(l.id, await locationWindows(p.tx, l.id)));
    return { default_preference: await tenantDefaultPreference(p.tx), locations: out };
  };

  app.get(
    `${BASE}/contact-time`,
    { schema: { response: { 200: contactTimeSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return contactTimeBody(p);
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.put<{ Body: { preference: ContactTimePreference } }>(
    `${BASE}/contact-time/default`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['preference'],
          additionalProperties: NOTHING,
          properties: { preference: { enum: [...CONTACT_TIME_PREFERENCES] } },
        },
        response: { 200: contactTimeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const v = await setTenantDefaultPreference(p.tx, clock, req.body.preference, memberOf(p) ?? null);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.contact_time_default_set',
          entityType: 'parameter',
          data: { preference: req.body.preference, version: v.version },
        });
        return { status: 200, body: await contactTimeBody(p) };
      });
      return send(reply, r);
    },
  );

  const rangeBody = {
    type: 'object',
    required: ['start_minute', 'end_minute'],
    additionalProperties: NOTHING,
    properties: {
      start_minute: { type: 'integer', minimum: 0, maximum: 1440 },
      end_minute: { type: 'integer', minimum: 0, maximum: 1440 },
    },
  } as const;
  app.put<{
    Params: { locationId: string };
    Body: Partial<Record<ContactWindow, { start_minute: number; end_minute: number }>>;
  }>(
    `${BASE}/contact-time/locations/:locationId`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: NOTHING,
          properties: { morning: rangeBody, afternoon: rangeBody, evening: rangeBody },
        },
        response: { 200: locationWindowsSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const locationId = await locationOr404(p, req.params.locationId);
        for (const w of CONTACT_WINDOWS) {
          const v = req.body[w];
          if (v && !windowInBounds(w, { start: v.start_minute, end: v.end_minute }))
            throw refuse(w, 'out_of_bounds');
        }
        // the windows after this change must not overlap (each other window keeps its current range)
        const current = await locationWindows(p.tx, locationId);
        const next = Object.fromEntries(
          CONTACT_WINDOWS.map((w) => {
            const v = req.body[w];
            return [w, v ? { start: v.start_minute, end: v.end_minute } : current[w]];
          }),
        ) as unknown as LocationWindows;
        if (!windowsInOrder(next)) throw refuse('windows', 'windows_overlap');
        for (const w of CONTACT_WINDOWS) {
          const v = req.body[w];
          if (v)
            await setLocationWindow(p.tx, clock, locationId, w, { start: v.start_minute, end: v.end_minute });
        }
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.whatsapp.contact_time_windows_set',
          entityType: 'location',
          entityId: locationId,
          data: { windows: CONTACT_WINDOWS.filter((w) => req.body[w] !== undefined) },
        });
        return { status: 200, body: presentWindows(locationId, await locationWindows(p.tx, locationId)) };
      });
      return send(reply, r);
    },
  );
}
