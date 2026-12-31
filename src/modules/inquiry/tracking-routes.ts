// Tracking settings API (M16-03b part 1; PADR-013, 018, 036, 101): the business's websites, the URL values kept with a lead,
// the names leads brought that the business has not chosen, the mappings of a URL value to an option, and the source rules.
// The commands are in tracking.ts and websites.ts; this file only checks who asks and shapes the answer.
//
// Who may do what: `tracking.manage` tenant-wide for everything; reading the websites also `integrations.view` (the person who
// copies the form code needs the public key, which is public anyway). The permission is checked before the body (403 either
// way). Another tenant's record, an unknown id and a malformed id answer the same 404 (RLS hides the rows; a malformed id never
// reaches SQL). A mapping whose field carries a right the caller lacks (the one field catalogue) is left out of the list and
// answers 404 to a change, like an unknown one; when the mappings are put in order it keeps its place. A mapping whose field
// is archived or gone, or whose option is retired, stays listed with the warning `field_archived` or `option_archived`.
// A write answers ids, the version and the warnings, never the record: a typed pattern is never kept in a stored idempotent
// answer. Warnings never refuse. Nothing here logs, and every answer is `no-store`. Audit rows are written by the commands.
// Part 2: the values of a URL name no mapping matches (`tracking.manage`, and the values come from leads, so only the leads the
// caller may see count: Location, hold; a name mapped to a field the caller may not read shows nothing), and the fill of older
// leads (preview, start, state; the work is in tracking-fill.ts). A value is only ever in that one answer, never in an address.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../../platform/clock/index.ts';
import {
  catalogueId,
  catalogueWithPurgedFor,
  listFieldDefinitions,
  readableChoiceFields,
} from '../../platform/fields/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import type { RateLimiter } from '../../platform/http/rate-limit.ts';
import {
  compileSiteIdPattern,
  SITE_ID_PATTERN_MAX,
  SITE_ID_SOURCES,
  SITE_ID_TEXT_MAX,
  type SiteIdSource,
  siteIdsIn,
  WHATSAPP_NUMBERS_MAX,
} from '../../platform/inbound/site-id-pattern.ts';
import {
  addWebsite,
  CONSENT_MODES,
  type ConsentMode,
  getWebsite,
  listWebsites,
  updateWebsite,
  WEBSITE_STATUSES,
  type WebsiteStatus,
  type WebsiteView,
  type WebsiteWhatsappChange,
  WHATSAPP_MODES,
  type WhatsappMode,
} from '../../platform/inbound/websites.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { visibleInquiryIds } from './commands.ts';
import { ifMatch } from './routes.ts';
import {
  addSourceRule,
  addUrlValue,
  addUrlValueMap,
  isClickName,
  isPersonalUrlName,
  listSourceRules,
  listUnknownUrlNames,
  listUrlValueMaps,
  listUrlValues,
  orderSourceRules,
  orderUrlValueMaps,
  type RuleMatch,
  removeSourceRule,
  removeUrlValueMap,
  SOURCE_RULE_CATEGORIES,
  type SourceRuleRecord,
  setUrlValue,
  type TrackingCtx,
  type TrackingWarning,
  type UrlMatch,
  type UrlValueMapRecord,
  updateSourceRule,
  updateUrlValueMap,
  warningsOf,
} from './tracking.ts';
import {
  type FillState,
  previewFill,
  startFill,
  trackingFillState,
  UNMAPPED_SHOWN_MAX,
  unmappedValues,
} from './tracking-fill.ts';
import { ensureTrackingRowsFromRead } from './tracking-setup.ts';
import { shutUrlNames } from './visit-read.ts';

const MANAGE = 'tracking.manage';
/** the Integration module's read permission (its own constant is behind that module's interface) */
const INTEGRATIONS_VIEW = 'integrations.view';
const BASE = '/v1/tracking';

// ---- schemas (the contract is api/openapi.yaml) ------------------------------------------------------------------------

