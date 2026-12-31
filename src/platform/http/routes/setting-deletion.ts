// Deleting a setting (M15-DEL2; PADR-107): the three routes every deletable setting has, registered once per kind. What uses
// the item (`GET {base}/{id}/usage`), delete it when nothing current does (`DELETE {base}/{id}`, 204), or move everything to
// another item of the same kind and delete it (`POST {base}/{id}/move-and-delete` with `replacement_id`). The kind's existing
// manage permission, checked first (a caller without it gets the same 403 for any id). Another tenant's item or replacement
// answers exactly like an unknown one (404). The work is the one deletion helper's (src/platform/deletion); what points at
// each kind is the composition root's (src/app/deletion-settings.ts). A Location keeps its own routes (location-deletion.ts:
// it re-grants access rights).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../../clock/index.ts';
import {
  type DeletableKind,
  type DeletionCtx,
  deleteIfUnused,
  moveAndDelete,
  usageOf,
} from '../../deletion/index.ts';
import { isUuid } from '../../ids.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;

export const usageItemSchema = {
  type: 'object',
  required: ['kind', 'count', 'action'],
  properties: {
    kind: { type: 'string' },
    count: { type: 'integer' },
    action: { type: 'string', enum: ['move', 'remove', 'block'] },
  },
} as const;

export interface SettingDeletionRoute {
  /** the collection path (`/v1/inquiry-stages`) */
  readonly base: string;
  /** the kind's existing manage permission (no new one: PADR-107 point 11) */
  readonly permission: string;
  readonly kind: DeletableKind;
  /** a check beyond the tenant (a person Referrer outside the caller's Contact scope): false answers 404 */
  readonly visible?: (p: PipelineContext, id: string) => Promise<boolean>;
  /**
   * Instead of the tenant-wide permission: the kind's own check per item (M15-DEL3: a booking resource fixed to one Location
   * needs the permission at that Location). The permission must be held somewhere first (403). It answers 404 for an item
   * the caller may not see and 403 for one it sees but may not change; `write` is a delete or a move (it may refuse more, as
   * the kind's other writes do). The replacement of a move passes it too.
   */
  readonly authorize?: (p: PipelineContext, id: string, write: boolean) => Promise<void>;
}

export function deletionCtxOf(
  req: FastifyRequest,
  p: PipelineContext,
  clock: Clock,
  registry: WorkRegistry,
): DeletionCtx {
  return {
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
    },
    correlationId: String(req.id),
  };
}

export function registerSettingDeletionRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock; registry: WorkRegistry },
  routes: readonly SettingDeletionRoute[],
): void {
  for (const route of routes) register(app, pipeline, deps, route);
}

function register(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: { clock: Clock; registry: WorkRegistry },
  route: SettingDeletionRoute,
): void {
  const { base, permission, kind } = route;
  const ctxOf = (req: FastifyRequest, p: PipelineContext) => deletionCtxOf(req, p, deps.clock, deps.registry);
  /** a malformed, unknown, another tenant's or hidden id: the same 404 */
  const known = async (p: PipelineContext, id: string, write: boolean) => {
    if (!isUuid(id)) throw new ProblemError('not_found');
    if (route.visible && !(await route.visible(p, id))) throw new ProblemError('not_found');
    await route.authorize?.(p, id, write);
  };
  /** the permission first, before any id or body is looked at: tenant-wide, or somewhere when the kind checks per item */
  const permitted = async (p: PipelineContext) => {
    if (!route.authorize) return p.access.require(permission);
    if (!(await p.access.grants()).hasAny(permission)) throw new ProblemError('forbidden');
  };

  app.get<{ Params: { id: string } }>(
    `${base}/:id/usage`,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['usage'],
            properties: { usage: { type: 'array', items: usageItemSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await permitted(p);
        await known(p, req.params.id, false);
        const u = await usageOf(ctxOf(req, p), kind, req.params.id);
        if (!u) throw new ProblemError('not_found');
        return u;
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${base}/:id`,
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await permitted(p);
        await known(p, req.params.id, true);
        await deleteIfUnused(ctxOf(req, p), kind, req.params.id);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send();
    },
  );

  app.post<{ Params: { id: string }; Body: { replacement_id: string } }>(
    `${base}/:id/move-and-delete`,
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['replacement_id'],
          additionalProperties: NOTHING,
          properties: { replacement_id: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          200: {
            type: 'object',
            required: ['moved', 'removed'],
            properties: {
              moved: { type: 'array', items: usageItemSchema },
              removed: { type: 'array', items: usageItemSchema },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await permitted(p);
        if (req.validationError)
          throw new ProblemError('bad_request', {
            errors: (req.validationError.validation ?? []).map(
              (v: { instancePath: string; keyword: string }) => ({
                field: v.instancePath.replace(/^\//, '') || 'request',
                code: v.keyword,
              }),
            ),
          });
        await known(p, req.params.id, true);
        // a malformed or hidden replacement is just another unknown one
        await known(p, req.body.replacement_id, true);
        const out = await moveAndDelete(ctxOf(req, p), kind, req.params.id, req.body.replacement_id);
        return { status: 200, body: { moved: out.moved, removed: out.removed } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );
}
