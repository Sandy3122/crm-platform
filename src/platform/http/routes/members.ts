// Team, roles and permissions (UI1-13; PADR-007, 013, 039, 040, 074): GET /v1/roles (roles.manage or roles.assign),
// GET /v1/members and PATCH /v1/members/{id} (members.manage; a role change also needs roles.manage or, since M10-20
// and PADR-096, roles.assign). M10-07: POST
// /v1/roles/{id}/field-visibility switches one of the three tier permissions on or off for one role (roles.manage,
// the escalation rule and its mirror, the Tenant admin system role locked for everyone; any refusal is 403, audited). No version column: the ETag of
// a Membership is a hash of its status and its role assignments, so it moves whatever route changed them. A write
// takes the Membership's row lock before it compares, so two changes with the same If-Match give one 200 and one 412.
//
// Isolation: row level security plus explicit checks. Another tenant's Membership, role or Location, an unknown id, a
// malformed id and a platform support (operator) Membership all answer the same 404. A caller cannot change its own
// Membership (403). Taking away is the mirror of giving (PADR-040): a removal or a new set of roles needs the right
// to grant every assignment that goes (403 otherwise, audited). The last active staff admin (roles.manage and
// members.manage tenant-wide) cannot be removed or demoted (400, errors[] code `last_admin`); the check runs under a
// per-tenant advisory lock taken before the Membership row lock, so two admins removing each other cannot both win. The sign-in e-mail is read through the one identity
// helper after the tenant transaction, appears in the GET response body only (no-store) and is never logged, audited,
// stored with an Idempotency-Key or put in an error. Audit rows hold ids and codes only.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import type { TenantTx } from '../../db/index.ts';
import { joinTenant, removeMembership } from '../../identity/index.ts';
import type { InviteService } from '../../identity/invite.ts';
import { takeStaffSeat } from '../../identity/seats.ts';
import { isUuid } from '../../ids.ts';
import {
  addPermissionToRole,
  type GrantScope,
  lockTenantAdmins,
  type PermissionCatalogue,
  platformPermissions,
  ROLE_ASSIGN_PERMISSIONS,
  ROLE_SWITCH_PERMISSIONS,
  removePermissionFromRole,
  replaceAssignments,
  roleMarks,
  takeAwayDecision,
  wouldRemoveLastAdmin,
} from '../../policy/index.ts';
import type { MembershipRemovedNotice } from '../../runtime/index.ts';
import type { Pipeline } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';

const DEFAULT_LIMIT = 50;
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const UUID = { type: 'string', pattern: UUID_PATTERN } as const;
// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema
// that nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;
const STATUSES = ['active', 'removed'] as const;
type Status = (typeof STATUSES)[number];

const permissionSchema = {
  type: 'object',
  required: ['key', 'module', 'description'],
  properties: { key: { type: 'string' }, module: { type: 'string' }, description: { type: 'string' } },
} as const;

export const roleSchema = {
  type: 'object',
  required: ['id', 'name', 'permissions', 'member_count', 'is_system', 'for_programs', 'client_allowed'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    permissions: { type: 'array', items: permissionSchema },
    member_count: { type: 'integer' },
    is_system: { type: 'boolean' },
    for_programs: { type: 'boolean' },
    client_allowed: { type: 'boolean' },
    etag: { type: 'string' },
  },
} as const;

const roleListSchema = {
  type: 'object',
  required: ['data', 'catalogue'],
  properties: {
    data: { type: 'array', items: roleSchema },
    catalogue: { type: 'array', items: permissionSchema },
  },
} as const;

const memberSchema = {
  type: 'object',
  required: [
    'id',
    'status',
    'created_at',
    'removed_at',
    'etag',
    'email',
    'invite_pending',
    'role_assignments',
  ],
  properties: {
    id: { type: 'string' },
    status: { type: 'string' },
    created_at: { type: 'string' },
    removed_at: { type: ['string', 'null'] },
    etag: { type: 'string' },
    email: { type: ['string', 'null'] },
    // M15-DEL-F: an unused, unvoided, unexpired invite waits (what DELETE /v1/memberships/invites/{id} cancels)
    invite_pending: { type: 'boolean' },
    role_assignments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['role_id', 'role_name', 'scope_type', 'location_id'],
        properties: {
          role_id: { type: 'string' },
          role_name: { type: 'string' },
          scope_type: { type: 'string' },
          location_id: { type: ['string', 'null'] },
        },
      },
    },
  },
} as const;

