// The business's AI set-up (M15-IX group C; PADR-110 points 1 to 6 and 11), under `ai.assistant.manage` for the whole business
// (a grant at one Location opens nothing), checked BEFORE the body is looked at. Every route is for a signed-in staff member only
// (a key's disclosure is accepted by a person): a service client or an operator's hand-off session answers 403.
//  * GET    /v1/ai/settings          the providers the platform allows, the saved keys (last 4 characters only), the job
//                                     configs and the business's AI and auto-reply settings, with warnings (warn, don't block)
//  * PUT    /v1/ai/settings          a change of those settings (any of them; Idempotency-Key)
//  * PUT    /v1/ai/keys/{provider}   save or replace the key: checked ONCE against the vendor's model list through the one
//                                     gateway, then stored in the one secret store; answers ok, invalid or unchecked and the last
//                                     4 characters, never the key. No Idempotency-Key: the idempotency store would keep a
//                                     fingerprint of the body, which holds a secret; a PUT of the same key again is harmless
//  * DELETE /v1/ai/keys/{provider}   remove the key (row first, then the secret; Idempotency-Key)
//  * GET    /v1/ai/keys/{provider}/models  the vendor's model list, read with the saved key (for the model picker)
//  * PUT    /v1/ai/jobs/{job}        provider, model and switch of one job; a model the vendor's list does not name is saved with
//                                     the warning `model_not_listed` (Idempotency-Key)
// The vendor is called only outside a database transaction, through the gateway (src/platform/ai), and rate limited per person
// and per business. Below schema 116 every route answers 503 schema_out_of_range. Nothing here logs a key or a text.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AI_ALL_OFF,
  AI_JOBS,
  AI_PROVIDERS,
  type AiJob,
  type AiJobState,
  type AiKeyState,
  type AiPlatformState,
  type AiProvider,
  type AiService,
  type AiSettings,
  type AiSettingsPatch,
  AiSettingsRefused,
  aiSettingsWarnings,
  checkAiKeyValue,
  deleteAiKeyRow,
  forgetAiKeySecret,
  isAiGatewayError,
  isAiJob,
  isAiProvider,
  isModelId,
  keyCheckOf,
  listAiJobs,
  listAiKeys,
  modelWarning,
  readAiSettings,
  requireAi,
  saveAiJob,
  saveAiKey,
  saveAiSettings,
} from '../../ai/index.ts';
import type { Clock } from '../../clock/index.ts';
import { messageBodiesEverywhere } from '../../policy/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { IDEMPOTENCY_HEADER, readKey } from '../idempotency.ts';
import { ProblemError } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export const AI_MANAGE = 'ai.assistant.manage';
const NOTHING = { not: {} } as const;

