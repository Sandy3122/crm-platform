// Custom roles: create, edit and delete (M15-DEL3; PADR-107 point 10, PADR-040/096). All need `roles.manage`.
//  * POST /v1/roles {name, permissions}: a new role, never with more than the caller holds (the escalation rule, createRole).
//  * PATCH /v1/roles/{id} {name?, permissions?} with If-Match (the role's ETag in GET /v1/roles): a new name and/or the whole
//    new set of permissions, under the escalation rule and its mirror for every change (editRole). The system role (Tenant
//    admin) answers 409 `built_in`.
//  * GET /v1/roles/{id}/usage, DELETE /v1/roles/{id}: a role nobody holds is erased with its permission rows; a held one
//    answers 409 `in_use` with the counts (`members`, `service_clients`). The system role answers 409 `built_in`.
//  * POST /v1/roles/{id}/move-and-delete {replacement_id}: every holder gets the replacement in the same scope, then the role
//    is erased. The caller must be able to take the role away from each holder and to give the replacement there (never to
//    itself); a refusal is 403, audited (`access.escalation_denied`), and nothing changes.
// Any change that would leave the tenant without an active staff member holding `roles.manage` and `members.manage`
// tenant-wide answers 400 `bad_request` with errors[] code `last_admin` (the last-admin guard; changes serialised per tenant).
// Another tenant's role or replacement, an unknown id and a malformed id answer the same 404. Audit rows hold ids, codes and
// counts only, never a role's name.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import { sql, type TenantTx } from '../../db/index.ts';
import {
  type DeletableKind,
  type DeletionCtx,
  defineDeletable,
  deleteIfUnused,
  moveAndDelete,
  usageOf,
} from '../../deletion/index.ts';
import { isUuid } from '../../ids.ts';
import {
  createRole,
  editRole,
  lockTenantAdmins,
  moveHoldersDecision,
  moveRoleAssignments,
  type PermissionCatalogue,
  platformPermissions,
  tenantAdminCount,
} from '../../policy/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';
import { invalid, roleReader, roleSchema } from './members.ts';
import { usageItemSchema } from './setting-deletion.ts';

const MANAGE = 'roles.manage';
const NOTHING = { not: {} } as const;
const NAME = { type: 'string', minLength: 1, maxLength: 100 } as const;
const PERMISSIONS = {
  type: 'array',
  maxItems: 300,
  uniqueItems: true,
  items: { type: 'string', minLength: 1, maxLength: 100 },
} as const;

/** What points at a role: its holders move on "move and delete"; its permission rows go with it. */
export function roleDeletable(): DeletableKind {
  return defineDeletable({
    name: 'role',
    table: 'iam.role',
    nameColumn: 'name',
    refs: [
      {
        kind: 'members',
        table: 'iam.role_assignment',
        column: 'role_id',
        role: 'move',
        where: () => sql<boolean>`membership_id is not null`,
        moveWith: (c, from, to) => moveRoleAssignments(c.tx, from, to, 'membership'),
      },
      {
        kind: 'service_clients',
        table: 'iam.role_assignment',
        column: 'role_id',
        role: 'move',
        where: () => sql<boolean>`service_client_id is not null`,
        moveWith: (c, from, to) => moveRoleAssignments(c.tx, from, to, 'service_client'),
      },
      { kind: 'settings', table: 'iam.role_permission', column: 'role_id', role: 'remove' },
    ],
    beforeDelete: async (c, id) => {
      if (await isSystem(c.tx, id)) throw new ProblemError('built_in');
    },
  });
}

async function isSystem(tx: TenantTx, id: string): Promise<boolean> {
  const r = await tx.db.selectFrom('iam.role').select('is_system').where('id', '=', id).executeTakeFirst();
  return r?.is_system === true;
}

const lastAdmin = (field: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code: 'last_admin' }] });
};
const notFound = (): never => {
  throw new ProblemError('not_found');
};

function ifMatch(req: FastifyRequest): string {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"([^"]*)"$/.exec(String(raw));
  return m ? (m[1] as string) : String(raw);
}

