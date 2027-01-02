// The ONE AI gateway (PADR-110 point 2, PADR-072 Decision 4, PADR-054 B): the only place that calls a model vendor.
// `run({tenant, job, input})` decides, in this order, and fails closed at every step (PADR-110 point 8):
//   1. the input is within the per-request caps (PADR-054 J, OWASP LLM10);
//   2. the platform operator's platform-wide AI switch is on (ops console, read live);
//   3. the business's own AI kill switch is on;
//   4. the business chose a provider and a model for this job and switched the job on (gate 4);
//   5. the operator has this provider switched on;
//   6. a key is stored for the provider;
//   7. the vendor answers, within the deadline and the bounded retries, with text (an empty answer or the vendor's safety stop
//      is `blocked`).
// Any settings read that throws is `config_unavailable`, never "allowed".
//
// Logging (PADR-054 F): one line per call with the provider, the model code, the job, the status class, the token counts and
// the duration. Never a key, a prompt, an output or the vendor's words. The interaction hook (`onInteraction`) gets the same
// facts for the metering record of PADR-110 point 10 (no content); its failure never fails a call.
import type { Clock } from '../clock/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import type { Logger } from '../log/index.ts';
import type { AiTenantConfigStore } from './config-store.ts';
import { type AiHttpOptions, MODEL_ID, statusClass } from './http.ts';
import type { AiPlatformSwitches } from './platform-switches.ts';
import { createAnthropicAdapter } from './providers/anthropic.ts';
import { createGeminiAdapter } from './providers/gemini.ts';
import { createOpenAiAdapter, createOpenRouterAdapter } from './providers/openai-compatible.ts';
import {
  type AiErrorCode,
  AiGatewayError,
  type AiJob,
  type AiMessage,
  type AiModelInfo,
  type AiProvider,
  type CompleteResult,
  isAiGatewayError,
  isAiJob,
  isAiProvider,
  type ProviderAdapter,
} from './types.ts';

/** The most output tokens a job may ask for (PADR-054 J: per-request token caps). A caller may ask for fewer. */
export const AI_JOB_MAX_OUTPUT_TOKENS: Readonly<Record<AiJob, number>> = {
  summary: 1024,
  reply_draft: 1024,
  assist: 2048,
  auto_reply: 600,
};
/** Input caps, in characters (the context rules of PADR-110 point 9 keep auto-reply far below them). */
export const AI_INPUT_CAPS = { system: 40_000, messages: 60, messageText: 20_000, total: 120_000 } as const;

export interface AiRunInput {
  system: string;
  messages: readonly AiMessage[];
  maxTokens?: number | undefined;
  temperature?: number | undefined;
}

export interface AiRunResult extends CompleteResult {
  provider: AiProvider;
  model: string;
}

/** The metering record of one call (PADR-054 F, PADR-110 point 10): ids, codes and counts, never content. */
export interface AiInteraction {
  tenantId: string;
  job: AiJob;
  provider: AiProvider | null;
  model: string | null;
  outcome: 'ok' | AiErrorCode;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  at: Date;
}

export interface AiGatewayOptions {
  switches: AiPlatformSwitches;
  config: AiTenantConfigStore;
  clock: Clock;
  logger?: Logger | undefined;
  /** the adapters; default: the four of PADR-110 point 2 over `http` */
  adapters?: Partial<Record<AiProvider, ProviderAdapter>> | undefined;
  http?: AiHttpOptions | undefined;
  onInteraction?: ((rec: AiInteraction) => void | Promise<void>) | undefined;
}

export interface AiGateway {
  run(a: { tenant: string; job: AiJob; input: AiRunInput; correlationId?: string }): Promise<AiRunResult>;
  /**
   * Steps 2 to 6 of `run` without calling the vendor: for a queued auto-reply, right before it is sent (PADR-110 point 8: a
   * kill switch stops AI sends within a minute).
   */
  canRun(a: { tenant: string; job: AiJob }): Promise<{ ok: true } | { ok: false; code: AiErrorCode }>;
  /** The vendor's model list, read with the business's stored key (PADR-110 point 3). */
  listModels(a: { tenant: string; provider: AiProvider; correlationId?: string }): Promise<AiModelInfo[]>;
  /**
   * The key check of PADR-110 point 4, for a key being entered: reads the vendor's model list with it. Answers a code, never
   * throws for a vendor failure; the provider must be on.
   */
  checkKey(a: {
    tenant: string;
    provider: AiProvider;
    key: string;
    correlationId?: string;
  }): Promise<{ ok: true; models: AiModelInfo[] } | { ok: false; code: AiErrorCode }>;
}

export function defaultAdapters(http: AiHttpOptions = {}): Record<AiProvider, ProviderAdapter> {
  return {
    anthropic: createAnthropicAdapter(http),
    openai: createOpenAiAdapter(http),
    gemini: createGeminiAdapter(http),
    openrouter: createOpenRouterAdapter(http),
  };
}

