// Unite connection admin API (M3-05; PADR-079, 015, 037, 061, 013): add a connection, read its health and bound
// Locations, rotate its credential, pause and resume it, bind and unbind Locations, and the visit-type and doctor maps.
// snake_case, problem+json errors, Idempotency-Key on every write (the actions are POST, the map edit PUT: no If-Match),
// cursor paging (default 50, max 200, no totals).
//
// Who may do what: `integrations.view` for reads, `integrations.manage` for writes, both tenant-wide. The permission is
// checked before the body is validated, so a caller without it learns nothing from the body (403 either way).
// Another tenant's connection, Location, visit type or service, an unknown id and a malformed id answer the same 404
// (row level security hides the other tenant's rows; a malformed id never reaches SQL).
//
// The credential (app id and key) goes to the secret store and nowhere else: it is in no response (the presenters list
// their fields; the reference is never selected for one), no audit row, no change entry and no log line. Without a
// configured secret store, create and rotate answer 503 `database_unavailable` ("Service not ready"): there is no
// dedicated code and the M3 rule is no new Problem code. Refusals of the data are 400 `bad_request` with an errors[]
// code (`already_exists`, `already_bound`, `live_bookings_exist`), as in the Scheduling routes.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isErasedVisitType } from '../../platform/booking/erasure.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { type ProblemCode, ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import { normaliseSchedule } from '../../platform/unite/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { getService, lockLocation } from '../scheduling/index.ts';
import {
  type AfterRestore,
  type AttentionKind,
  type AttentionRecord,
  afterRestoreOf,
  listAttention,
} from './attention.ts';
import { resolveAttentionByStaff, type StaffResolution } from './attention-resolve.ts';
import { refuseInSandbox } from './clinic-only.ts';
import {
  activeBindingsOf,
  type BindingRecord,
  bindLocation,
  type ConnectionRecord,
  createConnection,
  credentialRefOf,
  type DoctorRecord,
  getConnection,
  type IntegrationCtx,
  listConnections,
  listDoctors,
  listVisitTypes,
  mapVisitType,
  nextSyncAt,
  type Paged,
  requestSyncNow,
  setSyncSchedule,
  touchConnection,
  unbindLocation,
  type VisitTypeRecord,
} from './connections.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/integrations/unite/connections';
const QUEUE = '/v1/integrations/unite/attention';
const ATTENTION_KINDS: readonly AttentionKind[] = [
  'missing',
  'needs_attention',
  'possible_rebooking',
  'unknown_status',
  'bad_time',
  'no_pin',
  'erased_patient',
  'reopened',
  'attendance_reverted',
  'operation_conflict',
  'operation_unknown',
];
const STAFF_RESOLUTIONS: readonly StaffResolution[] = ['dismissed', 'linked', 'confirmed_gone'];
const DEFAULT_LIMIT = 50;
/** The 503 when no secret store is configured (see the header). */
const SECRETS_UNAVAILABLE: ProblemCode = 'database_unavailable';
const SECRET_PURPOSE = 'unite_connection';

// `additionalProperties: false` would be stripped silently by Fastify's validator; a schema nothing matches refuses
// an unknown field with 400 instead
const NOTHING = { not: {} } as const;
const TEXT = (max: number) => ({ type: 'string', minLength: 1, maxLength: max }) as const;
const ID = TEXT(64);
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const PAGING_QUERY = { type: 'object', additionalProperties: false, properties: PAGING } as const;
// `initial_token` is the vendor-issued first bearer of the authorize call (Unite API v0.0.5, 2.1); optional until the sandbox says
const CREDENTIALS = { app_id: TEXT(500), app_key: TEXT(500), initial_token: TEXT(4000) } as const;

const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;
const page = (item: object) =>
  obj({ data: { type: 'array', items: item }, next_cursor: { type: ['string', 'null'] } });
const S = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;

