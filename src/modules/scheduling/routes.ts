// Scheduling configuration API (M2-03; PADR-013, 061, 007, 040): services and their eligibility, resource types,
// resources with their working hours, breaks and time off, and a Location's opening hours, closures and booking rules.
// snake_case, problem+json errors, Idempotency-Key on every write, If-Match on PATCH of a service or resource, cursor
// paging (default 50, max 200, no totals).
//
// Who may do what (`scheduling.view`, `scheduling.manage`, per Location where the record has one):
//  - reads: a caller with the permission in no scope at all gets 403; one with it only for some Locations sees the
//    records of those Locations (a person with no fixed Location is seen when they work at one of them). A record
//    outside the caller's scope, another tenant's record, an unknown id and a malformed id answer the same 404.
//  - writes: 403 without the permission for the record's Location (tenant-wide for services, resource types and a
//    person with no fixed Location). A caller who may not even see the Location or resource gets the same 404 as for an
//    unknown one. The permission is held somewhere (403 otherwise) before the body is validated, so a caller without
//    it learns nothing from the body.
//  - a Location whose booking system is an external connection (Unite) refuses every write that changes its
//    configuration: 422 `field_owned_by_external_system`, nothing stored (05e:182).
// Refusals of the data are 400 `bad_request` with an errors[] code, never a new Problem code. Audit rows and the change
// feed carry ids, versions and codes only (see config.ts).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { assertSchedulingOwns } from '../../platform/booking/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { registerAvailabilityRoute } from './availability/route.ts';
import { registerBookingRoutes } from './bookings.ts';
import {
  addBreak,
  addClosure,
  addEligibility,
  addOpeningHours,
  addTimeOff,
  addWorkingHours,
  createResource,
  createResourceType,
  createService,
  type DaysRow,
  type EligibilityRecord,
  eligibilityRow,
  getBookingRules,
  getLocation,
  getResource,
  getService,
  type HoursRow,
  listBreaks,
  listClosures,
  listEligibility,
  listOpeningHours,
  listResources,
  listResourceTypes,
  listServices,
  listTimeOff,
  listWorkingHours,
  lockLocation,
  lockService,
  type Paged,
  type ResourceRecord,
  type ResourceTypeRecord,
  refuse,
  removeBreak,
  removeClosure,
  removeEligibility,
  removeOpeningHours,
  removeTimeOff,
  removeWorkingHours,
  resourceVisible,
  type SchedulingCtx,
  type ServiceRecord,
  setBookingRules,
  updateResource,
  updateService,
  type WorkingHoursRow,
  workingHoursLocation,
  worksOnlyAtExternalLocations,
} from './config.ts';
import { registerOverbookingReport } from './overbooking-report.ts';
import { SCHEDULING_MANAGE as MANAGE, SCHEDULING_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/scheduling';
const DEFAULT_LIMIT = 50;

// `additionalProperties: false` would be stripped silently by Fastify's validator; a schema nothing matches refuses
// an unknown field with 400 instead
const NOTHING = { not: {} } as const;
const NAME = { type: 'string', minLength: 1, maxLength: 120 } as const;
const MINUTES = (max: number, min = 0) => ({ type: 'integer', minimum: min, maximum: max }) as const;
const WEEKDAY = { type: 'integer', minimum: 1, maximum: 7 } as const;
const TIME = { type: 'string', pattern: '^\\d{2}:\\d{2}$' } as const;
const DAY = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const UUID = { type: 'string', minLength: 1, maxLength: 64 } as const;
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
  cursor: { type: 'string', minLength: 1, maxLength: 200 },
} as const;

const page = (item: object) =>
  ({
    type: 'object',
    required: ['data', 'next_cursor'],
    properties: { data: { type: 'array', items: item }, next_cursor: { type: ['string', 'null'] } },
  }) as const;
const obj = (required: string[], properties: Record<string, object>) =>
  ({ type: 'object', required, properties }) as const;

