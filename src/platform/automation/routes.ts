// The workflow API (M6-15; PADR-051, 040). One route family for the builder UI (M6-16 to M6-18) and for a
// server-side client: list and read workflows, write and publish a draft, pause, resume, archive, read the published
// versions, read the run history, and read the catalogue a tenant may pick from.
//
// Shape and rules, all from `api-and-privacy`:
//  * Reads need `workflows.view`, tenant-wide: a workflow belongs to the tenant, not to a Location. A caller without
//    it gets the same answer as for a workflow that does not exist, so a 403 never says that one is there.
//  * Writes go through `lifecycle.ts`, which checks `workflows.manage`, `workflows.publish` and (for a chained one)
//    `workflows.publish_chained`, plus the publish-time escalation rule and the chain-cycle check. This file adds no
//    permission logic of its own; it would be a second enforcement point.
//  * Another tenant's workflow, version or run is 404 (row level security finds nothing).
//  * No personal data anywhere: a run says which RECORD it is about by id, and nothing about the person.
//  * `Idempotency-Key` on every write, through `pipeline.runWrite`. The draft is a full replace. M16-08d (G4): the
//    detail answers an ETag (`workflowEtagOf`: the name, the published `version` and the draft's stamp); a draft save
//    that sends it as `If-Match` is 412 when another save, a rename or a publish came first, checked in the UPDATE
//    itself. A save without it replaces a draft of the older form as before, but a stored draft with Setups only with
//    it (428 otherwise, in the same UPDATE): the builder sends it on every save, an older screen or client does not.
//    A rename (PATCH) needs it. A publish may send it: then a publish after another save, a rename or a publish is 412
//    and nothing goes live (checked in the publish's own fenced UPDATE); without it the stored draft goes live as before.
//    A draft save and a publish answer the ETag of the row as they left it; a replay of the same key answers that one again.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Clock } from '../clock/index.ts';
import type { Pipeline, PipelineContext } from '../http/auth.ts';
import { ProblemError } from '../http/problems.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { isUuid } from '../ids.ts';
import type { Actor } from '../policy/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import { checkDefinition } from './check.ts';
import { deleteWorkflow } from './deletion.ts';
import { MAX_STEPS, type WorkflowDefinition } from './engine.ts';
import {
  archiveWorkflow,
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  renameWorkflow,
  resumeWorkflow,
  workflowEtagOf,
} from './lifecycle.ts';
import { AUTOMATION_CAPS } from './limits.ts';
import { definitionWarnings } from './publish-check.ts';
import {
  actionFieldsFor,
  actionPathsFor,
  catalogueOf,
  conditionFieldsFor,
  getRun,
  getWorkflow,
  getWorkflowVersion,
  hasHiddenRuns,
  listRunSteps,
  listRuns,
  listWorkflows,
  listWorkflowVersions,
  type RunState,
  runCountsOfWorkflow,
  visibleRunsOf,
  type WorkflowStatus,
  workflowChoicesFor,
  workflowUses,
} from './reads.ts';
import type { AutomationRegistry } from './registry.ts';
import { SETUP_LIMITS } from './setups.ts';
import { tryWorkflow } from './try.ts';
import { TYPED_VALUE_MAX, VALUES_MAX } from './typed-value.ts';
import { USE_KINDS, type Use, type UseKind } from './uses.ts';

/**
 * M16-08d B6: the right that retires each kind of record, which a "used by" question needs (a stage: the lead settings; a
 * custom field and its options: the field settings; a tag: Contacts; a URL name: tracking). Templates come from the provider
 * and are retired there, so their question needs only `workflows.view`.
 */
const USE_RIGHTS: Readonly<Record<UseKind, string>> = {
  stage: 'inquiry_settings.manage',
  field: 'custom_fields.manage',
  option: 'custom_fields.manage',
  tag: 'contacts.manage',
  template: 'workflows.view',
  url_name: 'tracking.manage',
};
const DEFAULT_LIMIT = 50;
const STATUSES = ['draft', 'active', 'paused', 'archived'] as const;
const RUN_STATES = ['waiting', 'completed', 'exited', 'dropped', 'blocked'] as const;
/** A workflow name is tenant text, but it is a NAME THE TENANT GAVE A WORKFLOW, not a person's: it may be stored. */
const MAX_NAME = 120;

const stepSchema = { type: 'object', additionalProperties: true } as const;
// `additionalProperties: false` would be silently stripped by Fastify's validator (removeAdditional): a draft with a filter
// was saved without it. A schema that nothing matches refuses an unknown key with 400 instead (the repo's pattern).
const NOTHING = { not: {} } as const;
/**
 * The keys a definition may carry over HTTP. Their values have no `type` here, so the validator never coerces them:
 * `validateDefinition` (engine.ts, setups.ts) is the one place that judges them, with its own codes. Exactly one of
 * `steps` (the older form) and `setups` (M16-08d) is required there; both are kept as sent.
 */
