// Custom field definitions (UI1-12; PADR-004, 013, 036, 040): GET and POST /v1/custom-field-definitions and PATCH
// /v1/custom-field-definitions/{id}, all behind `custom_fields.manage`. The model is `src/platform/fields` (no new
// table, no migration). The ETag of a definition is its version, quoted. A PATCH takes the definition's row lock
// before it compares If-Match, so two changes with the same If-Match give one 200 and one 412. The permission is
// checked BEFORE any lookup, so a caller without it gets the same 403 for a real, foreign, unknown or malformed id.
// Another tenant's definition answers like an unknown one (404; row level security hides it). Refusals are 400
// `bad_request` with an errors[] code (too_many_fields, invalid_definition, field_archived, immutable_field), never
// a new Problem code. Audit rows (written by the fields module) hold ids and versions only, never a label or value.
// The data tier of a definition decides who sees and changes it (PADR-036): a sensitive or health definition is left
// out of the list for a caller without its data permission (omitted, not blanked), and a PATCH of it is 403 after the
// lookup, so another tenant's id still answers 404 first.
// The tenant's custom-field settings (M10-06, PADR-093): GET and PATCH /v1/custom-field-settings, behind the same
// `custom_fields.manage` (no new permission). `free_text_default` decides the classification of a NEW free-text field
// created without an explicit one; nothing existing is reclassified. A tenant without a row reads normal, version 0,
// ETag "0". PATCH is JSON Merge Patch with If-Match always required (also for the first write); If-Match is compared
// BEFORE a no-op is recognised, so a stale one is 412 even when the body repeats the current value. The first write is
// `insert ... on conflict do nothing` and a later one a conditional update on the version, so two racing writes give
// one 200 and one 412, never a 500. A real change writes one audit row with the old and the new value (codes only).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import {
  type Actor,
  archiveFieldDefinition,
  createFieldDefinition,
  type FieldDefinition,
  FieldRejected,
  getFieldDefinition,
  listFieldDefinitions,
  resolveNewFieldClassification,
  updateFieldDefinition,
} from '../../fields/index.ts';
import { isUuid } from '../../ids.ts';
import { type Grants, type PermissionCatalogue, platformPermissions } from '../../policy/index.ts';
import { markSearchStale } from '../../search/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const MANAGE = 'custom_fields.manage';
const BASE = '/v1/custom-field-definitions';
const SETTINGS = '/v1/custom-field-settings';
/** what a tenant may choose as the default of a new free-text field; sensitive is left out on purpose (PADR-093) */
const FREE_TEXT_DEFAULTS = ['normal', 'health'] as const;
type FreeTextDefault = (typeof FREE_TEXT_DEFAULTS)[number];
/** what the routes accept; the fields module supports more (datetime, reference), the UI does not yet */
const ENTITY_TYPES = ['contact', 'inquiry', 'company', 'deal'] as const;
const FIELD_TYPES = ['text', 'number', 'date', 'choice', 'boolean'] as const;
const CLASSIFICATIONS = ['normal', 'sensitive', 'health'] as const;
type Classification = (typeof CLASSIFICATIONS)[number];
/** the caller must hold the tier's data permission to define a field of that tier */
const TIER_PERMISSION: Record<Classification, string | null> = {
  normal: null,
  sensitive: 'sensitive_data.view',
  health: 'health_data.view',
};
/**
 * The one visibility permission a new definition gets. Sensitive and health fields use their tier permission (the
 * fields module requires it). A normal field gets none (`null`): whoever may read or write the record reads and
 * writes the field, also a member whose role is scoped to one Location; the record's own permission and Location
 * scope decide.
 */
const VISIBILITY: Record<Classification, string | null> = {
  normal: null,
  sensitive: 'sensitive_data.view',
  health: 'health_data.view',
};
/** May this caller see and change the definition? A sensitive or health one needs its own (tier) permission. */
const tierAllows = (grants: Grants, d: { classification: string; permission: string | null }) =>
  d.classification === 'normal' || (d.permission !== null && grants.has(d.permission));

/** cannot change after creation: refused with errors[] code `immutable_field` */
const IMMUTABLE = ['key', 'field_type', 'entity_type', 'classification', 'permission'] as const;

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema
// that nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;
// no `type`, so the validator cannot coerce null or a string into a boolean
const BOOL = { enum: [true, false] } as const;
const LABEL = { type: 'string', minLength: 1, maxLength: 120 } as const;
const OPTION_IN = {
  type: 'object',
  required: ['label'],
  additionalProperties: NOTHING,
  properties: { label: LABEL },
} as const;

