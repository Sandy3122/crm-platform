// Scheduling configuration (M2-03; PADR-061, 05e:173-179): services, resource types, resources and their schedule, a
// Location's opening hours, closures and booking rules. Every function runs inside the caller's tenant transaction and
// assumes the route has already checked the caller's permission for the Location.
//
// Versions (PADR-013): a service and a resource carry a `version` that also moves when their child rows change
// (eligibility; working hours, breaks and time off), and a Location carries `schedule_version` for its opening hours,
// closures and booking rules. Every write bumps the parent (its row lock serialises writers), writes the change feed
// entry for the parent and one audit row. Audit and feed carry IDs, versions and codes only: never a name, a time or a
// date (a resource's schedule is a named person's).
// Times are local wall-clock 'HH:MM' (the Location's zone applies; bookings stay UTC instants, 05e:178). A range
// cannot cross midnight; '24:00' ends a day. Dates are 'YYYY-MM-DD', first and last day included.
import { type ActorType, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { ChangeOp, FeedOrigin } from '../../platform/db/schema.ts';
import { type FeedEntityType, recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';

export interface SchedulingCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: { actorType: ActorType; actorId: string | null; correlationId: string };
  origin: FeedOrigin;
}

/** Platform bounds of the booking rules when a Location has no row (05e:177). */
const NIL = '00000000-0000-0000-0000-000000000000';

export const DEFAULT_BOOKING_RULES = { slotGranularityMin: 15, minNoticeMin: 0, maxDaysAhead: 90 } as const;

export class StaleVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale version');
    this.current = current;
  }
}

/** A refusal of the data itself: 400 bad_request with one errors[] code (never a value). */
export const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

/** A reference in a body that is not an id at all is the same answer as an unknown one (never a database error). */
const ref = (field: string, v: string): string => {
  if (!isUuid(v)) throw refuse(field, 'unknown_reference');
  return v;
};

const dbCode = (e: unknown) => (e as { code?: string })?.code;

/** Database guards turned into the API's answers. Call as `.catch(mapDb)` on a write. */
export function mapDb(e: unknown): never {
  switch (dbCode(e)) {
    case '23P01':
      throw refuse('range', 'overlaps_existing');
    case '23505':
      throw refuse('request', 'already_exists');
    case '23514':
    case '22008':
    case '22007':
      throw refuse('request', 'invalid_value');
    default:
      throw e;
  }
}

async function changed(
  c: SchedulingCtx,
  entityType: FeedEntityType,
  entityId: string,
  version: number,
  op: ChangeOp,
  action: string,
  data: Record<string, string | number> = {},
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType,
    entityId,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action,
    entityType,
    entityId,
    data: { version, ...data },
  });
}

// --- paging: id order (uuidv7 = creation order), cursor = the last id ---

export interface Page {
  limit: number;
  cursor?: string | undefined;
}
export interface Paged<T> {
  rows: T[];
  next: string | null;
}
export function paged<T extends { id: string }>(rows: T[], limit: number): Paged<T> {
  const more = rows.length > limit;
  const kept = more ? rows.slice(0, limit) : rows;
  return { rows: kept, next: more ? (kept[kept.length - 1]?.id ?? null) : null };
}

// --- resource types ---

export interface ResourceTypeRecord {
  id: string;
  name: string;
}

export async function listResourceTypes(tx: TenantTx, page: Page): Promise<Paged<ResourceTypeRecord>> {
  let q = tx.db
    .selectFrom('platform.resource_type')
    .select(['id', 'name'])
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  return paged(await q.execute(), page.limit);
}

export async function createResourceType(c: SchedulingCtx, name: string): Promise<ResourceTypeRecord> {
  const row = await c.tx.db
    .insertInto('platform.resource_type')
    .values({ name })
    .returning(['id', 'name'])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await changed(c, 'resource_type', row.id, 1, 'created', 'scheduling.resource_type.created');
  return row;
}

// --- services ---

