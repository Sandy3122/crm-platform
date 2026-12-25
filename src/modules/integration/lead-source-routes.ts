// Incoming webhook settings API (M16-05 part 05c; PADR-013, 037, 043, 045, 101): the business's lead sources (an address for any
// website builder, form tool or booking tool), their secrets, the last test read through the field map, the whole field map, the
// unmapped answers, and the webhook leads that could not be made ("Try again", "Dismiss"). The commands are in
// src/platform/inbound/lead-sources.ts and lead-webhook-attention.ts; this file checks who asks and shapes the answer.
//
//   GET    /v1/integrations/lead-sources                                list                                  200 { data }
//   POST   /v1/integrations/lead-sources                                add (testing), with its first secret  201 { source, secret }
//   GET    /v1/integrations/lead-sources/{id}                                                                  200 source + ETag
//   PATCH  /v1/integrations/lead-sources/{id}                           name, Location, category, limit, id field, status (If-Match)
//   DELETE /v1/integrations/lead-sources/{id}                           remove: every secret ends now (If-Match)  204
//   POST   /v1/integrations/lead-sources/{id}/rotate-secret             a new secret; the old one 24 hours more (If-Match)
//   POST   /v1/integrations/lead-sources/{id}/previous-secret/revoke    the old one stops now (If-Match)
//   GET    /v1/integrations/lead-sources/{id}/last-test                 the last test's fields through the map
//   GET    /v1/integrations/lead-sources/{id}/field-map                 the whole map, with warnings
//   PUT    /v1/integrations/lead-sources/{id}/field-map                 the whole map replaced (If-Match)
//   GET    /v1/integrations/lead-sources/{id}/unmapped-answers
//   POST   /v1/integrations/lead-sources/{id}/retry-failed              "Try all again" after a repair       200 { queued }
//   GET    /v1/integrations/lead-attention/webhook-leads                stuck webhook leads                   200 { data, total }
//   GET    /v1/integrations/lead-attention/{id}                         one of them: its fields through the map, to repair it
//   POST   /v1/integrations/lead-attention/{id}/retry                   "Try again"                           200 { inbox_id, result }
//   POST   /v1/integrations/lead-attention/{id}/dismiss                 "Dismiss"                             200 { inbox_id, result }
//
// Rules:
//   * Reading needs `integrations.view`, changing `integrations.manage`, tenant-wide, as for the forms; checked before the body
//     (403 either way). The values of the last test and of a stuck lead, and the samples of unmapped answers, also need
//     `contacts.view` (they are a person's data); without it the field names stay and the answer says the values are left out. Another tenant's source or entry, an
//     unknown id and a malformed id answer the same 404 (RLS hides the rows; a malformed id never reaches SQL).
//   * A secret is made in two passes, as the outgoing webhooks' keys are (src/platform/http/routes/webhook-endpoints.ts): pass 1
//     runs every check and stops; the key row is reserved and committed, the secret stored; pass 2 runs every check again and
//     binds that key. The route binds only the key it made itself in this request: the body never names a key.
//   * The secret is in the answer that made it only, with no-store. The stored idempotent answer holds `secret: null`, so a repeat
//     of the request answers null; it is never in a list, a read, a log or an audit row.
//   * Warnings never refuse (product rule): switching on without a phone or e-mail mapping, an id field that is a phone or an
//     e-mail, an id field the last test did not have.
//   * Nothing here logs. Audit rows are written by the commands: ids and codes only.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import type { Database } from '../../platform/db/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import type { StoredResponse } from '../../platform/http/idempotency.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { listUnmapped, type MapTarget, type UnmappedSummary } from '../../platform/inbound/form-map-store.ts';
import { HOSTED_ANSWERS_TTL_DAYS } from '../../platform/inbound/hosted-purge.ts';
import { type LeadAttentionItem, listLeadsNeedingAttention } from '../../platform/inbound/lead-attention.ts';
import { looksPersonal } from '../../platform/inbound/lead-source-names.ts';
import {
  changeLeadSource,
  checkNewLeadSource,
  createLeadSource,
  DEFAULT_LEAD_SOURCE_RATE,
  endLeadSourceOverlap,
  getLeadSource,
  LEAD_SOURCE_CATEGORIES,
  type LeadSourceActor,
  type LeadSourceChange,
  LeadSourceRefused,
  type LeadSourceTestField,
  type LeadSourceView,
  leadSourceWarnings,
  listLeadSourceMap,
  listLeadSources,
  lockLeadSource,
  MAX_LEAD_SOURCE_RATE,
  readLeadSourceTest,
  readStuckLeadFields,
  removeLeadSource,
  rotateLeadSourceKey,
  saveLeadSourceMap,
} from '../../platform/inbound/lead-sources.ts';
import {
  dismissLeadWebhookEntry,
  retryFailedOfSource,
  retryLeadWebhookEntry,
} from '../../platform/inbound/lead-webhook-attention.ts';
import type { BoundLogger } from '../../platform/log/index.ts';
import type { SecretStore } from '../../platform/secrets/index.ts';
import { connectStandingIn } from '../../platform/tenancy/connect-guard.ts';
import { KeyNotStored, makeStoredKey, reserveKey } from '../../platform/webhooks/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { apiKind, checkedTarget, presentTarget } from './form-routes.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const BASE = '/v1/integrations/lead-sources';
const ATTENTION = '/v1/integrations/lead-attention';
/** tenant-wide read of every Contact (the Contact module's permission): the gate for values and samples */
const CONTACTS_VIEW = 'contacts.view';
const DAY_MS = 86_400_000;
const MAX_MAPPINGS = 300;
const MAX_PATH = 200;

