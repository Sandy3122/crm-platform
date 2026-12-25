// Form settings API (M5-05 admin routes, M5-07 hosted-form settings; PADR-037, 045, 013): the tenant's hosted forms
// (list, create with a key the server makes, change status, origins and limits), the field map of a form (a hosted form
// or a connected Meta Page's form) and the answers no map covers yet, with counts. snake_case, problem+json errors,
// Idempotency-Key on every write.
//
// Who may do what: `integrations.view` for reads, `integrations.manage` for writes, both tenant-wide (no new
// permission). The permission is checked before the body is validated (403 either way). Another tenant's hosted form or
// route, an unknown id and a malformed id answer the same 404 (RLS hides the other tenant's rows; a malformed id never
// reaches SQL). The samples of an unmapped answer are personal data: they are shown only to a caller who may also read
// every Contact of the tenant (`contacts.view`, tenant-wide); for anyone else the list is empty.
// Audit rows hold ids and codes only: never a form key, a target, an origin or a sample. Refusals are 400 `bad_request`
// with an errors[] code (no new Problem code).
// Also the leads that need attention (lead-attention.ts): ids, codes and times only, `integrations.view`.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  clearUnmappedOfField,
  type FieldMapping,
  FormMapError,
  type FormQuestionView,
  type FormSource,
  formSourceExists,
  HOSTED_FORM_ID,
  isFormId,
  listFieldMappings,
  listFormQuestions,
  listUnmapped,
  type MapTarget,
  parseTarget,
  removeFieldMapping,
  setFieldMapping,
  type UnmappedSummary,
  writableInquiryFieldKeys,
} from '../../platform/inbound/form-map-store.ts';
import {
  addHostedForm,
  getHostedFormById,
  type HostedFormView,
  listHostedForms,
  MAX_FORM_RATE,
  MAX_ORIGINS,
  MAX_SOURCE_RATE,
  settingsProblem,
  updateHostedForm,
} from '../../platform/inbound/hosted-forms.ts';
import { type LeadAttentionItem, listLeadsNeedingAttention } from '../../platform/inbound/lead-attention.ts';
import { INTEGRATIONS_MANAGE as MANAGE, INTEGRATIONS_VIEW as VIEW } from './permissions.ts';

const HOSTED = '/v1/integrations/hosted-forms';
const LEAD_ROUTES = '/v1/integrations/lead-ads/routes';
const ATTENTION = '/v1/integrations/lead-attention';
/** tenant-wide read of every Contact (the Contact module's permission): the gate for answer samples */
const CONTACTS_VIEW = 'contacts.view';
const DEFAULT_FORM_RATE = 60;
const DEFAULT_SOURCE_RATE = 10;
const MAX_FIELD_KEY = 200;

const NOTHING = { not: {} } as const;
const S = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const obj = (properties: Record<string, object>) =>
  ({ type: 'object', required: Object.keys(properties), properties }) as const;
const list = (item: object) => obj({ data: { type: 'array', items: item } });

const hostedFormSchema = obj({
  id: S,
  form_key: S,
  allowed_origins: { type: 'array', items: S },
  rate_limit_per_minute: INT,
  rate_limit_per_source_per_minute: INT,
  status: S,
  created_at: S,
});
const fieldMapSchema = obj({
  form_id: S,
  field_key: S,
  kind: S,
  target: { type: 'object', additionalProperties: true },
  updated_at: S,
});
// `label` (a Meta form whose questions were read; null otherwise) came later, so it is not required
const unmappedSchema = {
  type: 'object',
  required: ['form_id', 'field_key', 'reason', 'count', 'last_seen', 'samples'],
  properties: {
    form_id: S,
    label: { type: ['string', 'null'] },
    field_key: S,
    reason: S,
    count: INT,
    last_seen: S,
    samples: { type: 'array', items: S },
  },
} as const;
const questionSchema = obj({
  form_id: S,
  field_key: S,
  label: S,
  type: S,
  mapped: { type: 'boolean' },
  standard: { type: 'boolean' },
  first_seen: S,
  last_seen: S,
});
const NULLABLE = { type: ['string', 'null'] } as const;
const attentionSchema = obj({
  inbox_id: S,
  system: S,
  route_id: NULLABLE,
  hosted_form_id: NULLABLE,
  external_id: S,
  arrived_by: S,
  received_at: S,
  status: S,
  reason: NULLABLE,
  next_try_at: NULLABLE,
});
const ORIGINS = {
  type: 'array',
  minItems: 1,
  maxItems: MAX_ORIGINS,
  items: { type: 'string', minLength: 1, maxLength: 200 },
} as const;
const FORM_RATE = { type: 'integer', minimum: 1, maximum: MAX_FORM_RATE } as const;
const SOURCE_RATE = { type: 'integer', minimum: 1, maximum: MAX_SOURCE_RATE } as const;
const KINDS = ['contact', 'inquiry_field', 'location', 'consent', 'ignore'] as const;