const definitionSchema = {
  type: 'object',
  required: [
    'id',
    'key',
    'label',
    'field_type',
    'required',
    'options',
    'filterable',
    'classification',
    'status',
    'etag',
  ],
  properties: {
    id: { type: 'string' },
    key: { type: 'string' },
    label: { type: 'string' },
    field_type: { type: 'string' },
    required: { type: 'boolean' },
    options: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label', 'retired'],
        properties: { id: { type: 'string' }, label: { type: 'string' }, retired: { type: 'boolean' } },
      },
    },
    filterable: { type: 'boolean' },
    classification: { type: 'string' },
    status: { type: 'string' },
    etag: { type: 'string' },
  },
} as const;

interface DefinitionOut {
  id: string;
  key: string;
  label: string;
  field_type: string;
  required: boolean;
  options: { id: string; label: string; retired: boolean }[];
  filterable: boolean;
  classification: string;
  status: string;
  etag: string;
}

const etagOf = (version: number) => `"${version}"`;

const toApi = (d: FieldDefinition): DefinitionOut => ({
  id: d.id,
  key: d.key,
  label: d.label,
  field_type: d.type,
  required: d.required,
  // a deleted option (PADR-107) is no longer the business's to see or choose; history keeps its label internally
  options: d.options.filter((o) => !o.deleted).map((o) => ({ id: o.id, label: o.label, retired: o.retired })),
  filterable: d.filterable,
  classification: d.classification,
  status: d.status,
  etag: etagOf(d.version),
});

/** A stale If-Match (a definition's or the settings'): answered 412 with the current ETag. */
class StaleDefinition extends Error {
  readonly current: string;
  constructor(current: string) {
    super('stale field definition etag');
    this.current = current;
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what the caller sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

/** A rejection from the fields module: its code in errors[], the field named by the schema, never a value. */
const rejected =
  (field: string) =>
  (e: unknown): never => {
    if (e instanceof FieldRejected) return bad(field, e.code);
    throw e;
  };

function ifMatch(req: FastifyRequest): string {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"([^"]*)"$/.exec(String(raw));
  return m ? (m[1] as string) : String(raw);
}

const actorOf = (p: PipelineContext, req: FastifyRequest): Actor => ({
  actorType: p.principal.kind,
  actorId: p.principal.id,
  correlationId: String(req.id),
});