export function registerRoleAdminRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock; permissions?: PermissionCatalogue; registry: WorkRegistry },
): void {
  const { pipeline, clock, registry } = deps;
  const catalogue = deps.permissions ?? platformPermissions();
  const rolesOf = roleReader(catalogue);
  const kind = roleDeletable();

  const roleCtx = async (req: FastifyRequest, p: PipelineContext) => ({
    tx: p.tx,
    catalogue,
    actor: { kind: p.principal.kind, id: p.principal.id },
    actorGrants: await p.access.grants(),
    correlationId: String(req.id),
  });
  const deletionCtx = (req: FastifyRequest, p: PipelineContext): DeletionCtx => ({
    tx: p.tx,
    clock,
    registry,
    actor: {
      actorType: p.principal.kind === 'membership' ? 'membership' : 'service_client',
      actorId: p.principal.id,
    },
    correlationId: String(req.id),
  });
  /** an id of this tenant's role, locked for the change; anything else is one 404 */
  const lockRole = async (tx: TenantTx, id: string) => {
    if (!isUuid(id)) return notFound();
    const r = await tx.db
      .selectFrom('iam.role')
      .select(['id', 'name', 'is_system'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    return r ?? notFound();
  };
  const unknownKeys = (keys: readonly string[]) => {
    if (keys.some((k) => !catalogue.has(k)))
      throw new ProblemError('bad_request', { errors: [{ field: 'permissions', code: 'unknown' }] });
  };
  const nameFree = async (tx: TenantTx, name: string, except?: string) => {
    const r = await tx.db
      .selectFrom('iam.role')
      .select('id')
      .where('name', '=', name)
      .$if(except !== undefined, (q) => q.where('id', '<>', except as string))
      .executeTakeFirst();
    if (r) throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'already_exists' }] });
  };
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.header('cache-control', 'no-store');
    if (r.status >= 400) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
    const etag = (r.body as { etag?: string } | null)?.etag;
    if (etag) reply.header('etag', `"${etag}"`);
    return reply.code(r.status).send(r.status === 204 ? undefined : r.body);
  };
  const forbidden = () => ({ status: 403, body: problemBody('forbidden') as never });

  app.post<{ Body: { name: string; permissions: string[] } }>(
    '/v1/roles',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'permissions'],
          additionalProperties: NOTHING,
          properties: { name: NAME, permissions: PERMISSIONS },
        },
        response: { 201: roleSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        unknownKeys(req.body.permissions);
        await nameFree(p.tx, req.body.name);
        const made = await createRole(await roleCtx(req, p), req.body.name, req.body.permissions);
        // returned, not thrown: the denial's audit row must commit (nothing else was written)
        if (!made.ok || !made.roleId) return forbidden();
        await audit(p.tx, {
          actorType: p.principal.kind,
          actorId: p.principal.id,
          action: 'role.created',
          entityType: 'role',
          entityId: made.roleId,
          correlationId: String(req.id),
          data: { permissions: req.body.permissions.length },
        });
        const [role] = await rolesOf(p.tx, made.roleId);
        return { status: 201, body: role ?? notFound() };
      });
      return send(reply, r);
    },
  );

  app.patch<{ Params: { id: string }; Body: { name?: string; permissions?: string[] } }>(
    '/v1/roles/:id',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: NOTHING,
          properties: { name: NAME, permissions: PERMISSIONS },
        },
        response: { 200: roleSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        // the admin lock before the role's row lock, as every change that can take admin rights away
        await lockTenantAdmins(p.tx);
        const cur = await lockRole(p.tx, req.params.id);
        if (cur.is_system) throw new ProblemError('built_in');
        const [view] = await rolesOf(p.tx, cur.id);
        if (!view) return notFound();
        const expected = ifMatch(req);
        if (view.etag !== expected)
          return {
            status: 412,
            body: { ...problemBody('precondition_failed'), current: view.etag } as never,
          };
        const b = req.body;
        if (b.permissions) unknownKeys(b.permissions);
        if (b.name !== undefined && b.name !== cur.name) await nameFree(p.tx, b.name, cur.id);
        const before = await tenantAdminCount(p.tx, clock.now());
        const done = await editRole(await roleCtx(req, p), cur.id, {
          ...(b.name !== undefined && b.name !== cur.name ? { name: b.name } : {}),
          ...(b.permissions !== undefined ? { permissions: b.permissions } : {}),
        });
        if (!done.ok) return forbidden();
        if (before > 0 && (await tenantAdminCount(p.tx, clock.now())) === 0) lastAdmin('permissions');
        if (b.name !== undefined && b.name !== cur.name)
          await audit(p.tx, {
            actorType: p.principal.kind,
            actorId: p.principal.id,
            action: 'role.renamed',
            entityType: 'role',
            entityId: cur.id,
            correlationId: String(req.id),
          });
        const [role] = await rolesOf(p.tx, cur.id);
        return { status: 200, body: role ?? notFound() };
      });
      // a stale ETag answers 412 with the current one
      if (r.status === 412) {
        const current = (r.body as { current?: string }).current;
        if (current) reply.header('etag', `"${current}"`);
        return reply
          .code(412)
          .header('cache-control', 'no-store')
          .type(PROBLEM_CONTENT_TYPE)
          .send(problemBody('precondition_failed'));
      }
      return send(reply, r);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/roles/:id/usage',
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
        await p.access.require(MANAGE);
        if (!isUuid(req.params.id)) return notFound();
        return (await usageOf(deletionCtx(req, p), kind, req.params.id)) ?? notFound();
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/v1/roles/:id',
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        if (!isUuid(req.params.id)) return notFound();
        // nobody holds a role that is erased this way, so nobody loses a right: no escalation check is needed
        await deleteIfUnused(deletionCtx(req, p), kind, req.params.id);
        return { status: 204, body: null };
      });
      return send(reply, r);
    },
  );

  app.post<{ Params: { id: string }; Body: { replacement_id: string } }>(
    '/v1/roles/:id/move-and-delete',
    {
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
        await p.access.require(MANAGE);
        if (req.validationError) throw invalid(req.validationError);
        await lockTenantAdmins(p.tx);
        const cur = await lockRole(p.tx, req.params.id);
        if (!isUuid(req.body.replacement_id)) return notFound();
        const target = await p.tx.db
          .selectFrom('iam.role')
          .select('id')
          .where('id', '=', req.body.replacement_id)
          .forShare()
          .executeTakeFirst();
        if (!target) return notFound();
        if (cur.is_system) throw new ProblemError('built_in');
        if (target.id === cur.id) throw new ProblemError('target_invalid');
        const before = await tenantAdminCount(p.tx, clock.now());
        // the escalation rule and its mirror for every holder, before anything moves; returned so the audit row commits
        const decision = await moveHoldersDecision(await roleCtx(req, p), cur.id, target.id);
        if (!decision.ok) return forbidden();
        const out = await moveAndDelete(deletionCtx(req, p), kind, cur.id, target.id);
        if (before > 0 && (await tenantAdminCount(p.tx, clock.now())) === 0) lastAdmin('replacement_id');
        return { status: 200, body: { moved: out.moved, removed: out.removed } };
      });
      return send(reply, r);
    },
  );
}
