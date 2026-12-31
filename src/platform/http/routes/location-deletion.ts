// Deleting a Location (M15-DEL1; PADR-107): what uses it, delete it when nothing current does, or move everything to another
// Location and delete it. Tenant-wide `locations.manage` (the permission of every Location change). Another tenant's Location
// answers exactly like an unknown one (404), as the replacement does. The work is the one deletion helper's
// (src/platform/deletion); the list of what points at a Location is the composition root's (src/app/deletion.ts).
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
import { assignRole } from '../../policy/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

const MANAGE = 'locations.manage';
// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;

const usageItem = {
  type: 'object',
  required: ['kind', 'count', 'action'],
  properties: {
    kind: { type: 'string' },
    count: { type: 'integer' },
    action: { type: 'string', enum: ['move', 'remove', 'block'] },
  },
} as const;

interface MoveBody {
  replacement_location_id: string;
  grant_same_access?: boolean;
}

export interface LocationDeletionDeps {
  clock: Clock;
  registry: WorkRegistry;
  kind: DeletableKind;
}

export function registerLocationDeletionRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: LocationDeletionDeps,
): void {
  const { clock, registry, kind } = deps;
  const ctxOf = (req: FastifyRequest, p: PipelineContext): DeletionCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
    },
    correlationId: String(req.id),
  });

  app.get<{ Params: { id: string } }>(
    '/v1/locations/:id/usage',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['usage'],
            properties: { usage: { type: 'array', items: usageItem } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(MANAGE);
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const u = await usageOf(ctxOf(req, p), kind, req.params.id);
        if (!u) throw new ProblemError('not_found');
        return u;
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/locations/:id',
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        await deleteIfUnused(ctxOf(req, p), kind, req.params.id);
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send();
    },
  );

  app.post<{ Params: { id: string }; Body: MoveBody }>(
    '/v1/locations/:id/move-and-delete',
    {
      // the body is checked inside the pipeline, after the session, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['replacement_location_id'],
          additionalProperties: NOTHING,
          properties: {
            replacement_location_id: { type: 'string', minLength: 1, maxLength: 64 },
            grant_same_access: { type: 'boolean' },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['moved', 'removed', 'regranted'],
            properties: {
              moved: { type: 'array', items: usageItem },
              removed: { type: 'array', items: usageItem },
              regranted: { type: 'integer' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError)
          throw new ProblemError('bad_request', {
            errors: (req.validationError.validation ?? []).map(
              (v: { instancePath: string; keyword: string }) => ({
                field: v.instancePath.replace(/^\//, '') || 'request',
                code: v.keyword,
              }),
            ),
          });
        const id = req.params.id;
        const to = req.body.replacement_location_id;
        if (!isUuid(id)) throw new ProblemError('not_found');
        // a malformed replacement is just another unknown one
        if (!isUuid(to)) throw new ProblemError('not_found');
        // the access rights held only at this Location, read before they go with it
        const access = req.body.grant_same_access
          ? await p.tx.db
              .selectFrom('iam.role_assignment')
              .select(['membership_id', 'service_client_id', 'role_id', 'expires_at'])
              .where('location_id', '=', id)
              .execute()
          : [];
        const c = ctxOf(req, p);
        const out = await moveAndDelete(c, kind, id, to);
        const regranted = await regrant(p, c, access, to);
        return {
          status: 200,
          body: { moved: out.moved, removed: out.removed, regranted },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  /**
   * `grant_same_access`: the same roles again, at the replacement, through the one assignment path, so `roles.assign` (or
   * `roles.manage`) and the escalation rule apply as for any assignment; one refusal refuses the whole request (403, nothing
   * changed). The caller's own rights are not given back (nobody assigns to themselves); a right the person already holds
   * there is not doubled.
   */
  async function regrant(
    p: PipelineContext,
    c: DeletionCtx,
    rows: readonly {
      membership_id: string | null;
      service_client_id: string | null;
      role_id: string;
      expires_at: Date | string | null;
    }[],
    to: string,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const actor = { kind: c.actor.actorType, id: c.actor.actorId };
    const roleCtx = {
      tx: p.tx,
      catalogue: p.access.catalogue,
      actor,
      actorGrants: await p.access.grants(),
      correlationId: c.correlationId,
    };
    let n = 0;
    for (const row of rows) {
      const target = row.membership_id
        ? { kind: 'membership' as const, id: row.membership_id }
        : { kind: 'service_client' as const, id: row.service_client_id as string };
      if (target.kind === actor.kind && target.id === actor.id) continue;
      const held = await p.tx.db
        .selectFrom('iam.role_assignment')
        .select('id')
        .where('role_id', '=', row.role_id)
        .where('location_id', '=', to)
        .where(target.kind === 'membership' ? 'membership_id' : 'service_client_id', '=', target.id)
        .executeTakeFirst();
      if (held) continue;
      const expires = row.expires_at === null ? undefined : new Date(row.expires_at);
      const d = await assignRole(roleCtx, target, row.role_id, { type: 'location', locationId: to }, expires);
      if (!d.ok) throw new ProblemError('forbidden');
      n++;
    }
    return n;
  }
}