const presentForm = (f: HostedFormView) => ({
  id: f.id,
  form_key: f.formKey,
  allowed_origins: [...f.allowedOrigins],
  rate_limit_per_minute: f.rateLimitPerMinute,
  rate_limit_per_source_per_minute: f.rateLimitPerSourcePerMinute,
  status: f.status,
  created_at: f.createdAt.toISOString(),
});

/**
 * The API kind of a target. M16-11a: a box of the person's "yes" or "no" to sharing results with ad platforms is stored as its own
 * kind `ad_sharing`; the contract shows it as one more purpose of `consent` (`{purpose: 'ad_sharing', choice}`), so the closed
 * lists of kinds in the answers stay as they were.
 */
export const apiKind = (t: MapTarget): string => (t.kind === 'ad_sharing' ? 'consent' : t.kind);

/** The API shape of a target: snake_case, the kind apart (also the lead sources', lead-source-routes.ts). */
export function presentTarget(t: MapTarget): Record<string, unknown> {
  switch (t.kind) {
    case 'contact':
      return { field: t.field };
    case 'inquiry_field':
      return { field_key: t.fieldKey, ...(t.options ? { options: { ...t.options } } : {}) };
    case 'location':
      return { values: { ...t.values } };
    case 'consent':
      return { channel: t.channel, purpose: t.purpose };
    case 'ad_sharing':
      return { purpose: 'ad_sharing', choice: t.choice };
    case 'visit':
      return { part: t.part, ...(t.name ? { name: t.name } : {}), ...(t.touch ? { touch: t.touch } : {}) };
    default:
      return {};
  }
}
const presentMapping = (formId: string, m: FieldMapping) => ({
  form_id: formId,
  field_key: m.fieldKey,
  kind: apiKind(m.target),
  target: presentTarget(m.target),
  updated_at: m.updatedAt.toISOString(),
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

const presentAttention = (a: LeadAttentionItem) => ({
  inbox_id: a.inboxId,
  system: a.system,
  route_id: a.routeId,
  hosted_form_id: a.hostedFormId,
  external_id: a.externalId,
  arrived_by: a.arrivedBy,
  received_at: a.receivedAt.toISOString(),
  status: a.status,
  reason: a.reason,
  next_try_at: a.nextTryAt ? a.nextTryAt.toISOString() : null,
});

const presentQuestion = (q: FormQuestionView) => ({
  form_id: q.formId,
  field_key: q.fieldKey,
  label: q.label,
  type: q.type,
  mapped: q.mapped,
  standard: q.standard,
  first_seen: q.firstSeen.toISOString(),
  last_seen: q.lastSeen.toISOString(),
});

/** The API target (snake_case) in the store's shape; the store checks it again (`parseTarget`). */
function storeTarget(kind: string, target: Record<string, unknown>): MapTarget | undefined {
  if (kind === 'inquiry_field') {
    const { field_key, ...rest } = target;
    if ('fieldKey' in rest) return undefined;
    return parseTarget(kind, { ...rest, fieldKey: field_key });
  }
  // M16-11a: `consent` with the purpose `ad_sharing` is the person's "yes" or "no" to sharing results (see apiKind)
  if (kind === 'consent' && target.purpose === 'ad_sharing') {
    const { purpose: _, ...rest } = target;
    if (Object.keys(rest).some((k) => k !== 'choice')) return undefined;
    return parseTarget('ad_sharing', rest);
  }
  return parseTarget(kind, target);
}

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });

