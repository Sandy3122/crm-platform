// OpenAI (Chat Completions) and OpenRouter (OpenAI-compatible Chat Completions). Read on 2027-01-01 from the vendors' own
// documentation:
// OpenAI
//   * POST https://api.openai.com/v1/chat/completions, `Authorization: Bearer <key>`; body {model, messages:[{role developer |
//     system | user | assistant, content}], max_completion_tokens (max_tokens is deprecated and some reasoning models refuse
//     it), temperature 0..2 (omit it where the model needs the default)}; answer choices[].message.content,
//     choices[].finish_reason (stop, length, tool_calls, content_filter, function_call), usage.prompt_tokens /
//     completion_tokens. "developer" replaces "system" on current reasoning models.
//     https://developers.openai.com/api/reference/resources/chat
//   * GET https://api.openai.com/v1/models: {object:"list", data:[{id, object:"model", created, owned_by}], has_more,
//     last_id}; `after` = the last id, `limit` 1..10000 (default 10000)
//     https://developers.openai.com/api/reference/resources/models
// OpenRouter
//   * POST https://openrouter.ai/api/v1/chat/completions, `Authorization: Bearer <key>`; optional `HTTP-Referer` and
//     `X-OpenRouter-Title` (not sent: they would name our site to the vendor and the model companies behind it); body {model,
//     messages, max_tokens, temperature 0..2}; finish_reason normalised to stop, length, tool_calls, content_filter, error;
//     usage.prompt_tokens / completion_tokens   https://openrouter.ai/docs/api/reference/overview
//   * GET https://openrouter.ai/api/v1/models (the key is optional there, so it does not prove a key): data[] {id, name},
//     limit (default 500, max 1000) and offset   https://openrouter.ai/docs/api/api-reference/models/get-models
//   * GET https://openrouter.ai/api/v1/key: the key's own data; a bad key is a 401. Read first, so a refused key is seen.
//     https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key
import { type AiHttpOptions, callVendor, checkModelId, count, isObj } from '../http.ts';
import {
  AiGatewayError,
  type AiModelInfo,
  type AiProvider,
  type AiStopReason,
  type CompleteRequest,
  type CompleteResult,
  type ProviderAdapter,
} from '../types.ts';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_PAGES = 5;

const headers = (key: string) => ({ authorization: `Bearer ${key}` });

function stopOf(v: unknown): AiStopReason {
  if (v === 'stop') return 'end';
  if (v === 'length') return 'max_tokens';
  if (v === 'content_filter') return 'refused';
  return 'other';
}

/** The body of a chat completion: OpenAI's own names, or OpenRouter's (`system` role, `max_tokens`). */
export function chatRequestBody(
  provider: 'openai' | 'openrouter',
  req: CompleteRequest,
): Record<string, unknown> {
  const systemRole = provider === 'openai' ? 'developer' : 'system';
  return {
    model: checkModelId(req.model),
    messages: [
      { role: systemRole, content: req.system },
      ...req.messages.map((m) => ({ role: m.role, content: m.text })),
    ],
    ...(provider === 'openai' ? { max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens }),
    ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
  };
}

export function parseChatAnswer(body: unknown): CompleteResult {
  if (!isObj(body) || !Array.isArray(body.choices)) throw new AiGatewayError('invalid_answer');
  const first = body.choices[0];
  if (!isObj(first)) throw new AiGatewayError('invalid_answer');
  // OpenRouter reports a provider's failure on the choice itself
  if (isObj(first.error) || first.finish_reason === 'error') throw new AiGatewayError('vendor_error');
  const msg = isObj(first.message) ? first.message : {};
  const usage = isObj(body.usage) ? body.usage : {};
  return {
    text: typeof msg.content === 'string' ? msg.content : '',
    usage: { in: count(usage.prompt_tokens), out: count(usage.completion_tokens) },
    stopReason: stopOf(first.finish_reason),
  };
}

function modelsOf(body: unknown): AiModelInfo[] {
  if (!isObj(body) || !Array.isArray(body.data)) throw new AiGatewayError('invalid_answer');
  return body.data
    .filter((m): m is Record<string, unknown> & { id: string } => isObj(m) && typeof m.id === 'string')
    .map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : undefined }));
}

function adapter(provider: 'openai' | 'openrouter', http: AiHttpOptions): ProviderAdapter {
  const base = provider === 'openai' ? OPENAI_BASE_URL : OPENROUTER_BASE_URL;
  const get = (key: string, path: string, maxBytes: number) =>
    callVendor({ method: 'GET', url: `${base}${path}`, headers: headers(key), maxBytes }, http);
  return {
    provider: provider satisfies AiProvider,
    async listModels(key) {
      const out: AiModelInfo[] = [];
      if (provider === 'openrouter') {
        await get(key, '/key', 64_000); // a refused key throws key_refused here
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const q = new URLSearchParams({ limit: '1000', offset: String(page * 1000) });
          const models = modelsOf(await get(key, `/models?${q}`, 16_000_000));
          out.push(...models);
          if (models.length < 1000) break;
        }
        return out;
      }
      let after: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const q = after ? `?${new URLSearchParams({ after })}` : '';
        const body = await get(key, `/models${q}`, 4_000_000);
        out.push(...modelsOf(body));
        if (!isObj(body) || body.has_more !== true || typeof body.last_id !== 'string') break;
        after = body.last_id;
      }
      return out;
    },
    async complete(key, req) {
      const body = await callVendor(
        {
          method: 'POST',
          url: `${base}/chat/completions`,
          headers: headers(key),
          body: chatRequestBody(provider, req),
          maxBytes: 1_000_000,
        },
        http,
      );
      return parseChatAnswer(body);
    },
  };
}

export const createOpenAiAdapter = (http: AiHttpOptions = {}): ProviderAdapter => adapter('openai', http);
export const createOpenRouterAdapter = (http: AiHttpOptions = {}): ProviderAdapter =>
  adapter('openrouter', http);
