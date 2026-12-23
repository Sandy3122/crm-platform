// Service clients (M10-05, PADR-044 as refined by PADR-092): the token endpoint and the tenant admin's routes.
//   POST /v1/oauth/token                                client-credentials grant with a signed assertion (public, no bearer)
//   POST /v1/service-clients                            create (step-up)                     201 client + ETag
//   GET  /v1/service-clients                            list                                 200 { data }
//   GET  /v1/service-clients/{id}                       detail                               200 client + ETag
//   POST /v1/service-clients/{id}/rotate-key            new public key (step-up, If-Match)   200 client + ETag
//   POST /v1/service-clients/{id}/previous-key/revoke   end the key overlap now (If-Match)   200 client + ETag
//   POST /v1/service-clients/{id}/disable               one way (If-Match)                   200 client + ETag
//   GET  /v1/service-clients/{id}/grants                the client's role assignments        200 { data }
//   PUT  /v1/service-clients/{id}/grants                replace them (step-up, M10-22)       200 { data }
//   GET  /v1/service-clients/{id}/usage                 calls per day and error code (M12-16) 200 { from, to, data }
// Every admin route needs `service_clients.manage` and a Membership caller: a service client can never manage service
// clients (403 even when it holds the permission). Both are checked before any lookup, so a caller without them gets the
// same 403 for a real, foreign or unknown id. Another tenant's client, an unknown and a malformed id answer the same 404.
// Answers carry thumbprints only, never a key's coordinates; every answer is `Cache-Control: no-store`.
//
// The token endpoint speaks form encoding (RFC 6749): its own parser in a child scope, no new dependency. No credential
// may be in its query string: the one shared check (`rejectQueryCredentials`, auth.ts) runs for every /v1 request in
// server.ts's onRequest hook, before this handler, with `client_assertion` on its list. It is rate-limited per source and
// per client before any database or signature work, and writes no audit row (deliberate: volume cannot flood the log).
// Every refusal of the client itself is one answer: 401 `invalid_client` with the RFC 6749 section 5.2 `error` member.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import type { Database, TenantTx } from '../../db/index.ts';
import {
  type Actor,
  createServiceClient,
  disableServiceClient,
  endKeyOverlap,
  freshFactor,
  getServiceClient,
  InvalidClientError,
  listServiceClientGrants,
  listServiceClients,
  mintAccessToken,
  rotateServiceClientKey,
  type ServiceClientView,
  tenantOfClientId,
  type WriteResult,
} from '../../identity/service-client.ts';
import type { BoundLogger } from '../../log/index.ts';
import {
  CLIENT_FORBIDDEN_PERMISSIONS,
  type GrantScope,
  type PermissionCatalogue,
  platformPermissions,
  replaceAssignments,
  takeAwayDecision,
} from '../../policy/index.ts';
import type { PlatformSigner } from '../../security/jwt.ts';
import { endKeysOfClient } from '../../webhooks/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { CLIENT_USAGE_DAYS, readClientUsage } from '../client-usage-store.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';
import { mustExist, requireRoleAssign } from './members.ts';

const MANAGE = 'service_clients.manage';
const BASE = '/v1/service-clients';
export const TOKEN_PATH = '/v1/oauth/token';
export const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const FORM = 'application/x-www-form-urlencoded';

const UUID = {
  type: 'string',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
} as const;
// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional); a schema that
// nothing matches refuses an unknown field with 400 instead
const NOTHING = { not: {} } as const;
const TS = { type: ['string', 'null'] } as const;

const clientSchema = {
  type: 'object',
  required: [
    'id',
    'client_id',
    'name',
    'purpose',
    'owner_membership_id',
    'status',
    'auth_method',
    'public_key_thumbprint',
    'previous_key_thumbprint',
    'previous_key_expires_at',
    'key_rotated_at',
    'created_at',
    'disabled_at',
    'etag',
  ],
  properties: {
    id: { type: 'string' },
    client_id: { type: 'string' },
    name: { type: ['string', 'null'] },
    purpose: { type: ['string', 'null'] },
    owner_membership_id: { type: ['string', 'null'] },
    status: { type: 'string' },
    auth_method: { type: 'string' },
    public_key_thumbprint: { type: ['string', 'null'] },
    previous_key_thumbprint: { type: ['string', 'null'] },
    previous_key_expires_at: TS,
    key_rotated_at: TS,
    created_at: { type: 'string' },
    disabled_at: TS,
    etag: { type: 'string' },
  },
} as const;