const connectionProps = {
  id: S,
  name: S,
  environment: S,
  state: S,
  health: S,
  consecutive_failures: { type: 'integer' },
  last_success_at: NS,
  last_failure_at: NS,
  fallback_service_id: NS,
  sync_mode: S,
  sync_times: { type: 'array', items: S },
  sync_days: { type: 'array', items: { type: 'integer' } },
  last_manual_sync_at: NS,
  version: { type: 'integer' },
  created_at: S,
  updated_at: S,
} as const;
const connectionSchema = obj(connectionProps);
const bindingSchema = obj({
  id: S,
  connection_id: S,
  location_id: S,
  external_clinic_id: S,
  finance_clinic_id: NS,
  state: S,
  created_at: S,
});
const detailSchema = obj({
  ...connectionProps,
  last_contract_check_at: NS,
  last_contract_check_ok: { type: ['boolean', 'null'] },
  next_sync_at: NS,
  locations: { type: 'array', items: bindingSchema },
});
const visitTypeSchema = obj({ id: S, raw_value: S, service_id: NS, first_seen_at: S, updated_at: S });
const doctorSchema = obj({ id: S, doctor_id: S, external_name: S, resource_id: S, created_at: S });
const attentionBase = obj({
  id: S,
  kind: S,
  state: S,
  resolution: NS,
  appointment_id: S,
  booking_id: NS,
  related_booking_id: NS,
  location_id: S,
  connection_id: S,
  due_at: NS,
  created_at: S,
  resolved_at: NS,
  version: { type: 'integer' },
});
/** `after_restore` is sent only when it applies: it is not in `required`, so a client that knows the older answer goes on */
const attentionSchema = { ...attentionBase, properties: { ...attentionBase.properties, after_restore: S } };

const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());
/** The response of a connection: a list of fields, so the credential reference can never slip into it. */
const presentConnection = (r: ConnectionRecord) => ({
  id: r.id,
  name: r.name,
  environment: r.environment,
  state: r.state,
  health: r.health,
  consecutive_failures: r.consecutive_failures,
  last_success_at: iso(r.last_success_at),
  last_failure_at: iso(r.last_failure_at),
  fallback_service_id: r.fallback_service_id,
  sync_mode: r.sync_mode,
  sync_times: r.sync_times,
  sync_days: r.sync_days,
  last_manual_sync_at: iso(r.last_manual_sync_at),
  version: r.version,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});
const presentBinding = (r: BindingRecord) => ({
  id: r.id,
  connection_id: r.unite_connection_id,
  location_id: r.location_id,
  external_clinic_id: r.external_clinic_id,
  finance_clinic_id: r.finance_clinic_id,
  state: r.state,
  created_at: iso(r.created_at),
});
const presentVisitType = (r: VisitTypeRecord) => ({
  id: r.id,
  // M12-06b-F1: an erasure emptied this text; the row keeps its service (no hash on the screen)
  raw_value: isErasedVisitType(r.raw_value) ? '(erased)' : r.raw_value,
  service_id: r.service_id,
  first_seen_at: iso(r.first_seen_at),
  updated_at: iso(r.updated_at),
});
const presentDoctor = (r: DoctorRecord) => ({
  id: r.id,
  doctor_id: r.doctor_id,
  external_name: r.external_name,
  resource_id: r.resource_id,
  created_at: iso(r.created_at),
});
/** An item of the attention queue: ids and codes only (the table holds nothing else). */
const presentAttention = (r: AttentionRecord, afterRestore?: AfterRestore) => ({
  id: r.id,
  kind: r.kind,
  state: r.state,
  resolution: r.resolution,
  appointment_id: r.appointmentId,
  booking_id: r.bookingId,
  related_booking_id: r.relatedBookingId,
  location_id: r.locationId,
  connection_id: r.connectionId,
  due_at: iso(r.dueAt),
  created_at: iso(r.createdAt),
  resolved_at: iso(r.resolvedAt),
  ...(afterRestore ? { after_restore: afterRestore } : {}),
  version: r.version,
});

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');
function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw refuse('cursor', 'invalid');
  return id;
}
/** The queue's cursor: the last item's time and id (the order is created_at, then id, both descending). */
const encodeAttentionCursor = (r: AttentionRecord) =>
  Buffer.from(`${new Date(r.createdAt).toISOString()}|${r.id}`).toString('base64url');