export interface ServiceRecord {
  id: string;
  name: string;
  durationMinutes: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  groupCapacity: number;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
const SERVICE_COLUMNS = [
  'id',
  'name',
  'duration_minutes',
  'buffer_before_min',
  'buffer_after_min',
  'group_capacity',
  'version',
  'created_at',
  'updated_at',
] as const;
const toService = (r: {
  id: string;
  name: string;
  duration_minutes: number;
  buffer_before_min: number;
  buffer_after_min: number;
  group_capacity: number;
  version: number;
  created_at: Date;
  updated_at: Date;
}): ServiceRecord => ({
  id: r.id,
  name: r.name,
  durationMinutes: r.duration_minutes,
  bufferBeforeMin: r.buffer_before_min,
  bufferAfterMin: r.buffer_after_min,
  groupCapacity: r.group_capacity,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function listServices(tx: TenantTx, page: Page): Promise<Paged<ServiceRecord>> {
  let q = tx.db
    .selectFrom('platform.booking_service')
    .select(SERVICE_COLUMNS)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return { rows: p.rows.map(toService), next: p.next };
}

export async function getService(tx: TenantTx, id: string): Promise<ServiceRecord | undefined> {
  const r = await tx.db
    .selectFrom('platform.booking_service')
    .select(SERVICE_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toService(r) : undefined;
}

export interface ServiceInput {
  name: string;
  durationMinutes: number;
  bufferBeforeMin?: number;
  bufferAfterMin?: number;
  groupCapacity?: number;
}

export async function createService(c: SchedulingCtx, input: ServiceInput): Promise<ServiceRecord> {
  const now = c.clock.now();
  const row = await c.tx.db
    .insertInto('platform.booking_service')
    .values({
      name: input.name,
      duration_minutes: input.durationMinutes,
      ...(input.bufferBeforeMin === undefined ? {} : { buffer_before_min: input.bufferBeforeMin }),
      ...(input.bufferAfterMin === undefined ? {} : { buffer_after_min: input.bufferAfterMin }),
      ...(input.groupCapacity === undefined ? {} : { group_capacity: input.groupCapacity }),
      updated_at: now,
    })
    .returning(SERVICE_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await changed(c, 'booking_service', row.id, row.version, 'created', 'scheduling.service.created');
  return toService(row);
}

/** Locks the service row and compares the version; a stale one answers 412 (the route). Undefined: no such service. */
export async function lockService(tx: TenantTx, id: string): Promise<ServiceRecord | undefined> {
  const r = await tx.db
    .selectFrom('platform.booking_service')
    .select(SERVICE_COLUMNS)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  return r ? toService(r) : undefined;
}

export type ServicePatch = Partial<ServiceInput>;

/** The caller holds the row lock (lockService) and has compared If-Match. */
export async function updateService(
  c: SchedulingCtx,
  id: string,
  patch: ServicePatch,
): Promise<ServiceRecord> {
  const row = await c.tx.db
    .updateTable('platform.booking_service')
    .set({
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.durationMinutes === undefined ? {} : { duration_minutes: patch.durationMinutes }),
      ...(patch.bufferBeforeMin === undefined ? {} : { buffer_before_min: patch.bufferBeforeMin }),
      ...(patch.bufferAfterMin === undefined ? {} : { buffer_after_min: patch.bufferAfterMin }),
      ...(patch.groupCapacity === undefined ? {} : { group_capacity: patch.groupCapacity }),
      version: sql<number>`version + 1`,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .returning(SERVICE_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await changed(c, 'booking_service', id, row.version, 'updated', 'scheduling.service.updated');
  return toService(row);
}

async function bumpService(c: SchedulingCtx, id: string, action: string, data: Record<string, string>) {
  const row = await c.tx.db
    .updateTable('platform.booking_service')
    .set({ version: sql<number>`version + 1`, updated_at: c.clock.now() })
    .where('id', '=', id)
    .returning('version')
    .executeTakeFirstOrThrow();
  await changed(c, 'booking_service', id, row.version, 'updated', action, data);
}

// --- eligibility of a service: a resource type or one named resource (exactly one) ---

export interface EligibilityRecord {
  id: string;
  resourceTypeId: string | null;
  resourceId: string | null;
}

export async function listEligibility(
  tx: TenantTx,
  serviceId: string,
  page: Page,
): Promise<Paged<EligibilityRecord>> {
  let q = tx.db
    .selectFrom('platform.booking_service_eligibility')
    .select(['id', 'resource_type_id', 'resource_id'])
    .where('service_id', '=', serviceId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({ id: r.id, resourceTypeId: r.resource_type_id, resourceId: r.resource_id })),
    next: p.next,
  };
}

/** The caller holds the service's row lock. A reference that is not this tenant's is the same 400 as an unknown one. */
export async function addEligibility(
  c: SchedulingCtx,
  serviceId: string,
  target: { resourceTypeId: string } | { resourceId: string },
): Promise<EligibilityRecord> {
  const isType = 'resourceTypeId' in target;
  if (isType) ref('resource_type_id', target.resourceTypeId);
  else ref('resource_id', target.resourceId);
  const found = isType
    ? await c.tx.db
        .selectFrom('platform.resource_type')
        .select('id')
        .where('id', '=', target.resourceTypeId)
        .executeTakeFirst()
    : await c.tx.db
        .selectFrom('platform.bookable_resource')
        .select('id')
        .where('id', '=', target.resourceId)
        .executeTakeFirst();
  if (!found) throw refuse(isType ? 'resource_type_id' : 'resource_id', 'unknown_reference');
  const row = await c.tx.db
    .insertInto('platform.booking_service_eligibility')
    .values({
      service_id: serviceId,
      resource_type_id: isType ? target.resourceTypeId : null,
      resource_id: isType ? null : target.resourceId,
    })
    .returning(['id', 'resource_type_id', 'resource_id'])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpService(c, serviceId, 'scheduling.service.eligibility_added', { eligibility_id: row.id });
  return { id: row.id, resourceTypeId: row.resource_type_id, resourceId: row.resource_id };
}

/**
 * The eligibility row of this service: the resource it names (null for a type row), or undefined when the row is
 * unknown (another tenant's is hidden by row level security). The route checks the 422 guard with it before removing.
 */
export async function eligibilityRow(
  tx: TenantTx,
  serviceId: string,
  id: string,
): Promise<{ resourceId: string | null } | undefined> {
  const r = await tx.db
    .selectFrom('platform.booking_service_eligibility')
    .select('resource_id')
    .where('id', '=', id)
    .where('service_id', '=', serviceId)
    .executeTakeFirst();
  return r ? { resourceId: r.resource_id } : undefined;
}

export async function removeEligibility(c: SchedulingCtx, serviceId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.booking_service_eligibility')
    .where('id', '=', id)
    .where('service_id', '=', serviceId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpService(c, serviceId, 'scheduling.service.eligibility_removed', { eligibility_id: id });
  return true;
}

// --- resources ---

export interface ResourceRecord {
  id: string;
  name: string;
  locationId: string | null;
  resourceTypeId: string | null;
  /** the Membership of the person (PADR-033); null for a thing or an unlinked person */
  membershipId: string | null;
  /** the person explicitly has no CRM user */
  noCrmUser: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
const RESOURCE_COLUMNS = [
  'id',
  'name',
  'location_id',
  'resource_type_id',
  'membership_id',
  'no_crm_user',
  'version',
  'created_at',
  'updated_at',
] as const;
const toResource = (r: {
  id: string;
  name: string;
  location_id: string | null;
  resource_type_id: string | null;
  membership_id: string | null;
  no_crm_user: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
}): ResourceRecord => ({
  id: r.id,
  name: r.name,
  locationId: r.location_id,
  resourceTypeId: r.resource_type_id,
  membershipId: r.membership_id,
  noCrmUser: r.no_crm_user,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * Resources the caller may see: `all`, or only those fixed to one of their Locations plus the people (no fixed
 * Location) who have working hours at one of them. The filter is part of the query, not applied afterwards.
 */
export async function listResources(
  tx: TenantTx,
  scope: 'all' | { locationIds: string[] },
  page: Page,
  filter: { locationId?: string | undefined; crmLink?: 'linked' | 'none' | 'missing' | undefined } = {},
): Promise<Paged<ResourceRecord>> {
  let q = tx.db
    .selectFrom('platform.bookable_resource')
    .select(RESOURCE_COLUMNS)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  if (scope !== 'all') {
    const ids = scope.locationIds;
    q = q.where((eb) =>
      eb.or([
        eb('location_id', 'in', ids),
        eb.and([
          eb('location_id', 'is', null),
          eb.exists(
            eb
              .selectFrom('platform.resource_working_hours as w')
              .select('w.id')
              .whereRef('w.resource_id', '=', 'platform.bookable_resource.id')
              .where('w.location_id', 'in', ids),
          ),
        ]),
      ]),
    );
  }
  if (filter.locationId) {
    const loc = filter.locationId;
    q = q.where((eb) =>
      eb.or([
        eb('location_id', '=', loc),
        eb.and([
          eb('location_id', 'is', null),
          eb.exists(
            eb
              .selectFrom('platform.resource_working_hours as w')
              .select('w.id')
              .whereRef('w.resource_id', '=', 'platform.bookable_resource.id')
              .where('w.location_id', '=', loc),
          ),
        ]),
      ]),
    );
  }
  // the setup check of PADR-033: who is linked to a Membership, who is marked "no CRM user", who is neither
  if (filter.crmLink === 'linked') q = q.where('membership_id', 'is not', null);
  if (filter.crmLink === 'none') q = q.where('no_crm_user', '=', true);
  if (filter.crmLink === 'missing') q = q.where('membership_id', 'is', null).where('no_crm_user', '=', false);
  const p = paged(await q.execute(), page.limit);
  return { rows: p.rows.map(toResource), next: p.next };
}

export async function getResource(
  tx: TenantTx,
  id: string,
  lock = false,
): Promise<ResourceRecord | undefined> {
  let q = tx.db.selectFrom('platform.bookable_resource').select(RESOURCE_COLUMNS).where('id', '=', id);
  if (lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r ? toResource(r) : undefined;
}

/** May this caller see the resource? (the route calls it after the lookup; false answers 404) */
export async function resourceVisible(
  tx: TenantTx,
  r: ResourceRecord,
  scope: 'all' | { locationIds: string[] },
): Promise<boolean> {
  if (scope === 'all') return true;
  if (r.locationId) return scope.locationIds.includes(r.locationId);
  const w = await tx.db
    .selectFrom('platform.resource_working_hours')
    .select('id')
    .where('resource_id', '=', r.id)
    .where('location_id', 'in', scope.locationIds)
    .limit(1)
    .executeTakeFirst();
  return w !== undefined;
}

/** `resourceVisible` for many ids at once (the change feed, M12-11); unknown ids are absent. */
export async function visibleResourceIds(
  tx: TenantTx,
  ids: string[],
  scope: 'all' | { locationIds: string[] },
): Promise<Set<string>> {
  let q = tx.db.selectFrom('platform.bookable_resource').select('id').where('id', 'in', ids);
  if (scope !== 'all')
    q = q.where((eb) =>
      eb.or([
        eb('location_id', 'in', scope.locationIds),
        eb.and([
          eb('location_id', 'is', null),
          eb.exists(
            eb
              .selectFrom('platform.resource_working_hours as w')
              .select('w.id')
              .whereRef('w.resource_id', '=', 'platform.bookable_resource.id')
              .where('w.location_id', 'in', scope.locationIds),
          ),
        ]),
      ]),
    );
  return new Set((await q.execute()).map((r) => r.id));
}

export async function createResource(
  c: SchedulingCtx,
  input: { name: string; locationId?: string | null; resourceTypeId?: string | null },
): Promise<ResourceRecord> {
  if (input.locationId) ref('location_id', input.locationId);
  if (input.resourceTypeId) {
    ref('resource_type_id', input.resourceTypeId);
    const t = await c.tx.db
      .selectFrom('platform.resource_type')
      .select('id')
      .where('id', '=', input.resourceTypeId)
      .executeTakeFirst();
    if (!t) throw refuse('resource_type_id', 'unknown_reference');
  }
  const row = await c.tx.db
    .insertInto('platform.bookable_resource')
    .values({
      name: input.name,
      location_id: input.locationId ?? null,
      resource_type_id: input.resourceTypeId ?? null,
      updated_at: c.clock.now(),
    })
    .returning(RESOURCE_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await changed(c, 'bookable_resource', row.id, row.version, 'created', 'scheduling.resource.created');
  return toResource(row);
}

/**
 * The Membership a Resource links to must be an active staff Membership of this tenant (row level security hides
 * another tenant's): anything else is the same 400 as an unknown id, with no hint which it was.
 */
async function assertLinkableMembership(c: SchedulingCtx, membershipId: string): Promise<void> {
  ref('membership_id', membershipId);
  const m = await c.tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('id', '=', membershipId)
    .where('kind', '=', 'staff')
    .where('status', '=', 'active')
    .where('removed_at', 'is', null)
    .executeTakeFirst();
  if (!m) throw refuse('membership_id', 'unknown_reference');
}

/**
 * The caller holds the row lock (getResource with lock) and has compared If-Match. `membershipId` and `noCrmUser` are
 * the person link of PADR-033; the route has already required `scheduling.manage` for the whole tenant for them. They
 * move the version like every other change, and the audit row carries ids and codes only.
 */
export async function updateResource(
  c: SchedulingCtx,
  id: string,
  patch: { name?: string; resourceTypeId?: string | null; membershipId?: string | null; noCrmUser?: boolean },
): Promise<ResourceRecord> {
  const linkChange = patch.membershipId !== undefined || patch.noCrmUser !== undefined;
  if (linkChange) {
    const cur = await c.tx.db
      .selectFrom('platform.bookable_resource')
      .select(['membership_id', 'no_crm_user'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const nextMembership = patch.membershipId === undefined ? cur.membership_id : patch.membershipId;
    const nextNoUser = patch.noCrmUser === undefined ? cur.no_crm_user : patch.noCrmUser;
    if (nextMembership !== null && nextNoUser) throw refuse('no_crm_user', 'link_conflict');
    // nobody links a Resource to their own Membership (the mirror of the role rule `self_assign`): that would hand
    // them another doctor's patients. 403, the same answer a refused role change gives.
    if (patch.membershipId && c.actor.actorType === 'membership' && patch.membershipId === c.actor.actorId)
      throw new ProblemError('forbidden');
    if (patch.membershipId) await assertLinkableMembership(c, patch.membershipId);
  }
  if (patch.resourceTypeId) {
    ref('resource_type_id', patch.resourceTypeId);
    const t = await c.tx.db
      .selectFrom('platform.resource_type')
      .select('id')
      .where('id', '=', patch.resourceTypeId)
      .executeTakeFirst();
    if (!t) throw refuse('resource_type_id', 'unknown_reference');
  }
  const row = await c.tx.db
    .updateTable('platform.bookable_resource')
    .set({
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.resourceTypeId === undefined ? {} : { resource_type_id: patch.resourceTypeId }),
      ...(patch.membershipId === undefined ? {} : { membership_id: patch.membershipId }),
      ...(patch.noCrmUser === undefined ? {} : { no_crm_user: patch.noCrmUser }),
      version: sql<number>`version + 1`,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .returning(RESOURCE_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await changed(
    c,
    'bookable_resource',
    id,
    row.version,
    'updated',
    linkChange ? 'scheduling.resource.person_link_changed' : 'scheduling.resource.updated',
    linkChange
      ? {
          // ids and codes only: which Membership (or none), and whether the person is marked "no CRM user"
          membership_id: row.membership_id ?? 'none',
          no_crm_user: row.no_crm_user ? 'true' : 'false',
        }
      : {},
  );
  return toResource(row);
}

async function bumpResource(c: SchedulingCtx, id: string, action: string, data: Record<string, string>) {
  const row = await c.tx.db
    .updateTable('platform.bookable_resource')
    .set({ version: sql<number>`version + 1`, updated_at: c.clock.now() })
    .where('id', '=', id)
    .returning('version')
    .executeTakeFirstOrThrow();
  await changed(c, 'bookable_resource', id, row.version, 'updated', action, data);
}

// --- a resource's schedule: working hours (per Location), breaks and time off ---

export interface HoursRow {
  id: string;
  weekday: number;
  from: string;
  to: string;
}
export interface WorkingHoursRow extends HoursRow {
  locationId: string;
}
export interface DaysRow {
  id: string;
  firstDay: string;
  lastDay: string;
  category: string;
}

const hhmm = (t: string) => t.slice(0, 5);

/** `onlyLocations`: a caller who may see only some Locations gets only the rows of those (never another Location's schedule). */
export async function listWorkingHours(
  tx: TenantTx,
  resourceId: string,
  page: Page,
  onlyLocations?: string[],
): Promise<Paged<WorkingHoursRow>> {
  let q = tx.db
    .selectFrom('platform.resource_working_hours')
    .select(['id', 'location_id', 'weekday', 'starts_at', 'ends_at'])
    .where('resource_id', '=', resourceId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (onlyLocations) q = q.where('location_id', 'in', onlyLocations.length > 0 ? onlyLocations : [NIL]);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({
      id: r.id,
      locationId: r.location_id,
      weekday: r.weekday,
      from: hhmm(r.starts_at),
      to: hhmm(r.ends_at),
    })),
    next: p.next,
  };
}

export async function addWorkingHours(
  c: SchedulingCtx,
  resource: ResourceRecord,
  input: { locationId: string; weekday: number; from: string; to: string },
): Promise<WorkingHoursRow> {
  // a resource fixed to a Location works only there (the database cannot say it: the column is nullable)
  if (resource.locationId && resource.locationId !== input.locationId)
    throw refuse('location_id', 'resource_fixed_to_other_location');
  checkRange(input.from, input.to);
  const row = await c.tx.db
    .insertInto('platform.resource_working_hours')
    .values({
      resource_id: resource.id,
      location_id: input.locationId,
      weekday: input.weekday,
      starts_at: input.from,
      ends_at: input.to,
    })
    .returning(['id', 'location_id', 'weekday', 'starts_at', 'ends_at'])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpResource(c, resource.id, 'scheduling.resource.working_hours_added', { row_id: row.id });
  return {
    id: row.id,
    locationId: row.location_id,
    weekday: row.weekday,
    from: hhmm(row.starts_at),
    to: hhmm(row.ends_at),
  };
}

/** Returns the Location of the removed row (the route checks the caller's right for it before calling `removeWorkingHours`). */
export async function workingHoursLocation(
  tx: TenantTx,
  resourceId: string,
  id: string,
): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('platform.resource_working_hours')
    .select('location_id')
    .where('id', '=', id)
    .where('resource_id', '=', resourceId)
    .executeTakeFirst();
  return r?.location_id;
}

export async function removeWorkingHours(c: SchedulingCtx, resourceId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.resource_working_hours')
    .where('id', '=', id)
    .where('resource_id', '=', resourceId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpResource(c, resourceId, 'scheduling.resource.working_hours_removed', { row_id: id });
  return true;
}

export async function listBreaks(tx: TenantTx, resourceId: string, page: Page): Promise<Paged<HoursRow>> {
  let q = tx.db
    .selectFrom('platform.resource_break')
    .select(['id', 'weekday', 'starts_at', 'ends_at'])
    .where('resource_id', '=', resourceId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({ id: r.id, weekday: r.weekday, from: hhmm(r.starts_at), to: hhmm(r.ends_at) })),
    next: p.next,
  };
}

export async function addBreak(
  c: SchedulingCtx,
  resourceId: string,
  input: { weekday: number; from: string; to: string },
): Promise<HoursRow> {
  checkRange(input.from, input.to);
  const row = await c.tx.db
    .insertInto('platform.resource_break')
    .values({ resource_id: resourceId, weekday: input.weekday, starts_at: input.from, ends_at: input.to })
    .returning(['id', 'weekday', 'starts_at', 'ends_at'])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpResource(c, resourceId, 'scheduling.resource.break_added', { row_id: row.id });
  return { id: row.id, weekday: row.weekday, from: hhmm(row.starts_at), to: hhmm(row.ends_at) };
}

export async function removeBreak(c: SchedulingCtx, resourceId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.resource_break')
    .where('id', '=', id)
    .where('resource_id', '=', resourceId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpResource(c, resourceId, 'scheduling.resource.break_removed', { row_id: id });
  return true;
}

export async function listTimeOff(tx: TenantTx, resourceId: string, page: Page): Promise<Paged<DaysRow>> {
  let q = tx.db
    .selectFrom('platform.resource_time_off')
    .select([
      'id',
      sql<string>`first_day::text`.as('first_day'),
      sql<string>`last_day::text`.as('last_day'),
      'category',
    ])
    .where('resource_id', '=', resourceId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({ id: r.id, firstDay: r.first_day, lastDay: r.last_day, category: r.category })),
    next: p.next,
  };
}

export async function addTimeOff(
  c: SchedulingCtx,
  resourceId: string,
  input: { firstDay: string; lastDay: string; category: 'leave' | 'training' | 'unavailable' | 'other' },
): Promise<DaysRow> {
  checkDays(input.firstDay, input.lastDay);
  const row = await c.tx.db
    .insertInto('platform.resource_time_off')
    .values({
      resource_id: resourceId,
      first_day: input.firstDay,
      last_day: input.lastDay,
      category: input.category,
    })
    .returning([
      'id',
      sql<string>`first_day::text`.as('first_day'),
      sql<string>`last_day::text`.as('last_day'),
      'category',
    ])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpResource(c, resourceId, 'scheduling.resource.time_off_added', { row_id: row.id });
  return { id: row.id, firstDay: row.first_day, lastDay: row.last_day, category: row.category };
}

export async function removeTimeOff(c: SchedulingCtx, resourceId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.resource_time_off')
    .where('id', '=', id)
    .where('resource_id', '=', resourceId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpResource(c, resourceId, 'scheduling.resource.time_off_removed', { row_id: id });
  return true;
}

// --- a Location's opening hours, closures and booking rules ---

export async function lockLocation(tx: TenantTx, id: string): Promise<{ id: string } | undefined> {
  return tx.db
    .selectFrom('platform.location')
    .select('id')
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}
export async function getLocation(
  tx: TenantTx,
  id: string,
): Promise<{ id: string; scheduleVersion: number } | undefined> {
  const r = await tx.db
    .selectFrom('platform.location')
    .select(['id', 'schedule_version'])
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? { id: r.id, scheduleVersion: r.schedule_version } : undefined;
}

async function bumpLocation(c: SchedulingCtx, id: string, action: string, data: Record<string, string>) {
  const row = await c.tx.db
    .updateTable('platform.location')
    .set({ schedule_version: sql<number>`schedule_version + 1` })
    .where('id', '=', id)
    .returning('schedule_version')
    .executeTakeFirstOrThrow();
  await changed(c, 'location_schedule', id, row.schedule_version, 'updated', action, data);
}

export async function listOpeningHours(
  tx: TenantTx,
  locationId: string,
  page: Page,
): Promise<Paged<HoursRow>> {
  let q = tx.db
    .selectFrom('platform.location_opening_hours')
    .select(['id', 'weekday', 'opens_at', 'closes_at'])
    .where('location_id', '=', locationId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({
      id: r.id,
      weekday: r.weekday,
      from: hhmm(r.opens_at),
      to: hhmm(r.closes_at),
    })),
    next: p.next,
  };
}

export async function addOpeningHours(
  c: SchedulingCtx,
  locationId: string,
  input: { weekday: number; from: string; to: string },
): Promise<HoursRow> {
  checkRange(input.from, input.to);
  const row = await c.tx.db
    .insertInto('platform.location_opening_hours')
    .values({ location_id: locationId, weekday: input.weekday, opens_at: input.from, closes_at: input.to })
    .returning(['id', 'weekday', 'opens_at', 'closes_at'])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpLocation(c, locationId, 'scheduling.location.opening_hours_added', { row_id: row.id });
  return { id: row.id, weekday: row.weekday, from: hhmm(row.opens_at), to: hhmm(row.closes_at) };
}

export async function removeOpeningHours(c: SchedulingCtx, locationId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.location_opening_hours')
    .where('id', '=', id)
    .where('location_id', '=', locationId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpLocation(c, locationId, 'scheduling.location.opening_hours_removed', { row_id: id });
  return true;
}

export async function listClosures(tx: TenantTx, locationId: string, page: Page): Promise<Paged<DaysRow>> {
  let q = tx.db
    .selectFrom('platform.location_closure')
    .select([
      'id',
      sql<string>`first_day::text`.as('first_day'),
      sql<string>`last_day::text`.as('last_day'),
      'category',
    ])
    .where('location_id', '=', locationId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  const p = paged(await q.execute(), page.limit);
  return {
    rows: p.rows.map((r) => ({ id: r.id, firstDay: r.first_day, lastDay: r.last_day, category: r.category })),
    next: p.next,
  };
}

export async function addClosure(
  c: SchedulingCtx,
  locationId: string,
  input: { firstDay: string; lastDay: string; category: 'holiday' | 'maintenance' | 'training' | 'other' },
): Promise<DaysRow> {
  checkDays(input.firstDay, input.lastDay);
  const row = await c.tx.db
    .insertInto('platform.location_closure')
    .values({
      location_id: locationId,
      first_day: input.firstDay,
      last_day: input.lastDay,
      category: input.category,
    })
    .returning([
      'id',
      sql<string>`first_day::text`.as('first_day'),
      sql<string>`last_day::text`.as('last_day'),
      'category',
    ])
    .executeTakeFirstOrThrow()
    .catch(mapDb);
  await bumpLocation(c, locationId, 'scheduling.location.closure_added', { row_id: row.id });
  return { id: row.id, firstDay: row.first_day, lastDay: row.last_day, category: row.category };
}

export async function removeClosure(c: SchedulingCtx, locationId: string, id: string): Promise<boolean> {
  const gone = await c.tx.db
    .deleteFrom('platform.location_closure')
    .where('id', '=', id)
    .where('location_id', '=', locationId)
    .returning('id')
    .executeTakeFirst();
  if (!gone) return false;
  await bumpLocation(c, locationId, 'scheduling.location.closure_removed', { row_id: id });
  return true;
}

export interface BookingRules {
  slotGranularityMin: number;
  minNoticeMin: number;
  maxDaysAhead: number;
  /** false: the platform defaults apply (the Location has no row) */
  custom: boolean;
}

export async function getBookingRules(tx: TenantTx, locationId: string): Promise<BookingRules> {
  const r = await tx.db
    .selectFrom('platform.location_booking_rule')
    .select(['slot_granularity_min', 'min_notice_min', 'max_days_ahead'])
    .where('location_id', '=', locationId)
    .executeTakeFirst();
  return r
    ? {
        slotGranularityMin: r.slot_granularity_min,
        minNoticeMin: r.min_notice_min,
        maxDaysAhead: r.max_days_ahead,
        custom: true,
      }
    : { ...DEFAULT_BOOKING_RULES, custom: false };
}

/** Replace the Location's rules (one row). The caller holds the Location's row lock. */
export async function setBookingRules(
  c: SchedulingCtx,
  locationId: string,
  rules: { slotGranularityMin: number; minNoticeMin: number; maxDaysAhead: number },
): Promise<BookingRules> {
  const now = c.clock.now();
  await c.tx.db
    .insertInto('platform.location_booking_rule')
    .values({
      location_id: locationId,
      slot_granularity_min: rules.slotGranularityMin,
      min_notice_min: rules.minNoticeMin,
      max_days_ahead: rules.maxDaysAhead,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'location_id']).doUpdateSet({
        slot_granularity_min: rules.slotGranularityMin,
        min_notice_min: rules.minNoticeMin,
        max_days_ahead: rules.maxDaysAhead,
        updated_at: now,
      }),
    )
    .execute()
    .catch(mapDb);
  await bumpLocation(c, locationId, 'scheduling.location.booking_rules_set', {});
  return { ...rules, custom: true };
}

// --- checks the database also makes, done first so the answer names the field ---

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;
function checkRange(from: string, to: string): void {
  if (!TIME.test(from) || from === '24:00') throw refuse('from', 'invalid_time');
  if (!TIME.test(to)) throw refuse('to', 'invalid_time');
  if (from >= to) throw refuse('to', 'range_not_increasing');
}
const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
function checkDays(first: string, last: string): void {
  for (const [f, v] of [
    ['first_day', first],
    ['last_day', last],
  ] as const) {
    if (!DAY.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw refuse(f, 'invalid_date');
    // 2026-02-30 parses in some engines as March; the round trip catches it
    if (new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) throw refuse(f, 'invalid_date');
  }
  if (first > last) throw refuse('last_day', 'range_not_increasing');
}

/**
 * A person with no fixed Location whose every Location of work keeps its bookings in an external system: their
 * schedule is owned there too (422), so breaks, time off and changes are refused. A person who also works at a
 * Scheduling-owned Location stays editable (the rows apply to that Location).
 */
export async function worksOnlyAtExternalLocations(tx: TenantTx, resourceId: string): Promise<boolean> {
  const r = await sql<{ total: number; ext: number }>`
    select count(distinct w.location_id)::int as total, count(distinct c.location_id)::int as ext
    from platform.resource_working_hours w
    left join platform.location_booking_connection c on c.location_id = w.location_id and c.state = 'active'
    where w.resource_id = ${resourceId}`.execute(tx.db);
  const row = r.rows[0];
  return row !== undefined && row.total > 0 && row.total === row.ext;
}