export interface AiSettingsRouteDeps {
  pipeline: Pipeline;
  clock: Clock;
  /** the process's AI (the one gateway, the switches, the secret store); absent: 503 */
  ai?: AiService | undefined;
  limiter?: RateLimiter | undefined;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** A body that failed the schema: 400 with the schema's own paths and keywords, never what was sent. */
function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

export const presentAiSettings = (s: AiSettings) => ({
  ai_enabled: s.aiEnabled,
  disclosure: s.disclosure,
  disclosure_text: s.disclosureText,
  auto_reply_enabled: s.autoReplyEnabled,
  auto_reply_when: s.autoReplyWhen,
  hours_mode: s.hoursMode,
  hours_start: s.hoursStart,
  hours_end: s.hoursEnd,
  hours_days: s.hoursDays,
  reply_cap_per_hour: s.replyCapPerHour,
  reply_cap_per_day: s.replyCapPerDay,
  reply_max_length: s.replyMaxLength,
  instructions: s.instructions,
  knowledge: s.knowledge,
  link_hosts: s.linkHosts,
  allowed_emails: s.allowedEmails,
  urgent_words: s.urgentWords,
  urgent_include_defaults: s.urgentIncludeDefaults,
  handoff_words: s.handoffWords,
  handoff_include_defaults: s.handoffIncludeDefaults,
  forbidden_words: s.forbiddenWords,
  version: s.version,
  changed_at: iso(s.changedAt),
});

const presentKey = (k: AiKeyState) => ({
  last4: k.last4,
  status: k.status,
  check_code: k.checkCode,
  checked_at: iso(k.checkedAt),
  saved_at: k.savedAt.toISOString(),
});

/** The body's snake_case names and the patch's. */
const PATCH_FIELDS: Readonly<Record<string, keyof AiSettingsPatch>> = {
  ai_enabled: 'aiEnabled',
  disclosure: 'disclosure',
  disclosure_text: 'disclosureText',
  auto_reply_enabled: 'autoReplyEnabled',
  auto_reply_when: 'autoReplyWhen',
  hours_mode: 'hoursMode',
  hours_start: 'hoursStart',
  hours_end: 'hoursEnd',
  hours_days: 'hoursDays',
  reply_cap_per_hour: 'replyCapPerHour',
  reply_cap_per_day: 'replyCapPerDay',
  reply_max_length: 'replyMaxLength',
  instructions: 'instructions',
  knowledge: 'knowledge',
  link_hosts: 'linkHosts',
  allowed_emails: 'allowedEmails',
  urgent_words: 'urgentWords',
  urgent_include_defaults: 'urgentIncludeDefaults',
  handoff_words: 'handoffWords',
  handoff_include_defaults: 'handoffIncludeDefaults',
  forbidden_words: 'forbiddenWords',
};

const STRINGS = { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 254 } } as const;
const settingsBody = {
  type: 'object',
  additionalProperties: NOTHING,
  minProperties: 1,
  properties: {
    ai_enabled: { type: 'boolean' },
    disclosure: { type: 'boolean' },
    disclosure_text: { type: ['string', 'null'], maxLength: 100 },
    auto_reply_enabled: { type: 'boolean' },
    auto_reply_when: { type: 'string', enum: ['unassigned', 'always'] },
    hours_mode: { type: 'string', enum: ['always', 'within', 'outside'] },
    hours_start: { type: 'integer', minimum: 0, maximum: 1439 },
    hours_end: { type: 'integer', minimum: 1, maximum: 1440 },
    hours_days: {
      type: 'array',
      minItems: 1,
      maxItems: 7,
      items: { type: 'integer', minimum: 1, maximum: 7 },
    },
    reply_cap_per_hour: { type: 'integer', minimum: 1, maximum: 10 },
    reply_cap_per_day: { type: 'integer', minimum: 1, maximum: 100 },
    reply_max_length: { type: 'integer', minimum: 1, maximum: 4096 },
    instructions: { type: 'string', maxLength: 8000 },
    knowledge: { type: 'string', maxLength: 20000 },
    link_hosts: STRINGS,
    allowed_emails: STRINGS,
    urgent_words: STRINGS,
    urgent_include_defaults: { type: 'boolean' },
    handoff_words: STRINGS,
    handoff_include_defaults: { type: 'boolean' },
    forbidden_words: STRINGS,
  },
} as const;