/**
 * A target from the API, checked as it will be stored: its shape (`parseTarget`), every Location it names is this tenant's (RLS:
 * another tenant's id is unknown here), and an Inquiry field an integration may fill. A refusal is 400 with `at` as the field.
 * One check for the forms' maps and the lead sources' maps.
 */
export async function checkedTarget(
  tx: PipelineContext['tx'],
  kind: string,
  raw: Record<string, unknown>,
  at = 'target',
): Promise<MapTarget> {
  const target = storeTarget(kind, raw);
  if (target === undefined) throw refuse(at, 'invalid');
  if (target.kind === 'location') {
    const ids = [...new Set(Object.values(target.values))];
    const found = await tx.db.selectFrom('platform.location').select('id').where('id', 'in', ids).execute();
    if (found.length !== ids.length) throw refuse(`${at}.values`, 'unknown_location');
  }
  // an Inquiry field an integration may not fill (restricted, unique, externally owned or unknown) is refused here: its answers
  // would otherwise be kept and shown past the field's own visibility (isolation review M2)
  if (target.kind === 'inquiry_field' && !(await writableInquiryFieldKeys(tx)).has(target.fieldKey))
    throw refuse(`${at}.field_key`, 'not_writable');
  return target;
}

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export interface FormRouteDeps {
  clock: Clock;
}

type SourceParams = { id: string; formId?: string };