// ---- schemas (the contract is api/openapi.yaml) ------------------------------------------------------------------------

const NOTHING = { not: {} } as const;
const S = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const BOOL = { type: 'boolean' } as const;
const NULL_S = { type: ['string', 'null'] } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;
const list = (item: object) => obj({ data: { type: 'array', items: item } });
const STRINGS = { type: 'array', items: S } as const;
const TARGET = { type: 'object', additionalProperties: true } as const;

const NAME = { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' } as const;
const ID_PATH = { type: ['string', 'null'], minLength: 1, maxLength: MAX_PATH } as const;
const RATE = { type: 'integer', minimum: 1, maximum: MAX_LEAD_SOURCE_RATE } as const;
const CATEGORY = { type: 'string', enum: [...LEAD_SOURCE_CATEGORIES] } as const;
const LOCATION = { type: 'string', maxLength: 64 } as const;
const STATUS = { type: 'string', enum: ['testing', 'active', 'paused'] } as const;
const KINDS = ['contact', 'inquiry_field', 'location', 'consent', 'ignore', 'visit'] as const;

const sourceSchema = obj({
  id: S,
  name: S,
  public_id: S,
  location_id: S,
  source_category: S,
  status: S,
  id_path: NULL_S,
  rate_limit_per_minute: INT,
  secrets: { type: 'array', items: obj({ id: S, created_at: S, expires_at: NULL_S }) },
  tests_received: INT,
  last_test_at: NULL_S,
  last_received_at: NULL_S,
  last_refused_at: NULL_S,
  last_refused_code: NULL_S,
  warnings: STRINGS,
  version: INT,
  created_at: S,
  updated_at: S,
});
const withSecretSchema = obj({ source: sourceSchema, secret: NULL_S });
const mappingSchema = obj({ path: S, kind: S, target: TARGET, updated_at: S });
const mapSchema = obj({ version: INT, data: { type: 'array', items: mappingSchema }, warnings: STRINGS });
const FIELDS = {
  type: 'array',
  items: obj({
    path: S,
    type: S,
    values: { type: ['array', 'null'], items: S },
    mapping: { anyOf: [{ type: 'null' }, obj({ kind: S, target: TARGET })] },
    automatic: NULL_S,
  }),
} as const;
const testSchema = obj({
  received_at: NULL_S,
  tests_received: INT,
  values_shown: BOOL,
  hidden_fields: INT,
  fields: FIELDS,
});
const unmappedSchema = {
  type: 'object',
  required: ['form_id', 'field_key', 'reason', 'count', 'last_seen', 'samples'],
  properties: {
    form_id: S,
    label: NULL_S,
    field_key: S,
    reason: S,
    count: INT,
    last_seen: S,
    samples: STRINGS,
  },
} as const;
const WEBHOOK_LEAD = {
  inbox_id: S,
  lead_source_id: NULL_S,
  received_at: S,
  status: S,
  reason: NULL_S,
  next_try_at: NULL_S,
  kept_until: NULL_S,
};
const webhookLeadSchema = obj(WEBHOOK_LEAD);
const actionSchema = obj({ inbox_id: S, result: S });
const webhookLeadDetailSchema = obj({
  ...WEBHOOK_LEAD,
  body: S,
  values_shown: BOOL,
  hidden_fields: INT,
  fields: FIELDS,
});
const idParams = { type: 'object', required: ['id'], properties: { id: S } } as const;

// ---- presenters ----------------------------------------------------------------------------------------------------------

const presentSource = (s: LeadSourceView, warnings: readonly string[]) => ({
  id: s.id,
  name: s.name,
  public_id: s.public_id,
  location_id: s.location_id,
  source_category: s.source_category,
  status: s.status,
  id_path: s.id_path,
  rate_limit_per_minute: s.rate_limit_per_minute,
  secrets: s.keys.map((k) => ({ id: k.id, created_at: k.created_at, expires_at: k.expires_at })),
  tests_received: s.tests_received,
  last_test_at: s.last_test_at,
  last_received_at: s.last_received_at,
  last_refused_at: s.last_refused_at,
  last_refused_code: s.last_refused_code,
  warnings: [...warnings],
  version: s.version,
  created_at: s.created_at,
  updated_at: s.updated_at,
});
const presentMapping = (path: string, t: MapTarget, updatedAt: Date) => ({
  path,
  kind: apiKind(t),
  target: presentTarget(t),
  updated_at: updatedAt.toISOString(),
});
const presentUnmapped = (u: UnmappedSummary, samples: boolean) => ({
  form_id: u.formId,
  label: u.label,
  field_key: u.fieldKey,
  reason: u.reason,
  count: u.count,
  last_seen: u.lastSeen.toISOString(),
  samples: samples ? [...u.samples] : [],
});
const presentWebhookLead = (a: LeadAttentionItem) => ({
  inbox_id: a.inboxId,
  lead_source_id: a.leadSourceId,
  received_at: a.receivedAt.toISOString(),
  status: a.status,
  reason: a.reason,
  next_try_at: a.nextTryAt ? a.nextTryAt.toISOString() : null,
  kept_until: a.bodyStoredAt
    ? new Date(new Date(a.bodyStoredAt).getTime() + HOSTED_ANSWERS_TTL_DAYS * DAY_MS).toISOString()
    : null,
});

const presentField = (f: LeadSourceTestField) => ({
  path: f.path,
  type: f.type,
  values: f.values,
  mapping: f.mapping ? { kind: apiKind(f.mapping), target: presentTarget(f.mapping) } : null,
  automatic: f.automatic,
});

const bad = (field: string, code: string) => new ProblemError('bad_request', { errors: [{ field, code }] });

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

/** A refusal of a command, as the API says it (400 with an errors[] code, or the existing 409 of a key overlap). */
function refusal(e: unknown): never {
  if (e instanceof LeadSourceRefused) {
    if (e.code === 'key_overlap_active') throw new ProblemError('key_overlap_active');
    if (e.code === 'location_not_found') throw bad('location_id', 'unknown_location');
    throw bad('request', e.code);
  }
  throw e;
}

class StaleSource extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale lead source version');
    this.current = current;
  }
}