const memberWrittenSchema = {
  type: 'object',
  required: ['id', 'status', 'etag'],
  properties: { id: { type: 'string' }, status: { type: 'string' }, etag: { type: 'string' } },
} as const;

const assignmentBody = {
  oneOf: [
    {
      type: 'object',
      required: ['role_id', 'scope_type'],
      additionalProperties: NOTHING,
      properties: { role_id: UUID, scope_type: { const: 'tenant' }, location_id: { type: 'null' } },
    },
    {
      type: 'object',
      required: ['role_id', 'scope_type', 'location_id'],
      additionalProperties: NOTHING,
      properties: { role_id: UUID, scope_type: { const: 'location' }, location_id: UUID },
    },
    {
      // the patients the person's own Resources treat (M2-08): no Location
      type: 'object',
      required: ['role_id', 'scope_type'],
      additionalProperties: NOTHING,
      properties: { role_id: UUID, scope_type: { const: 'treating_doctor' }, location_id: { type: 'null' } },
    },
  ],
} as const;

interface AssignmentRow {
  id: string;
  membership_id: string;
  role_id: string;
  role_name: string;
  scope_type: string;
  location_id: string | null;
}

/** A stale If-Match: answered 412 with the current ETag. */
class StaleMember extends Error {
  readonly current: string;
  constructor(current: string) {
    super('stale member etag');
    this.current = current;
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what the caller sent. */
export function invalid(
  err: Error & { validation?: { instancePath: string; keyword: string }[] },
): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) return bad('cursor', 'invalid');
  return id;
}

/** Every role assignment of the given Memberships, with the role's name; the one query the list and the PATCH share. */
async function assignmentsOf(tx: TenantTx, membershipIds: string[]): Promise<AssignmentRow[]> {
  if (membershipIds.length === 0) return [];
  return tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.role as r', (j) =>
      j.onRef('r.id', '=', 'a.role_id').onRef('r.tenant_id', '=', 'a.tenant_id'),
    )
    .select(['a.id', 'a.membership_id', 'a.role_id', 'r.name as role_name', 'a.scope_type', 'a.location_id'])
    .where('a.membership_id', 'in', membershipIds)
    .orderBy('a.id')
    .execute() as Promise<AssignmentRow[]>;
}

/**
 * The ETag of a Membership: a hash of its id, status and assignment rows (each new assignment row has a new id, so
 * giving back the same role later still moves it). Unquoted here; quoted in the header.
 */
/**
 * M15-DEL-F: the Memberships among these with an invite still waiting: not used, not voided, not expired. The same test as
 * the cancel route (DELETE /v1/memberships/invites/{id}), so the list shows "Cancel invite" exactly where it would work.
 */
async function pendingInvites(tx: TenantTx, membershipIds: string[], now: Date): Promise<Set<string>> {
  if (membershipIds.length === 0) return new Set();
  const rows = await tx.db
    .selectFrom('iam.membership_invite')
    .select('membership_id')
    .distinct()
    .where('membership_id', 'in', membershipIds)
    .where('used_at', 'is', null)
    .where('voided_at', 'is', null)
    .where('expires_at', '>', now)
    .execute();
  return new Set(rows.map((r) => r.membership_id));
}

