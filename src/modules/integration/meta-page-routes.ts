// Meta lead ads Page connection API (M5-04; PADR-045 `05c` 294, `05f` §7.1 item 15, PADR-013): the tenant's connected
// Facebook Pages, the asynchronous admin writes (connect, pause, resume, reconnect, remove) and their request status,
// and the default Location for a Page's leads. snake_case, problem+json errors, Idempotency-Key on every write.
//
// Who may do what: `integrations.view` for reads, `integrations.manage` for writes, both tenant-wide (no new
// permission). The permission is checked before the body is validated (403 either way). Another tenant's connection or
// request, an unknown id and a malformed id answer the same 404 (RLS hides the other tenant's rows; a malformed id never
// reaches SQL).
//
// The admin writes are asynchronous (src/platform/leadads/requests.ts says why): the route answers 202 with the
// request (`pending`); `GET .../requests/{id}` says `done` or `failed` with one fixed code (`invalid_input`,
// `token_refused`, `no_lead_access`, `page_unavailable`, `provider_failed`, `not_found`). A Page token goes to the
// secret store (purpose `meta_page_token`) and nowhere else: no response, row, work item, audit row or log line holds it
// or its reference. Without a secret store a connect or reconnect answers 503 `database_unavailable` ("Service not
// ready"), as the WhatsApp and Unite routes do: no new Problem code.
//
// The default Location is a bookkeeping column: `PATCH {id}` changes it synchronously (JSON Merge Patch, If-Match
// required). The connection has no version column; its ETag is derived from the state a PATCH can change.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  createPageRequest,
  getMetaPageIn,
  getPageRequest,
  listMetaPagesIn,
  META_PAGE_TOKEN_PURPOSE,
  PageRequestKeyUsed,
  type PageRequestKind,
  type PageRequestView,
  type PageView,
  setMetaPageDefaultLocation,
} from '../../platform/leadads/index.ts';
import type { SecretRef, SecretStore } from '../../platform/secrets/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { refuseInSandbox } from './clinic-only.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/integrations/lead-ads/pages';
const UNAVAILABLE = 'database_unavailable' as const;

const NOTHING = { not: {} } as const;
const S = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;
const TOKEN = { type: 'string', minLength: 1, maxLength: 1000 } as const;
const PAGE_ID = { type: 'string', pattern: '^[0-9]{1,64}$' } as const;
const UUID_OR_NULL = {
  anyOf: [
    {
      type: 'string',
      pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    },
    { type: 'null' },
  ],
} as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;

const pageSchema = obj({
  id: S,
  route_id: S,
  page_id: S,
  page_name: S,
  status: S,
  health: S,
  default_location_id: NS,
  last_success_at: NS,
  connected_at: S,
});
const requestSchema = obj({
  id: S,
  kind: S,
  connection_id: NS,
  status: S,
  error_code: NS,
  created_at: S,
  updated_at: S,
  completed_at: NS,
});

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** The fields of a Page: never the token, its secret reference or any text from Meta beyond the Page name. */
const presentPage = (v: PageView) => ({
  id: v.id,
  route_id: v.routeId,
  page_id: v.pageId,
  page_name: v.pageName,
  status: v.status,
  health: v.health,
  default_location_id: v.defaultLocationId,
  last_success_at: iso(v.lastSuccessAt),
  connected_at: iso(v.connectedAt) as string,
});
const presentRequest = (r: PageRequestView) => ({
  id: r.id,
  kind: r.kind,
  connection_id: r.connectionId,
  status: r.status,
  error_code: r.errorCode,
  created_at: iso(r.createdAt) as string,
  updated_at: iso(r.updatedAt) as string,
  completed_at: iso(r.completedAt),
});

/**
 * A strong ETag from the connection's id and the state a PATCH can change (the table has no version column), 9 digits
 * as other routes: two connections with the same Location differ. The sweep's bookkeeping (last success) is not in it,
 * so a sweep never makes an admin's PATCH stale.
 */
const etagOf = (v: Pick<PageView, 'id' | 'defaultLocationId'>): string =>
  `"${
    createHash('sha256')
      .update(`meta_page_connection:${v.id}:default_location_id:${v.defaultLocationId ?? ''}`)
      .digest()
      .readUInt32BE(0) % 1_000_000_000
  }"`;

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export interface MetaPageRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  /** where Page tokens are kept; absent = connect and reconnect answer 503 */
  secrets: SecretStore | undefined;
  /**
   * Whether this process can reach Meta for a Page (the platform's Meta app with its id, config `meta`): without it a
   * connect or reconnect would only end `provider_failed`, so they answer the same 503 as a missing secret store. The
   * composition root always passes the real value; absent means the caller wired Meta itself (tests).
   */
  metaReady?: boolean;
}