/** Pass 1 found nothing wrong: a secret must be made outside every transaction, then the write runs again. */
class NeedsSecret extends Error {
  constructor() {
    super('lead source: a secret must be made first');
  }
}

/** The version the caller read, from If-Match (`"3"`, `W/"3"` or `3`); 428 without. Asked before the record is read. */
function expectedVersion(req: FastifyRequest): number {
  const raw = req.headers['if-match'];
  if (!raw) throw new ProblemError('precondition_required');
  const m = /^(?:W\/)?"?(\d{1,9})"?$/.exec(String(raw).trim());
  if (!m) throw bad('if-match', 'invalid');
  return Number(m[1]);
}

export interface LeadSourceRouteDeps {
  db: Database;
  log: BoundLogger;
  clock: Clock;
  registry: WorkRegistry;
  /** absent: no secret can be stored, so adding a source and a new secret answer 503 */
  secrets?: SecretStore | undefined;
}

type SourceBody = {
  name?: string;
  location_id?: string;
  source_category?: (typeof LEAD_SOURCE_CATEGORIES)[number];
  id_path?: string | null;
  rate_limit_per_minute?: number;
  status?: 'testing' | 'active' | 'paused';
};
type MapBody = {
  mappings: { path: string; kind: (typeof KINDS)[number]; target?: Record<string, unknown> }[];
};
type IdReq = FastifyRequest<{ Params: { id: string } }>;