const grantSchema = {
  type: 'object',
  required: ['role_id', 'role_name', 'scope_type', 'location_id', 'expires_at'],
  properties: {
    role_id: { type: 'string' },
    role_name: { type: 'string' },
    scope_type: { type: 'string' },
    location_id: { type: ['string', 'null'] },
    expires_at: TS,
  },
} as const;

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

const bad = (field: string, code: string) => new ProblemError('bad_request', { errors: [{ field, code }] });

function ifMatch(req: FastifyRequest): string {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"([^"]*)"$/.exec(String(raw));
  return m ? (m[1] as string) : String(raw);
}

/** A stale If-Match: answered 412 with the current ETag (thrown, so the transaction and its Idempotency-Key roll back). */
class StaleClient extends Error {
  readonly current: string;
  constructor(current: string) {
    super('stale service client etag');
    this.current = current;
  }
}

/** The calling Membership, after the permission; a service client is refused (it cannot manage service clients). */
async function manager(p: PipelineContext, req: FastifyRequest): Promise<Actor> {
  await p.access.require(MANAGE);
  const { principal } = p;
  if (principal.kind !== 'membership') throw new ProblemError('forbidden');
  return { membershipId: principal.id, sessionId: principal.sessionId, correlationId: String(req.id) };
}

/** A write's outcome as an answer; every refusal is thrown, so nothing of it is stored with the Idempotency-Key. */
function answer(r: WriteResult): { status: number; body: ServiceClientView } {
  switch (r.status) {
    case 'ok':
      return { status: 200, body: r.client };
    case 'not_found':
      throw new ProblemError('not_found');
    case 'stale':
      throw new StaleClient(r.etag);
    case 'second_factor_required':
      throw new ProblemError('second_factor_required');
    case 'invalid_jwk':
      throw new ProblemError('invalid_jwk');
    case 'same_key':
      throw bad('public_jwk', 'same_key');
    case 'disabled':
      throw bad('status', 'client_disabled');
    case 'overlap_active':
      throw new ProblemError('key_overlap_active');
  }
}

function sendClient(
  reply: FastifyReply,
  r: { status: number; body: ServiceClientView; replayed?: boolean },
): FastifyReply {
  if (r.replayed) reply.header('idempotent-replayed', 'true');
  return reply
    .code(r.status)
    .header('cache-control', 'no-store')
    .header('etag', `"${r.body.etag}"`)
    .send(r.body);
}

function stale(reply: FastifyReply, current: string) {
  return reply
    .code(412)
    .header('etag', `"${current}"`)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody('precondition_failed'));
}

export interface ServiceTokenEndpoint {
  signer: PlatformSigner;
  /** the configured public URL of the token endpoint: a client assertion's `aud` must be exactly this */
  endpointUrl: string;
}

/** The client row, locked for this change; an unknown, malformed or other-tenant id is undefined (one 404). */
async function lockClient(tx: TenantTx, id: string): Promise<{ status: string } | undefined> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return undefined;
  return tx.db
    .selectFrom('iam.service_client')
    .select('status')
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}