const NOTHING = { not: {} } as const;
const S = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const BOOL = { type: 'boolean' } as const;
const NULL_S = { type: ['string', 'null'] } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;
const list = (item: object) => obj({ data: { type: 'array', items: item } });
const WARNINGS = { type: 'array', items: S } as const;
const URL_NAME = { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' } as const;
const PATTERN = { type: 'string', minLength: 1, maxLength: 500 } as const;
const LABEL = { type: ['string', 'null'], minLength: 1, maxLength: 120 } as const;
const ID = { type: 'string', maxLength: 200 } as const;
const ORIGINS = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const WEBSITE_NAME = { type: 'string', minLength: 1, maxLength: 120 } as const;
const MAP_MATCH = { type: 'string', enum: ['exact', 'starts_with'] } as const;
const RULE_MATCH = { type: 'string', enum: ['present', 'exact', 'starts_with'] } as const;
const CATEGORY = { type: 'string', enum: [...SOURCE_RULE_CATEGORIES] } as const;

const siteIdPlaceSchema = obj({ source: S, name: S, pattern: S });
const websiteSchema = obj({
  id: S,
  name: S,
  public_key: S,
  allowed_origins: { type: 'array', items: S },
  consent_mode: S,
  status: S,
  last_seen_at: NULL_S,
  version: INT,
  created_at: S,
  updated_at: S,
  whatsapp: obj({
    mode: S,
    numbers: { type: 'array', items: S },
    site_id: { anyOf: [siteIdPlaceSchema, { type: 'null' }] },
  }),
  last_whatsapp_click_at: NULL_S,
  last_whatsapp_match_at: NULL_S,
  last_whatsapp_refused_at: NULL_S,
  pattern_warnings: { type: 'array', items: S },
});
/** M15-S7 (PADR-105): the WhatsApp part of a website body; the pattern itself is checked in websites.ts */
const WHATSAPP_BODY = {
  type: 'object',
  minProperties: 1,
  additionalProperties: NOTHING,
  properties: {
    mode: { type: 'string', enum: [...WHATSAPP_MODES] },
    numbers: {
      type: 'array',
      maxItems: WHATSAPP_NUMBERS_MAX,
      uniqueItems: true,
      items: { type: 'string', pattern: '^[1-9][0-9]{6,14}$' },
    },
    site_id: {
      anyOf: [
        {
          type: 'object',
          required: ['source', 'name', 'pattern'],
          additionalProperties: NOTHING,
          properties: {
            source: { type: 'string', enum: [...SITE_ID_SOURCES] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            pattern: { type: 'string', minLength: 1, maxLength: SITE_ID_PATTERN_MAX },
          },
        },
        { type: 'null' },
      ],
    },
  },
} as const;
/** `warnings` is left out when the pattern is refused or has nothing to warn about (the contract does not require it) */
const patternCheckSchema = {
  type: 'object',
  required: ['valid', 'problem', 'found'],
  properties: {
    valid: BOOL,
    problem: NULL_S,
    found: { type: 'array', items: S },
    warnings: { type: 'array', items: S },
  },
} as const;
const writtenSchema = obj({ id: S, version: INT, warnings: WARNINGS });
/** a website's write answer: also the warnings of its saved pattern (review L6) */
const websiteWrittenSchema = obj({
  id: S,
  version: INT,
  warnings: WARNINGS,
  pattern_warnings: { type: 'array', items: S },
});
const valueWrittenSchema = obj({ name: S, version: INT, warnings: WARNINGS });
const urlValueSchema = obj({
  name: S,
  label: NULL_S,
  state: S,
  standard: BOOL,
  click_id: BOOL,
  version: INT,
  warnings: WARNINGS,
});
const nameSeenSchema = obj({ name: S, first_seen_at: S, last_seen_at: S });
const fieldSchema = obj({
  id: S,
  label: S,
  options: { type: 'array', items: obj({ id: S, label: S }) },
});
const mapSchema = obj({
  id: S,
  url_name: S,
  field_id: S,
  option_id: S,
  match: S,
  pattern: S,
  case_sensitive: BOOL,
  position: INT,
  version: INT,
  warnings: WARNINGS,
});
const ruleSchema = obj({
  id: S,
  url_name: S,
  match: S,
  pattern: NULL_S,
  case_sensitive: BOOL,
  category: S,
  position: INT,
  standard: BOOL,
  version: INT,
  warnings: WARNINGS,
});
const orderedSchema = list(obj({ id: S, position: INT, version: INT }));
// M16-03b part 2: values without a mapping and the fill of older leads
const unmappedSchema = obj({
  name: S,
  data: { type: 'array', maxItems: UNMAPPED_SHOWN_MAX, items: obj({ value: S, leads: INT }) },
  more: BOOL,
  omitted: BOOL,
  looks_personal_count: INT,
});
const previewSchema = obj({
  leads_scanned: INT,
  would_fill: INT,
  fields: { type: 'array', items: obj({ field_id: S, would_fill: INT }) },
  complete: BOOL,
  settings_tag: S,
});
const fillStateSchema = obj({ state: S, reason: NULL_S, started_at: NULL_S, finished_at: NULL_S });
const presentFillState = (f: FillState) => ({
  state: f.state,
  reason: f.reason,
  started_at: f.startedAt ? f.startedAt.toISOString() : null,
  finished_at: f.finishedAt ? f.finishedAt.toISOString() : null,
});
const orderBody = {
  type: 'object',
  required: ['ids'],
  additionalProperties: NOTHING,
  properties: { ids: { type: 'array', maxItems: 500, items: ID } },
} as const;
const idParams = { type: 'object', required: ['id'], properties: { id: S } } as const;
const patchBody = (properties: Record<string, object>) =>
  ({ type: 'object', minProperties: 1, additionalProperties: NOTHING, properties }) as const;

// ---- presenters ----------------------------------------------------------------------------------------------------------

/**
 * Review L6 (audit L1): what is weak about the website's saved pattern (`short_ids`, `digits_only`): warnings, never a refusal.
 * Empty when the website has no pattern (or one stored by an older check that no longer compiles).
 */
const patternWarningsOf = (w: WebsiteView): string[] => {
  if (!w.whatsapp.siteId) return [];
  const c = compileSiteIdPattern(w.whatsapp.siteId.pattern);
  return c.ok ? [...c.compiled.warnings] : [];
};

const presentWebsite = (w: WebsiteView) => ({
  id: w.id,
  name: w.name,
  public_key: w.publicKey,
  allowed_origins: [...w.allowedOrigins],
  consent_mode: w.consentMode,
  status: w.status,
  last_seen_at: w.lastSeenAt ? w.lastSeenAt.toISOString() : null,
  version: w.version,
  created_at: w.createdAt.toISOString(),
  updated_at: w.updatedAt.toISOString(),
  whatsapp: {
    mode: w.whatsapp.mode,
    numbers: [...w.whatsapp.numbers],
    site_id: w.whatsapp.siteId
      ? { source: w.whatsapp.siteId.source, name: w.whatsapp.siteId.name, pattern: w.whatsapp.siteId.pattern }
      : null,
  },
  last_whatsapp_click_at: w.lastWhatsappClickAt ? w.lastWhatsappClickAt.toISOString() : null,
  last_whatsapp_match_at: w.lastWhatsappMatchAt ? w.lastWhatsappMatchAt.toISOString() : null,
  last_whatsapp_refused_at: w.lastWhatsappRefusedAt ? w.lastWhatsappRefusedAt.toISOString() : null,
  pattern_warnings: patternWarningsOf(w),
});
/** `position` is the rank among the records the caller sees (0, 1, 2 ...): a hidden one leaves no gap */
const presentMap = (m: UrlValueMapRecord, position: number, warnings: TrackingWarning[]) => ({
  id: m.id,
  url_name: m.urlName,
  field_id: m.fieldId,
  option_id: m.optionId,
  match: m.match,
  pattern: m.pattern,
  case_sensitive: m.caseSensitive,
  position,
  version: m.version,
  warnings,
});
const presentRule = (r: SourceRuleRecord, position: number, warnings: TrackingWarning[]) => ({
  id: r.id,
  url_name: r.urlName,
  match: r.match,
  pattern: r.pattern,
  case_sensitive: r.caseSensitive,
  category: r.category,
  position,
  standard: r.standard,
  version: r.version,
  warnings,
});
const ordered = (rows: { id: string; position: number; version: number }[]) => ({
  data: rows.map((r, position) => ({ id: r.id, position, version: r.version })),
});

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export interface TrackingRouteDeps {
  clock: Clock;
  /** M16-03b part 2: where the fill of older leads is enqueued */
  registry: WorkRegistry;
  /** M15-S7: the server's one rate limiter, for the pattern test box (thirty a minute per person) */
  limiter?: RateLimiter;
}

type WhatsappBody = {
  mode?: WhatsappMode;
  numbers?: string[];
  site_id?: { source: SiteIdSource; name: string; pattern: string } | null;
};
type WebsiteBody = {
  name?: string;
  allowed_origins?: string[];
  consent_mode?: ConsentMode;
  status?: WebsiteStatus;
  whatsapp?: WhatsappBody;
};
/** The body's WhatsApp part as a change (what is left out stays). */
const whatsappChange = (b: WhatsappBody | undefined): WebsiteWhatsappChange | undefined =>
  b === undefined
    ? undefined
    : {
        ...(b.mode !== undefined ? { mode: b.mode } : {}),
        ...(b.numbers !== undefined ? { numbers: b.numbers } : {}),
        ...(b.site_id !== undefined ? { siteId: b.site_id } : {}),
      };
type MapBody = {
  url_name?: string;
  field_id?: string;
  option_id?: string;
  match?: UrlMatch;
  pattern?: string;
  case_sensitive?: boolean;
};
type RuleBody = {
  url_name?: string;
  match?: RuleMatch;
  pattern?: string | null;
  case_sensitive?: boolean;
  category?: (typeof SOURCE_RULE_CATEGORIES)[number];
};

export function registerTrackingRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: TrackingRouteDeps,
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
  const ctxOf = (req: FastifyRequest, p: PipelineContext): TrackingCtx => ({
    tx: p.tx,
    clock,
    actor: actorOf(req, p),
  });
  /** Permission (403) first, then the body (400). */
  async function manager(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  /**
   * The preview and the start of a fill: `tracking.manage` and `inquiries.view`, both tenant-wide (403 before the body). Their
   * counts and their writes reach every lead of the business, so a person who may see leads at some Locations only may not.
   */
  async function fillManager(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if ((await p.access.grants()).locations('inquiries.view') !== 'all') throw new ProblemError('forbidden');
    if (req.validationError) throw invalid(req.validationError);
  }
  /** The websites: `tracking.manage` or `integrations.view`, tenant-wide. */
  async function websiteReader(p: PipelineContext): Promise<void> {
    const grants = await p.access.grants();
    if (!grants.has(MANAGE) && !grants.has(INTEGRATIONS_VIEW)) throw new ProblemError('forbidden');
  }
  const read = <T>(req: FastifyRequest, reply: FastifyReply, fn: (p: PipelineContext) => Promise<T>) =>
    pipeline.run(req, fn).then((body) => reply.header('cache-control', 'no-store').send(body));
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(r.status).header('cache-control', 'no-store');
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };
  /**
   * How the caller sees the mappings, through the one field catalogue (purged definitions included, with the right they
   * had). Hidden when the field carries a right the caller lacks, archived and purged ones too, and when the definition is
   * gone altogether. An archived or purged field, or a retired or missing option, stays listed with a warning, so a dead
   * mapping can be seen, moved to another field and deleted by whoever may see it.
   */
  async function mapLens(p: PipelineContext) {
    const grants = await p.access.grants();
    const catalogue = await catalogueWithPurgedFor(p.tx, p.access.catalogue, 'inquiry');
    const defs = new Map((await listFieldDefinitions(p.tx, 'inquiry')).map((d) => [d.id, d]));
    return {
      seen: (m: UrlValueMapRecord) =>
        catalogue.permits(grants, catalogueId({ entityType: 'inquiry', id: m.fieldId })),
      stale: (m: UrlValueMapRecord): TrackingWarning[] => {
        const d = defs.get(m.fieldId);
        if (d?.status !== 'active') return ['field_archived'];
        const o = d.options.find((x) => x.id === m.optionId);
        return !o || o.retired ? ['option_archived'] : [];
      },
    };
  }
  /** A mapping the caller may see, or 404 (another tenant's, unknown, malformed and hidden alike). */
  async function seenMap(p: PipelineContext, id: string): Promise<UrlValueMapRecord> {
    const lens = await mapLens(p);
    const m = (await listUrlValueMaps(p.tx)).find((x) => x.id === id);
    return m && lens.seen(m) ? m : notFound();
  }
  const stateByName = async (p: PipelineContext) =>
    new Map((await listUrlValues(p.tx)).map((v) => [v.name, v.state] as const));

  // ---- websites ---------------------------------------------------------------------------------------------------------

  app.get(`${BASE}/websites`, { schema: { response: { 200: list(websiteSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await websiteReader(p);
      return { data: (await listWebsites(p.tx)).map(presentWebsite) };
    }),
  );

  app.get<{ Params: { id: string } }>(
    `${BASE}/websites/:id`,
    { schema: { params: idParams, response: { 200: websiteSchema } } },
    async (req, reply) =>
      read(req, reply, async (p) => {
        await websiteReader(p);
        const w = (await getWebsite(p.tx, req.params.id)) ?? notFound();
        reply.header('etag', `"${w.version}"`);
        return presentWebsite(w);
      }),
  );

  app.post<{ Body: WebsiteBody }>(
    `${BASE}/websites`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'allowed_origins'],
          additionalProperties: NOTHING,
          properties: {
            name: WEBSITE_NAME,
            allowed_origins: ORIGINS,
            consent_mode: { type: 'string', enum: [...CONSENT_MODES] },
            whatsapp: WHATSAPP_BODY,
          },
        },
        response: { 201: websiteWrittenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const b = req.body;
        const w = await addWebsite(ctxOf(req, p), {
          name: b.name as string,
          allowedOrigins: b.allowed_origins as string[],
          ...(b.consent_mode ? { consentMode: b.consent_mode } : {}),
          ...(b.whatsapp ? { whatsapp: whatsappChange(b.whatsapp) } : {}),
        });
        return {
          status: 201,
          body: { id: w.id, version: w.version, warnings: [], pattern_warnings: patternWarningsOf(w) },
        };
      });
      reply.header('location', `${BASE}/websites/${r.body.id}`);
      return send(reply, r);
    },
  );

  app.patch<{ Params: { id: string }; Body: WebsiteBody }>(
    `${BASE}/websites/:id`,
    {
      attachValidation: true,
      schema: {
        params: idParams,
        body: patchBody({
          name: WEBSITE_NAME,
          allowed_origins: ORIGINS,
          consent_mode: { type: 'string', enum: [...CONSENT_MODES] },
          status: { type: 'string', enum: [...WEBSITE_STATUSES] },
          whatsapp: WHATSAPP_BODY,
        }),
        response: { 200: websiteWrittenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const expectedVersion = ifMatch(req);
        // updateWebsite replaces every setting: what the caller did not send is taken from the stored website
        const cur = (await getWebsite(p.tx, req.params.id, { lock: true })) ?? notFound();
        const b = req.body;
        const w = await updateWebsite(ctxOf(req, p), cur.id, {
          name: b.name ?? cur.name,
          allowedOrigins: b.allowed_origins ?? cur.allowedOrigins,
          consentMode: b.consent_mode ?? cur.consentMode,
          status: b.status ?? cur.status,
          ...(b.whatsapp ? { whatsapp: whatsappChange(b.whatsapp) } : {}),
          expectedVersion,
        });
        return {
          status: 200,
          body: { id: w.id, version: w.version, warnings: [], pattern_warnings: patternWarningsOf(w) },
        };
      });
      return send(reply, r);
    },
  );

  /**
   * M15-S7 (PADR-105): the test box of the setup page. Says whether a pattern is in the safe language, and which ids it finds
   * in a sample message in the order the inbox tries them. Stores, audits and logs nothing (the sample may hold a real id).
   */
  app.post<{ Body: { pattern?: string; sample?: string } }>(
    `${BASE}/websites/pattern-check`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['pattern'],
          additionalProperties: NOTHING,
          properties: {
            pattern: { type: 'string', maxLength: 500 },
            sample: { type: 'string', maxLength: SITE_ID_TEXT_MAX },
          },
        },
        response: { 200: patternCheckSchema },
      },
    },
    async (req, reply) =>
      read(req, reply, async (p) => {
        await manager(req, p);
        deps.limiter?.patternCheck(p.principal.tenantId, p.principal.id);
        const c = compileSiteIdPattern(req.body.pattern ?? '');
        if (!c.ok) return { valid: false, problem: c.problem, found: [] };
        return {
          valid: true,
          problem: null,
          found: req.body.sample === undefined ? [] : siteIdsIn(c.compiled, req.body.sample),
          // review L6: a weak pattern is allowed with a warning
          ...(c.compiled.warnings.length > 0 ? { warnings: [...c.compiled.warnings] } : {}),
        };
      }),
  );

  // ---- URL values and names seen ------------------------------------------------------------------------------------------

  app.get(`${BASE}/url-values`, { schema: { response: { 200: list(urlValueSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      return {
        data: (await listUrlValues(p.tx)).map((v) => ({
          name: v.name,
          label: v.label,
          state: v.state,
          standard: v.standard,
          click_id: isClickName(v.name),
          version: v.version,
          warnings: v.state === 'kept' && isPersonalUrlName(v.name) ? ['personal_name'] : [],
        })),
      };
    }),
  );

  app.post<{ Body: { name: string; label?: string | null; state?: 'kept' | 'ignored' } }>(
    `${BASE}/url-values`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: URL_NAME, label: LABEL, state: { type: 'string', enum: ['kept', 'ignored'] } },
        },
        response: { 201: valueWrittenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const v = await addUrlValue(ctxOf(req, p), req.body);
        return { status: 201, body: { name: v.name, version: v.version, warnings: v.warnings } };
      });
      return send(reply, r);
    },
  );

  app.patch<{ Params: { name: string }; Body: { label?: string | null; state?: 'kept' | 'ignored' } }>(
    `${BASE}/url-values/:name`,
    {
      attachValidation: true,
      schema: {
        params: { type: 'object', required: ['name'], properties: { name: S } },
        body: patchBody({ label: LABEL, state: { type: 'string', enum: ['kept', 'ignored'] } }),
        response: { 200: valueWrittenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const expectedVersion = ifMatch(req);
        const b = req.body;
        const v = await setUrlValue(ctxOf(req, p), req.params.name, {
          ...(b.label !== undefined ? { label: b.label } : {}),
          ...(b.state !== undefined ? { state: b.state } : {}),
          expectedVersion,
        });
        return { status: 200, body: { name: v.name, version: v.version, warnings: v.warnings } };
      });
      return send(reply, r);
    },
  );

  app.get(`${BASE}/names-seen`, { schema: { response: { 200: list(nameSeenSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      return {
        data: (await listUnknownUrlNames(p.tx)).map((n) => ({
          name: n.name,
          first_seen_at: n.firstSeenAt.toISOString(),
          last_seen_at: n.lastSeenAt.toISOString(),
        })),
      };
    }),
  );

  /**
   * The choice fields a mapping may name, with their active options (M16-07, "Meaning of values"). Who may read a field is
   * decided by `readableChoiceFields`, the one rule every picker shares (the automation builder's `/v1/workflow-choices`
   * too); this adds only what `mappableField` (tracking.ts) also asks of a field, so the screen never offers one the save
   * would refuse. The id is the field's own id, which a mapping takes as `field_id`. Never a value of a lead.
   */
  app.get(`${BASE}/fields`, { schema: { response: { 200: list(fieldSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      const readable = await readableChoiceFields(p.tx, p.access, 'inquiry');
      const defs = new Map((await listFieldDefinitions(p.tx, 'inquiry')).map((d) => [catalogueId(d), d]));
      return {
        data: readable.flatMap((f) => {
          const d = defs.get(f.id);
          if (!d?.filterable || d.permission !== null || d.unique || d.externalOwner !== null) return [];
          return [
            {
              id: d.id,
              label: f.label,
              options: f.options.filter((o) => !o.retired).map((o) => ({ id: o.id, label: o.label })),
            },
          ];
        }),
      };
    }),
  );

  // ---- mappings of a value to an option -----------------------------------------------------------------------------------

  app.get(`${BASE}/value-maps`, { schema: { response: { 200: list(mapSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      const lens = await mapLens(p);
      const states = await stateByName(p);
      return {
        data: (await listUrlValueMaps(p.tx))
          .filter(lens.seen)
          .map((m, rank) =>
            presentMap(m, rank, [
              ...warningsOf(states.get(m.urlName) ?? 'kept', m.pattern),
              ...lens.stale(m),
            ]),
          ),
      };
    }),
  );

  const mapFields = {
    url_name: URL_NAME,
    field_id: ID,
    option_id: ID,
    match: MAP_MATCH,
    pattern: PATTERN,
    case_sensitive: BOOL,
  };

  app.post<{ Body: MapBody }>(
    `${BASE}/value-maps`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['url_name', 'field_id', 'option_id', 'match', 'pattern'],
          additionalProperties: NOTHING,
          properties: mapFields,
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const b = req.body;
        const m = await addUrlValueMap(ctxOf(req, p), {
          urlName: b.url_name as string,
          fieldId: b.field_id as string,
          optionId: b.option_id as string,
          match: b.match as UrlMatch,
          pattern: b.pattern as string,
          ...(b.case_sensitive !== undefined ? { caseSensitive: b.case_sensitive } : {}),
        });
        return { status: 201, body: { id: m.id, version: m.version, warnings: m.warnings } };
      });
      return send(reply, r);
    },
  );

  app.put<{ Body: { ids: string[] } }>(
    `${BASE}/value-maps/order`,
    { attachValidation: true, schema: { body: orderBody, response: { 200: orderedSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const lens = await mapLens(p);
        const all = await listUrlValueMaps(p.tx);
        const seen = new Set(all.filter(lens.seen).map((m) => m.id));
        const ids = req.body.ids;
        for (const id of ids) if (!seen.has(id)) notFound();
        if (new Set(ids).size !== ids.length || ids.length !== seen.size)
          throw new ProblemError('bad_request', { errors: [{ field: 'ids', code: 'invalid' }] });
        // a mapping the caller may not see keeps its place; the others take the free places in the given order
        const next = [...ids];
        const full = all.map((m) => (seen.has(m.id) ? (next.shift() as string) : m.id));
        const after = await orderUrlValueMaps(ctxOf(req, p), full);
        return { status: 200, body: ordered(after.filter((m) => seen.has(m.id))) };
      });
      return send(reply, r);
    },
  );

  app.patch<{ Params: { id: string }; Body: MapBody }>(
    `${BASE}/value-maps/:id`,
    {
      attachValidation: true,
      schema: { params: idParams, body: patchBody(mapFields), response: { 200: writtenSchema } },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const expectedVersion = ifMatch(req);
        const cur = await seenMap(p, req.params.id);
        const b = req.body;
        const m = await updateUrlValueMap(ctxOf(req, p), cur.id, {
          ...(b.url_name !== undefined ? { urlName: b.url_name } : {}),
          ...(b.field_id !== undefined ? { fieldId: b.field_id } : {}),
          ...(b.option_id !== undefined ? { optionId: b.option_id } : {}),
          ...(b.match !== undefined ? { match: b.match } : {}),
          ...(b.pattern !== undefined ? { pattern: b.pattern } : {}),
          ...(b.case_sensitive !== undefined ? { caseSensitive: b.case_sensitive } : {}),
          expectedVersion,
        });
        return { status: 200, body: { id: m.id, version: m.version, warnings: m.warnings } };
      });
      return send(reply, r);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/value-maps/:id`,
    { schema: { params: idParams } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        const cur = await seenMap(p, req.params.id);
        await removeUrlValueMap(ctxOf(req, p), cur.id);
        return { status: 204, body: null };
      });
      return send(reply, r);
    },
  );

  // ---- source rules -------------------------------------------------------------------------------------------------------

  app.get(`${BASE}/source-rules`, { schema: { response: { 200: list(ruleSchema) } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      // the intake applies the starting rules before the set-up job ran: written here when that is safe without waiting,
      // otherwise listed from the code with the ids the write will give them
      await ensureTrackingRowsFromRead(p.tx, clock, actorOf(req, p));
      const states = await stateByName(p);
      return {
        data: (await listSourceRules(p.tx)).map((r, rank) =>
          presentRule(r, rank, warningsOf(states.get(r.urlName) ?? 'kept', r.pattern)),
        ),
      };
    }),
  );

  const ruleFields = {
    url_name: URL_NAME,
    match: RULE_MATCH,
    pattern: { type: ['string', 'null'], minLength: 1, maxLength: 500 },
    case_sensitive: BOOL,
    category: CATEGORY,
  };

  app.post<{ Body: RuleBody }>(
    `${BASE}/source-rules`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['url_name', 'match', 'category'],
          additionalProperties: NOTHING,
          properties: ruleFields,
        },
        response: { 201: writtenSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const b = req.body;
        const rule = await addSourceRule(ctxOf(req, p), {
          urlName: b.url_name as string,
          match: b.match as RuleMatch,
          ...(b.pattern !== undefined ? { pattern: b.pattern } : {}),
          ...(b.case_sensitive !== undefined ? { caseSensitive: b.case_sensitive } : {}),
          category: b.category as (typeof SOURCE_RULE_CATEGORIES)[number],
        });
        return { status: 201, body: { id: rule.id, version: rule.version, warnings: rule.warnings } };
      });
      return send(reply, r);
    },
  );

  app.put<{ Body: { ids: string[] } }>(
    `${BASE}/source-rules/order`,
    { attachValidation: true, schema: { body: orderBody, response: { 200: orderedSchema } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        return { status: 200, body: ordered(await orderSourceRules(ctxOf(req, p), req.body.ids)) };
      });
      return send(reply, r);
    },
  );

  app.patch<{ Params: { id: string }; Body: RuleBody }>(
    `${BASE}/source-rules/:id`,
    {
      attachValidation: true,
      schema: { params: idParams, body: patchBody(ruleFields), response: { 200: writtenSchema } },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await manager(req, p);
        const expectedVersion = ifMatch(req);
        const b = req.body;
        const rule = await updateSourceRule(ctxOf(req, p), req.params.id, {
          ...(b.url_name !== undefined ? { urlName: b.url_name } : {}),
          ...(b.match !== undefined ? { match: b.match } : {}),
          ...(b.pattern !== undefined ? { pattern: b.pattern } : {}),
          ...(b.case_sensitive !== undefined ? { caseSensitive: b.case_sensitive } : {}),
          ...(b.category !== undefined ? { category: b.category } : {}),
          expectedVersion,
        });
        return { status: 200, body: { id: rule.id, version: rule.version, warnings: rule.warnings } };
      });
      return send(reply, r);
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${BASE}/source-rules/:id`,
    { schema: { params: idParams } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await p.access.require(MANAGE);
        await removeSourceRule(ctxOf(req, p), req.params.id);
        return { status: 204, body: null };
      });
      return send(reply, r);
    },
  );

  // ---- values without a mapping, and filling older leads (M16-03b part 2) -------------------------------------------------

  app.get<{ Querystring: { name: string } }>(
    `${BASE}/unmapped-values`,
    {
      attachValidation: true,
      schema: {
        querystring: {
          type: 'object',
          required: ['name'],
          additionalProperties: NOTHING,
          properties: { name: URL_NAME },
        },
        response: { 200: unmappedSchema },
      },
    },
    async (req, reply) =>
      read(req, reply, async (p) => {
        await manager(req, p);
        const name = req.query.name;
        const omitted = { name, data: [], more: false, omitted: true, looks_personal_count: 0 };
        // the values come from leads: only the leads the caller may see count (Location, hold), and a name whose
        // mapping points to a field the caller may not read shows nothing, by the visit's own rule (visitShownTo)
        const grants = await p.access.grants();
        const locations = grants.locations('inquiries.view');
        if (locations === 'none') return omitted;
        if ((await shutUrlNames(p.tx, { grants, permissions: p.access.catalogue })).has(name)) return omitted;
        const scope =
          locations === 'all' && grants.has('retention_hold.view')
            ? ('all' as const)
            : await visibleInquiryIds(
                p.tx,
                { locations: locations === 'all' ? 'all' : locations.locationIds },
                grants,
              );
        const u = await unmappedValues(p.tx, name, scope);
        return {
          name,
          data: u.data,
          more: u.more,
          omitted: false,
          looks_personal_count: u.looksPersonalCount,
        };
      }),
  );

  app.post(
    `${BASE}/fill/preview`,
    {
      attachValidation: true,
      schema: {
        body: { type: ['object', 'null'], additionalProperties: NOTHING, properties: {} },
        response: { 200: previewSchema },
      },
    },
    async (req, reply) =>
      read(req, reply, async (p) => {
        await fillManager(req, p);
        const v = await previewFill(p.tx);
        // the per-field counts only for fields the caller may read (the one picker rule)
        const readable = new Set((await readableChoiceFields(p.tx, p.access, 'inquiry')).map((f) => f.id));
        return {
          leads_scanned: v.leadsScanned,
          would_fill: v.wouldFill,
          fields: [...v.perField]
            .filter(([id]) => readable.has(catalogueId({ entityType: 'inquiry', id })))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([id, n]) => ({ field_id: id, would_fill: n })),
          complete: v.complete,
          settings_tag: v.settingsTag,
        };
      }),
  );

  app.get(`${BASE}/fill`, { schema: { response: { 200: fillStateSchema } } }, async (req, reply) =>
    read(req, reply, async (p) => {
      await p.access.require(MANAGE);
      return presentFillState(await trackingFillState(p.tx));
    }),
  );

  app.post<{ Body: { settings_tag: string } }>(
    `${BASE}/fill`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['settings_tag'],
          additionalProperties: NOTHING,
          properties: { settings_tag: { type: 'string', minLength: 1, maxLength: 100 } },
        },
        response: { 202: fillStateSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await fillManager(req, p);
        const state = await startFill({ ...ctxOf(req, p), registry }, req.body.settings_tag);
        return { status: 202, body: presentFillState(state) };
      });
      return send(reply, r);
    },
  );
}