const resourceTypeSchema = obj(['id', 'name'], { id: { type: 'string' }, name: { type: 'string' } });
const serviceSchema = obj(
  [
    'id',
    'name',
    'duration_minutes',
    'buffer_before_min',
    'buffer_after_min',
    'group_capacity',
    'version',
    'created_at',
    'updated_at',
  ],
  {
    id: { type: 'string' },
    name: { type: 'string' },
    duration_minutes: { type: 'integer' },
    buffer_before_min: { type: 'integer' },
    buffer_after_min: { type: 'integer' },
    group_capacity: { type: 'integer' },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
);
const eligibilitySchema = obj(['id', 'resource_type_id', 'resource_id'], {
  id: { type: 'string' },
  resource_type_id: { type: ['string', 'null'] },
  resource_id: { type: ['string', 'null'] },
});
const resourceSchema = obj(
  [
    'id',
    'name',
    'location_id',
    'resource_type_id',
    'membership_id',
    'no_crm_user',
    'version',
    'created_at',
    'updated_at',
  ],
  {
    id: { type: 'string' },
    name: { type: 'string' },
    location_id: { type: ['string', 'null'] },
    resource_type_id: { type: ['string', 'null'] },
    membership_id: { type: ['string', 'null'] },
    no_crm_user: { type: 'boolean' },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
);
const hoursSchema = obj(['id', 'weekday', 'from', 'to'], {
  id: { type: 'string' },
  weekday: { type: 'integer' },
  from: { type: 'string' },
  to: { type: 'string' },
});
const workingHoursSchema = obj(['id', 'location_id', 'weekday', 'from', 'to'], {
  id: { type: 'string' },
  location_id: { type: 'string' },
  weekday: { type: 'integer' },
  from: { type: 'string' },
  to: { type: 'string' },
});
const daysSchema = obj(['id', 'first_day', 'last_day', 'category'], {
  id: { type: 'string' },
  first_day: { type: 'string' },
  last_day: { type: 'string' },
  category: { type: 'string' },
});
const rulesSchema = obj(
  ['slot_granularity_min', 'min_notice_min', 'max_days_ahead', 'is_default', 'version'],
  {
    slot_granularity_min: { type: 'integer' },
    min_notice_min: { type: 'integer' },
    max_days_ahead: { type: 'integer' },
    is_default: { type: 'boolean' },
    version: { type: 'integer' },
  },
);
const writtenSchema = obj(['id', 'version'], { id: { type: 'string' }, version: { type: 'integer' } });

const iso = (d: Date) => new Date(d).toISOString();
const presentType = (r: ResourceTypeRecord) => ({ id: r.id, name: r.name });
const presentService = (r: ServiceRecord) => ({
  id: r.id,
  name: r.name,
  duration_minutes: r.durationMinutes,
  buffer_before_min: r.bufferBeforeMin,
  buffer_after_min: r.bufferAfterMin,
  group_capacity: r.groupCapacity,
  version: r.version,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});
const presentEligibility = (r: EligibilityRecord) => ({
  id: r.id,
  resource_type_id: r.resourceTypeId,
  resource_id: r.resourceId,
});
const presentResource = (r: ResourceRecord) => ({
  id: r.id,
  name: r.name,
  location_id: r.locationId,
  resource_type_id: r.resourceTypeId,
  membership_id: r.membershipId,
  no_crm_user: r.noCrmUser,
  version: r.version,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});
const presentHours = (r: HoursRow) => ({ id: r.id, weekday: r.weekday, from: r.from, to: r.to });
const presentWorking = (r: WorkingHoursRow) => ({
  id: r.id,
  location_id: r.locationId,
  weekday: r.weekday,
  from: r.from,
  to: r.to,
});
const presentDays = (r: DaysRow) => ({
  id: r.id,
  first_day: r.firstDay,
  last_day: r.lastDay,
  category: r.category,
});

const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');
function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw refuse('cursor', 'invalid');
  return id;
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

function ifMatch(req: FastifyRequest): number {
  if (!req.headers['if-match']) throw new ProblemError('precondition_required');
  const m = /^"(\d{1,9})"$/.exec(String(req.headers['if-match']));
  if (!m) throw refuse('if-match', 'invalid');
  return Number(m[1]);
}

function stale(reply: FastifyReply, current: number) {
  return reply
    .code(412)
    .header('etag', `"${current}"`)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody('precondition_failed'));
}

class Stale extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale');
    this.current = current;
  }
}