export function registerCustomFieldRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: Pipeline;
    clock: Clock;
    /** the permission catalogue the pipeline uses (default: the platform's) */
    permissions?: PermissionCatalogue;
    /** switching `filterable` on enqueues the field's index backfill (M7-12b); without it that switch fails */
    registry?: WorkRegistry;
  },
): void {
  const { pipeline, clock } = deps;
  const catalogue = deps.permissions ?? platformPermissions();
  registerFieldSettingsRoutes(app, pipeline, clock);

  app.get<{ Querystring: { entity_type: (typeof ENTITY_TYPES)[number] } }>(
    BASE,
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['entity_type'],
          additionalProperties: false,
          properties: { entity_type: { type: 'string', enum: [...ENTITY_TYPES] } },
        },
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: definitionSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const data = await pipeline.run(req, async ({ tx, access }) => {
        await access.require(MANAGE);
        const grants = await access.grants();
        // creation order (uuidv7 ids), archived ones included; a tier the caller lacks is omitted
        return (await listFieldDefinitions(tx, req.query.entity_type))
          .filter((d) => tierAllows(grants, d))
          .map(toApi);
      });
      return reply.header('cache-control', 'no-store').send({ data });
    },
  );

  interface CreateBody {
    entity_type: (typeof ENTITY_TYPES)[number];
    key: string;
    label: string;
    field_type: (typeof FIELD_TYPES)[number];
    required?: boolean;
    options?: { label: string }[];
    filterable?: boolean;
    classification?: Classification;
  }
  app.post<{ Body: CreateBody }>(
    BASE,
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['entity_type', 'key', 'label', 'field_type'],
          additionalProperties: NOTHING,
          properties: {
            entity_type: { type: 'string', enum: [...ENTITY_TYPES] },
            key: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' },
            label: LABEL,
            field_type: { type: 'string', enum: [...FIELD_TYPES] },
            required: BOOL,
            options: { type: 'array', maxItems: 100, items: OPTION_IN },
            filterable: BOOL,
            classification: { type: 'string', enum: [...CLASSIFICATIONS] },
          },
        },
        response: { 201: definitionSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        // resolved once per request (PADR-093: explicit wins, then the tenant's free-text default) and passed down as an
        // explicit value; the tier permission is checked on the resolved value before anything is written
        const classification = await resolveNewFieldClassification(p.tx, b.field_type, b.classification);
        const tier = TIER_PERMISSION[classification];
        // defining a sensitive or health field needs that data permission tenant-wide
        if (tier !== null) await p.access.require(tier);
        const def = await createFieldDefinition(p.tx, clock, catalogue, actorOf(p, req), {
          entityType: b.entity_type,
          key: b.key,
          label: b.label,
          type: b.field_type,
          permission: VISIBILITY[classification],
          classification,
          ...(b.required === undefined ? {} : { required: b.required }),
          ...(b.options === undefined ? {} : { options: b.options.map((o) => ({ label: o.label })) }),
          ...(b.filterable === undefined ? {} : { filterable: b.filterable }),
        }).catch(rejected('definition'));
        return { status: 201, body: toApi(def) };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(201).header('cache-control', 'no-store').header('etag', r.body.etag).send(r.body);
    },
  );

  interface PatchBody {
    label?: string;
    required?: boolean;
    filterable?: boolean;
    add_options?: { label: string }[];
    retire_option_ids?: string[];
    status?: 'archived';
    // accepted by the schema only so they can be refused by name
    key?: unknown;
    field_type?: unknown;
    entity_type?: unknown;
    classification?: unknown;
    permission?: unknown;
  }
  app.patch<{ Params: { id: string }; Body: PatchBody }>(
    `${BASE}/:id`,
    {
      // checked inside the pipeline, after the permission, so a caller without it learns nothing from the body
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          minProperties: 1,
          properties: {
            label: LABEL,
            required: BOOL,
            filterable: BOOL,
            add_options: { type: 'array', minItems: 1, maxItems: 100, items: OPTION_IN },
            retire_option_ids: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: { type: 'string', minLength: 1, maxLength: 64 },
            },
            // one way: an archived field is never restored here
            status: { type: 'string', enum: ['archived'] },
            ...Object.fromEntries(IMMUTABLE.map((k) => [k, {}])),
          },
        },
        response: { 200: definitionSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          if (req.validationError) throw invalid(req.validationError);
          const b = req.body;
          const frozen = IMMUTABLE.find((k) => b[k] !== undefined);
          if (frozen) bad(frozen, 'immutable_field');
          // archiving is a change of its own: no other change rides along with it
          if (b.status !== undefined && Object.keys(b).length > 1) bad('status', 'archive_alone');
          const id = req.params.id;
          if (!isUuid(id)) throw new ProblemError('not_found');
          const cur = await p.tx.db
            .selectFrom('platform.field_definition')
            .select(['id', 'status', 'version', 'classification', 'permission', 'entity_type'])
            .where('id', '=', id)
            .where('status', '!=', 'purged')
            .forUpdate()
            .executeTakeFirst();
          if (!cur) throw new ProblemError('not_found');
          // the definition's data tier: 403 for a caller without it (after the 404, before the version is compared)
          if (!tierAllows(await p.access.grants(), cur)) throw new ProblemError('forbidden');
          const expected = ifMatch(req);
          if (etagOf(cur.version) !== `"${expected}"`) throw new StaleDefinition(etagOf(cur.version));
          if (cur.status !== 'active') bad('status', 'field_archived');

          const actor = actorOf(p, req);
          if (b.status === 'archived') {
            await archiveFieldDefinition(p.tx, clock, actor, id);
            // an archived field is no longer searchable: its words leave the search rows when the owning module's
            // rebuild rewrites them (the worker's hourly check finds the stale rows; M8-06)
            await markSearchStale(p.tx, cur.entity_type);
          } else {
            await updateFieldDefinition(
              p.tx,
              clock,
              actor,
              id,
              {
                ...(b.label === undefined ? {} : { label: b.label }),
                ...(b.required === undefined ? {} : { required: b.required }),
                ...(b.filterable === undefined ? {} : { filterable: b.filterable }),
                ...(b.add_options === undefined
                  ? {}
                  : { addOptions: b.add_options.map((o) => ({ label: o.label })) }),
                ...(b.retire_option_ids === undefined ? {} : { retireOptionIds: b.retire_option_ids }),
              },
              deps.registry ? { registry: deps.registry } : {},
            ).catch(rejected('definition'));
          }
          const def = (await getFieldDefinition(p.tx, id)) as FieldDefinition;
          return { status: 200, body: toApi(def) };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(200).header('cache-control', 'no-store').header('etag', r.body.etag).send(r.body);
      } catch (e) {
        if (e instanceof StaleDefinition) return stale(reply, e.current);
        throw e;
      }
    },
  );
}