export function registerAiSettingsRoutes(app: FastifyInstance, deps: AiSettingsRouteDeps): void {
  const { pipeline, clock } = deps;

  const send = (reply: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    reply.header('cache-control', 'no-store').code(r.status);
    return r.status === 204 ? reply.send() : reply.send(r.body);
  };

  /** The permission for the whole business, then a staff member's own session, then schema 116. */
  const manager = async (p: PipelineContext): Promise<{ tenantId: string; membershipId: string }> => {
    await p.access.require(AI_MANAGE);
    if (p.principal.kind !== 'membership' || p.principal.view !== undefined)
      throw new ProblemError('forbidden');
    await requireAi(p.tx);
    return { tenantId: p.principal.tenantId, membershipId: p.principal.id };
  };
  /**
   * PADR-110 point 11 note (2027-01-02): what lets customers' messages reach a vendor (a key saved or replaced, the automatic
   * reply or a job turned on) also needs the message bodies for the whole business, so `ai.assistant.manage` alone never opens
   * the text indirectly. Reading the set-up and turning things off stay with `ai.assistant.manage`.
   */
  const bodiesEverywhere = async (p: PipelineContext): Promise<void> => {
    if (!messageBodiesEverywhere(await p.access.grants()))
      throw new ProblemError('forbidden', {
        errors: [{ field: 'permission', code: 'message_bodies_required' }],
      });
  };
  const aiOf = (): AiService => {
    if (!deps.ai) throw new ProblemError('database_unavailable');
    return deps.ai;
  };
  const providerOf = (req: FastifyRequest): AiProvider => {
    const { provider } = req.params as { provider: string };
    if (!isAiProvider(provider)) throw new ProblemError('not_found');
    return provider;
  };
  /** The operator's switches, read outside any transaction (never nested in the request's). Off when unknown. */
  const platformState = async (): Promise<AiPlatformState> => {
    return (await deps.ai?.switches.state()) ?? AI_ALL_OFF;
  };

  const jobWarnings = (
    j: AiJobState | undefined,
    keys: readonly AiKeyState[],
    state: AiPlatformState,
  ): string[] => {
    if (!j) return [];
    const w: string[] = [];
    if (!keys.some((k) => k.provider === j.provider)) w.push('no_key');
    else if (keys.find((k) => k.provider === j.provider)?.status === 'invalid') w.push('key_invalid');
    if (!state.providers[j.provider]) w.push('provider_off');
    if (j.modelListed === false) w.push('model_not_listed');
    return w;
  };

  const view = async (req: FastifyRequest) => {
    const state = await platformState();
    return pipeline.run(req, async (p) => {
      await manager(p);
      const [settings, keys, jobs] = [
        await readAiSettings(p.tx),
        await listAiKeys(p.tx),
        await listAiJobs(p.tx),
      ];
      const warnings = aiSettingsWarnings(settings);
      if (!state.platformOn) warnings.unshift('platform_off');
      return {
        platform_enabled: state.platformOn,
        providers: AI_PROVIDERS.map((provider) => {
          const k = keys.find((x) => x.provider === provider);
          return { provider, allowed: state.providers[provider], key: k ? presentKey(k) : null };
        }),
        jobs: AI_JOBS.map((job) => {
          const j = jobs.find((x) => x.job === job);
          return {
            job,
            provider: j?.provider ?? null,
            model: j?.model ?? null,
            enabled: j?.enabled ?? false,
            model_listed: j?.modelListed ?? null,
            warnings: jobWarnings(j, keys, state),
          };
        }),
        settings: presentAiSettings(settings),
        warnings,
      };
    });
  };

  app.get('/v1/ai/settings', async (req, reply) =>
    reply.header('cache-control', 'no-store').send(await view(req)),
  );

  app.put<{ Body: Record<string, unknown> }>(
    '/v1/ai/settings',
    { attachValidation: true, schema: { body: settingsBody } },
    async (req, reply) => {
      const r = await pipeline.runWrite(req, async (p) => {
        const who = await manager(p);
        if (req.validationError) throw invalid(req.validationError);
        const patch: AiSettingsPatch = {};
        for (const [k, v] of Object.entries(req.body ?? {})) {
          const f = PATCH_FIELDS[k];
          if (!f) bad(k, 'unknown');
          (patch as Record<string, unknown>)[f as string] = v;
        }
        if (patch.autoReplyEnabled === true) await bodiesEverywhere(p);
        try {
          const s = await saveAiSettings(p.tx, patch, {
            membershipId: who.membershipId,
            at: clock.now(),
            correlationId: req.id,
          });
          return { status: 200, body: { settings: presentAiSettings(s), warnings: aiSettingsWarnings(s) } };
        } catch (e) {
          if (e instanceof AiSettingsRefused) return bad(e.field, e.code);
          throw e;
        }
      });
      return send(reply, r);
    },
  );

  app.put<{ Params: { provider: string }; Body: { key?: unknown; accept_disclosure?: unknown } }>(
    '/v1/ai/keys/:provider',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['key', 'accept_disclosure'],
          additionalProperties: NOTHING,
          properties: {
            key: { type: 'string', minLength: 20, maxLength: 512 },
            accept_disclosure: { type: 'boolean', const: true },
          },
        },
      },
    },
    async (req, reply) => {
      const who = await pipeline.run(req, async (p) => {
        const m = await manager(p);
        await bodiesEverywhere(p);
        providerOf(req);
        // never the value in the problem: the schema's paths and keywords only
        if (req.validationError) throw invalid(req.validationError);
        if (!checkAiKeyValue(req.body.key)) bad('key', 'invalid');
        deps.limiter?.aiCall(m.tenantId, m.membershipId);
        return m;
      });
      const provider = providerOf(req);
      const ai = aiOf();
      const secrets = ai.secrets;
      if (!secrets) throw new ProblemError('database_unavailable');
      const value = req.body.key as string;
      // the one check of PADR-110 point 4, through the gateway (the vendor's model list), outside any transaction
      const checked = await ai
        .gateway()
        .checkKey({ tenant: who.tenantId, provider, key: value, correlationId: req.id });
      const saved = await saveAiKey(
        (fn) =>
          pipeline.run(req, async (p) => {
            await manager(p);
            await bodiesEverywhere(p);
            return fn(p.tx);
          }),
        secrets,
        {
          tenantId: who.tenantId,
          provider,
          value,
          membershipId: who.membershipId,
          at: clock.now(),
          correlationId: req.id,
          check: keyCheckOf(checked),
        },
      );
      return reply
        .header('cache-control', 'no-store')
        .send({ provider, ...presentKey(saved), models: checked.ok ? checked.models.length : null });
    },
  );

  app.delete<{ Params: { provider: string } }>('/v1/ai/keys/:provider', async (req, reply) => {
    let removed: { ref: Parameters<typeof forgetAiKeySecret>[1]; tenantId: string } | undefined;
    const r = await pipeline.runWrite(req, async (p) => {
      const who = await manager(p);
      const provider = providerOf(req);
      if (!deps.ai?.secrets) throw new ProblemError('database_unavailable');
      const ref = await deleteAiKeyRow(p.tx, {
        provider,
        membershipId: who.membershipId,
        correlationId: req.id,
      });
      if (ref === null) throw new ProblemError('not_found');
      removed = { ref, tenantId: who.tenantId };
      return { status: 204, body: null };
    });
    // after the commit: the value in the secret store (a failure leaves a secret no row names; the orphan report finds it)
    const secrets = deps.ai?.secrets;
    if (removed && secrets) await forgetAiKeySecret(secrets, removed.ref, removed.tenantId);
    return send(reply, r);
  });

  app.get<{ Params: { provider: string } }>('/v1/ai/keys/:provider/models', async (req, reply) => {
    const who = await pipeline.run(req, async (p) => {
      const m = await manager(p);
      providerOf(req);
      deps.limiter?.aiCall(m.tenantId, m.membershipId);
      return m;
    });
    const provider = providerOf(req);
    try {
      const models = await aiOf()
        .gateway()
        .listModels({ tenant: who.tenantId, provider, correlationId: req.id });
      return reply
        .header('cache-control', 'no-store')
        .send({ provider, models: models.map((m) => ({ id: m.id, name: m.name ?? null })) });
    } catch (e) {
      if (isAiGatewayError(e)) return bad('ai', e.code);
      throw e;
    }
  });

  app.put<{ Params: { job: string }; Body: { provider?: unknown; model?: unknown; enabled?: unknown } }>(
    '/v1/ai/jobs/:job',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['provider', 'model', 'enabled'],
          additionalProperties: NOTHING,
          properties: {
            provider: { type: 'string', enum: [...AI_PROVIDERS] },
            model: { type: 'string', minLength: 1, maxLength: 200 },
            enabled: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const jobOf = (): AiJob => {
        const { job } = req.params;
        if (!isAiJob(job)) throw new ProblemError('not_found');
        return job;
      };
      // the permission and the body first, then the vendor's list (outside any transaction), then the write
      const who = await pipeline.run(req, async (p) => {
        // the write's own key check first, as runWrite does it (the vendor's list is read before that write)
        readKey(req.headers[IDEMPOTENCY_HEADER]);
        const m = await manager(p);
        jobOf();
        if (req.validationError) throw invalid(req.validationError);
        if (!isModelId(req.body.model)) bad('model', 'invalid');
        if (req.body.enabled === true) await bodiesEverywhere(p);
        deps.limiter?.aiCall(m.tenantId, m.membershipId);
        return m;
      });
      const job = jobOf();
      const provider = req.body.provider as AiProvider;
      const model = req.body.model as string;
      const enabled = req.body.enabled as boolean;
      // the model list with the saved key: a model it does not name is a warning (warn, don't block); no list, no verdict
      let modelListed: boolean | null = null;
      try {
        const models = deps.ai
          ? await deps.ai.gateway().listModels({ tenant: who.tenantId, provider, correlationId: req.id })
          : [];
        modelListed = models.length === 0 ? null : modelWarning(models, model) === null;
      } catch {
        modelListed = null;
      }
      const state = await platformState();
      const r = await pipeline.runWrite(req, async (p) => {
        const m = await manager(p);
        if (enabled) await bodiesEverywhere(p);
        const saved = await saveAiJob(
          p.tx,
          job,
          { provider, model, enabled, modelListed },
          { membershipId: m.membershipId, at: clock.now(), correlationId: req.id },
        );
        const keys = await listAiKeys(p.tx);
        return {
          status: 200,
          body: {
            job,
            provider: saved.provider,
            model: saved.model,
            enabled: saved.enabled,
            model_listed: saved.modelListed,
            warnings: jobWarnings(saved, keys, state),
          },
        };
      });
      return send(reply, r);
    },
  );
}