function decodeAttentionCursor(cursor: string | undefined): { createdAt: Date; id: string } | undefined {
  if (cursor === undefined) return undefined;
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!at || !id || !isUuid(id) || Number.isNaN(Date.parse(at))) throw refuse('cursor', 'invalid');
  return { createdAt: new Date(at), id };
}
const out = <T, U>(p: Paged<T>, present: (r: T) => U) => ({
  data: p.rows.map(present),
  next_cursor: p.next ? encodeCursor(p.next) : null,
});

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what the caller sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export function registerIntegrationRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock; registry: WorkRegistry; secrets: SecretStore | undefined; bus: EventBus },
): void {
  const { clock, registry, secrets, bus } = deps;

  const ctxOf = (req: FastifyRequest, p: PipelineContext): IntegrationCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
      correlationId: String(req.id),
    },
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
  });
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const idOr404 = (id: string): string => (isUuid(id) ? id : notFound());
  const connectionOr404 = async (p: PipelineContext, id: string, lock = false) =>
    (await getConnection(p.tx, idOr404(id), lock)) ?? notFound();
  const store = (): SecretStore =>
    secrets ??
    (() => {
      throw new ProblemError(SECRETS_UNAVAILABLE);
    })();
  const credentialOf = (b: { app_id: string; app_key: string; initial_token?: string }) =>
    JSON.stringify({
      app_id: b.app_id,
      app_key: b.app_key,
      ...(b.initial_token ? { initial_token: b.initial_token } : {}),
    });

  /** Permission (403) first, then the body (400): a caller without the right learns nothing from the body. */
  async function writer(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  };

  // ---- connections ------------------------------------------------------------------------------------------------

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    BASE,
    { schema: { querystring: PAGING_QUERY, response: { 200: page(connectionSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return out(
          await listConnections(p.tx, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentConnection,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Body: {
      name: string;
      environment: 'sandbox' | 'production';
      app_id: string;
      app_key: string;
      initial_token?: string;
    };
  }>(
    BASE,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'environment', 'app_id', 'app_key'],
          additionalProperties: NOTHING,
          properties: { name: TEXT(120), environment: { enum: ['sandbox', 'production'] }, ...CREDENTIALS },
        },
        response: { 201: connectionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        const secretStore = store();
        const b = req.body;
        const ref = await secretStore.put(p.tx.tenantId, SECRET_PURPOSE, credentialOf(b));
        try {
          const conn = await createConnection(ctxOf(req, p), {
            name: b.name,
            environment: b.environment,
            credentialRef: ref,
          });
          return { status: 201, body: presentConnection(conn) };
        } catch (e) {
          // nothing was stored: the secret goes too (best effort; an orphaned value holds no reference to it)
          await secretStore.remove(ref, p.tx.tenantId).catch(() => undefined);
          throw e;
        }
      });
      return send(reply, r);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 200: detailSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const conn = await connectionOr404(p, req.params.id);
        return {
          ...presentConnection(conn),
          last_contract_check_at: iso(conn.last_contract_check_at),
          last_contract_check_ok: conn.last_contract_check_ok,
          next_sync_at: iso(await nextSyncAt(p.tx, conn)),
          locations: (await activeBindingsOf(p.tx, conn.id)).map(presentBinding),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string }; Body: { app_id: string; app_key: string; initial_token?: string } }>(
    `${BASE}/:id/credentials`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['app_id', 'app_key'],
          additionalProperties: NOTHING,
          properties: CREDENTIALS,
        },
        response: { 200: connectionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        const conn = await connectionOr404(p, req.params.id, true);
        const secretStore = store();
        const ref = await credentialRefOf(p.tx, conn.id);
        const row = await touchConnection(ctxOf(req, p), conn.id, 'integration.unite.credential_rotated');
        // last: the version and its audit row are written first, so a failed rotation leaves the old value in place
        await secretStore.rotate(ref as SecretRef, credentialOf(req.body), p.tx.tenantId);
        return { status: 200, body: presentConnection(row) };
      });
      return send(reply, r);
    },
  );

  for (const [action, set] of [
    ['pause', { health: 'paused' }],
    ['resume', { health: 'healthy', consecutive_failures: 0 }],
  ] as const) {
    app.post<{ Params: { id: string } }>(
      `${BASE}/:id/${action}`,
      { schema: { response: { 200: connectionSchema } } },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          const conn = await connectionOr404(p, req.params.id, true);
          const row = await touchConnection(ctxOf(req, p), conn.id, `integration.unite.${action}d`, set);
          return { status: 200, body: presentConnection(row) };
        });
        return send(reply, r);
      },
    );
  }

  // ---- when the connection is synced (M3-19) ----------------------------------------------------------------------

  app.post<{ Params: { id: string }; Body: { mode: string; times?: string[]; days?: number[] } }>(
    `${BASE}/:id/sync-schedule`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['mode'],
          additionalProperties: NOTHING,
          properties: {
            mode: { enum: ['continuous', 'scheduled', 'manual'] },
            times: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 5 } },
            days: { type: 'array', maxItems: 7, items: { type: 'integer', minimum: 1, maximum: 7 } },
          },
        },
        response: { 200: connectionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const conn = await connectionOr404(p, req.params.id, true);
        const checked = normaliseSchedule(req.body);
        if (!checked.ok) throw refuse(checked.refusal.field, checked.refusal.code);
        const row = await setSyncSchedule(ctxOf(req, p), conn.id, checked.schedule);
        return { status: 200, body: presentConnection(row) };
      });
      return send(reply, r);
    },
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/sync-now`,
    { schema: { response: { 200: connectionSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const conn = await connectionOr404(p, req.params.id, true);
        const row = await requestSyncNow(ctxOf(req, p), conn);
        return { status: 200, body: presentConnection(row) };
      });
      return send(reply, r);
    },
  );

  // ---- bindings ---------------------------------------------------------------------------------------------------

  /** A Location of this tenant, locked: unknown, malformed and other tenants' answer 404. */
  const locationOr404 = async (p: PipelineContext, id: string) =>
    ((await lockLocation(p.tx, idOr404(id))) ?? notFound()).id;

  app.post<{
    Params: { id: string };
    Body: { location_id: string; external_clinic_id: string; finance_clinic_id?: string };
  }>(
    `${BASE}/:id/bind`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['location_id', 'external_clinic_id'],
          additionalProperties: NOTHING,
          properties: { location_id: ID, external_clinic_id: TEXT(100), finance_clinic_id: TEXT(100) },
        },
        response: { 201: bindingSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        // the connection first, then the Location: every bind and unbind takes the locks in this order
        const conn = await connectionOr404(p, req.params.id, true);
        const locationId = await locationOr404(p, req.body.location_id);
        const row = await bindLocation(ctxOf(req, p), conn.id, {
          locationId,
          externalClinicId: req.body.external_clinic_id,
          financeClinicId: req.body.finance_clinic_id,
        });
        return { status: 201, body: presentBinding(row) };
      });
      return send(reply, r);
    },
  );

  app.post<{ Params: { id: string }; Body: { location_id: string; cutover_confirmed: true } }>(
    `${BASE}/:id/unbind`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['location_id', 'cutover_confirmed'],
          additionalProperties: NOTHING,
          properties: { location_id: ID, cutover_confirmed: { const: true } },
        },
        response: { 200: bindingSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const conn = await connectionOr404(p, req.params.id, true);
        const locationId = await locationOr404(p, req.body.location_id);
        const row = (await unbindLocation(ctxOf(req, p), conn.id, locationId)) ?? notFound();
        return { status: 200, body: presentBinding(row) };
      });
      return send(reply, r);
    },
  );

  // ---- visit types and doctors ------------------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/:id/visit-types`,
    { schema: { querystring: PAGING_QUERY, response: { 200: page(visitTypeSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const conn = await connectionOr404(p, req.params.id);
        return out(
          await listVisitTypes(p.tx, conn.id, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentVisitType,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.put<{ Params: { id: string; visitTypeId: string }; Body: { service_id: string | null } }>(
    `${BASE}/:id/visit-types/:visitTypeId`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['service_id'],
          additionalProperties: NOTHING,
          properties: { service_id: { anyOf: [ID, { type: 'null' }] } },
        },
        response: { 200: visitTypeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const conn = await connectionOr404(p, req.params.id, true);
        const visitTypeId = idOr404(req.params.visitTypeId);
        const sid = req.body.service_id;
        const serviceId = sid === null ? null : ((await getService(p.tx, idOr404(sid))) ?? notFound()).id;
        const row = (await mapVisitType(ctxOf(req, p), conn.id, visitTypeId, serviceId)) ?? notFound();
        return { status: 200, body: presentVisitType(row) };
      });
      return send(reply, r);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/:id/doctors`,
    { schema: { querystring: PAGING_QUERY, response: { 200: page(doctorSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const conn = await connectionOr404(p, req.params.id);
        return out(
          await listDoctors(p.tx, conn.id, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentDoctor,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  // ---- the attention queue (M3-13; PADR-046) ----------------------------------------------------------------------

  app.get<{
    Querystring: {
      state?: 'open' | 'resolved';
      kind?: AttentionKind;
      location_id?: string;
      limit?: number;
      cursor?: string;
    };
  }>(
    QUEUE,
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            state: { type: 'string', enum: ['open', 'resolved'] },
            kind: { type: 'string', enum: [...ATTENTION_KINDS] },
            location_id: ID,
            ...PAGING,
          },
        },
        response: { 200: page(attentionSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const q = req.query;
        if (q.location_id !== undefined && !isUuid(q.location_id)) throw refuse('location_id', 'invalid');
        const limit = q.limit ?? DEFAULT_LIMIT;
        const rows = await listAttention(p.tx, {
          state: q.state,
          kind: q.kind,
          locationIds: q.location_id === undefined ? undefined : [q.location_id],
          limit: limit + 1,
          after: decodeAttentionCursor(q.cursor),
        });
        const kept = rows.slice(0, limit);
        const last = kept[kept.length - 1];
        const marks = await afterRestoreOf(
          p.tx,
          kept.map((r) => r.id),
        );
        return {
          data: kept.map((r) => presentAttention(r, marks.get(r.id))),
          next_cursor: rows.length > limit && last ? encodeAttentionCursor(last) : null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string }; Body: { resolution: StaffResolution } }>(
    `${QUEUE}/:id/resolve`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['resolution'],
          additionalProperties: NOTHING,
          properties: { resolution: { type: 'string', enum: [...STAFF_RESOLUTIONS] } },
        },
        response: { 200: attentionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const member = p.principal.kind === 'membership';
        const done =
          (await resolveAttentionByStaff(
            {
              tx: p.tx,
              clock,
              registry,
              bus,
              actor: {
                actorType: member ? 'membership' : 'service_client',
                actorId: p.principal.id,
                correlationId: String(req.id),
              },
              origin: member ? 'user' : 'integration',
            },
            req.params.id,
            req.body.resolution,
          )) ?? notFound();
        return {
          status: 200,
          body: presentAttention(done, (await afterRestoreOf(p.tx, [done.id])).get(done.id)),
        };
      });
      return send(reply, r);
    },
  );
}
