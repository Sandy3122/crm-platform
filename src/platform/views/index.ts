// Saved views (M1-15; PADR-036:52, PADR-004:165, PADR-053:296-297). A saved view stores only a name and a
// filter spec for one entity type -- it is never materialized and never caches rows. "Running" a saved view
// means calling that entity's own list route with the stored filters, so every viewer's own permissions and
// field visibility apply every time, never the creator's and never a cached result.
//
// Visibility has two layers: the saved_view ROW (tenant RLS; a private view is seen only by its owner; a
// shared one by anyone who holds that entity's own view permission -- `SavedViewSchemas`, injected by the
// composition root, is the only place that permission name lives, since platform never imports a module) and
// the FILTER CONTENT (a shared view naming a field the viewer cannot read is left out entirely, never shown
// with the field redacted-but-present, which would still confirm the field exists to that viewer).
//
// `filters` is restricted at save time, not just at read time: one custom field (`field_id` + `eq`/`gte`/`lte`,
// checked against the field catalogue with the CREATOR's own grants, so a view can never be saved on a field
// its creator cannot read, and an archived field fails closed the same way) plus a small per-entity allow-list
// of built-in keys (`SavedViewSchemas[type].keys`), each validated as an id or a named enum value -- never free
// text. Only `choice`, `number`, `boolean`, `date` and `datetime` custom fields may be named: PADR-053:297 lists
// dropdown, boolean, number and date fields as filters, never free text, and a `text` field's value would end
// up in a URL query string when the view is run (`assertListFilterable`, reused by the Inquiry list route).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import {
  catalogueFor,
  catalogueId,
  type FieldDefinition,
  FieldRejected,
  type FieldType,
  getFieldDefinition,
  typed,
} from '../fields/index.ts';
import type { Pipeline, PipelineContext } from '../http/auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../http/problems.ts';
import { isUuid } from '../ids.ts';
import type { FieldCatalogue, Grants, PermissionCatalogue } from '../policy/index.ts';

export const SAVED_VIEW_ENTITY_TYPES = [
  'contact',
  'company',
  'inquiry',
  'task',
  'deal',
  'conversation',
] as const;
export type SavedViewEntityType = (typeof SAVED_VIEW_ENTITY_TYPES)[number];

/** Field types PADR-053:297 allows as a list filter: never `text` (free text would end up in a URL) or
 * `reference` (not in the decision's list). Reused by the Inquiry list route for the same reason. */
const LIST_FILTER_TYPES: ReadonlySet<FieldType> = new Set([
  'choice',
  'number',
  'boolean',
  'date',
  'datetime',
]);

export function assertListFilterable(def: FieldDefinition): void {
  if (!def.filterable || !LIST_FILTER_TYPES.has(def.type))
    throw new ProblemError('bad_request', { errors: [{ field: 'field_id', code: 'not_list_filterable' }] });
}

/** A query-string value (always a string) parsed to the primitive `typed()` expects for this field's type. */
export function parseFilterValue(type: FieldType, raw: string): string | number | boolean {
  if (type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new FieldRejected('invalid_value');
    return n;
  }
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new FieldRejected('invalid_value');
  }
  return raw; // choice (option id), date, datetime: typed() validates the string form itself
}

/**
 * The right shape for a FILTER operand -- never the stored value's own constraints (`validation.min/max`),
 * which bound what may be WRITTEN, not what a filter may compare against: `gte=0` on a field whose minimum
 * writable value is 1 is still a perfectly good query. Reuses `typed()` for everything else (date/datetime
 * format, a real non-retired choice option id, a finite number, a real boolean) by checking against a copy
 * of the definition with no `validation` of its own.
 */
export function assertFilterShape(def: FieldDefinition, value: unknown): void {
  typed({ ...def, validation: {} }, value);
}

/** One entity type's saved-view rules: the permission that lets anyone see its views at all, and the built-in
 * filter keys a view may name besides `field_id` (ids or a fixed enum -- never free text). Supplied by the
 * composition root, which is the only place that knows a module's permission names and filter keys. */