/** A model id as the logs may carry it: the vendor's code, or 'other' (an id with '@' could carry an address or an account). */
const loggedModel = (m: string | null | undefined): string =>
  typeof m === 'string' && m.length <= 64 && MODEL_ID.test(m) && !m.includes('@') ? m : 'other';

function checkInput(job: AiJob, input: AiRunInput): { maxTokens: number } {
  const cap = AI_JOB_MAX_OUTPUT_TOKENS[job];
  if (typeof input?.system !== 'string' || input.system.length > AI_INPUT_CAPS.system)
    throw new AiGatewayError('invalid_input');
  const msgs = input.messages;
  if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > AI_INPUT_CAPS.messages)
    throw new AiGatewayError('invalid_input');
  let total = input.system.length;
  for (const m of msgs) {
    if (
      (m?.role !== 'user' && m?.role !== 'assistant') ||
      typeof m.text !== 'string' ||
      m.text.length === 0 ||
      m.text.length > AI_INPUT_CAPS.messageText
    )
      throw new AiGatewayError('invalid_input');
    total += m.text.length;
  }
  if (total > AI_INPUT_CAPS.total) throw new AiGatewayError('invalid_input');
  // every vendor wants the conversation to end with the user's turn
  if (msgs[msgs.length - 1]?.role !== 'user') throw new AiGatewayError('invalid_input');
  if (input.temperature !== undefined && !(input.temperature >= 0 && input.temperature <= 1))
    throw new AiGatewayError('invalid_input');
  const asked = input.maxTokens ?? cap;
  if (!Number.isInteger(asked) || asked < 1) throw new AiGatewayError('invalid_input');
  return { maxTokens: Math.min(asked, cap) };
}

/** A settings read: any failure is `config_unavailable` (an AiGatewayError the read threw on purpose is kept). */
async function read<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isAiGatewayError(e)) throw e;
    throw new AiGatewayError('config_unavailable');
  }
}