export function registerMetaPageRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: MetaPageRouteDeps,
): void {
  const { clock, registry } = deps;

  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: String(req.id),
  });
  const memberOf = (p: PipelineContext) => (p.principal.kind === 'membership' ? p.principal.id : undefined);
  /** Permission (403) first, then the body (400). */
  async function writer(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  };
  const secretsReady = (): SecretStore => {
    if (!deps.secrets || deps.metaReady === false) throw new ProblemError(UNAVAILABLE);
    return deps.secrets;
  };
  const pageOr404 = async (p: PipelineContext, id: string) => (await getMetaPageIn(p.tx, id)) ?? notFound();
  const liveOr404 = async (p: PipelineContext, id: string) => {
    const v = await pageOr404(p, id);
    return v.status === 'active' || v.status === 'paused' ? v : notFound();
  };
  /** A Location of this tenant (another tenant's id is invisible here, RLS). */
  const locationOrRefuse = async (p: PipelineContext, id: string): Promise<string> => {
    const r = isUuid(id)
      ? await p.tx.db.selectFrom('platform.location').select('id').where('id', '=', id).executeTakeFirst()
      : undefined;
    if (!r) throw refuse('default_location_id', 'not_found');
    return r.id;
  };

  async function queue(
    req: FastifyRequest,
    p: PipelineContext,
    kind: PageRequestKind,
    extra: {
      connectionId?: string;
      secretRef?: string;
      pageId?: string;
      pageName?: string;
      defaultLocationId?: string;
    },
  ): Promise<PageRequestView> {
    const member = memberOf(p);
    let view: PageRequestView;
    try {
      view = await createPageRequest(p.tx, registry, clock, {
        kind,
        idempotencyKey: String(req.headers['idempotency-key'] ?? ''),
        correlationId: String(req.id),
        ...(member !== undefined ? { membershipId: member } : {}),
        ...extra,
      });
    } catch (e) {
      if (e instanceof PageRequestKeyUsed) throw refuse('idempotency-key', 'idempotency_key_used');
      throw e;
    }
    await audit(p.tx, {
      ...actorOf(req, p),
      action: `integration.lead_ads.page_${kind}_requested`,
      entityType: 'meta_page_request',
      entityId: view.id,
      data: extra.connectionId !== undefined ? { connection_id: extra.connectionId } : {},
    });
    return view;
  }

  /**
   * Runs a write that may put a token into the secret store. Every secret it stored is removed on ANY failure (in the
   * write's transaction, at its commit or in the idempotency bookkeeping); if the write ran more than once (a retried
   * transaction), only the secret the committed request names is kept.
   */
  async function withStoredSecrets(
    req: FastifyRequest,
    fn: (
      p: PipelineContext,
      store: (s: SecretStore, value: string) => Promise<SecretRef>,
    ) => Promise<{ status: number; body: ReturnType<typeof presentRequest> }>,
  ) {
    const stored: { ref: SecretRef; secrets: SecretStore; tenantId: string }[] = [];
    const store = async (tenantId: string, secrets: SecretStore, value: string) => {
      const ref = await secrets.put(tenantId, META_PAGE_TOKEN_PURPOSE, value);
      stored.push({ ref, secrets, tenantId });
      return ref;
    };
    let r: Awaited<ReturnType<typeof pipeline.runWrite<ReturnType<typeof presentRequest>>>>;
    try {
      r = await pipeline.runWrite(req, (p) => fn(p, (s, value) => store(p.tx.tenantId, s, value)));
    } catch (e) {
      for (const s of stored) await s.secrets.remove(s.ref, s.tenantId).catch(() => undefined);
      throw e;
    }
    // a replay answers with a request committed by ANOTHER call (a concurrent duplicate won): none of this call's
    // secrets is named by it. Otherwise only the last run's secret is the committed request's.
    const keep = r.replayed ? undefined : stored.at(-1);
    for (const s of stored) if (s !== keep) await s.secrets.remove(s.ref, s.tenantId).catch(() => undefined);
    return r;
  }

  // ---- Pages ------------------------------------------------------------------------------------------------------

  app.get(
    BASE,
    { schema: { response: { 200: obj({ data: { type: 'array', items: pageSchema } }) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return { data: (await listMetaPagesIn(p.tx)).map(presentPage) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { response: { 200: pageSchema } } },
    async (req, reply) => {
      const v = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return pageOr404(p, req.params.id);
      });
      return reply.header('cache-control', 'no-store').header('etag', etagOf(v)).send(presentPage(v));
    },
  );

  app.post<{
    Body: { page_id: string; page_name: string; access_token: string; default_location_id?: string | null };
  }>(
    BASE,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['page_id', 'page_name', 'access_token'],
          additionalProperties: NOTHING,
          properties: {
            page_id: PAGE_ID,
            page_name: { type: 'string', minLength: 1, maxLength: 200 },
            access_token: TOKEN,
            default_location_id: UUID_OR_NULL,
          },
        },
        response: { 202: requestSchema },
      },
    },
    async (req, reply) => {
      const r = await withStoredSecrets(req, async (p, store) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        const secrets = secretsReady();
        const b = req.body;
        const location =
          b.default_location_id != null ? await locationOrRefuse(p, b.default_location_id) : undefined;
        const ref = await store(secrets, b.access_token);
        const view = await queue(req, p, 'connect', {
          secretRef: ref,
          pageId: b.page_id,
          pageName: b.page_name,
          ...(location !== undefined ? { defaultLocationId: location } : {}),
        });
        return { status: 202, body: presentRequest(view) };
      });
      return send(reply, r);
    },
  );

  app.post<{ Params: { id: string }; Body: { access_token: string } }>(
    `${BASE}/:id/reconnect`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['access_token'],
          additionalProperties: NOTHING,
          properties: { access_token: TOKEN },
        },
        response: { 202: requestSchema },
      },
    },
    async (req, reply) => {
      const r = await withStoredSecrets(req, async (p, store) => {
        await writer(req, p);
        await refuseInSandbox(p.tx);
        // the connection first: another tenant's or an unknown id stores no token
        const c = await liveOr404(p, req.params.id);
        const ref = await store(secretsReady(), req.body.access_token);
        const view = await queue(req, p, 'reconnect', { connectionId: c.id, secretRef: ref });
        return { status: 202, body: presentRequest(view) };
      });
      return send(reply, r);
    },
  );

  for (const kind of ['pause', 'resume', 'remove'] as const) {
    app.post<{ Params: { id: string } }>(
      `${BASE}/:id/${kind}`,
      { schema: { response: { 202: requestSchema } } },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          const c = await liveOr404(p, req.params.id);
          const view = await queue(req, p, kind, { connectionId: c.id });
          return { status: 202, body: presentRequest(view) };
        });
        return send(reply, r);
      },
    );
  }

  app.patch<{ Params: { id: string }; Body: { default_location_id: string | null } }>(
    `${BASE}/:id`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['default_location_id'],
          additionalProperties: NOTHING,
          properties: { default_location_id: UUID_OR_NULL },
        },
        response: { 200: pageSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const c = await liveOr404(p, req.params.id);
        // PADR-013: If-Match is required (428 when missing, 412 when stale)
        const header = req.headers['if-match'];
        if (!header) throw new ProblemError('precondition_required');
        if (!/^"(\d{1,9})"$/.test(String(header))) throw refuse('if-match', 'invalid');
        if (String(header) !== etagOf(c)) throw new ProblemError('precondition_failed');
        const want = req.body.default_location_id;
        const location = want === null ? null : await locationOrRefuse(p, want);
        const v = (await setMetaPageDefaultLocation(p.tx, c.id, location)) ?? notFound();
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.lead_ads.page_default_location_set',
          entityType: 'meta_page_connection',
          entityId: v.id,
          data: { location_id: location },
        });
        return { status: 200, body: presentPage(v) };
      });
      if (r.status === 200)
        reply.header(
          'etag',
          etagOf({
            id: (r.body as { id: string }).id,
            defaultLocationId: (r.body as { default_location_id: string | null }).default_location_id,
          }),
        );
      return send(reply, r);
    },
  );

  // ---- requests ---------------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    `${BASE}/requests/:id`,
    { schema: { response: { 200: requestSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return presentRequest((await getPageRequest(p.tx, req.params.id)) ?? notFound());
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
}