const settingsSchema = {
  type: 'object',
  required: ['free_text_default', 'version'],
  properties: { free_text_default: { type: 'string' }, version: { type: 'integer' } },
} as const;

interface SettingsOut {
  free_text_default: FreeTextDefault;
  version: number;
}

/** The tenant's own row (row level security); none yet reads as normal at version 0, the behaviour before M10-06. */
async function readSettings(tx: PipelineContext['tx'], lock: boolean): Promise<SettingsOut> {
  let q = tx.db.selectFrom('platform.field_settings').select(['free_text_default', 'version']);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  return row ?? { free_text_default: 'normal', version: 0 };
}

function registerFieldSettingsRoutes(app: FastifyInstance, pipeline: Pipeline, clock: Clock): void {
  app.get(SETTINGS, { schema: { response: { 200: settingsSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async ({ tx, access }) => {
      await access.require(MANAGE);
      return readSettings(tx, false);
    });
    return reply.header('cache-control', 'no-store').header('etag', etagOf(body.version)).send(body);
  });

  app.patch<{ Body: { free_text_default?: FreeTextDefault } }>(
    SETTINGS,
    {
      // checked inside the pipeline, after the permission, so a caller without it learns nothing from the body
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          // no `type`, so the validator cannot coerce null or true into a string
          properties: { free_text_default: { enum: [...FREE_TEXT_DEFAULTS] } },
        },
        response: { 200: settingsSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          if (req.validationError) throw invalid(req.validationError);
          const expected = ifMatch(req);
          // locks the row when there is one, so a racing change waits and then sees the new version
          const cur = await readSettings(p.tx, true);
          if (etagOf(cur.version) !== `"${expected}"`) throw new StaleDefinition(etagOf(cur.version));
          const next = req.body.free_text_default ?? cur.free_text_default;
          // nothing changes: no write, no version bump, no audit row
          if (next === cur.free_text_default) return { status: 200, body: cur };

          const now = clock.now();
          if (cur.version === 0) {
            const ins = await p.tx.db
              .insertInto('platform.field_settings')
              .values({ free_text_default: next, updated_at: now })
              .onConflict((oc) => oc.column('tenant_id').doNothing())
              .returning('version')
              .executeTakeFirst();
            // another first write won the race: its row is committed and visible to this new statement
            if (!ins) throw new StaleDefinition(etagOf((await readSettings(p.tx, false)).version));
          } else {
            const upd = await p.tx.db
              .updateTable('platform.field_settings')
              .set((eb) => ({ free_text_default: next, version: eb('version', '+', 1), updated_at: now }))
              .where('version', '=', cur.version)
              .returning('version')
              .executeTakeFirst();
            if (!upd) throw new StaleDefinition(etagOf((await readSettings(p.tx, false)).version));
          }
          await audit(p.tx, {
            ...actorOf(p, req),
            action: 'field_settings.free_text_default_changed',
            entityType: 'field_settings',
            // codes only; jsonb stores keys shortest first, then by bytes, so `previous` reads before `selected`
            data: { previous: cur.free_text_default, selected: next },
          });
          return { status: 200, body: { free_text_default: next, version: cur.version + 1 } };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        return reply
          .code(200)
          .header('cache-control', 'no-store')
          .header('etag', etagOf(r.body.version))
          .send(r.body);
      } catch (e) {
        if (e instanceof StaleDefinition) return stale(reply, e.current);
        throw e;
      }
    },
  );
}

function stale(reply: FastifyReply, current: string) {
  return reply
    .code(412)
    .header('etag', current)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody('precondition_failed'));
}