function memberEtag(id: string, status: string, rows: AssignmentRow[]): string {
  const parts = rows
    .filter((r) => r.membership_id === id)
    .map((r) => `${r.id}:${r.role_id}:${r.scope_type}:${r.location_id ?? '*'}`)
    .sort();
  return createHash('sha256')
    .update(`${id}|${status}|${parts.join(',')}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

function ifMatch(req: FastifyRequest): string {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"([^"]*)"$/.exec(String(raw));
  return m ? (m[1] as string) : String(raw);
}

/** roles.manage or roles.assign (M10-20, PADR-096): to read the roles and to change who holds them */
export async function requireRoleAssign(access: {
  can(permission: string): Promise<boolean>;
}): Promise<void> {
  for (const p of ROLE_ASSIGN_PERMISSIONS) if (await access.can(p)) return;
  throw new ProblemError('forbidden');
}

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/** An ETag of a role: a hash of its name and its permissions (a role has no version column). Unquoted. */
export function roleEtag(name: string, permissions: readonly string[]): string {
  return createHash('sha256')
    .update(`${name}|${[...permissions].sort().join(',')}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

/** The roles as GET /v1/roles shows them (all of the tenant's, or the one given); the list, the toggle and the role edits share it. */
export function roleReader(catalogue: PermissionCatalogue) {
  const describe = (key: string) => {
    const def = catalogue.list().find((d) => d.key === key);
    return def ? { key: def.key, module: def.module, description: def.description } : undefined;
  };
  return async function rolesOf(tx: TenantTx, roleId?: string) {
    let roleQuery = tx.db.selectFrom('iam.role').select(['id', 'name', 'is_system']);
    let heldQuery = tx.db.selectFrom('iam.role_permission').select(['role_id', 'permission']);
    if (roleId !== undefined) {
      roleQuery = roleQuery.where('id', '=', roleId);
      heldQuery = heldQuery.where('role_id', '=', roleId);
    }
    const roles = await roleQuery.orderBy('name').orderBy('id').execute();
    const held = await heldQuery.execute();
    let countQuery = tx.db
      .selectFrom('iam.role_assignment as a')
      .innerJoin('iam.membership as m', (j) =>
        j.onRef('m.id', '=', 'a.membership_id').onRef('m.tenant_id', '=', 'a.tenant_id'),
      )
      .select((eb) => ['a.role_id', eb.fn.count<string>('a.membership_id').distinct().as('n')])
      .where('m.status', '=', 'active')
      .where('m.removed_at', 'is', null)
      .where('m.kind', '=', 'staff');
    if (roleId !== undefined) countQuery = countQuery.where('a.role_id', '=', roleId);
    const counts = await countQuery.groupBy('a.role_id').execute();
    const countOf = new Map(counts.map((c) => [c.role_id, Number(c.n)]));
    return roles.map((r) => ({
      id: r.id,
      name: r.name,
      // a permission no longer in the catalogue grants nothing, so it is not shown
      permissions: held
        .filter((h) => h.role_id === r.id)
        .map((h) => describe(h.permission))
        .filter((d) => d !== undefined)
        .sort((a, b) => a.key.localeCompare(b.key)),
      member_count: countOf.get(r.id) ?? 0,
      is_system: r.is_system,
      // M15-DEL3: what PATCH /v1/roles/{id} compares with If-Match
      etag: roleEtag(
        r.name,
        held.filter((h) => h.role_id === r.id).map((h) => h.permission),
      ),
      ...roleMarks(
        r,
        held.filter((h) => h.role_id === r.id).map((h) => h.permission),
      ),
    }));
  };
}

export function registerMemberRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: Pipeline;
    clock: Clock;
    /** the permission catalogue the pipeline uses (default: the platform's) */
    permissions?: PermissionCatalogue;
    /** reads the sign-in e-mail; without it every member's e-mail is null */
    invites?: InviteService;
    /**
     * M6-08: told when a Membership is removed, so the automations that person published - which keep running -
     * reach the tenant's administrators. Injected, because the platform may not import the Task module; unwired
     * (a test, a build without automations), the removal itself is unchanged.
     */
    publisherRemoved?: MembershipRemovedNotice;
  },
): void {
  const { pipeline, clock, invites } = deps;
  const catalogue = deps.permissions ?? platformPermissions();
  const rolesOf = roleReader(catalogue);

  app.get('/v1/roles', { schema: { response: { 200: roleListSchema } } }, async (req, reply) => {
    const body = await pipeline.run(req, async ({ tx, access }) => {
      await requireRoleAssign(access);
      return {
        data: await rolesOf(tx),
        catalogue: catalogue
          .list()
          .map((d) => ({ key: d.key, module: d.module, description: d.description }))
          .sort((a, b) => a.module.localeCompare(b.module) || a.key.localeCompare(b.key)),
      };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  interface FieldVisibilityBody {
    permission: (typeof ROLE_SWITCH_PERMISSIONS)[number];
    granted: boolean;
  }
  app.post<{ Params: { id: string }; Body: FieldVisibilityBody }>(
    '/v1/roles/:id/field-visibility',
    {
      // checked inside the pipeline, AFTER the session and its CSRF token (see PATCH /v1/members/{id})
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['permission', 'granted'],
          additionalProperties: NOTHING,
          // deliberately narrower than the catalogue: only the three tier permissions and break_glass.use (M10-21), so
          // roles.manage and members.manage (and the last-admin guard) are never reached from here
          properties: {
            permission: { type: 'string', enum: [...ROLE_SWITCH_PERMISSIONS] },
            granted: { type: 'boolean' },
          },
        },
        response: { 200: roleSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async ({ tx, access, principal }) => {
        if (req.validationError) throw invalid(req.validationError);
        await access.require('roles.manage');
        // an unknown, malformed or other-tenant role id is one 404, before anything is written
        const id = req.params.id;
        if (!isUuid(id)) throw new ProblemError('not_found');
        await mustExist(tx, 'iam.role', [id]);
        const ctx = {
          tx,
          catalogue,
          actor: { kind: principal.kind, id: principal.id },
          actorGrants: await access.grants(),
          correlationId: String(req.id),
        };
        const { permission, granted } = req.body;
        const decision = granted
          ? await addPermissionToRole(ctx, id, permission)
          : await removePermissionFromRole(ctx, id, permission);
        // returned, not thrown: the denial's audit row must commit (nothing else was written)
        if (!decision.ok) return { status: 403, body: problemBody('forbidden') as never };
        const [role] = await rolesOf(tx, id);
        if (!role) throw new ProblemError('not_found');
        return { status: 200, body: role };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      reply.header('cache-control', 'no-store');
      if (r.status !== 200) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
      return reply.code(200).send(r.body);
    },
  );

  app.get<{ Querystring: { limit?: number; cursor?: string; status?: Status } }>(
    '/v1/members',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
            status: { type: 'string', enum: [...STATUSES] },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data', 'next_cursor'],
            properties: {
              data: { type: 'array', items: memberSchema },
              next_cursor: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      const { tenantId, page, next } = await pipeline.run(req, async ({ tx, access, principal }) => {
        await access.require('members.manage');
        // decoded after authentication, so only a signed-in caller can tell a bad cursor from a good one
        const after = req.query.cursor === undefined ? undefined : decodeCursor(req.query.cursor);
        let q = tx.db
          .selectFrom('iam.membership')
          .select(['id', 'status', 'created_at', 'removed_at'])
          .where('kind', '=', 'staff')
          .orderBy('id')
          .limit(limit + 1);
        if (after) q = q.where('id', '>', after);
        if (req.query.status) q = q.where('status', '=', req.query.status);
        const rows = await q.execute();
        const page = rows.slice(0, limit);
        const assignments = await assignmentsOf(
          tx,
          page.map((m) => m.id),
        );
        const pending = await pendingInvites(
          tx,
          page.map((m) => m.id),
          clock.now(),
        );
        const last = page.at(-1);
        return {
          tenantId: principal.tenantId,
          next: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
          page: page.map((m) => ({
            id: m.id,
            status: m.status,
            created_at: iso(m.created_at) as string,
            removed_at: iso(m.removed_at),
            etag: memberEtag(m.id, m.status, assignments),
            // the caller's own invite cannot be cancelled (the route answers 404), so it is never shown as waiting
            invite_pending: pending.has(m.id) && !(principal.kind === 'membership' && principal.id === m.id),
            role_assignments: assignments
              .filter((a) => a.membership_id === m.id)
              .map((a) => ({
                role_id: a.role_id,
                role_name: a.role_name,
                scope_type: a.scope_type,
                location_id: a.location_id,
              })),
          })),
        };
      });
      // after the tenant transaction (the helper opens its own); the address goes into this body only
      const emails = invites
        ? await invites.signInEmails(
            tenantId,
            page.map((m) => m.id),
          )
        : new Map<string, string | null>();
      return reply.header('cache-control', 'no-store').send({
        data: page.map((m) => ({ ...m, email: emails.get(m.id) ?? null })),
        next_cursor: next,
      });
    },
  );

  interface PatchBody {
    status?: Status;
    role_assignments?: { role_id: string; scope_type: AssignmentScopeType; location_id?: string | null }[];
  }
  app.patch<{ Params: { id: string }; Body: PatchBody }>(
    '/v1/members/:id',
    {
      // the body is checked inside the pipeline, AFTER the session and its CSRF token: every cookie write answers
      // 403 csrf_token_invalid before anything else looks at the request
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          additionalProperties: NOTHING,
          // one change at a time: a status change and a new set of roles are two requests (the second with the
          // first one's ETag), so an escalation denial can never leave half a change behind
          minProperties: 1,
          maxProperties: 1,
          properties: {
            status: { type: 'string', enum: [...STATUSES] },
            role_assignments: { type: 'array', maxItems: 100, items: assignmentBody },
          },
        },
        response: { 200: memberWrittenSchema },
      },
    },
    async (req, reply) => {
      try {
        const r = await pipeline.runWrite(req, async ({ tx, access, principal }) => {
          if (req.validationError) throw invalid(req.validationError);
          const b = req.body;
          await access.require('members.manage');
          if (b.role_assignments !== undefined) await requireRoleAssign(access);
          const id = req.params.id;
          if (!isUuid(id)) throw new ProblemError('not_found');
          // lock order: the tenant's admin lock first, then the Membership row (never the other way round)
          const takesAway = b.status === 'removed' || b.role_assignments !== undefined;
          if (takesAway) await lockTenantAdmins(tx);
          const cur = await tx.db
            .selectFrom('iam.membership')
            .select(['id', 'identity_id', 'status'])
            .where('id', '=', id)
            .where('kind', '=', 'staff')
            .forUpdate()
            .executeTakeFirst();
          if (!cur) throw new ProblemError('not_found');
          if (principal.kind === 'membership' && principal.id === cur.id) throw new ProblemError('forbidden');
          const expected = ifMatch(req);

          const wanted = dedupe(b.role_assignments ?? []);
          if (b.role_assignments !== undefined) {
            if (cur.status !== 'active') bad('role_assignments', 'member_removed');
            await mustExist(tx, 'iam.role', [...new Set(wanted.map((a) => a.roleId))]);
            await mustExist(tx, 'platform.location', [
              ...new Set(wanted.flatMap((a) => (a.scope.type === 'location' ? [a.scope.locationId] : []))),
            ]);
          }
          const now = await assignmentsOf(tx, [cur.id]);
          const current = memberEtag(cur.id, cur.status, now);
          if (current !== expected) throw new StaleMember(current);

          const correlationId = String(req.id);
          const actor = { kind: principal.kind, id: principal.id };
          const target = { kind: 'membership' as const, id: cur.id };
          const ctx = { tx, catalogue, actor, actorGrants: await access.grants(), correlationId };
          const removing = b.status === 'removed' && cur.status !== 'removed';
          if (removing || b.role_assignments !== undefined) {
            const keep = removing ? null : wanted;
            // authorisation first: a caller who could not give what goes always gets 403, never the 400 below;
            // returned, not thrown, so the denial's audit row commits (nothing else was written)
            const allowed = await takeAwayDecision(ctx, target, keep, clock.now());
            if (!allowed.ok) return { status: 403, body: problemBody('forbidden') as never };
            if (await wouldRemoveLastAdmin(tx, cur.id, keep, clock.now()))
              bad(removing ? 'status' : 'role_assignments', 'last_admin');
          }
          let status = cur.status;
          if (removing) {
            await removeMembership(tx, cur.id, clock.now());
            await audit(tx, {
              actorType: actor.kind,
              actorId: actor.id,
              action: 'membership.removed',
              entityType: 'membership',
              entityId: cur.id,
              correlationId,
            });
            // in the same transaction: either the person is removed AND the administrators are told, or neither
            await deps.publisherRemoved?.(tx, { membershipId: cur.id, correlationId });
            status = 'removed';
          } else if (b.status === 'active' && cur.status !== 'active') {
            // PADR-039: a removed Membership comes back with no roles (joinTenant drops any leftover assignment)
            const joined = await joinTenant(tx, cur.identity_id);
            // PADR-097: reactivating takes a seat (the plan's staff cap blocks the addition, never the existing members)
            await takeStaffSeat(tx, clock.now(), joined.membershipId);
            await audit(tx, {
              actorType: actor.kind,
              actorId: actor.id,
              action: 'membership.reactivated',
              entityType: 'membership',
              entityId: cur.id,
              correlationId,
            });
            status = 'active';
          }
          if (b.role_assignments !== undefined) {
            const decision = await replaceAssignments(ctx, target, wanted);
            // returned, not thrown: the denial's audit row must commit (nothing else was written)
            if (!decision.ok) return { status: 403, body: problemBody('forbidden') as never };
            await audit(tx, {
              actorType: actor.kind,
              actorId: actor.id,
              action: 'membership.roles_changed',
              entityType: 'membership',
              entityId: cur.id,
              correlationId,
              data: {
                role_ids: wanted.map((a) => a.roleId),
                location_ids: wanted.flatMap((a) =>
                  a.scope.type === 'location' ? [a.scope.locationId] : [],
                ),
                ...auditScopes('before', now.map(fromRow)),
                ...auditScopes('after', wanted.map(fromWanted)),
              },
            });
          }
          const etag = memberEtag(cur.id, status, await assignmentsOf(tx, [cur.id]));
          return { status: 200, body: { id: cur.id, status, etag } };
        });
        if (r.replayed) reply.header('idempotent-replayed', 'true');
        reply.header('cache-control', 'no-store');
        if (r.status !== 200) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
        return reply.code(200).header('etag', `"${r.body.etag}"`).send(r.body);
      } catch (e) {
        if (e instanceof StaleMember) return stale(reply, e.current);
        throw e;
      }
    },
  );

  // M15-DEL3 (PADR-107 point 10): cancel a pending invite. The id is the Membership's (what POST /v1/memberships/invites
  // answers). Needs `members.manage`, a signed-in staff member (as the invite itself). Every unused invite of that Membership
  // is erased, so its link answers like an unknown one (the same 401). A person who never joined (no invite used, no session
  // ever) is removed too, by the rules of a removal: the mirror rule for any role given meanwhile (403, audited) and the
  // last-admin guard (400 `last_admin`); that frees the seat. The address is never read, logged or audited here.
  app.delete<{ Params: { id: string } }>(
    '/v1/memberships/invites/:id',
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async ({ tx, access, principal }) => {
        if (principal.kind !== 'membership') throw new ProblemError('forbidden');
        await access.require('members.manage');
        const id = req.params.id;
        if (!isUuid(id)) throw new ProblemError('not_found');
        const now = clock.now();
        await lockTenantAdmins(tx);
        const cur = await tx.db
          .selectFrom('iam.membership')
          .select(['id', 'status'])
          .where('id', '=', id)
          .where('kind', '=', 'staff')
          .forUpdate()
          .executeTakeFirst();
        if (!cur || principal.id === cur.id) throw new ProblemError('not_found');
        const open = await tx.db
          .selectFrom('iam.membership_invite')
          .select('id')
          .where('membership_id', '=', cur.id)
          .where('used_at', 'is', null)
          .where('voided_at', 'is', null)
          .where('expires_at', '>', now)
          .executeTakeFirst();
        // nothing pending: the same 404 as an unknown id
        if (!open) throw new ProblemError('not_found');
        const joined =
          (await tx.db
            .selectFrom('iam.membership_invite')
            .select('id')
            .where('membership_id', '=', cur.id)
            .where('used_at', 'is not', null)
            .executeTakeFirst()) !== undefined ||
          (await tx.db
            .selectFrom('iam.session')
            .select('id')
            .where('membership_id', '=', cur.id)
            .executeTakeFirst()) !== undefined;
        const removing = !joined && cur.status === 'active';
        const correlationId = String(req.id);
        const actor = { kind: principal.kind, id: principal.id };
        if (removing) {
          const ctx = { tx, catalogue, actor, actorGrants: await access.grants(), correlationId };
          const allowed = await takeAwayDecision(ctx, { kind: 'membership', id: cur.id }, null, now);
          // returned, not thrown: the denial's audit row must commit (nothing else was written)
          if (!allowed.ok) return { status: 403, body: problemBody('forbidden') as never };
          if (await wouldRemoveLastAdmin(tx, cur.id, null, now)) bad('id', 'last_admin');
        }
        const gone = await tx.db
          .deleteFrom('iam.membership_invite')
          .where('membership_id', '=', cur.id)
          .where('used_at', 'is', null)
          .executeTakeFirst();
        if (removing) {
          await removeMembership(tx, cur.id, now);
          await deps.publisherRemoved?.(tx, { membershipId: cur.id, correlationId });
        }
        await audit(tx, {
          actorType: actor.kind,
          actorId: actor.id,
          action: 'membership.invite_cancelled',
          entityType: 'membership',
          entityId: cur.id,
          correlationId,
          data: { invites: Number(gone.numDeletedRows ?? 0n), removed: removing },
        });
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      reply.header('cache-control', 'no-store');
      if (r.status !== 204) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
      return reply.code(204).send();
    },
  );
}

function stale(reply: FastifyReply, current: string) {
  return reply
    .code(412)
    .header('etag', `"${current}"`)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody('precondition_failed'));
}

type AssignmentScopeType = 'tenant' | 'location' | 'treating_doctor';

/** One assignment as the role-change audit records it: ids and the scope code only, never the role's name. */
interface AuditScope {
  roleId: string;
  scopeType: string;
  locationId: string | null;
}

/** "Before": a row on file (AssignmentRow also carries role_name, which is deliberately not mapped). */
function fromRow(r: AssignmentRow): AuditScope {
  return { roleId: r.role_id, scopeType: r.scope_type, locationId: r.location_id };
}

/** "After": a deduped asked-for assignment. */
function fromWanted(a: { roleId: string; scope: GrantScope }): AuditScope {
  return {
    roleId: a.roleId,
    scopeType: a.scope.type,
    locationId: a.scope.type === 'location' ? a.scope.locationId : null,
  };
}

/** Three index-aligned flat arrays (the audit helper takes flat values only); null where the scope has no Location. */
function auditScopes<P extends 'before' | 'after'>(
  prefix: P,
  items: AuditScope[],
): Record<`${P}_role_ids` | `${P}_scope_types` | `${P}_location_ids`, (string | null)[]> {
  return {
    [`${prefix}_role_ids`]: items.map((i) => i.roleId),
    [`${prefix}_scope_types`]: items.map((i) => i.scopeType),
    [`${prefix}_location_ids`]: items.map((i) => i.locationId),
  } as Record<`${P}_role_ids` | `${P}_scope_types` | `${P}_location_ids`, (string | null)[]>;
}

/** The scope of one asked-for assignment; a Location row without an id or an unknown scope type is a 400, never tenant-wide. */
function scopeOf(a: { scope_type: AssignmentScopeType; location_id?: string | null }): GrantScope {
  if (a.scope_type === 'tenant') return { type: 'tenant' };
  if (a.scope_type === 'treating_doctor') return { type: 'treating_doctor' };
  if (a.scope_type === 'location' && a.location_id)
    return { type: 'location', locationId: a.location_id.toLowerCase() };
  return bad('role_assignments', 'invalid');
}

/** The asked-for assignments, ids lower-cased and duplicates dropped (M10-16: exported so a test can call it). */
export function dedupe(
  items: { role_id: string; scope_type: AssignmentScopeType; location_id?: string | null }[],
): { roleId: string; scope: GrantScope }[] {
  const seen = new Set<string>();
  const out: { roleId: string; scope: GrantScope }[] = [];
  for (const a of items) {
    const roleId = a.role_id.toLowerCase();
    // each scope type is named on purpose: an unknown or unenforced one must never fall back to tenant-wide
    const scope = scopeOf(a);
    const key = `${roleId}@${scope.type === 'location' ? scope.locationId : scope.type === 'treating_doctor' ? 'treating' : '*'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ roleId, scope });
  }
  return out;
}

/** Every id must name a row of the tenant (row level security hides another tenant's): otherwise 404. */
export async function mustExist(
  tx: TenantTx,
  table: 'iam.role' | 'platform.location',
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx.db.selectFrom(table).select('id').where('id', 'in', ids).execute();
  if (found.length !== ids.length) throw new ProblemError('not_found');
}