export interface EntityFilterSchema {
  viewPermission: string;
  keys: Record<string, 'id' | readonly string[]>;
}
export type SavedViewSchemas = Record<SavedViewEntityType, EntityFilterSchema>;

export interface SavedView {
  id: string;
  entityType: SavedViewEntityType;
  ownerMemberId: string;
  name: string;
  filters: Record<string, unknown>;
  shared: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ViewsCtx {
  tx: TenantTx;
  clock: Clock;
  actor: { actorType: 'membership'; actorId: string; correlationId: string };
  grants: Grants;
}

export class StaleSavedViewVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

interface Row {
  id: string;
  entity_type: SavedViewEntityType;
  owner_member_id: string;
  name: string;
  filters: unknown;
  shared: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toView = (r: Row): SavedView => ({
  id: r.id,
  entityType: r.entity_type,
  ownerMemberId: r.owner_member_id,
  name: r.name,
  filters: r.filters as Record<string, unknown>,
  shared: r.shared,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A refused insert or update becomes a 400 that names the field, never the value (never a raw 23505/23514 500). */
async function guarded<T>(field: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '23505') return bad(field, 'taken');
    if (code === '23514') return bad(field, 'invalid');
    throw e;
  }
}

/**
 * A view the viewer may fully use: every custom field it names is one the viewer's own grants can read right
 * now. A shared view naming a field the viewer cannot read is treated as not visible at all (never shown with
 * the field redacted, which would still confirm the field exists to that viewer). `catalogue` is the caller's
 * own (one entity type per call site), built once and reused across every view checked, not per view.
 */
async function viewerCanUse(
  tx: TenantTx,
  catalogue: FieldCatalogue,
  grants: Grants,
  view: SavedView,
): Promise<boolean> {
  const fieldId = view.filters.field_id;
  if (typeof fieldId !== 'string') return true;
  const def = await getFieldDefinition(tx, fieldId);
  if (!def) return false; // archived/missing since the view was saved: fail closed, same as running it would
  return catalogue.canRead(grants, catalogueId(def));
}

/** The filter spec, checked key by key against the entity's schema, then `field_id` against the field
 * catalogue with the CALLER's own grants (never the creator's at read time; here, at save time, the caller IS
 * the creator). An archived or unreadable field fails closed (PADR-004:165): `assertFilterable` rejects it the
 * same way it rejects any field the grants cannot see. */
async function checkFilters(
  tx: TenantTx,
  permissions: PermissionCatalogue,
  grants: Grants,
  entityType: SavedViewEntityType,
  schema: EntityFilterSchema,
  filters: Record<string, unknown>,
): Promise<void> {
  const fieldId = filters.field_id;
  const ops = (['eq', 'gte', 'lte'] as const).filter((op) => filters[op] !== undefined);
  // a view runs by calling the list route with these filters, and the route refuses field_id combined with
  // any built-in key or with no operator at all: a view this loose could never actually be run
  const builtInKeys = Object.keys(filters).filter((k) => k !== 'field_id' && !ops.includes(k as never));
  if (fieldId === undefined) {
    if (ops.length > 0) return bad('filters', 'field_id_required');
  } else if (builtInKeys.length > 0) {
    return bad('filters', 'field_id_exclusive');
  } else if (ops.length === 0) {
    return bad('filters', 'operator_required');
  }
  for (const [key, value] of Object.entries(filters)) {
    if (key === 'field_id' || key === 'eq' || key === 'gte' || key === 'lte') continue;
    const rule = schema.keys[key];
    if (!rule) return bad('filters', 'unknown_key');
    if (rule === 'id') {
      if (typeof value !== 'string' || !isUuid(value)) return bad('filters', 'invalid');
    } else if (typeof value !== 'string' || !rule.includes(value)) return bad('filters', 'invalid');
  }
  if (fieldId === undefined) return;
  if (typeof fieldId !== 'string' || !isUuid(fieldId)) return bad('filters', 'invalid');
  const def = await getFieldDefinition(tx, fieldId);
  if (!def || def.entityType !== entityType) return bad('filters', 'unknown_field');
  const catalogue = await catalogueFor(tx, permissions, entityType);
  catalogue.assertFilterable(grants, [catalogueId(def)]); // 403 filter_not_permitted: unreadable or archived
  assertListFilterable(def); // 400: the field's type is not one PADR-053:297 allows as a list filter
  // boolean and choice have no ordering: gte/lte on either is a shape error, not something to store
  if (
    (def.type === 'boolean' || def.type === 'choice') &&
    (filters.gte !== undefined || filters.lte !== undefined)
  )
    return bad('filters', 'invalid');
  for (const op of ops) {
    const v = filters[op];
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
      return bad('filters', 'invalid');
    try {
      assertFilterShape(def, v);
    } catch {
      return bad('filters', 'invalid');
    }
  }
}

export interface CreateSavedViewInput {
  entityType: SavedViewEntityType;
  name: string;
  filters?: Record<string, unknown>;
  shared?: boolean;
}

export async function createSavedView(
  c: ViewsCtx,
  permissions: PermissionCatalogue,
  schemas: SavedViewSchemas,
  input: CreateSavedViewInput,
): Promise<SavedView> {
  const schema = schemas[input.entityType];
  if (!c.grants.hasAny(schema.viewPermission)) throw new ProblemError('forbidden');
  if (input.name.trim().length < 1 || input.name.length > 200) bad('name', 'invalid');
  const filters = input.filters ?? {};
  await checkFilters(c.tx, permissions, c.grants, input.entityType, schema, filters);
  const now = c.clock.now();
  const r = await guarded('name', () =>
    c.tx.db
      .insertInto('platform.saved_view')
      .values({
        entity_type: input.entityType,
        owner_member_id: c.actor.actorId,
        name: input.name.trim(),
        filters: JSON.stringify(filters) as never,
        shared: input.shared ?? false,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'saved_view.created',
    entityType: 'saved_view',
    entityId: r.id,
    data: { for_entity_type: input.entityType, shared: r.shared },
  });
  return toView(r as Row);
}

/** The view by id, or undefined when it does not exist, belongs to another tenant (RLS), is private to
 * someone else, names a field this viewer cannot read, or is of an entity type this viewer has no view
 * permission for at all -- every one of those answers like an unknown id (never a 403 that would confirm it
 * exists, and never a field redacted-but-visible). */
export async function getSavedView(
  tx: TenantTx,
  permissions: PermissionCatalogue,
  schemas: SavedViewSchemas,
  id: string,
  ownerMemberId: string,
  grants: Grants,
): Promise<SavedView | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db.selectFrom('platform.saved_view').selectAll().where('id', '=', id).executeTakeFirst();
  if (!r || (!r.shared && r.owner_member_id !== ownerMemberId)) return undefined;
  const view = toView(r as Row);
  if (!grants.hasAny(schemas[view.entityType].viewPermission)) return undefined;
  const catalogue = await catalogueFor(tx, permissions, view.entityType);
  if (!(await viewerCanUse(tx, catalogue, grants, view))) return undefined;
  return view;
}

const LIST_OVERFETCH_CAP = 200;

/** Own views plus shared ones, for one entity type, newest first -- minus any the viewer cannot fully use.
 * Overfetches (up to `LIST_OVERFETCH_CAP`) before that filter so a run of hidden views near the top does not
 * silently shorten the page; there is still no cursor, so a tenant with more than that many views for one
 * entity type can lose views past the cap -- unlikely at today's scale, a follow-up if it stops being true. */
export async function listSavedViews(
  tx: TenantTx,
  permissions: PermissionCatalogue,
  schemas: SavedViewSchemas,
  q: { entityType: SavedViewEntityType; ownerMemberId: string; grants: Grants; limit: number },
): Promise<SavedView[]> {
  if (!q.grants.hasAny(schemas[q.entityType].viewPermission)) throw new ProblemError('forbidden');
  const rows = await tx.db
    .selectFrom('platform.saved_view')
    .selectAll()
    .where('entity_type', '=', q.entityType)
    .where((eb) => eb.or([eb('owner_member_id', '=', q.ownerMemberId), eb('shared', '=', true)]))
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(LIST_OVERFETCH_CAP)
    .execute();
  const views = rows.map((r) => toView(r as Row));
  const catalogue = await catalogueFor(tx, permissions, q.entityType);
  const out: SavedView[] = [];
  for (const v of views) {
    if (out.length >= q.limit) break;
    if (await viewerCanUse(tx, catalogue, q.grants, v)) out.push(v);
  }
  return out;
}

export interface UpdateSavedViewInput {
  name?: string;
  filters?: Record<string, unknown>;
  shared?: boolean;
  expectedVersion: number;
}

/** Only the owner may change a saved view (shared is view-only for everyone else). */
export async function updateSavedView(
  c: ViewsCtx,
  permissions: PermissionCatalogue,
  schemas: SavedViewSchemas,
  id: string,
  input: UpdateSavedViewInput,
): Promise<SavedView> {
  if (input.name !== undefined && (input.name.trim().length < 1 || input.name.length > 200))
    bad('name', 'invalid');
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('platform.saved_view')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur || cur.owner_member_id !== c.actor.actorId) throw new ProblemError('not_found');
  if (input.expectedVersion !== cur.version) throw new StaleSavedViewVersion(cur.version);
  const entityType = cur.entity_type as SavedViewEntityType;
  const filters = input.filters ?? (cur.filters as Record<string, unknown>);
  // re-check on any change to filters, AND whenever shared turns on: a view saved while private, on a field
  // the owner has since lost, must not become visible to the whole tenant without re-passing the same gate
  const sharing = input.shared === true && !cur.shared;
  if (input.filters !== undefined || sharing)
    await checkFilters(c.tx, permissions, c.grants, entityType, schemas[entityType], filters);
  const r = await guarded('name', () =>
    c.tx.db
      .updateTable('platform.saved_view')
      .set({
        name: input.name !== undefined ? input.name.trim() : cur.name,
        filters: JSON.stringify(filters) as never,
        shared: input.shared ?? cur.shared,
        version: cur.version + 1,
        updated_at: c.clock.now(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'saved_view.updated',
    entityType: 'saved_view',
    entityId: id,
    data: { shared: r.shared },
  });
  return toView(r as Row);
}

/** Only the owner may delete a saved view. */
export async function deleteSavedView(c: ViewsCtx, id: string): Promise<void> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('platform.saved_view')
        .select(['owner_member_id'])
        .where('id', '=', id)
        .executeTakeFirst()
    : undefined;
  if (!cur || cur.owner_member_id !== c.actor.actorId) throw new ProblemError('not_found');
  await c.tx.db.deleteFrom('platform.saved_view').where('id', '=', id).execute();
  await audit(c.tx, { ...c.actor, action: 'saved_view.deleted', entityType: 'saved_view', entityId: id });
}

// ---- HTTP -------------------------------------------------------------------------------------------------------

const DEFAULT_LIMIT = 50;

const savedViewSchema = {
  type: 'object',
  required: [
    'id',
    'entity_type',
    'owner_member_id',
    'name',
    'filters',
    'shared',
    'version',
    'created_at',
    'updated_at',
  ],
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    entity_type: { type: 'string', enum: [...SAVED_VIEW_ENTITY_TYPES] },
    owner_member_id: { type: 'string' },
    name: { type: 'string' },
    filters: { type: 'object', additionalProperties: true },
    shared: { type: 'boolean' },
    version: { type: 'integer' },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
} as const;

const present = (r: SavedView) => ({
  id: r.id,
  entity_type: r.entityType,
  owner_member_id: r.ownerMemberId,
  name: r.name,
  filters: r.filters,
  shared: r.shared,
  version: r.version,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

export interface SavedViewRouteDeps {
  clock: Clock;
  permissions: PermissionCatalogue;
  schemas: SavedViewSchemas;
}

export function registerSavedViewRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: SavedViewRouteDeps,
): void {
  const { clock, permissions, schemas } = deps;

  const memberId = (p: PipelineContext): string => {
    if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
    return p.principal.id;
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: 'membership' as const,
    actorId: memberId(p),
    correlationId: req.id,
  });
  const ctxOf = async (req: FastifyRequest, p: PipelineContext): Promise<ViewsCtx> => ({
    tx: p.tx,
    clock,
    actor: actorOf(req, p),
    grants: await p.access.grants(),
  });

  app.get<{ Querystring: { entity_type: SavedViewEntityType; limit?: number } }>(
    '/v1/saved-views',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['entity_type'],
          additionalProperties: false,
          properties: {
            entity_type: { type: 'string', enum: [...SAVED_VIEW_ENTITY_TYPES] },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: savedViewSchema } },
          },
        },
      },
    },
    async (req) =>
      pipeline.run(req, async (p) => {
        const rows = await listSavedViews(p.tx, permissions, schemas, {
          entityType: req.query.entity_type,
          ownerMemberId: memberId(p),
          grants: await p.access.grants(),
          limit: req.query.limit ?? DEFAULT_LIMIT,
        });
        return { data: rows.map(present) };
      }),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/saved-views/:id',
    { schema: { response: { 200: savedViewSchema } } },
    async (req, reply: FastifyReply) =>
      pipeline.run(req, async (p) => {
        const rec = await getSavedView(
          p.tx,
          permissions,
          schemas,
          req.params.id,
          memberId(p),
          await p.access.grants(),
        );
        if (!rec) throw new ProblemError('not_found');
        reply.header('etag', `"${rec.version}"`);
        return present(rec);
      }),
  );

  app.post<{
    Body: {
      entity_type: SavedViewEntityType;
      name: string;
      filters?: Record<string, unknown>;
      shared?: boolean;
    };
  }>(
    '/v1/saved-views',
    {
      schema: {
        body: {
          type: 'object',
          required: ['entity_type', 'name'],
          additionalProperties: false,
          properties: {
            entity_type: { type: 'string', enum: [...SAVED_VIEW_ENTITY_TYPES] },
            name: { type: 'string', minLength: 1, maxLength: 200 },
            filters: { type: 'object', additionalProperties: true },
            shared: { type: 'boolean' },
          },
        },
        response: { 201: savedViewSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const rec = await createSavedView(await ctxOf(req, p), permissions, schemas, {
          entityType: req.body.entity_type,
          name: req.body.name,
          ...(req.body.filters ? { filters: req.body.filters } : {}),
          ...(req.body.shared !== undefined ? { shared: req.body.shared } : {}),
        });
        return { status: 201, body: present(rec) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('location', `/v1/saved-views/${r.body.id}`).send(r.body);
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; filters?: Record<string, unknown>; shared?: boolean };
  }>(
    '/v1/saved-views/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            filters: { type: 'object', additionalProperties: true },
            shared: { type: 'boolean' },
          },
        },
        response: { 200: savedViewSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async (p) => {
          const match = /^"(\d{1,9})"$/.exec(String(req.headers['if-match'] ?? ''));
          if (!req.headers['if-match']) throw new ProblemError('precondition_required');
          if (!match) return bad('if-match', 'invalid');
          const rec = await updateSavedView(await ctxOf(req, p), permissions, schemas, req.params.id, {
            ...(req.body.name !== undefined ? { name: req.body.name } : {}),
            ...(req.body.filters !== undefined ? { filters: req.body.filters } : {}),
            ...(req.body.shared !== undefined ? { shared: req.body.shared } : {}),
            expectedVersion: Number(match[1]),
          });
          return { status: 200, body: present(rec) };
        });
        return reply.code(r.status).send(r.body);
      } catch (e) {
        if (e instanceof StaleSavedViewVersion) {
          return reply
            .code(412)
            .header('etag', `"${e.current}"`)
            .header('cache-control', 'no-store')
            .type(PROBLEM_CONTENT_TYPE)
            .send(problemBody('precondition_failed'));
        }
        throw e;
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/saved-views/:id',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['id'],
            additionalProperties: false,
            properties: { id: { type: 'string' } },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await deleteSavedView(await ctxOf(req, p), req.params.id);
        return { status: 200, body: { id: req.params.id } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).send(r.body);
    },
  );
}