export function createAiGateway(o: AiGatewayOptions): AiGateway {
  const adapters: Partial<Record<AiProvider, ProviderAdapter>> = o.adapters ?? defaultAdapters(o.http);
  const clock = o.clock;

  const log = (
    tenantId: string,
    correlationId: string,
    level: 'info' | 'warn',
    code: 'ai.call_done' | 'ai.call_failed' | 'ai.call_refused' | 'ai.models_listed',
    f: {
      job?: AiJob | undefined;
      provider?: AiProvider | null | undefined;
      model?: string | null | undefined;
      error?: AiGatewayError | undefined;
      tokensIn?: number | undefined;
      tokensOut?: number | undefined;
      durationMs?: number | undefined;
      count?: number | undefined;
    },
  ) => {
    o.logger?.with({ tenantId, correlationId })[level](code, {
      ai_job: f.job ?? null,
      ai_provider: f.provider ?? null,
      ai_model: f.model === undefined ? null : loggedModel(f.model),
      status_class: code === 'ai.call_refused' ? null : statusClass(f.error),
      error_code: f.error?.code ?? null,
      tokens_in: f.tokensIn ?? null,
      tokens_out: f.tokensOut ?? null,
      duration_ms: f.durationMs ?? null,
      count: f.count ?? null,
    });
  };

  const record = async (rec: AiInteraction) => {
    try {
      await o.onInteraction?.(rec);
    } catch {
      // metering never fails a call; the recorder reports its own failure
    }
  };

  /** Steps 2 (platform) and 5 (provider) of the order above. */
  const platformAllows = async (provider: AiProvider | null): Promise<void> => {
    const s = await read(() => o.switches.state());
    if (!s.platformOn) throw new AiGatewayError('platform_off');
    if (provider !== null && s.providers[provider] !== true) throw new AiGatewayError('provider_off');
  };

  const adapterOf = (provider: AiProvider): ProviderAdapter => {
    const a = adapters[provider];
    if (!a) throw new AiGatewayError('provider_off');
    return a;
  };

  /** Steps 2 to 6: the job's provider, model and key, or the refusal. */
  const resolve = async (
    tenant: string,
    job: AiJob,
    seen: (provider: AiProvider, model: string) => void,
  ): Promise<{ adapter: ProviderAdapter; key: string; model: string; provider: AiProvider }> => {
    await platformAllows(null);
    const cfg = o.config.forTenant(tenant);
    const switches = await read(() => cfg.getSwitches());
    if (switches.aiEnabled !== true) throw new AiGatewayError('business_off');
    const jc = await read(() => cfg.getJobConfig(job));
    if (!jc || !isAiProvider(jc.provider) || typeof jc.model !== 'string')
      throw new AiGatewayError('no_job_config');
    seen(jc.provider, jc.model);
    if (jc.enabled !== true) throw new AiGatewayError('job_off');
    await platformAllows(jc.provider);
    const adapter = adapterOf(jc.provider);
    const key = await read(() => cfg.getKey(jc.provider));
    if (key === null || key === '') throw new AiGatewayError('no_key');
    return { adapter, key, model: jc.model, provider: jc.provider };
  };

  return {
    async canRun({ tenant, job }) {
      if (!isUuid(tenant) || !isAiJob(job)) return { ok: false, code: 'invalid_input' };
      try {
        await resolve(tenant, job, () => undefined);
        return { ok: true };
      } catch (e) {
        return { ok: false, code: isAiGatewayError(e) ? e.code : 'config_unavailable' };
      }
    },

    async run({ tenant, job, input, correlationId }) {
      const cid = correlationId ?? uuidv7();
      const started = clock.now();
      let provider: AiProvider | null = null;
      let model: string | null = null;
      let vendorCalled = false;
      const fail = async (e: unknown): Promise<never> => {
        const err = isAiGatewayError(e) ? e : new AiGatewayError('vendor_error');
        const durationMs = clock.now().getTime() - started.getTime();
        if (isUuid(tenant) && isAiJob(job)) {
          log(
            tenant,
            cid,
            vendorCalled ? 'warn' : 'info',
            vendorCalled ? 'ai.call_failed' : 'ai.call_refused',
            {
              job,
              provider,
              model,
              error: err,
              durationMs,
            },
          );
          await record({
            tenantId: tenant,
            job,
            provider,
            model,
            outcome: err.code,
            tokensIn: 0,
            tokensOut: 0,
            durationMs,
            at: started,
          });
        }
        throw err;
      };
      try {
        if (!isUuid(tenant) || !isAiJob(job)) throw new AiGatewayError('invalid_input');
        const { maxTokens } = checkInput(job, input);
        const r = await resolve(tenant, job, (p, m) => {
          provider = p;
          model = m;
        });
        vendorCalled = true;
        const out = await r.adapter.complete(r.key, {
          model: r.model,
          system: input.system,
          messages: input.messages,
          maxTokens,
          temperature: input.temperature,
        });
        const durationMs = clock.now().getTime() - started.getTime();
        if (out.stopReason === 'refused' || out.text.trim() === '') {
          log(tenant, cid, 'warn', 'ai.call_failed', {
            job,
            provider,
            model,
            error: new AiGatewayError('blocked', 200),
            tokensIn: out.usage.in,
            tokensOut: out.usage.out,
            durationMs,
          });
          await record({
            tenantId: tenant,
            job,
            provider,
            model,
            outcome: 'blocked',
            tokensIn: out.usage.in,
            tokensOut: out.usage.out,
            durationMs,
            at: started,
          });
          throw new AiGatewayError('blocked', 200);
        }
        log(tenant, cid, 'info', 'ai.call_done', {
          job,
          provider,
          model,
          tokensIn: out.usage.in,
          tokensOut: out.usage.out,
          durationMs,
        });
        await record({
          tenantId: tenant,
          job,
          provider,
          model,
          outcome: 'ok',
          tokensIn: out.usage.in,
          tokensOut: out.usage.out,
          durationMs,
          at: started,
        });
        return { ...out, provider: r.provider, model: r.model };
      } catch (e) {
        if (isAiGatewayError(e) && e.code === 'blocked' && e.status === 200) throw e; // logged above
        return fail(e);
      }
    },

    async listModels({ tenant, provider, correlationId }) {
      if (!isUuid(tenant) || !isAiProvider(provider)) throw new AiGatewayError('invalid_input');
      await platformAllows(provider);
      const key = await read(() => o.config.forTenant(tenant).getKey(provider));
      if (key === null || key === '') throw new AiGatewayError('no_key');
      const models = await adapterOf(provider).listModels(key);
      log(tenant, correlationId ?? uuidv7(), 'info', 'ai.models_listed', { provider, count: models.length });
      return models;
    },

    async checkKey({ tenant, provider, key, correlationId }) {
      if (!isUuid(tenant) || !isAiProvider(provider) || typeof key !== 'string' || key.length === 0)
        return { ok: false, code: 'invalid_input' };
      const cid = correlationId ?? uuidv7();
      try {
        await platformAllows(provider);
        const models = await adapterOf(provider).listModels(key);
        log(tenant, cid, 'info', 'ai.models_listed', { provider, count: models.length });
        return { ok: true, models };
      } catch (e) {
        const err = isAiGatewayError(e) ? e : new AiGatewayError('vendor_error');
        log(tenant, cid, 'warn', 'ai.call_failed', { provider, error: err });
        return { ok: false, code: err.code };
      }
    },
  };
}

/**
 * PADR-110 point 3: a chosen model that the vendor's list does not carry is saved with this warning (warn, don't block). An
 * empty list (the vendor could not be read) gives no warning here: the key check shows its own.
 */
export function modelWarning(models: readonly AiModelInfo[], chosen: string): 'model_not_listed' | null {
  if (models.length === 0) return null;
  const id = chosen.replace(/^models\//, '');
  return models.some((m) => m.id === id) ? null : 'model_not_listed';
}