const definitionSchema = {
  type: 'object',
  additionalProperties: NOTHING,
  properties: {
    steps: { type: 'array', items: stepSchema, maxItems: 20 },
    syncGraceMs: {},
    emits: {},
    triggerFilter: {
      type: 'object',
      additionalProperties: NOTHING,
      properties: { changedField: {} },
    },
    setups: {},
  },
} as const;

/** The body of a draft save and of a check (M16-08d): a trigger, a definition and the chain switch. */
const draftBodySchema = {
  type: 'object',
  required: ['trigger_event', 'definition'],
  additionalProperties: false,
  properties: {
    trigger_event: { type: 'string', minLength: 1, maxLength: 80 },
    definition: definitionSchema,
    allow_chained: { type: 'boolean' },
  },
} as const;

/** The version an editor sends back (`If-Match`), without its quotes; undefined when none was sent. */
function ifMatchOf(req: FastifyRequest): string | undefined {
  const raw = req.headers['if-match'];
  if (raw === undefined || raw === '') return undefined;
  const m = /^(?:W\/)?"([^"]*)"$/.exec(String(raw));
  return m ? (m[1] as string) : String(raw);
}

const etagHeader = (etag: string) => `"${etag}"`;

const summarySchema = {
  type: 'object',
  required: [
    'id',
    'name',
    'status',
    'version',
    'trigger_event',
    'allow_chained',
    'pause_reason',
    'created_at',
    'has_draft',
    'draft_updated_at',
    'system_type',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    status: { type: 'string' },
    version: { type: 'integer' },
    trigger_event: { type: 'string' },
    allow_chained: { type: 'boolean' },
    pause_reason: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    has_draft: { type: 'boolean' },
    draft_updated_at: { type: ['string', 'null'] },
    system_type: { type: ['string', 'null'] },
  },
} as const;

/** M16-08c: a step that may be published but that the editor should mention (a unique target field ...). Codes only. */
const stepWarningSchema = {
  type: 'object',
  required: ['step_id', 'field', 'code'],
  properties: { step_id: { type: 'string' }, field: { type: 'string' }, code: { type: 'string' } },
} as const;

const detailSchema = {
  type: 'object',
  required: [...summarySchema.required, 'definition', 'draft'],
  properties: {
    ...summarySchema.properties,
    definition: { type: ['object', 'null'], additionalProperties: true },
    draft: { type: ['object', 'null'], additionalProperties: true },
    run_counts: { type: 'object', additionalProperties: { type: 'integer' } },
  },
} as const;

const versionSchema = {
  type: 'object',
  required: ['version', 'trigger_event', 'allow_chained', 'content_hash', 'published_at', 'published_by'],
  properties: {
    version: { type: 'integer' },
    trigger_event: { type: 'string' },
    allow_chained: { type: 'boolean' },
    content_hash: { type: 'string' },
    published_at: { type: 'string' },
    published_by: { type: ['string', 'null'] },
    definition: { type: 'object', additionalProperties: true },
  },
} as const;

const runSchema = {
  type: 'object',
  required: [
    'id',
    'workflow_id',
    'workflow_version',
    'entity_type',
    'entity_id',
    'state',
    'reason',
    'step_index',
    'origin',
    'chain_depth',
    'anchor_value',
    'deadline',
    'created_at',
    'updated_at',
  ],
  properties: {
    id: { type: 'string' },
    workflow_id: { type: 'string' },
    workflow_version: { type: 'integer' },
    entity_type: { type: 'string' },
    entity_id: { type: 'string' },
    state: { type: 'string' },
    reason: { type: ['string', 'null'] },
    step_index: { type: 'integer' },
    origin: { type: 'string' },
    chain_depth: { type: 'integer' },
    anchor_value: { type: ['string', 'null'] },
    deadline: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    updated_at: { type: 'string' },
    setup_id: { type: ['string', 'null'] },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['step_id', 'outcome_code', 'created_at'],
        properties: {
          step_id: { type: 'string' },
          outcome_code: { type: 'string' },
          created_at: { type: 'string' },
        },
      },
    },
  },
} as const;

const pageOf = (item: unknown) =>
  ({
    type: 'object',
    required: ['data', 'next_cursor'],
    properties: {
      data: { type: 'array', items: item },
      next_cursor: { type: ['string', 'null'] },
      // the run list only (M16-08b): true when runs this viewer may not see were left out
      some_hidden: { type: 'boolean' },
    },
  }) as const;

export interface WorkflowRouteDeps {
  clock: Clock;
  registry: WorkRegistry;
  automation: AutomationRegistry;
  /**
   * M16-08d: reads the sign-in e-mail of staff, the label of a person in `/v1/workflow-choices` for a caller who holds
   * `members.manage` (who reads the same on GET /v1/members). Without it every person's label is null.
   */
  identityKeys?: IdentityKeys;
  /** M16-08e: the server's rate limiter, for the "try it" bucket (20 a minute per person) */
  limiter?: RateLimiter;
}