export function registerLeadSourceRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: LeadSourceRouteDeps,
): void {
  const { db, clock, registry, secrets } = deps;
  const cmd = { clock, registry };
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext): LeadSourceActor => ({
    kind: p.principal.kind === 'membership' ? 'membership' : 'service_client',
    id: p.principal.id,
    correlationId: String(req.id),
  });
  /** Permission (403) first, then the body (400). */
  async function manager(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  /** The source, locked, at the version the caller read (428 without If-Match, 404, then 412). */
  async function forChange(req: IdReq, p: PipelineContext): Promise<LeadSourceView> {
    const expected = expectedVersion(req);
    const cur = (await lockLeadSource(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound();
    if (cur.version !== expected) throw new StaleSource(cur.version);
    return cur;
  }
  const warned = async (p: PipelineContext, s: LeadSourceView) =>
    presentSource(s, (await leadSourceWarnings(p.tx, [s])).get(s.id) ?? []);
  type Presented = ReturnType<typeof presentSource>;
  /**
   * The public id is kept in the source's row only, never in a stored idempotent answer (24 hours in the database): a write
   * stores the source without it, and the answer gets it when it is sent: from the write itself, or read again for a repeat.
   */
  const madeBy = new WeakMap<FastifyRequest, string>();
  const toStore = async (req: FastifyRequest, p: PipelineContext, s: LeadSourceView): Promise<Presented> => {
    madeBy.set(req, s.public_id);
    return { ...(await warned(p, s)), public_id: '' };
  };
  async function withPublicId(req: FastifyRequest, source: Presented): Promise<Presented> {
    const known = madeBy.get(req);
    if (known !== undefined) return { ...source, public_id: known };
    const now = await pipeline.run(req, async (p) => {
      await p.access.require(MANAGE);
      return getLeadSource(p.tx, source.id, clock.now());
    });
    // removed since the first answer: the address answers like an unknown one anyway
    return { ...source, public_id: now?.public_id ?? '' };
  }

  /** No secret is made once a move or an offboarding froze the business (as for the outgoing webhooks' keys). */
  async function open(p: PipelineContext): Promise<void> {
    if ((await connectStandingIn(p.tx, undefined)) !== 'ok') throw new ProblemError('tenant_suspended');
    if (!pipeline.refuseInMaintenance) throw new Error('lead sources: no maintenance check');
    await pipeline.refuseInMaintenance(p.tx);
  }

  /** A v1 secret: a reserved row (committed, with every check of the caller), then the secret stored under it. */
  async function makeSecret(req: FastifyRequest): Promise<{ id: string; showOnce: string | null }> {
    if (!secrets) throw new ProblemError('database_unavailable');
    return makeStoredKey({ db, secrets, log: deps.log }, 'v1', (reserved) =>
      pipeline.run(req, async (p) => {
        await p.access.require(MANAGE);
        await open(p);
        return { id: await reserveKey(p.tx, cmd, reserved, String(req.id)), tenantId: p.tx.tenantId };
      }),
    ).catch((e: unknown) => {
      if (e instanceof KeyNotStored) throw new ProblemError('database_unavailable');
      throw e;
    });
  }

  /** The two passes. `key` is the secret this request made; a repeat answered from the store never used one. */
  async function withSecret<T>(
    req: FastifyRequest,
    fn: (p: PipelineContext, key: { id: string } | undefined) => Promise<StoredResponse<T>>,
  ): Promise<{ r: StoredResponse<T> & { replayed: boolean }; showOnce: string | null }> {
    try {
      return { r: await pipeline.runWrite(req, (p) => open(p).then(() => fn(p, undefined))), showOnce: null };
    } catch (e) {
      if (!(e instanceof NeedsSecret)) throw e;
      const key = await makeSecret(req);
      return {
        r: await pipeline.runWrite(req, (p) => open(p).then(() => fn(p, key))),
        showOnce: key.showOnce,
      };
    }
  }

  const answering =
    <R extends FastifyRequest>(fn: (req: R, reply: FastifyReply) => Promise<FastifyReply>) =>
    async (req: R, reply: FastifyReply) => {
      try {
        return await fn(req, reply.header('cache-control', 'no-store'));
      } catch (e) {
        if (!(e instanceof StaleSource)) throw e;
        return reply
          .code(412)
          .header('etag', `"${e.current}"`)
          .type(PROBLEM_CONTENT_TYPE)
          .send(problemBody('precondition_failed'));
      }
    };
  const send = (
    reply: FastifyReply,
    r: { status: number; replayed?: boolean },
    body: unknown,
    version?: number,
  ) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    if (version !== undefined) reply.header('etag', `"${version}"`);
    return r.status === 204 ? reply.code(204).send() : reply.code(r.status).send(body);
  };
  /** The secret only in the answer of the request that made it; the stored (replayed) answer has null. */
  type KeyResult = { source: Presented; secret: string | null };
  const sendKeyResult = async (
    req: FastifyRequest,
    reply: FastifyReply,
    out: { r: StoredResponse<KeyResult> & { replayed: boolean }; showOnce: string | null },
  ) =>
    send(
      reply,
      out.r,
      { source: await withPublicId(req, out.r.body.source), secret: out.r.replayed ? null : out.showOnce },
      out.r.body.source.version,
    );
  const sendSource = async (
    req: FastifyRequest,
    reply: FastifyReply,
    r: StoredResponse<Presented> & { replayed: boolean },
  ) => send(reply, r, await withPublicId(req, r.body), r.body.version);

  // ---- the sources ------------------------------------------------------------------------------------------------------

  app.get(
    BASE,
    { schema: { response: { 200: list(sourceSchema) } } },
    answering(async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const sources = await listLeadSources(p.tx, clock.now());
        const warnings = await leadSourceWarnings(p.tx, sources);
        return { data: sources.map((s) => presentSource(s, warnings.get(s.id) ?? [])) };
      });
      return reply.send(body);
    }),
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { params: idParams, response: { 200: sourceSchema } } },
    answering(async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return warned(p, (await getLeadSource(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound());
      });
      return reply.header('etag', `"${body.version}"`).send(body);
    }),
  );

  app.post<{ Body: SourceBody }>(
    BASE,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'location_id'],
          additionalProperties: NOTHING,
          properties: {
            name: NAME,
            location_id: LOCATION,
            source_category: CATEGORY,
            id_path: ID_PATH,
            rate_limit_per_minute: RATE,
          },
        },
        response: { 201: withSecretSchema },
      },
    },
    answering(async (req: FastifyRequest<{ Body: SourceBody }>, reply) => {
      const out = await withSecret<KeyResult>(req, async (p, key) => {
        await manager(req, p);
        const b = req.body;
        const input = {
          name: (b.name as string).trim(),
          locationId: (b.location_id as string).toLowerCase(),
          sourceCategory: b.source_category,
          idPath: b.id_path ?? null,
          rateLimitPerMinute: b.rate_limit_per_minute ?? DEFAULT_LEAD_SOURCE_RATE,
        };
        if (!key) {
          // every check before a secret is made: a refused request leaves nothing behind
          await checkNewLeadSource(p.tx, input.locationId).catch(refusal);
          throw new NeedsSecret();
        }
        const s = await createLeadSource(p.tx, cmd, actorOf(req, p), { ...input, keyId: key.id }).catch(
          refusal,
        );
        return { status: 201, body: { source: await toStore(req, p, s), secret: null } };
      });
      reply.header('location', `${BASE}/${out.r.body.source.id}`);
      return sendKeyResult(req, reply, out);
    }),
  );

  app.patch<{ Params: { id: string }; Body: SourceBody }>(
    `${BASE}/:id`,
    {
      attachValidation: true,
      schema: {
        params: idParams,
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: NOTHING,
          properties: {
            name: NAME,
            location_id: LOCATION,
            source_category: CATEGORY,
            id_path: ID_PATH,
            rate_limit_per_minute: RATE,
            status: STATUS,
          },
        },
        response: { 200: sourceSchema },
      },
    },
    answering(async (req: FastifyRequest<{ Params: { id: string }; Body: SourceBody }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const cur = await forChange(req, p);
        const b = req.body;
        const change: LeadSourceChange = {
          name: b.name?.trim(),
          locationId: b.location_id?.toLowerCase(),
          sourceCategory: b.source_category,
          idPath: b.id_path,
          rateLimitPerMinute: b.rate_limit_per_minute,
          status: b.status,
        };
        const s = await changeLeadSource(p.tx, cmd, actorOf(req, p), cur, change).catch(refusal);
        return { status: 200, body: await toStore(req, p, s) };
      });
      return sendSource(req, reply, r);
    }),
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/:id`,
    { schema: { params: idParams } },
    answering(async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const cur = await forChange(req, p);
        if (!(await removeLeadSource(p.tx, cmd, actorOf(req, p), cur.id))) notFound();
        return { status: 204, body: null };
      });
      return send(reply, r, null);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/rotate-secret`,
    { schema: { params: idParams, response: { 200: withSecretSchema } } },
    answering(async (req: IdReq, reply) => {
      const out = await withSecret<KeyResult>(req, async (p, key) => {
        await p.access.require(MANAGE);
        const cur = await forChange(req, p);
        if (cur.keys.some((k) => k.expires_at !== null)) throw new ProblemError('key_overlap_active');
        if (!key) throw new NeedsSecret();
        const s =
          (await rotateLeadSourceKey(p.tx, cmd, actorOf(req, p), cur.id, key.id).catch(refusal)) ??
          notFound();
        return { status: 200, body: { source: await toStore(req, p, s), secret: null } };
      });
      return sendKeyResult(req, reply, out);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/previous-secret/revoke`,
    { schema: { params: idParams, response: { 200: sourceSchema } } },
    answering(async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const cur = await forChange(req, p);
        const s = (await endLeadSourceOverlap(p.tx, cmd, actorOf(req, p), cur.id)) ?? notFound();
        return { status: 200, body: await toStore(req, p, s) };
      });
      return sendSource(req, reply, r);
    }),
  );

  // ---- the last test, the map and the unmapped answers ------------------------------------------------------------------

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id/last-test`,
    { schema: { params: idParams, response: { 200: testSchema } } },
    answering(async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const id = req.params.id.toLowerCase();
        const s = (await getLeadSource(p.tx, id, clock.now())) ?? notFound();
        // the values are a person's data: only for a caller who may also read every Contact
        const withValues = await p.access.can(CONTACTS_VIEW);
        const t = (await readLeadSourceTest(p.tx, s.id, clock.now(), { withValues })) ?? notFound();
        return {
          received_at: t.at,
          tests_received: s.tests_received,
          values_shown: t.valuesShown,
          hidden_fields: t.hidden,
          fields: t.fields.map(presentField),
        };
      });
      return reply.send(body);
    }),
  );

  const mapAnswer = async (p: PipelineContext, s: LeadSourceView) => ({
    version: s.version,
    data: (await listLeadSourceMap(p.tx, s.id)).map((m) => presentMapping(m.fieldKey, m.target, m.updatedAt)),
    warnings: (await leadSourceWarnings(p.tx, [s])).get(s.id) ?? [],
  });

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id/field-map`,
    { schema: { params: idParams, response: { 200: mapSchema } } },
    answering(async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return mapAnswer(
          p,
          (await getLeadSource(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound(),
        );
      });
      return reply.header('etag', `"${body.version}"`).send(body);
    }),
  );

  app.put<{ Params: { id: string }; Body: MapBody }>(
    `${BASE}/:id/field-map`,
    {
      attachValidation: true,
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['mappings'],
          additionalProperties: NOTHING,
          properties: {
            mappings: {
              type: 'array',
              maxItems: MAX_MAPPINGS,
              items: {
                type: 'object',
                required: ['path', 'kind'],
                additionalProperties: NOTHING,
                properties: {
                  path: { type: 'string', minLength: 1, maxLength: MAX_PATH },
                  kind: { type: 'string', enum: [...KINDS] },
                  target: { type: 'object' },
                },
              },
            },
          },
        },
        response: { 200: mapSchema },
      },
    },
    answering(async (req: FastifyRequest<{ Params: { id: string }; Body: MapBody }>, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const cur = await forChange(req, p);
        const seen = new Set<string>();
        const entries: { path: string; target: MapTarget }[] = [];
        for (const [i, m] of req.body.mappings.entries()) {
          if (seen.has(m.path)) throw bad(`mappings/${i}/path`, 'duplicate');
          seen.add(m.path);
          entries.push({
            path: m.path,
            target: await checkedTarget(p.tx, m.kind, m.target ?? {}, `mappings/${i}/target`),
          });
        }
        const s = await saveLeadSourceMap(p.tx, cmd, actorOf(req, p), cur, entries);
        return { status: 200, body: await mapAnswer(p, s) };
      });
      return send(reply, r, r.body, r.body.version);
    }),
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/:id/unmapped-answers`,
    { schema: { params: idParams, response: { 200: list(unmappedSchema) } } },
    answering(async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const s = (await getLeadSource(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound();
        const samples = await p.access.can(CONTACTS_VIEW);
        // a path whose name is a phone number or an e-mail address is a person's data itself: never listed
        const rows = (await listUnmapped(p.tx, { leadSourceId: s.id })).filter(
          (u) => !looksPersonal(u.fieldKey),
        );
        return { data: rows.map((u) => presentUnmapped(u, samples)) };
      });
      return reply.send(body);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${BASE}/:id/retry-failed`,
    { schema: { params: idParams, response: { 200: obj({ queued: INT }) } } },
    answering(async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        // a removed source answers like an unknown one; its stuck leads are still tried one by one from the list
        const s = (await getLeadSource(p.tx, req.params.id.toLowerCase(), clock.now())) ?? notFound();
        return { status: 200, body: { queued: await retryFailedOfSource(p.tx, cmd, actorOf(req, p), s.id) } };
      });
      return send(reply, r, r.body);
    }),
  );

  // ---- webhook leads that could not be made ------------------------------------------------------------------------------
  // The same list and count as the leads that need attention (lead-attention.ts), for the one system `lead_webhook`: `total`
  // is the count of exactly these entries, and with the Meta and website list it makes the count of the staff queues.

  app.get(
    `${ATTENTION}/webhook-leads`,
    { schema: { response: { 200: obj({ data: { type: 'array', items: webhookLeadSchema }, total: INT }) } } },
    answering(async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const page = await listLeadsNeedingAttention(p.tx, clock.now(), { systems: ['lead_webhook'] });
        return { data: page.items.map(presentWebhookLead), total: page.total };
      });
      return reply.send(body);
    }),
  );

  // one stuck webhook lead, for staff who repair the map: what it holds, read now through the map as it is now
  app.get<{ Params: { id: string } }>(
    `${ATTENTION}/:id`,
    { schema: { params: idParams, response: { 200: webhookLeadDetailSchema } } },
    answering(async (req: IdReq, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const id = req.params.id.toLowerCase();
        if (!isUuid(id)) notFound();
        // the same rules as the list: a lead of another system, one made or dismissed, and another tenant's answer 404
        const page = await listLeadsNeedingAttention(p.tx, clock.now(), {
          systems: ['lead_webhook'],
          inboxId: id,
        });
        const item = page.items[0] ?? notFound();
        // the values are a person's data: only for a caller who may also read every Contact
        const withValues = await p.access.can(CONTACTS_VIEW);
        const held = await readStuckLeadFields(
          p.tx,
          { inboxId: item.inboxId, leadSourceId: item.leadSourceId },
          { withValues },
        );
        return {
          ...presentWebhookLead(item),
          body: held.body,
          values_shown: held.valuesShown,
          hidden_fields: held.hidden,
          fields: held.fields.map(presentField),
        };
      });
      return reply.send(body);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${ATTENTION}/:id/retry`,
    { schema: { params: idParams, response: { 200: actionSchema } } },
    answering(async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const id = req.params.id.toLowerCase();
        const result = (await retryLeadWebhookEntry(p.tx, cmd, actorOf(req, p), id)) ?? notFound();
        // the body was deleted at day 30: nothing is left to make a lead of (Dismiss still closes it)
        if (result === 'body_deleted') throw bad('id', 'body_deleted');
        return { status: 200, body: { inbox_id: id, result } };
      });
      return send(reply, r, r.body);
    }),
  );

  app.post<{ Params: { id: string } }>(
    `${ATTENTION}/:id/dismiss`,
    { schema: { params: idParams, response: { 200: actionSchema } } },
    answering(async (req: IdReq, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const id = req.params.id.toLowerCase();
        const result = (await dismissLeadWebhookEntry(p.tx, cmd, actorOf(req, p), id)) ?? notFound();
        return { status: 200, body: { inbox_id: id, result } };
      });
      return send(reply, r, r.body);
    }),
  );
}
