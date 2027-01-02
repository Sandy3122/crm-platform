// Deleting a custom field or an option (M15-DEL2; PADR-107 point 7). `custom_fields.manage`, checked first (a caller without
// it gets the same 403 for any id); another tenant's field answers like an unknown one (404, row level security); a
// sensitive or health field needs its data permission (403 after the 404), as the PATCH of a definition does.
//  GET    /v1/custom-field-definitions/{id}/usage
//  DELETE /v1/custom-field-definitions/{id}                                  no stored values: purged at once
//  POST   /v1/custom-field-definitions/{id}/move-values-and-delete           {replacement_id, option_map}
//  GET    /v1/custom-field-definitions/{id}/options/{option_id}/usage
//  DELETE /v1/custom-field-definitions/{id}/options/{option_id}
//  POST   /v1/custom-field-definitions/{id}/options/{option_id}/move-and-delete  {replacement_id}
// A field with stored values is either moved or archived (PATCH status `archived`); there is no delete with values.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import {
  deleteField,
  deleteOption,
  type FieldDeletionDeps,
  fieldUsage,
  moveFieldValuesAndDelete,
  moveOptionAndDelete,
  optionUsage,
} from '../../fields/deletion.ts';
import { type FieldDefinition, getFieldDefinition } from '../../fields/index.ts';
import { isUuid } from '../../ids.ts';
import { markSearchStale } from '../../search/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';
import { deletionCtxOf, usageItemSchema } from './setting-deletion.ts';

const MANAGE = 'custom_fields.manage';
const BASE = '/v1/custom-field-definitions';
const NOTHING = { not: {} } as const;
const ID = { type: 'string', minLength: 1, maxLength: 64 } as const;

const usageSchema = {
  type: 'object',
  required: ['usage'],
  properties: { usage: { type: 'array', items: usageItemSchema } },
} as const;
const movedSchema = {
  type: 'object',
  required: ['moved'],
  properties: { moved: { type: 'array', items: usageItemSchema } },
} as const;

export function registerFieldDeletionRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: FieldDeletionDeps & { clock: Clock; registry: WorkRegistry },
): void {
  const ctxOf = (req: FastifyRequest, p: PipelineContext) => deletionCtxOf(req, p, deps.clock, deps.registry);

  /** the field, seen by this caller: 404 for unknown, malformed or another tenant's; 403 without its data tier */
  async function fieldOf(p: PipelineContext, id: string): Promise<FieldDefinition> {
    await p.access.require(MANAGE);
    const def = isUuid(id) ? await getFieldDefinition(p.tx, id) : undefined;
    if (!def) throw new ProblemError('not_found');
    const grants = await p.access.grants();
    if (def.classification !== 'normal' && !(def.permission !== null && grants.has(def.permission)))
      throw new ProblemError('forbidden');
    return def;
  }
  const bodyProblem = (req: FastifyRequest) => {
    if (!req.validationError) return;
    throw new ProblemError('bad_request', {
      errors: (req.validationError.validation ?? []).map((v: { instancePath: string; keyword: string }) => ({
        field: v.instancePath.replace(/^\//, '') || 'request',
        code: v.keyword,
      })),
    });
  };
  /** a field that held searchable words leaves the search rows when the owning module rebuilds them (as an archive) */
  const afterSearch = async (p: PipelineContext, def: FieldDefinition) => {
    if (def.searchable) await markSearchStale(p.tx, def.entityType);
  };

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id/usage`,
    { schema: { response: { 200: usageSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const def = await fieldOf(p, req.params.id);
        return { usage: await fieldUsage(ctxOf(req, p), deps, def) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const def = await fieldOf(p, req.params.id);
        await deleteField(ctxOf(req, p), deps, def.id);
        await afterSearch(p, def);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send();
    },
  );

  app.post<{ Params: { id: string }; Body: { replacement_id: string; option_map?: Record<string, string> } }>(
    `${BASE}/:id/move-values-and-delete`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['replacement_id'],
          additionalProperties: NOTHING,
          properties: {
            replacement_id: ID,
            // this field's option id -> a live option id of the replacement (choice fields)
            option_map: { type: 'object', maxProperties: 100, additionalProperties: ID },
          },
        },
        response: { 200: movedSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        bodyProblem(req);
        const def = await fieldOf(p, req.params.id);
        // the replacement is seen the same way (404 unknown or another tenant's, 403 without its tier)
        const to = await fieldOf(p, req.body.replacement_id);
        const out = await moveFieldValuesAndDelete(
          ctxOf(req, p),
          deps,
          def.id,
          to.id,
          req.body.option_map ?? {},
        );
        await afterSearch(p, def);
        await afterSearch(p, to);
        return { status: 200, body: out };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.get<{ Params: { id: string; option_id: string } }>(
    `${BASE}/:id/options/:option_id/usage`,
    { schema: { response: { 200: usageSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const def = await fieldOf(p, req.params.id);
        if (!def.options.some((o) => o.id === req.params.option_id && !o.deleted))
          throw new ProblemError('not_found');
        return { usage: await optionUsage(ctxOf(req, p), deps, def, req.params.option_id) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.delete<{ Params: { id: string; option_id: string } }>(
    `${BASE}/:id/options/:option_id`,
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const def = await fieldOf(p, req.params.id);
        await deleteOption(ctxOf(req, p), deps, def.id, req.params.option_id);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send();
    },
  );

  app.post<{ Params: { id: string; option_id: string }; Body: { replacement_id: string } }>(
    `${BASE}/:id/options/:option_id/move-and-delete`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['replacement_id'],
          additionalProperties: NOTHING,
          properties: { replacement_id: ID },
        },
        response: { 200: movedSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        bodyProblem(req);
        const def = await fieldOf(p, req.params.id);
        const out = await moveOptionAndDelete(
          ctxOf(req, p),
          deps,
          def.id,
          req.params.option_id,
          req.body.replacement_id,
        );
        return { status: 200, body: out };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