const encode = (id: string) => Buffer.from(id).toString('base64url');
const decode = (cursor: string): string => {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isUuid(id)) throw new ProblemError('bad_request', { errors: [{ field: 'cursor', code: 'invalid' }] });
  return id;
};

const presentSummary = (w: Awaited<ReturnType<typeof listWorkflows>>[number]) => ({
  id: w.id,
  name: w.name,
  status: w.status,
  version: w.version,
  trigger_event: w.triggerEvent,
  allow_chained: w.allowChained,
  pause_reason: w.pauseReason,
  created_at: w.createdAt.toISOString(),
  has_draft: w.hasDraft,
  draft_updated_at: w.draftUpdatedAt?.toISOString() ?? null,
  system_type: w.systemType,
});

const presentRun = (r: Awaited<ReturnType<typeof listRuns>>[number]) => ({
  id: r.id,
  workflow_id: r.workflowId,
  workflow_version: r.workflowVersion,
  entity_type: r.entityType,
  entity_id: r.entityId,
  state: r.state,
  reason: r.reason,
  step_index: r.stepIndex,
  origin: r.origin,
  chain_depth: r.chainDepth,
  anchor_value: r.anchorValue?.toISOString() ?? null,
  deadline: r.deadline?.toISOString() ?? null,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
  setup_id: r.setupId,
});