export function registerFormSettingsRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: FormRouteDeps,
): void {
  const { clock } = deps;
  const notFound = (): never => {
    throw new ProblemError('not_found');
  };
  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: String(req.id),
  });
  /** Permission (403) first, then the body (400). */
  async function writer(req: FastifyRequest, p: PipelineContext): Promise<void> {
    await p.access.require(MANAGE);
    if (req.validationError) throw invalid(req.validationError);
  }
  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(r.status).header('cache-control', 'no-store');
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };
  const formOr404 = async (p: PipelineContext, id: string, lock = false) =>
    (isUuid(id) ? await getHostedFormById(p.tx, id, { lock }) : undefined) ?? notFound();

  // ---- hosted forms -----------------------------------------------------------------------------------------------

  app.get(`${HOSTED}`, { schema: { response: { 200: list(hostedFormSchema) } } }, async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return { data: (await listHostedForms(p.tx)).map(presentForm) };
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.get<{ Params: { id: string } }>(
    `${HOSTED}/:id`,
    { schema: { response: { 200: hostedFormSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        return presentForm(await formOr404(p, req.params.id));
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Body: {
      allowed_origins: string[];
      rate_limit_per_minute?: number;
      rate_limit_per_source_per_minute?: number;
    };
  }>(
    `${HOSTED}`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['allowed_origins'],
          additionalProperties: NOTHING,
          properties: {
            allowed_origins: ORIGINS,
            rate_limit_per_minute: FORM_RATE,
            rate_limit_per_source_per_minute: SOURCE_RATE,
          },
        },
        response: { 201: hostedFormSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const settings = {
          allowedOrigins: req.body.allowed_origins,
          rateLimitPerMinute: req.body.rate_limit_per_minute ?? DEFAULT_FORM_RATE,
          rateLimitPerSourcePerMinute: req.body.rate_limit_per_source_per_minute ?? DEFAULT_SOURCE_RATE,
        };
        const problem = settingsProblem(settings);
        if (problem) throw refuse(problem, 'invalid');
        const form = await addHostedForm(p.tx, settings);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.hosted_form.created',
          entityType: 'hosted_form',
          entityId: form.id,
        });
        return { status: 201, body: presentForm(form) };
      });
      return send(reply, r);
    },
  );

  app.put<{
    Params: { id: string };
    Body: {
      status: 'active' | 'disabled';
      allowed_origins: string[];
      rate_limit_per_minute: number;
      rate_limit_per_source_per_minute: number;
    };
  }>(
    `${HOSTED}/:id`,
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: [
            'status',
            'allowed_origins',
            'rate_limit_per_minute',
            'rate_limit_per_source_per_minute',
          ],
          additionalProperties: NOTHING,
          properties: {
            status: { type: 'string', enum: ['active', 'disabled'] },
            allowed_origins: ORIGINS,
            rate_limit_per_minute: FORM_RATE,
            rate_limit_per_source_per_minute: SOURCE_RATE,
          },
        },
        response: { 200: hostedFormSchema },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await writer(req, p);
        const form = await formOr404(p, req.params.id, true);
        const settings = {
          allowedOrigins: req.body.allowed_origins,
          rateLimitPerMinute: req.body.rate_limit_per_minute,
          rateLimitPerSourcePerMinute: req.body.rate_limit_per_source_per_minute,
        };
        const problem = settingsProblem(settings);
        if (problem) throw refuse(problem, 'invalid');
        const updated =
          (await updateHostedForm(p.tx, form.id, { ...settings, status: req.body.status })) ?? notFound();
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'integration.hosted_form.updated',
          entityType: 'hosted_form',
          entityId: form.id,
          data: { status: updated.status },
        });
        return { status: 200, body: presentForm(updated) };
      });
      return send(reply, r);
    },
  );

  // ---- leads that need attention (M5 close note gap 2) -------------------------------------------------------------
  // Meta leads and website submissions that have not become records some time after they arrived: dead (processing
  // gave up) or waiting (asked again later). Ids, codes and times only, never an answer.

  app.get(
    ATTENTION,
    { schema: { response: { 200: obj({ data: { type: 'array', items: attentionSchema }, total: INT }) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        // the contract of this answer names two systems: webhook leads are listed by their own route (M16-05 part 05c)
        const page = await listLeadsNeedingAttention(p.tx, clock.now(), {
          systems: ['meta_leadgen', 'hosted_form'],
        });
        return { data: page.items.map(presentAttention), total: page.total };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // ---- field maps and unmapped answers, for a hosted form and for a Meta Page's form ------------------------------

  /** The source and form named by the path, or 404 (another tenant's, unknown and malformed alike). */
  async function sourceOr404(
    p: PipelineContext,
    kind: 'hosted' | 'route',
    params: SourceParams,
  ): Promise<{ source: FormSource; formId: string; entityType: string; entityId: string }> {
    const source: FormSource = kind === 'hosted' ? { hostedFormId: params.id } : { routeId: params.id };
    if (!isUuid(params.id) || !(await formSourceExists(p.tx, source))) notFound();
    const formId = kind === 'hosted' ? HOSTED_FORM_ID : (params.formId ?? '');
    if (!isFormId(formId)) notFound();
    return {
      source,
      formId,
      entityType: kind === 'hosted' ? 'hosted_form' : 'inbound_route',
      entityId: params.id,
    };
  }

  const families = [
    { kind: 'hosted' as const, forms: `${HOSTED}/:id`, unmapped: `${HOSTED}/:id/unmapped-answers` },
    {
      kind: 'route' as const,
      forms: `${LEAD_ROUTES}/:id/forms/:formId`,
      unmapped: `${LEAD_ROUTES}/:id/unmapped-answers`,
    },
  ];

  // a connected Page's form questions as Meta last listed them (read after each hourly sweep), mapped or not: a new
  // question appears here before any lead answers it (M5-05). Labels and keys only, never an answer.
  app.get<{ Params: { id: string } }>(
    `${LEAD_ROUTES}/:id/questions`,
    { schema: { response: { 200: list(questionSchema) } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require(VIEW);
        const s = await sourceOr404(p, 'route', { id: req.params.id, formId: HOSTED_FORM_ID });
        return { data: (await listFormQuestions(p.tx, s.entityId)).map(presentQuestion) };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  for (const f of families) {
    app.get<{ Params: SourceParams }>(
      `${f.forms}/field-maps`,
      { schema: { response: { 200: list(fieldMapSchema) } } },
      async (req, reply) => {
        const body = await pipeline.run(req, async (p) => {
          await p.access.require(VIEW);
          const s = await sourceOr404(p, f.kind, req.params);
          const rows = await listFieldMappings(p.tx, s.source, s.formId);
          return { data: rows.map((m) => presentMapping(s.formId, m)) };
        });
        return reply.header('cache-control', 'no-store').send(body);
      },
    );

    app.put<{
      Params: SourceParams & { fieldKey: string };
      Body: { kind: (typeof KINDS)[number]; target?: Record<string, unknown> };
    }>(
      `${f.forms}/field-maps/:fieldKey`,
      {
        attachValidation: true,
        schema: {
          body: {
            type: 'object',
            required: ['kind'],
            additionalProperties: NOTHING,
            properties: {
              kind: { type: 'string', enum: [...KINDS] },
              target: { type: 'object' },
            },
          },
          response: { 200: fieldMapSchema },
        },
      },
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await writer(req, p);
          const s = await sourceOr404(p, f.kind, req.params);
          const fieldKey = req.params.fieldKey;
          if (fieldKey.length < 1 || fieldKey.length > MAX_FIELD_KEY) throw refuse('field_key', 'invalid');
          const target = await checkedTarget(p.tx, req.body.kind, req.body.target ?? {});
          try {
            await setFieldMapping(p.tx, s.source, s.formId, fieldKey, target, clock.now());
          } catch (e) {
            if (e instanceof FormMapError)
              throw refuse(e.code === 'invalid_key' ? 'field_key' : 'target', 'invalid');
            throw e;
          }
          // the field is mapped now: its listed answers go (the next answers follow the map)
          await clearUnmappedOfField(p.tx, s.source, s.formId, fieldKey);
          await audit(p.tx, {
            ...actorOf(req, p),
            action: 'integration.form_map.set',
            entityType: s.entityType,
            entityId: s.entityId,
            data: { form_id: s.formId, kind: target.kind },
          });
          const saved = (await listFieldMappings(p.tx, s.source, s.formId)).find(
            (m) => m.fieldKey === fieldKey,
          );
          return { status: 200, body: presentMapping(s.formId, saved ?? notFound()) };
        });
        return send(reply, r);
      },
    );

    app.delete<{ Params: SourceParams & { fieldKey: string } }>(
      `${f.forms}/field-maps/:fieldKey`,
      async (req, reply) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await p.access.require(MANAGE);
          const s = await sourceOr404(p, f.kind, req.params);
          const removed = await removeFieldMapping(p.tx, s.source, s.formId, req.params.fieldKey);
          if (!removed) notFound();
          await audit(p.tx, {
            ...actorOf(req, p),
            action: 'integration.form_map.removed',
            entityType: s.entityType,
            entityId: s.entityId,
            data: { form_id: s.formId },
          });
          return { status: 204, body: null };
        });
        return send(reply, r);
      },
    );

    app.get<{ Params: SourceParams }>(
      f.unmapped,
      { schema: { response: { 200: list(unmappedSchema) } } },
      async (req, reply) => {
        const body = await pipeline.run(req, async (p) => {
          await p.access.require(VIEW);
          const s = await sourceOr404(p, f.kind, { id: req.params.id, formId: HOSTED_FORM_ID });
          // samples are answers (personal data): only for a caller who may read every Contact of the tenant
          const samples = await p.access.can(CONTACTS_VIEW);
          const rows = await listUnmapped(p.tx, s.source);
          return { data: rows.map((u) => presentUnmapped(u, samples)) };
        });
        return reply.header('cache-control', 'no-store').send(body);
      },
    );
  }
}