/** The asked-for assignments, ids lower-cased and duplicates dropped; only the tenant and Location scopes exist here. */
function dedupeClientAssignments(
  items: { role_id: string; scope_type: 'tenant' | 'location'; location_id?: string | null }[],
): { roleId: string; scope: GrantScope }[] {
  const seen = new Set<string>();
  const out: { roleId: string; scope: GrantScope }[] = [];
  for (const a of items) {
    const roleId = a.role_id.toLowerCase();
    // each scope named on purpose: an unknown one or a Location without an id is a 400, never tenant-wide
    let scope: GrantScope;
    if (a.scope_type === 'tenant') scope = { type: 'tenant' };
    else if (a.scope_type === 'location' && a.location_id)
      scope = { type: 'location', locationId: a.location_id.toLowerCase() };
    else throw bad('role_assignments', 'invalid');
    const key = `${roleId}@${scope.type === 'location' ? scope.locationId : '*'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ roleId, scope });
  }
  return out;
}

/** Is any of these roles the locked Tenant admin role, or one holding a permission a client may never hold? */
async function anyAdminRole(tx: TenantTx, roleIds: string[]): Promise<boolean> {
  if (roleIds.length === 0) return false;
  const system = await tx.db
    .selectFrom('iam.role')
    .select('id')
    .where('id', 'in', roleIds)
    .where('is_system', '=', true)
    .executeTakeFirst();
  if (system) return true;
  const admin = await tx.db
    .selectFrom('iam.role_permission')
    .select('role_id')
    .where('role_id', 'in', roleIds)
    .where('permission', 'in', [...CLIENT_FORBIDDEN_PERMISSIONS])
    .executeTakeFirst();
  return admin !== undefined;
}

export function registerServiceClientRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: Pipeline;
    clock: Clock;
    db: Database;
    limiter: RateLimiter;
    log: BoundLogger;
    /** M12-12b: queues the removal of a disabled client's webhook keys */
    registry?: WorkRegistry | undefined;
    /** the token endpoint is served only when the platform signing key is configured */
    tokens?: Promise<ServiceTokenEndpoint> | undefined;
    /** the permission catalogue (default: the platform's), for the escalation rule on role changes */
    catalogue?: PermissionCatalogue;
  },
): void {
  void app.register(async (scope) => {
    // a POST that says application/json but carries no body reaches the pipeline (an unauthenticated caller gets the
    // plain 401, not a parser 400); any other body goes to Fastify's own JSON parser
    const json = scope.getDefaultJsonParser('error', 'error');
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 16_384 },
      (req, body, done) => (body === '' ? done(null, undefined) : json(req, body as string, done)),
    );
    // the token endpoint's form body: each field once (RFC 6749 section 3.2); large enough for an RSA-signed assertion
    scope.addContentTypeParser(FORM, { parseAs: 'string', bodyLimit: 65_536 }, (_req, body, done) => {
      const fields: Record<string, string> = {};
      let repeated = false;
      for (const [k, v] of new URLSearchParams(body as string)) {
        if (Object.hasOwn(fields, k)) repeated = true;
        fields[k] = v;
      }
      done(null, repeated ? { __repeated: 'true' } : fields);
    });
    adminRoutes(scope, deps);
    if (deps.tokens) tokenRoute(scope, { ...deps, tokens: deps.tokens });
  });
}

function tokenRoute(
  app: FastifyInstance,
  deps: Parameters<typeof registerServiceClientRoutes>[1] & { tokens: Promise<ServiceTokenEndpoint> },
): void {
  const { db, clock, limiter, log } = deps;
  const invalidRequest = (error: string) =>
    new ProblemError('bad_request', { errors: [{ field: 'request', code: error }], error });

  app.post(TOKEN_PATH, async (req, reply) => {
    try {
      const type = String(req.headers['content-type'] ?? '').toLowerCase();
      const body = req.body as Record<string, string> | undefined;
      if (!type.startsWith(FORM) || !body || typeof body !== 'object' || '__repeated' in body)
        throw invalidRequest('invalid_request');
      const clientId = typeof body.client_id === 'string' ? body.client_id : '';
      // before any database or signature work: the source always, the client when its id has the sc1 shape
      limiter.tokenEndpoint(req.ip, tenantOfClientId(clientId) ? clientId : null);
      if (body.grant_type === undefined) throw invalidRequest('invalid_request');
      if (body.grant_type !== 'client_credentials') throw invalidRequest('unsupported_grant_type');
      if (body.client_assertion_type !== CLIENT_ASSERTION_TYPE || !body.client_assertion || !clientId)
        throw invalidRequest('invalid_request');
      const tokens = await deps.tokens;
      let minted: Awaited<ReturnType<typeof mintAccessToken>>;
      try {
        minted = await mintAccessToken(
          db,
          { clock, signer: tokens.signer, endpointUrl: tokens.endpointUrl },
          { clientId, assertion: body.client_assertion },
        );
      } catch (e) {
        if (e instanceof InvalidClientError)
          throw new ProblemError('invalid_client', { error: 'invalid_client' });
        throw e;
      }
      log.info('security.service_token', { outcome: 'issued', status_code: 200 });
      return reply
        .code(200)
        .header('cache-control', 'no-store')
        .header('pragma', 'no-cache')
        .send({ access_token: minted.accessToken, token_type: 'Bearer', expires_in: minted.expiresIn });
    } catch (e) {
      // an event code and the status only: never the client id, the assertion or a token
      if (e instanceof ProblemError)
        log.info('security.service_token', { outcome: 'refused', status_code: problemBody(e.code).status });
      throw e;
    }
  });
}

function adminRoutes(app: FastifyInstance, deps: Parameters<typeof registerServiceClientRoutes>[1]): void {
  const { pipeline, clock } = deps;
  const catalogue = deps.catalogue ?? platformPermissions();

  app.get(
    BASE,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: clientSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await manager(p, req);
        return { data: await listServiceClients(p.tx) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 200: clientSchema } } },
    async (req, reply) => {
      const client = await pipeline.run(req, async (p) => {
        await manager(p, req);
        const found = await getServiceClient(p.tx, req.params.id);
        if (!found) throw new ProblemError('not_found');
        return found;
      });
      return sendClient(reply, { status: 200, body: client });
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id/grants`,
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: grantSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await manager(p, req);
        const grants = await listServiceClientGrants(p.tx, req.params.id);
        if (!grants) throw new ProblemError('not_found');
        return { data: grants };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M12-16 (PADR-044): what a client did, per UTC day. The counts are written about once a minute, so they lag a little.
  app.get<{ Params: { id: string }; Querystring: { days: number } }>(
    `${BASE}/:id/usage`,
    {
      attachValidation: true,
      schema: {
        querystring: {
          type: 'object',
          properties: {
            days: { type: 'integer', minimum: 1, maximum: CLIENT_USAGE_DAYS, default: 30 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await manager(p, req);
        if (req.validationError) throw invalid(req.validationError);
        const client = await getServiceClient(p.tx, req.params.id);
        if (!client) throw new ProblemError('not_found');
        return readClientUsage(p.tx, client.id, req.query.days, clock.now());
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  interface GrantsBody {
    role_assignments: { role_id: string; scope_type: 'tenant' | 'location'; location_id?: string | null }[];
  }
  // M10-22 (review 3 M5; PADR-044, 040, 092): replace a client's role assignments. service_clients.manage AND roles.manage
  // or roles.assign, a Membership caller and a fresh second factor (a key's powers change, as when a key is added); then
  // the escalation rule and its mirror (roles.ts, audited denials). A client is a key, not a person: only the tenant and
  // Location scopes (it treats nobody), and never the locked Tenant admin role or a role holding a permission in
  // CLIENT_FORBIDDEN_PERMISSIONS (owner decision 2026-12-21; 400 `admin_role`). A disabled client may only lose roles.
  // A role holding a field-visibility tier is refused in roles.ts (M12-25; 403, audited).
  app.put<{ Params: { id: string }; Body: GrantsBody }>(
    `${BASE}/:id/grants`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['role_assignments'],
          additionalProperties: NOTHING,
          properties: {
            role_assignments: {
              type: 'array',
              maxItems: 50,
              items: {
                oneOf: [
                  {
                    type: 'object',
                    required: ['role_id', 'scope_type'],
                    additionalProperties: NOTHING,
                    properties: {
                      role_id: UUID,
                      scope_type: { const: 'tenant' },
                      location_id: { type: 'null' },
                    },
                  },
                  {
                    type: 'object',
                    required: ['role_id', 'scope_type', 'location_id'],
                    additionalProperties: NOTHING,
                    properties: { role_id: UUID, scope_type: { const: 'location' }, location_id: UUID },
                  },
                ],
              },
            },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: grantSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        // the rights first, the same 403 whatever the id or the body
        const actor = await manager(p, req);
        await requireRoleAssign(p.access);
        if (req.validationError) throw invalid(req.validationError);
        if (!(await freshFactor(p.tx, actor, clock.now()))) throw new ProblemError('second_factor_required');
        const id = req.params.id;
        const client = await lockClient(p.tx, id);
        if (!client) throw new ProblemError('not_found');
        const wanted = dedupeClientAssignments(req.body.role_assignments);
        await mustExist(p.tx, 'iam.role', [...new Set(wanted.map((a) => a.roleId))]);
        await mustExist(p.tx, 'platform.location', [
          ...new Set(wanted.flatMap((a) => (a.scope.type === 'location' ? [a.scope.locationId] : []))),
        ]);
        if (client.status !== 'active' && wanted.length > 0) throw bad('role_assignments', 'client_disabled');
        if (
          await anyAdminRole(
            p.tx,
            wanted.map((a) => a.roleId),
          )
        )
          throw bad('role_assignments', 'admin_role');

        const before = await listServiceClientGrants(p.tx, id);
        const target = { kind: 'service_client' as const, id };
        const ctx = {
          tx: p.tx,
          catalogue,
          actor: { kind: p.principal.kind, id: p.principal.id },
          actorGrants: await p.access.grants(),
          correlationId: actor.correlationId,
        };
        // returned, not thrown: a denial's audit row must commit (nothing else was written)
        const away = await takeAwayDecision(ctx, target, wanted, clock.now());
        if (!away.ok) return { status: 403, body: problemBody('forbidden') as never };
        const decision = await replaceAssignments(ctx, target, wanted);
        if (!decision.ok) return { status: 403, body: problemBody('forbidden') as never };
        await audit(p.tx, {
          actorType: 'membership',
          actorId: actor.membershipId,
          action: 'service_client.roles_changed',
          entityType: 'service_client',
          entityId: id,
          correlationId: actor.correlationId,
          data: {
            before_role_ids: (before ?? []).map((g) => g.role_id),
            before_scope_types: (before ?? []).map((g) => g.scope_type),
            before_location_ids: (before ?? []).map((g) => g.location_id),
            after_role_ids: wanted.map((a) => a.roleId),
            after_scope_types: wanted.map((a) => a.scope.type),
            after_location_ids: wanted.map((a) => (a.scope.type === 'location' ? a.scope.locationId : null)),
          },
        });
        return { status: 200, body: { data: (await listServiceClientGrants(p.tx, id)) ?? [] } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      reply.header('cache-control', 'no-store');
      if (r.status !== 200) return reply.code(r.status).type(PROBLEM_CONTENT_TYPE).send(r.body);
      return reply.code(200).send(r.body);
    },
  );

  interface CreateBody {
    name: string;
    purpose: string;
    owner_membership_id: string;
    public_jwk: Record<string, unknown>;
  }
  app.post<{ Body: CreateBody }>(
    BASE,
    {
      // checked inside the pipeline, AFTER the credential, its CSRF token and the permission
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'purpose', 'owner_membership_id', 'public_jwk'],
          additionalProperties: NOTHING,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            purpose: { type: 'string', minLength: 1, maxLength: 500 },
            owner_membership_id: UUID,
            public_jwk: { type: 'object' },
          },
        },
        response: { 201: clientSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const actor = await manager(p, req);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const out = await createServiceClient(p.tx, clock, actor, {
          name: b.name,
          purpose: b.purpose,
          ownerMembershipId: b.owner_membership_id,
          publicJwk: b.public_jwk,
        });
        if (out.status === 'second_factor_required') throw new ProblemError('second_factor_required');
        if (out.status === 'invalid_jwk') throw new ProblemError('invalid_jwk');
        if (out.status === 'owner_unknown') throw bad('owner_membership_id', 'unknown');
        return { status: 201, body: out.client };
      });
      return sendClient(reply, r);
    },
  );

  const write = (
    path: string,
    schema: Record<string, unknown> | undefined,
    act: (
      p: PipelineContext,
      actor: Actor,
      req: FastifyRequest<{ Params: { id: string } }>,
    ) => Promise<WriteResult>,
  ) =>
    app.post<{ Params: { id: string } }>(
      path,
      {
        attachValidation: true,
        schema: { ...(schema ? { body: schema } : {}), response: { 200: clientSchema } },
      },
      async (req, reply) => {
        try {
          const r = await pipeline.runWrite(req, async (p) => {
            const actor = await manager(p, req);
            if (req.validationError) throw invalid(req.validationError);
            return answer(await act(p, actor, req));
          });
          return sendClient(reply, r);
        } catch (e) {
          if (e instanceof StaleClient) return stale(reply, e.current);
          throw e;
        }
      },
    );

  write(
    `${BASE}/:id/rotate-key`,
    {
      type: 'object',
      required: ['public_jwk'],
      additionalProperties: NOTHING,
      properties: { public_jwk: { type: 'object' } },
    },
    (p, actor, req) =>
      rotateServiceClientKey(p.tx, clock, actor, {
        id: req.params.id,
        ifMatch: ifMatch(req),
        publicJwk: (req.body as { public_jwk: unknown }).public_jwk,
      }),
  );
  write(`${BASE}/:id/previous-key/revoke`, undefined, (p, actor, req) =>
    endKeyOverlap(p.tx, actor, { id: req.params.id, ifMatch: ifMatch(req) }),
  );
  write(`${BASE}/:id/disable`, undefined, async (p, actor, req) => {
    // disabling again finds no live key and changes nothing
    const out = await disableServiceClient(p.tx, clock, actor, { id: req.params.id, ifMatch: ifMatch(req) });
    if (out.status === 'ok')
      await endKeysOfClient(
        p.tx,
        { clock, registry: deps.registry },
        { kind: 'membership', id: actor.membershipId, correlationId: actor.correlationId },
        out.client.id,
      );
    return out;
  });
}