export function registerWorkflowRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: WorkflowRouteDeps,
): void {
  const { clock, registry, automation } = deps;

  const actorOf = (p: PipelineContext): Actor => ({
    kind: p.principal.kind === 'membership' ? 'membership' : 'service_client',
    id: p.principal.id,
  });

  /** Every read starts here: the permission, then the record. Both missing and unreadable answer the same 404. */
  const readable = async (p: PipelineContext): Promise<void> => {
    await p.access.require('workflows.view');
  };

  /** The workflow, or the 404 an unknown id gets. */
  const workflowOr404 = async (p: PipelineContext, id: string) => {
    const w = isUuid(id) ? await getWorkflow(p.tx, id) : undefined;
    if (!w) throw new ProblemError('not_found');
    return w;
  };

  app.get<{ Querystring: { limit?: number; cursor?: string; status?: WorkflowStatus } }>(
    '/v1/workflows',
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
        response: { 200: pageOf(summarySchema) },
      },
    },
    async (req, reply) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const rows = await listWorkflows(p.tx, {
          limit: limit + 1,
          ...(req.query.cursor ? { after: decode(req.query.cursor) } : {}),
          ...(req.query.status ? { status: req.query.status } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: page.map(presentSummary),
          next_cursor: rows.length > limit && last ? encode(last.id) : null,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.post<{
    Body: { name: string; trigger_event: string; definition: WorkflowDefinition; allow_chained?: boolean };
  }>(
    '/v1/workflows',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'trigger_event', 'definition'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: MAX_NAME },
            trigger_event: { type: 'string', minLength: 1, maxLength: 80 },
            definition: definitionSchema,
            allow_chained: { type: 'boolean' },
          },
        },
        response: {
          201: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const created = await createDraft(p.tx, { access: p.access, automation }, clock, {
          name: req.body.name.trim(),
          triggerEvent: req.body.trigger_event,
          definition: req.body.definition,
          ...(req.body.allow_chained === true ? { allowChained: true } : {}),
        });
        return { status: 201, body: { id: created.id } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/workflows/:id',
    { schema: { response: { 200: detailSchema } } },
    async (req, reply) => {
      let etag = '';
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        etag = workflowEtagOf(w);
        return {
          ...presentSummary(w),
          definition: w.definition ?? null,
          draft:
            w.draft === null
              ? null
              : {
                  definition: w.draft.definition,
                  trigger_event: w.draft.triggerEvent,
                  allow_chained: w.draft.allowChained,
                },
          // only the runs this viewer may see are counted (the same rule as the run list)
          run_counts: await runCountsOfWorkflow(
            p.tx,
            w.id,
            await visibleRunsOf(p.tx, p.access, automation, w.id),
          ),
        };
      });
      return reply.header('cache-control', 'no-store').header('etag', etagHeader(etag)).send(body);
    },
  );

  // M16-08d (G5): change an automation's name, with the checks of a new one. `If-Match` is the detail's ETag.
  app.patch<{ Params: { id: string }; Body: { name: string } }>(
    '/v1/workflows/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', minLength: 1, maxLength: MAX_NAME } },
        },
        response: { 204: { type: 'null' } },
      },
    },
    async (req, reply) => {
      // the new version is kept in the stored answer (the wire answer is a 204 without a body), so a replay answers the
      // version of the original rename, as the draft save does
      const r = await pipeline.runWrite<{ etag: string } | null>(req, async (p) => {
        const expectedEtag = ifMatchOf(req);
        if (expectedEtag === undefined) throw new ProblemError('precondition_required');
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const etag = (
          await renameWorkflow(
            p.tx,
            { access: p.access, actor: actorOf(p), correlationId: req.id },
            req.params.id,
            {
              name: req.body.name,
              expectedEtag,
            },
          )
        ).etag;
        return { status: 204, body: { etag } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      if (typeof r.body?.etag === 'string') reply.header('etag', etagHeader(r.body.etag));
      return reply.code(r.status).header('cache-control', 'no-store').send(null);
    },
  );

  // M16-08d (G1): what the editor opens, in either form (`steps` or `setups`), with the version to send back. The draft
  // when there is one, else the published definition. Its own route: the detail's contract knows only the older form.
  app.get<{ Params: { id: string } }>(
    '/v1/workflows/:id/draft',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['from', 'trigger_event', 'allow_chained', 'definition', 'updated_at'],
            properties: {
              from: { type: 'string' },
              trigger_event: { type: 'string' },
              allow_chained: { type: 'boolean' },
              definition: { type: ['object', 'null'], additionalProperties: true },
              updated_at: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
    async (req, reply) => {
      let etag = '';
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        etag = workflowEtagOf(w);
        if (w.draft !== null)
          return {
            from: 'draft',
            trigger_event: w.draft.triggerEvent,
            allow_chained: w.draft.allowChained,
            definition: w.draft.definition,
            updated_at: w.draftUpdatedAt?.toISOString() ?? null,
          };
        return {
          from: w.definition === null ? 'none' : 'published',
          trigger_event: w.triggerEvent,
          allow_chained: w.allowChained,
          definition: w.definition ?? null,
          updated_at: null,
        };
      });
      return reply.header('cache-control', 'no-store').header('etag', etagHeader(etag)).send(body);
    },
  );

  // M16-08c: what the editor should mention about a step that may still be published (a unique target field ...): about
  // the draft when there is one, else the published version. Codes only, never a value; its own route, so the answers
  // of the detail and of the publish stay as they are.
  app.get<{ Params: { id: string } }>(
    '/v1/workflows/:id/warnings',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: stepWarningSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        const definition = w.draft?.definition ?? w.definition;
        const data =
          definition === null || definition === undefined
            ? []
            : await definitionWarnings(
                p.tx,
                p.access,
                definition,
                automation,
                w.draft?.triggerEvent ?? w.triggerEvent,
              );
        return { data };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.put<{
    Params: { id: string };
    Body: { trigger_event: string; definition: WorkflowDefinition; allow_chained?: boolean };
  }>(
    '/v1/workflows/:id/draft',
    { schema: { body: draftBodySchema, response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const expectedEtag = ifMatchOf(req);
      // the stored answer keeps the new version (the wire answer is a 204 without a body), so a replay of the same key answers
      // the version of the original save, never a later one (as webhook-endpoints and custom-fields keep theirs in the body);
      // an answer stored before this has none
      const r = await pipeline.runWrite<{ etag: string } | null>(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const out = await editDraft(p.tx, { access: p.access, automation }, clock, req.params.id, {
          triggerEvent: req.body.trigger_event,
          definition: req.body.definition,
          ...(req.body.allow_chained === true ? { allowChained: true } : {}),
          ...(expectedEtag !== undefined ? { expectedEtag } : {}),
        });
        return { status: 204, body: { etag: out.etag } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      // the new version, so the next save can send it
      if (typeof r.body?.etag === 'string') reply.header('etag', etagHeader(r.body.etag));
      return reply.code(r.status).header('cache-control', 'no-store').send(null);
    },
  );

  app.post<{ Params: { id: string }; Body: { cancel_in_flight?: boolean } }>(
    '/v1/workflows/:id/publish',
    {
      schema: {
        // `'null'` as well as `'object'`: the contract says the body is optional (`required: false`), and a POST
        // with no body at all reaches the validator as nothing, which a bare `type: 'object'` refuses with 400
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: { cancel_in_flight: { type: 'boolean' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['id', 'version', 'cancelled_runs'],
            properties: {
              id: { type: 'string' },
              version: { type: 'integer' },
              cancelled_runs: { type: 'integer' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      // optional (M16-08d): the version the editor saw, so only that draft goes live; read as on the draft save
      const expectedEtag = ifMatchOf(req);
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const out = await publishDraft(
          p.tx,
          { clock, access: p.access, automation, actor: actorOf(p), correlationId: req.id },
          req.params.id,
          {
            ...(req.body?.cancel_in_flight === true ? { cancelInFlight: true } : {}),
            ...(expectedEtag !== undefined ? { expectedEtag } : {}),
          },
        );
        return {
          status: 200,
          body: { id: out.id, version: out.version, cancelled_runs: out.cancelledRuns, etag: out.etag },
        };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      // the version as exactly this publish left it, from its own transaction, kept in the stored answer so a replay
      // answers the original one; it goes out as the ETag only, not in the body (the contract's answer is unchanged)
      const { etag, ...answer } = r.body as typeof r.body & { etag?: string };
      if (typeof etag === 'string') reply.header('etag', etagHeader(etag));
      return reply.code(r.status).header('cache-control', 'no-store').send(answer);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/workflows/:id/pause',
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        // only a person pauses from here; the circuit breaker's own pause is the engine's, with reason
        // `circuit_breaker`, and is never reachable through the API
        await pauseWorkflow(
          p.tx,
          { access: p.access, actor: actorOf(p), correlationId: req.id },
          req.params.id,
          'manual',
        );
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/workflows/:id/resume',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['woken_runs'],
            properties: { woken_runs: { type: 'integer' } },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const out = await resumeWorkflow(
          p.tx,
          {
            clock,
            registry,
            access: p.access,
            automation,
            actor: actorOf(p),
            correlationId: req.id,
          },
          req.params.id,
        );
        return { status: 200, body: { woken_runs: out.wokenRuns } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/workflows/:id/archive',
    { schema: { response: { 204: { type: 'null' } } } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        await archiveWorkflow(
          p.tx,
          { clock, access: p.access, actor: actorOf(p), correlationId: req.id },
          req.params.id,
        );
        return { status: 204, body: null };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  // M15-DEL1 (PADR-107): delete an automation. A draft or an archived one goes at once; a published one is archived first (its
  // waiting runs end as `workflow_deleted`, counted in the answer). Built-in ones answer 409 `built_in`; one still in use 409
  // `in_use` with the counts. Its runs stay in the reports under its name.
  app.delete<{ Params: { id: string } }>(
    '/v1/workflows/:id',
    {
      schema: {
        response: {
          200: { type: 'object', required: ['ended_runs'], properties: { ended_runs: { type: 'integer' } } },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        if (!isUuid(req.params.id)) throw new ProblemError('not_found');
        const actor = actorOf(p);
        const out = await deleteWorkflow(
          {
            tx: p.tx,
            clock,
            registry,
            actor: { actorType: actor.kind, actorId: actor.id },
            correlationId: String(req.id),
          },
          { access: p.access, actor },
          req.params.id,
        );
        return { status: 200, body: { ended_runs: out.endedRuns } };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/workflows/:id/versions',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['data'],
            properties: { data: { type: 'array', items: versionSchema } },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        const rows = await listWorkflowVersions(p.tx, w.id);
        return {
          data: rows.map((v) => ({
            version: v.version,
            trigger_event: v.triggerEvent,
            allow_chained: v.allowChained,
            content_hash: v.contentHash,
            published_at: v.publishedAt.toISOString(),
            published_by: v.publishedBy,
          })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string; version: string } }>(
    '/v1/workflows/:id/versions/:version',
    { schema: { response: { 200: versionSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        const n = Number(req.params.version);
        // INT_MAX: anything larger is not a version this database could hold, so it is an unknown one, not a
        // server error (the column is an int)
        if (!Number.isInteger(n) || n < 1 || n > 2_147_483_647) throw new ProblemError('not_found');
        const v = await getWorkflowVersion(p.tx, w.id, n);
        if (!v) throw new ProblemError('not_found');
        return {
          version: v.version,
          trigger_event: v.triggerEvent,
          allow_chained: v.allowChained,
          content_hash: v.contentHash,
          published_at: v.publishedAt.toISOString(),
          published_by: v.publishedBy,
          definition: v.definition,
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string; state?: RunState; setup_id?: string };
  }>(
    '/v1/workflows/:id/runs',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
            state: { type: 'string', enum: [...RUN_STATES] },
            // M16-08d B6: the runs of one Setup (`setup_1` also takes the runs made before Setups)
            setup_id: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        response: { 200: pageOf(runSchema) },
      },
    },
    async (req, reply) => {
      const limit = req.query.limit ?? DEFAULT_LIMIT;
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        // M16-08b: a run whose Setup holds a condition on a field this viewer may not read is left out, in the query
        const visible = await visibleRunsOf(p.tx, p.access, automation, w.id);
        const rows = await listRuns(p.tx, {
          workflowId: w.id,
          limit: limit + 1,
          visible,
          ...(req.query.cursor ? { after: decode(req.query.cursor) } : {}),
          ...(req.query.state ? { state: req.query.state } : {}),
          ...(req.query.setup_id !== undefined ? { setupId: req.query.setup_id } : {}),
        });
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
          data: page.map(presentRun),
          next_cursor: rows.length > limit && last ? encode(last.id) : null,
          // a yes, never a number: the screen says that some runs are not shown
          ...((await hasHiddenRuns(p.tx, w.id, visible)) ? { some_hidden: true } : {}),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string; run_id: string } }>(
    '/v1/workflows/:id/runs/:run_id',
    { schema: { response: { 200: runSchema } } },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const w = await workflowOr404(p, req.params.id);
        // M16-08b: a run this viewer may not see answers like an unknown one
        const visible = await visibleRunsOf(p.tx, p.access, automation, w.id);
        const run = isUuid(req.params.run_id) ? await getRun(p.tx, req.params.run_id, visible) : undefined;
        // a run of another workflow answers like an unknown one: the path says which workflow it belongs to
        if (!run || run.workflowId !== w.id) throw new ProblemError('not_found');
        const steps = await listRunSteps(p.tx, run.id);
        return {
          ...presentRun(run),
          steps: steps.map((s) => ({
            step_id: s.stepId,
            outcome_code: s.outcomeCode,
            created_at: s.createdAt.toISOString(),
          })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08b: the fields and facts a condition may name, for THIS viewer. Tenant data (the tenant's own field labels and
  // what this person may read), so it is its own route and never cached; `/v1/workflow-catalogue` stays the platform's.
  app.get<{ Querystring: { entity_type?: string } }>(
    '/v1/workflow-condition-fields',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { entity_type: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['condition_fields', 'condition_limits'],
            properties: {
              condition_fields: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'entity_type', 'type', 'label', 'operators', 'options_from'],
                  properties: {
                    id: { type: 'string' },
                    entity_type: { type: 'string' },
                    type: { type: 'string' },
                    label: { type: 'string' },
                    operators: { type: 'array', items: { type: 'string' } },
                    options_from: { type: ['string', 'null'] },
                  },
                },
              },
              condition_limits: {
                type: 'object',
                required: ['value_max_length', 'values_max'],
                properties: {
                  value_max_length: { type: 'integer' },
                  values_max: { type: 'integer' },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const fields = await conditionFieldsFor(p.tx, p.access, automation, req.query.entity_type);
        return {
          condition_fields: fields.map((f) => ({
            id: f.id,
            entity_type: f.entityType,
            type: f.type,
            label: f.label,
            operators: [...f.operators],
            options_from: f.optionsFrom,
          })),
          condition_limits: { value_max_length: TYPED_VALUE_MAX, values_max: VALUES_MAX },
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08c: the custom fields a "set a field" step may name, for THIS viewer, and the paths it may copy. Tenant data (the
  // tenant's own field labels and what this person may read): its own route, never cached. Never a value of a record.
  app.get<{ Querystring: { entity_type?: string } }>(
    '/v1/workflow-action-fields',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { entity_type: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['fields', 'paths'],
            properties: {
              fields: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'entity_type', 'type', 'label', 'required', 'unique', 'options_from'],
                  properties: {
                    id: { type: 'string' },
                    entity_type: { type: 'string' },
                    type: { type: 'string' },
                    label: { type: 'string' },
                    required: { type: 'boolean' },
                    unique: { type: 'boolean' },
                    options_from: { type: ['string', 'null'] },
                  },
                },
              },
              paths: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['path', 'label', 'group', 'type'],
                  properties: {
                    path: { type: 'string' },
                    label: { type: 'string' },
                    group: { type: 'string' },
                    type: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const fields = await actionFieldsFor(p.tx, p.access, automation, req.query.entity_type);
        return {
          fields: fields.map((f) => ({
            id: f.id,
            entity_type: f.entityType,
            type: f.type,
            label: f.label,
            required: f.required,
            unique: f.unique,
            options_from: f.optionsFrom,
          })),
          // M16-08c part 2: the values of a record a step may copy (`{{lead....}}`), as this viewer may see them; never a value
          paths: (await actionPathsFor(p.tx, p.access, automation, req.query.entity_type)).map((x) => ({
            path: x.path,
            label: x.label,
            group: x.group,
            type: x.type,
          })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08d (G3): every mistake and warning of a definition that is not saved yet, each at its Setup and row. Writes
  // nothing; a POST because the definition may hold typed values, which never go into an address.
  const checkItemSchema = {
    type: 'object',
    required: ['setup_id', 'row_id', 'field', 'code'],
    properties: {
      setup_id: { type: ['string', 'null'] },
      row_id: { type: ['string', 'null'] },
      field: { type: 'string' },
      code: { type: 'string' },
    },
  } as const;
  app.post<{
    Querystring: { workflow_id?: string };
    Body: { trigger_event: string; definition: WorkflowDefinition; allow_chained?: boolean };
  }>(
    '/v1/workflow-checks',
    {
      schema: {
        // the automation being edited, if it is saved already: the loop check leaves its live copy out, as its publish does
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { workflow_id: { type: 'string', format: 'uuid' } },
        },
        body: draftBodySchema,
        response: {
          200: {
            type: 'object',
            required: ['errors', 'publish_errors', 'warnings'],
            properties: {
              errors: { type: 'array', items: checkItemSchema },
              publish_errors: { type: 'array', items: checkItemSchema },
              warnings: { type: 'array', items: checkItemSchema },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const body = await checkDefinition(
          p.tx,
          { access: p.access, automation },
          {
            triggerEvent: req.body.trigger_event,
            definition: req.body.definition,
            ...(req.body.allow_chained === true ? { allowChained: true } : {}),
            ...(req.query.workflow_id !== undefined ? { workflowId: req.query.workflow_id } : {}),
          },
        );
        return { status: 200, body };
      });
      if (r.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
    },
  );

  // M16-08e: "try it" - what this automation would do for one lead, judged by the engine's own function, in a read-only
  // transaction (try.ts). No Idempotency-Key: it changes nothing, like a preview. Ids and codes only; never cached.
  const nullableText = { type: ['string', 'null'] } as const;
  app.post<{
    Params: { id: string };
    Body: { entity_id: string; version?: 'draft' | 'published'; definition?: WorkflowDefinition };
  }>(
    '/v1/workflows/:id/try',
    {
      schema: {
        body: {
          type: 'object',
          required: ['entity_id'],
          additionalProperties: NOTHING,
          properties: {
            entity_id: { type: 'string', format: 'uuid' },
            version: { type: 'string', enum: ['draft', 'published'] },
            definition: definitionSchema,
          },
        },
        response: {
          200: {
            type: 'object',
            required: [
              'version',
              'trigger_event',
              'judged_at',
              'blocked',
              'start_filter',
              'setups',
              'not_checked',
            ],
            properties: {
              version: { anyOf: [{ type: 'string', enum: ['draft'] }, { type: 'integer' }] },
              trigger_event: { type: 'string' },
              judged_at: { type: 'string' },
              blocked: nullableText,
              start_filter: {
                type: ['object', 'null'],
                required: ['field', 'result'],
                properties: { field: { type: 'string' }, result: { type: 'string' } },
              },
              setups: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['setup_id', 'position', 'result', 'reason', 'conditions', 'steps'],
                  properties: {
                    setup_id: { type: 'string' },
                    position: { type: 'integer' },
                    result: { type: 'string' },
                    reason: nullableText,
                    conditions: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['condition_id', 'position', 'result', 'reason'],
                        properties: {
                          condition_id: nullableText,
                          position: { type: 'integer' },
                          result: { type: 'string' },
                          reason: nullableText,
                        },
                      },
                    },
                    steps: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['step_id', 'type', 'action'],
                        properties: { step_id: nullableText, type: { type: 'string' }, action: nullableText },
                      },
                    },
                  },
                },
              },
              not_checked: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, (p) =>
        tryWorkflow(
          p,
          { clock, automation, ...(deps.limiter ? { limiter: deps.limiter } : {}) },
          {
            workflowId: req.params.id,
            entityId: req.body.entity_id,
            ...(req.body.version !== undefined ? { version: req.body.version } : {}),
            ...(req.body.definition !== undefined ? { definition: req.body.definition } : {}),
          },
        ),
      );
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08d (G6, G8): the choices of the builder's pickers, for a person with the workflow rights who may not manage
  // members or custom fields, and the limits of Setups. Tenant data (labels the tenant wrote): never cached. A person by
  // id, and by sign-in e-mail only for a caller who holds `members.manage`.
  const choiceSchema = {
    type: 'object',
    required: ['id', 'label', 'retired'],
    properties: {
      id: { type: 'string' },
      label: { type: ['string', 'null'] },
      retired: { type: 'boolean' },
    },
  } as const;
  app.get<{ Querystring: { list?: string; field?: string } }>(
    '/v1/workflow-choices',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            list: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
            field: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}\\.cf_[0-9a-f]{32}$' },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['lists', 'fields', 'setup_limits'],
            properties: {
              setup_limits: {
                type: 'object',
                required: [
                  'setups',
                  'steps_per_setup',
                  'steps_in_all',
                  'conditions_per_setup',
                  'title_chars',
                ],
                properties: {
                  setups: { type: 'integer' },
                  steps_per_setup: { type: 'integer' },
                  steps_in_all: { type: 'integer' },
                  conditions_per_setup: { type: 'integer' },
                  title_chars: { type: 'integer' },
                },
              },
              lists: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['list', 'choices'],
                  properties: { list: { type: 'string' }, choices: { type: 'array', items: choiceSchema } },
                },
              },
              fields: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['field', 'choices'],
                  properties: { field: { type: 'string' }, choices: { type: 'array', items: choiceSchema } },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await p.access.require('workflows.manage');
        const out = await workflowChoicesFor(p.tx, p.access, automation, {
          ...(req.query.list !== undefined ? { list: req.query.list } : {}),
          ...(req.query.field !== undefined ? { field: req.query.field } : {}),
        });
        if (out === 'unknown') throw new ProblemError('not_found');
        if (out === 'forbidden') throw new ProblemError('forbidden');
        // a person is named by the sign-in e-mail only for a caller who may manage members (tenant-wide, the rule of
        // GET /v1/members, which shows them the same); for everybody else by id only. Into this body only: never a log,
        // an audit row or an error.
        const people = out.lists.find((l) => l.list === 'memberships');
        if (
          people &&
          people.choices.length > 0 &&
          deps.identityKeys &&
          (await p.access.can('members.manage'))
        ) {
          const emails = await staffSignInEmailsIn(
            p.tx,
            deps.identityKeys,
            people.choices.map((c) => c.id),
          );
          people.choices = people.choices.map((c) => ({ ...c, label: emails.get(c.id) ?? null }));
        }
        // G8: the platform's limits of an automation made of Setups, the same for every tenant, so the builder states
        // them instead of keeping a copy (the closed catalogue answer cannot take them without breaking its clients)
        return {
          ...out,
          setup_limits: {
            setups: SETUP_LIMITS.setups,
            steps_per_setup: SETUP_LIMITS.stepsPerSetup,
            steps_in_all: SETUP_LIMITS.stepsInAll,
            conditions_per_setup: SETUP_LIMITS.conditionsPerSetup,
            title_chars: SETUP_LIMITS.titleChars,
          },
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08d B6: "used by", the warning before a record is retired (never a block: the retire routes do not ask). The caller
  // must hold the right that retires that kind of record; the names of the automations only with `workflows.view` (else only
  // whether one uses it). Another tenant's or an unknown id simply finds nothing, like an unused one.
  app.get<{ Querystring: { kind: UseKind; id: string } }>(
    '/v1/workflow-uses',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'id'],
          properties: {
            kind: { type: 'string', enum: [...USE_KINDS] },
            id: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['used', 'automations'],
            properties: {
              used: { type: 'boolean' },
              automations: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'name', 'status', 'in', 'where'],
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    status: { type: 'string' },
                    in: { type: 'array', items: { type: 'string' } },
                    where: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        const grants = await p.access.grants();
        const right = USE_RIGHTS[req.query.kind];
        if (!grants.has(right)) throw new ProblemError('forbidden');
        // ids compare in lower case (uuids); codes (a template, a URL name) are lower case already
        const id = req.query.id.toLowerCase();
        const hits = (await workflowUses(p.tx, automation))
          .map((w) => {
            const at = (uses: readonly Use[]) =>
              uses.filter((u) => u.kind === req.query.kind && u.id.toLowerCase() === id);
            const pub = at(w.published);
            const draft = at(w.draft);
            return {
              id: w.id,
              name: w.name,
              status: w.status,
              in: [...(pub.length > 0 ? ['published'] : []), ...(draft.length > 0 ? ['draft'] : [])],
              where: [...new Set([...pub, ...draft].map((u) => u.where))].sort(),
            };
          })
          .filter((w) => w.in.length > 0);
        return {
          used: hits.length > 0,
          automations: grants.has('workflows.view') ? hits : [],
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  // M16-08d B6: the starting examples a business may copy into a new automation (a draft, so off until it publishes). Platform
  // data declared by the modules (no tenant data, no record id); the copy goes through the create route and the draft save.
  app.get<{ Querystring: { entity_type?: string } }>(
    '/v1/workflow-examples',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { entity_type: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' } },
        },
        response: {
          200: {
            type: 'object',
            required: ['examples'],
            properties: {
              examples: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['key', 'entity_type', 'trigger_event', 'definition', 'needs'],
                  properties: {
                    key: { type: 'string' },
                    entity_type: { type: 'string' },
                    trigger_event: { type: 'string' },
                    definition: { type: 'object', additionalProperties: true },
                    needs: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['setup_id', 'row_id', 'field'],
                        properties: {
                          setup_id: { type: 'string' },
                          row_id: { type: 'string' },
                          field: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        const want = req.query.entity_type;
        return {
          examples: automation
            .examples()
            .filter((e) => want === undefined || e.entityType === want)
            .map((e) => ({
              key: e.key,
              entity_type: e.entityType,
              trigger_event: e.triggerEvent,
              definition: e.definition,
              needs: e.needs.map((n) => ({ setup_id: n.setupId, row_id: n.rowId, field: n.field })),
            })),
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );

  app.get(
    '/v1/workflow-catalogue',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            required: ['triggers', 'actions', 'guards'],
            properties: {
              triggers: { type: 'array', items: { type: 'object', additionalProperties: true } },
              actions: { type: 'array', items: { type: 'object', additionalProperties: true } },
              guards: { type: 'array', items: { type: 'string' } },
              caps: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply) => {
      const body = await pipeline.run(req, async (p) => {
        await readable(p);
        // the platform's own catalogue, the same for every tenant: no tenant data is read here
        const c = catalogueOf(automation);
        return {
          triggers: c.triggers.map((t) => ({
            name: t.name,
            module: t.module,
            event_type: t.eventType,
            entity_type: t.entityType,
          })),
          actions: c.actions.map((a) => ({
            name: a.name,
            module: a.module,
            kind: a.kind,
            permissions: a.permissions,
            entity_types: a.entityTypes,
          })),
          guards: c.guards,
          // the platform's safety limits, so a screen states them instead of keeping its own copy of the numbers
          caps: {
            max_steps: MAX_STEPS,
            breaker_fixed_cap_per_hour: AUTOMATION_CAPS.breakerFixedCapPerHour,
            new_workflow_days: AUTOMATION_CAPS.newWorkflowDays,
            per_conversation_per_hour_per_workflow: AUTOMATION_CAPS.perConversationPerHourPerWorkflow,
            per_conversation_per_day: AUTOMATION_CAPS.perConversationPerDay,
          },
        };
      });
      return reply.header('cache-control', 'no-store').send(body);
    },
  );
}