export function registerSchedulingRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: {
    clock: Clock;
    registry: WorkRegistry;
    permissions: PermissionCatalogue;
    bus: EventBus;
    /** do new bookings from an outside system wait in this tenant? The list of bookings says so */
    newBookingsHeld?: (tx: TenantTx) => Promise<boolean>;
  },
): void {
  const { clock, registry } = deps;
  registerAvailabilityRoute(app, pipeline, { clock });
  registerBookingRoutes(app, pipeline, {
    clock,
    registry,
    bus: deps.bus,
    newBookingsHeld: deps.newBookingsHeld,
  });
  registerOverbookingReport(app, pipeline);

  const ctxOf = (req: FastifyRequest, p: PipelineContext): SchedulingCtx => ({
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

  /** The Locations the caller may read: all, or a list. 403 when the permission is held nowhere. */
  async function viewScope(p: PipelineContext): Promise<'all' | { locationIds: string[] }> {
    const s = (await p.access.grants()).locations(VIEW);
    if (s === 'none') throw new ProblemError('forbidden');
    return s;
  }
  async function anyManage(p: PipelineContext): Promise<void> {
    if (!(await p.access.grants()).hasAny(MANAGE)) throw new ProblemError('forbidden');
  }
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const idOr404 = (id: string): string => (isUuid(id) ? id : notFound());

  /** A resource the caller may see; anything else is the same 404. */
  async function visibleResource(p: PipelineContext, id: string, lock = false): Promise<ResourceRecord> {
    const scope = await viewScope(p);
    const r = await getResource(p.tx, idOr404(id), lock);
    if (!r || !(await resourceVisible(p.tx, r, scope))) return notFound();
    return r;
  }
  /** A resource the caller may change: seen first (404), then the right for its Location (403), then the 422 guard. */
  async function manageableResource(p: PipelineContext, id: string): Promise<ResourceRecord> {
    // read without a lock first: a resource the caller may not even see is the same 404 as an unknown one, and the
    // right is checked before any row is locked
    const probe = await getResource(p.tx, idOr404(id));
    if (!probe) return notFound();
    if (!(await p.access.can(MANAGE, probe.locationId ?? undefined))) {
      if (!(await resourceVisible(p.tx, probe, await viewScope(p)))) return notFound();
      throw new ProblemError('forbidden');
    }
    await assertResourceOwned(p, probe);
    return (await getResource(p.tx, probe.id, true)) ?? notFound();
  }
  /** 422 when the bookings of the resource's Location (or of every Location a person works at) are external. */
  async function assertResourceOwned(p: PipelineContext, r: ResourceRecord): Promise<void> {
    if (r.locationId) await assertSchedulingOwns(p.tx, r.locationId);
    else if (await worksOnlyAtExternalLocations(p.tx, r.id))
      throw new ProblemError('field_owned_by_external_system');
  }
  /** A Location of this tenant: unknown, malformed and other tenants' answer 404 (row level security hides them). */
  async function knownLocation(p: PipelineContext, id: string): Promise<void> {
    if (!(await getLocation(p.tx, idOr404(id)))) notFound();
  }

  const reply200 = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  };
  const withEtag = (reply: FastifyReply, version: number) => reply.header('etag', `"${version}"`);

  // ---- resource types -------------------------------------------------------------------------------------------

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/resource-types`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(resourceTypeSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await viewScope(p);
        return out(
          await listResourceTypes(p.tx, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentType,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Body: { name: string } }>(
    `${BASE}/resource-types`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: NAME },
        },
        response: { 201: resourceTypeSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        return { status: 201, body: presentType(await createResourceType(ctxOf(req, p), req.body.name)) };
      });
      return reply200(reply, r);
    },
  );

  // ---- services -------------------------------------------------------------------------------------------------

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/services`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(serviceSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await viewScope(p);
        return out(
          await listServices(p.tx, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentService,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/services/:id`,
    { schema: { response: { 200: serviceSchema } } },
    async (req, reply) => {
      const svc = await pipeline.run(req, async (p) => {
        await viewScope(p);
        return (await getService(p.tx, idOr404(req.params.id))) ?? notFound();
      });
      return withEtag(reply, svc.version).header('cache-control', 'no-store').send(presentService(svc));
    },
  );

  interface ServiceBody {
    name: string;
    duration_minutes: number;
    buffer_before_min?: number;
    buffer_after_min?: number;
    group_capacity?: number;
  }
  const serviceProps = {
    name: NAME,
    duration_minutes: MINUTES(720, 5),
    buffer_before_min: MINUTES(240),
    buffer_after_min: MINUTES(240),
    group_capacity: MINUTES(500, 1),
  } as const;

  app.post<{ Body: ServiceBody }>(
    `${BASE}/services`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'duration_minutes'],
          additionalProperties: NOTHING,
          properties: serviceProps,
        },
        response: { 201: serviceSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const svc = await createService(ctxOf(req, p), {
          name: b.name,
          durationMinutes: b.duration_minutes,
          ...(b.buffer_before_min === undefined ? {} : { bufferBeforeMin: b.buffer_before_min }),
          ...(b.buffer_after_min === undefined ? {} : { bufferAfterMin: b.buffer_after_min }),
          ...(b.group_capacity === undefined ? {} : { groupCapacity: b.group_capacity }),
        });
        return { status: 201, body: presentService(svc) };
      });
      withEtag(reply, (r.body as { version: number }).version);
      return reply200(reply, r);
    },
  );

  app.patch<{ Params: { id: string }; Body: Partial<ServiceBody> }>(
    `${BASE}/services/:id`,
    {
      attachValidation: true,
      schema: {
        body: { type: 'object', minProperties: 1, additionalProperties: NOTHING, properties: serviceProps },
        response: { 200: serviceSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          if (req.validationError) throw invalid(req.validationError);
          const cur = await lockService(p.tx, idOr404(req.params.id));
          if (!cur) return notFound();
          const expected = ifMatch(req);
          if (cur.version !== expected) throw new Stale(cur.version);
          const b = req.body;
          const svc = await updateService(ctxOf(req, p), cur.id, {
            ...(b.name === undefined ? {} : { name: b.name }),
            ...(b.duration_minutes === undefined ? {} : { durationMinutes: b.duration_minutes }),
            ...(b.buffer_before_min === undefined ? {} : { bufferBeforeMin: b.buffer_before_min }),
            ...(b.buffer_after_min === undefined ? {} : { bufferAfterMin: b.buffer_after_min }),
            ...(b.group_capacity === undefined ? {} : { groupCapacity: b.group_capacity }),
          });
          return { status: 200, body: presentService(svc) };
        });
        withEtag(reply, (r.body as { version: number }).version);
        return reply200(reply, r);
      } catch (e) {
        if (e instanceof Stale) return stale(reply, e.current);
        throw e;
      }
    },
  );

  // eligibility of a service
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/services/:id/eligibility`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(eligibilitySchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await viewScope(p);
        const svc = (await getService(p.tx, idOr404(req.params.id))) ?? notFound();
        return out(
          await listEligibility(p.tx, svc.id, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentEligibility,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{ Params: { id: string }; Body: { resource_type_id?: string; resource_id?: string } }>(
    `${BASE}/services/:id/eligibility`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          // exactly one of the two
          oneOf: [{ required: ['resource_type_id'] }, { required: ['resource_id'] }],
          properties: { resource_type_id: UUID, resource_id: UUID },
        },
        response: { 201: eligibilitySchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        const svc = await lockService(p.tx, idOr404(req.params.id));
        if (!svc) return notFound();
        const b = req.body;
        const target = b.resource_type_id
          ? { resourceTypeId: b.resource_type_id }
          : { resourceId: b.resource_id as string };
        // naming a resource that belongs to an external Location changes what is offered there: 422
        if ('resourceId' in target && isUuid(target.resourceId)) {
          const named = await getResource(p.tx, target.resourceId);
          if (named) await assertResourceOwned(p, named);
        }
        return { status: 201, body: presentEligibility(await addEligibility(ctxOf(req, p), svc.id, target)) };
      });
      return reply200(reply, r);
    },
  );

  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/services/:id/eligibility/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const svc = await lockService(p.tx, idOr404(req.params.id));
        if (!svc) return notFound();
        const rowId = idOr404(req.params.rowId);
        const row = await eligibilityRow(p.tx, svc.id, rowId);
        if (!row) return notFound();
        // the same rule as POST: a row naming a resource of an external Location changes what is offered there (422);
        // a type row names no resource and is not checked
        if (row.resourceId) {
          const named = await getResource(p.tx, row.resourceId);
          if (named) await assertResourceOwned(p, named);
        }
        if (!(await removeEligibility(ctxOf(req, p), svc.id, rowId))) return notFound();
        const now = (await getService(p.tx, svc.id)) as ServiceRecord;
        return { status: 200, body: { id: req.params.rowId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  // ---- resources ------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      limit?: number;
      cursor?: string;
      location_id?: string;
      crm_link?: 'linked' | 'none' | 'missing';
    };
  }>(
    `${BASE}/resources`,
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...PAGING,
            location_id: UUID,
            crm_link: { type: 'string', enum: ['linked', 'none', 'missing'] },
          },
        },
        response: { 200: page(resourceSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const scope = await viewScope(p);
        const loc = req.query.location_id;
        return out(
          await listResources(
            p.tx,
            scope,
            { limit: req.query.limit ?? DEFAULT_LIMIT, cursor: decodeCursor(req.query.cursor) },
            { locationId: loc === undefined ? undefined : idOr404(loc), crmLink: req.query.crm_link },
          ),
          presentResource,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/resources/:id`,
    { schema: { response: { 200: resourceSchema } } },
    async (req, reply) => {
      const r = await pipeline.run(req, (p) => visibleResource(p, req.params.id));
      return withEtag(reply, r.version).header('cache-control', 'no-store').send(presentResource(r));
    },
  );

  app.post<{ Body: { name: string; location_id?: string; resource_type_id?: string } }>(
    `${BASE}/resources`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: NAME, location_id: UUID, resource_type_id: UUID },
        },
        response: { 201: resourceSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const loc = req.body?.location_id;
        // permission first, for the Location the body names (tenant-wide when it names none)
        await p.access.require(MANAGE, loc);
        if (req.validationError) throw invalid(req.validationError);
        if (loc) {
          if (!isUuid(loc) || !(await getLocation(p.tx, loc)))
            throw refuse('location_id', 'unknown_reference');
          await assertSchedulingOwns(p.tx, loc);
        }
        const rec = await createResource(ctxOf(req, p), {
          name: req.body.name,
          locationId: loc ?? null,
          resourceTypeId: req.body.resource_type_id ?? null,
        });
        return { status: 201, body: presentResource(rec) };
      });
      withEtag(reply, (r.body as { version: number }).version);
      return reply200(reply, r);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      resource_type_id?: string | null;
      membership_id?: string | null;
      no_crm_user?: boolean;
    };
  }>(
    `${BASE}/resources/:id`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: NOTHING,
          properties: {
            name: NAME,
            resource_type_id: { type: ['string', 'null'], minLength: 1, maxLength: 64 },
            membership_id: { type: ['string', 'null'], minLength: 1, maxLength: 64 },
            no_crm_user: { type: 'boolean' },
          },
        },
        response: { 200: resourceSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async (p) => {
          await anyManage(p);
          if (req.validationError) throw invalid(req.validationError);
          const cur = await manageableResource(p, req.params.id);
          const b = req.body;
          // the person link decides whose patients a doctor sees: tenant-wide `scheduling.manage` only, even for a
          // resource fixed to a Location the caller manages (checked after the 404 and Location checks above)
          if (b.membership_id !== undefined || b.no_crm_user !== undefined) await p.access.require(MANAGE);
          const expected = ifMatch(req);
          if (cur.version !== expected) throw new Stale(cur.version);
          const rec = await updateResource(ctxOf(req, p), cur.id, {
            ...(b.name === undefined ? {} : { name: b.name }),
            ...(b.resource_type_id === undefined ? {} : { resourceTypeId: b.resource_type_id }),
            ...(b.membership_id === undefined ? {} : { membershipId: b.membership_id }),
            ...(b.no_crm_user === undefined ? {} : { noCrmUser: b.no_crm_user }),
          });
          return { status: 200, body: presentResource(rec) };
        });
        withEtag(reply, (r.body as { version: number }).version);
        return reply200(reply, r);
      } catch (e) {
        if (e instanceof Stale) return stale(reply, e.current);
        throw e;
      }
    },
  );

  // working hours of a resource (per Location), breaks, time off
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/resources/:id/working-hours`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(workingHoursSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const r = await visibleResource(p, req.params.id);
        const scope = await viewScope(p);
        return out(
          await listWorkingHours(
            p.tx,
            r.id,
            { limit: req.query.limit ?? DEFAULT_LIMIT, cursor: decodeCursor(req.query.cursor) },
            scope === 'all' ? undefined : scope.locationIds,
          ),
          presentWorking,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Params: { id: string };
    Body: { location_id: string; weekday: number; from: string; to: string };
  }>(
    `${BASE}/resources/:id/working-hours`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['location_id', 'weekday', 'from', 'to'],
          additionalProperties: NOTHING,
          properties: { location_id: UUID, weekday: WEEKDAY, from: TIME, to: TIME },
        },
        response: { 201: workingHoursSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        // read first, lock after the checks: a resource fixed to a Location the caller cannot see is an unknown one
        const probe = await getResource(p.tx, idOr404(req.params.id));
        if (!probe) return notFound();
        if (probe.locationId && !(await p.access.can(VIEW, probe.locationId))) return notFound();
        const res = (await getResource(p.tx, probe.id, true)) ?? notFound();
        // working hours belong to one Location: the right is for that Location
        await p.access.require(MANAGE, req.body.location_id);
        if (!isUuid(req.body.location_id) || !(await getLocation(p.tx, req.body.location_id)))
          throw refuse('location_id', 'unknown_reference');
        await assertSchedulingOwns(p.tx, req.body.location_id);
        const row = await addWorkingHours(ctxOf(req, p), res, {
          locationId: req.body.location_id,
          weekday: req.body.weekday,
          from: req.body.from,
          to: req.body.to,
        });
        return { status: 201, body: presentWorking(row) };
      });
      return reply200(reply, r);
    },
  );

  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/resources/:id/working-hours/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        // read first, lock after the checks (as POST does): a resource the caller cannot see is the same 404 as an
        // unknown one, answered at once and without waiting for or taking its row lock
        const probe = await getResource(p.tx, idOr404(req.params.id));
        if (!probe) return notFound();
        if (probe.locationId && !(await p.access.can(VIEW, probe.locationId))) return notFound();
        const rowId = idOr404(req.params.rowId);
        const loc = await workingHoursLocation(p.tx, probe.id, rowId);
        if (!loc) return notFound();
        if (!(await p.access.can(MANAGE, loc))) {
          if (await p.access.can(VIEW, loc)) throw new ProblemError('forbidden');
          return notFound();
        }
        await assertSchedulingOwns(p.tx, loc);
        const res = (await getResource(p.tx, probe.id, true)) ?? notFound();
        if (!(await removeWorkingHours(ctxOf(req, p), res.id, rowId))) return notFound();
        const now = (await getResource(p.tx, res.id)) as ResourceRecord;
        return { status: 200, body: { id: rowId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  const breakBody = {
    type: 'object',
    required: ['weekday', 'from', 'to'],
    additionalProperties: NOTHING,
    properties: { weekday: WEEKDAY, from: TIME, to: TIME },
  } as const;
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/resources/:id/breaks`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(hoursSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const r = await visibleResource(p, req.params.id);
        return out(
          await listBreaks(p.tx, r.id, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentHours,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  app.post<{ Params: { id: string }; Body: { weekday: number; from: string; to: string } }>(
    `${BASE}/resources/:id/breaks`,
    { attachValidation: true, schema: { body: breakBody, response: { 201: hoursSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const res = await manageableResource(p, req.params.id);
        const row = await addBreak(ctxOf(req, p), res.id, req.body);
        return { status: 201, body: presentHours(row) };
      });
      return reply200(reply, r);
    },
  );
  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/resources/:id/breaks/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        const res = await manageableResource(p, req.params.id);
        const rowId = idOr404(req.params.rowId);
        if (!(await removeBreak(ctxOf(req, p), res.id, rowId))) return notFound();
        const now = (await getResource(p.tx, res.id)) as ResourceRecord;
        return { status: 200, body: { id: rowId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  const timeOffBody = {
    type: 'object',
    required: ['first_day', 'last_day', 'category'],
    additionalProperties: NOTHING,
    properties: {
      first_day: DAY,
      last_day: DAY,
      category: { type: 'string', enum: ['leave', 'training', 'unavailable', 'other'] },
    },
  } as const;
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/resources/:id/time-off`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(daysSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const r = await visibleResource(p, req.params.id);
        return out(
          await listTimeOff(p.tx, r.id, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentDays,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  app.post<{
    Params: { id: string };
    Body: { first_day: string; last_day: string; category: 'leave' | 'training' | 'unavailable' | 'other' };
  }>(
    `${BASE}/resources/:id/time-off`,
    { attachValidation: true, schema: { body: timeOffBody, response: { 201: daysSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const res = await manageableResource(p, req.params.id);
        const row = await addTimeOff(ctxOf(req, p), res.id, {
          firstDay: req.body.first_day,
          lastDay: req.body.last_day,
          category: req.body.category,
        });
        return { status: 201, body: presentDays(row) };
      });
      return reply200(reply, r);
    },
  );
  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/resources/:id/time-off/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        const res = await manageableResource(p, req.params.id);
        const rowId = idOr404(req.params.rowId);
        if (!(await removeTimeOff(ctxOf(req, p), res.id, rowId))) return notFound();
        const now = (await getResource(p.tx, res.id)) as ResourceRecord;
        return { status: 200, body: { id: rowId, version: now.version } };
      });
      return reply200(reply, r);
    },
  );

  // ---- a Location's opening hours, closures and booking rules ---------------------------------------------------

  /** Read: the permission for this Location (404 when the caller has it elsewhere only). */
  async function viewLocation(p: PipelineContext, id: string): Promise<string> {
    await viewScope(p);
    const locId = idOr404(id);
    await knownLocation(p, locId);
    if (!(await p.access.can(VIEW, locId))) return notFound();
    return locId;
  }
  /** Write: seen (404), the right for this Location (403), then the Location's row lock and the 422 guard. */
  async function manageLocation(p: PipelineContext, id: string): Promise<string> {
    const locId = idOr404(id);
    if (!(await getLocation(p.tx, locId))) return notFound();
    // no right for this Location and no view of it: the same 404 as an unknown one; a viewer without the right: 403
    if (!(await p.access.can(MANAGE, locId))) {
      if (await p.access.can(VIEW, locId)) throw new ProblemError('forbidden');
      return notFound();
    }
    await lockLocation(p.tx, locId);
    await assertSchedulingOwns(p.tx, locId);
    return locId;
  }
  const writtenLocation = async (p: PipelineContext, locId: string, rowId: string) => ({
    status: 200,
    body: {
      id: rowId,
      version: ((await getLocation(p.tx, locId)) as { scheduleVersion: number }).scheduleVersion,
    },
  });

  const hoursBody = {
    type: 'object',
    required: ['weekday', 'from', 'to'],
    additionalProperties: NOTHING,
    properties: { weekday: WEEKDAY, from: TIME, to: TIME },
  } as const;
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/locations/:id/opening-hours`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(hoursSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const loc = await viewLocation(p, req.params.id);
        return out(
          await listOpeningHours(p.tx, loc, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentHours,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  app.post<{ Params: { id: string }; Body: { weekday: number; from: string; to: string } }>(
    `${BASE}/locations/:id/opening-hours`,
    { attachValidation: true, schema: { body: hoursBody, response: { 201: hoursSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const loc = await manageLocation(p, req.params.id);
        return { status: 201, body: presentHours(await addOpeningHours(ctxOf(req, p), loc, req.body)) };
      });
      return reply200(reply, r);
    },
  );
  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/locations/:id/opening-hours/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        const loc = await manageLocation(p, req.params.id);
        const rowId = idOr404(req.params.rowId);
        if (!(await removeOpeningHours(ctxOf(req, p), loc, rowId))) return notFound();
        return writtenLocation(p, loc, rowId);
      });
      return reply200(reply, r);
    },
  );

  const closureBody = {
    type: 'object',
    required: ['first_day', 'last_day', 'category'],
    additionalProperties: NOTHING,
    properties: {
      first_day: DAY,
      last_day: DAY,
      category: { type: 'string', enum: ['holiday', 'maintenance', 'training', 'other'] },
    },
  } as const;
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>(
    `${BASE}/locations/:id/closures`,
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: PAGING },
        response: { 200: page(daysSchema) },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const loc = await viewLocation(p, req.params.id);
        return out(
          await listClosures(p.tx, loc, {
            limit: req.query.limit ?? DEFAULT_LIMIT,
            cursor: decodeCursor(req.query.cursor),
          }),
          presentDays,
        );
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  app.post<{
    Params: { id: string };
    Body: { first_day: string; last_day: string; category: 'holiday' | 'maintenance' | 'training' | 'other' };
  }>(
    `${BASE}/locations/:id/closures`,
    { attachValidation: true, schema: { body: closureBody, response: { 201: daysSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const loc = await manageLocation(p, req.params.id);
        const row = await addClosure(ctxOf(req, p), loc, {
          firstDay: req.body.first_day,
          lastDay: req.body.last_day,
          category: req.body.category,
        });
        return { status: 201, body: presentDays(row) };
      });
      return reply200(reply, r);
    },
  );
  app.delete<{ Params: { id: string; rowId: string } }>(
    `${BASE}/locations/:id/closures/:rowId`,
    { schema: { response: { 200: writtenSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        const loc = await manageLocation(p, req.params.id);
        const rowId = idOr404(req.params.rowId);
        if (!(await removeClosure(ctxOf(req, p), loc, rowId))) return notFound();
        return writtenLocation(p, loc, rowId);
      });
      return reply200(reply, r);
    },
  );

  const present = (r: Awaited<ReturnType<typeof getBookingRules>>, version: number) => ({
    slot_granularity_min: r.slotGranularityMin,
    min_notice_min: r.minNoticeMin,
    max_days_ahead: r.maxDaysAhead,
    is_default: !r.custom,
    version,
  });
  app.get<{ Params: { id: string } }>(
    `${BASE}/locations/:id/booking-rules`,
    { schema: { response: { 200: rulesSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const loc = await viewLocation(p, req.params.id);
        const l = (await getLocation(p.tx, loc)) as { scheduleVersion: number };
        return present(await getBookingRules(p.tx, loc), l.scheduleVersion);
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
  app.put<{
    Params: { id: string };
    Body: { slot_granularity_min: number; min_notice_min: number; max_days_ahead: number };
  }>(
    `${BASE}/locations/:id/booking-rules`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['slot_granularity_min', 'min_notice_min', 'max_days_ahead'],
          additionalProperties: NOTHING,
          properties: {
            slot_granularity_min: MINUTES(120, 5),
            min_notice_min: MINUTES(43200),
            max_days_ahead: MINUTES(730, 1),
          },
        },
        response: { 200: rulesSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const loc = await manageLocation(p, req.params.id);
        const rules = await setBookingRules(ctxOf(req, p), loc, {
          slotGranularityMin: req.body.slot_granularity_min,
          minNoticeMin: req.body.min_notice_min,
          maxDaysAhead: req.body.max_days_ahead,
        });
        const l = (await getLocation(p.tx, loc)) as { scheduleVersion: number };
        return { status: 200, body: present(rules, l.scheduleVersion) };
      });
      return reply200(reply, r);
    },
  );
}
